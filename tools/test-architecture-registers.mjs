import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRegister, fetcherBindings, globalFetchFiles, indexEntries, publicRouterEntries } from './check-trust-boundaries.mjs';
import { checkPatterns, countOccurrences } from './check-secure-patterns.mjs';

const files = {
  'src/guard.ts': 'export function guard() {}',
  'test/a.test.ts': "it('refuses the forged thing', () => {});",
};
const io = { exists: (file) => file in files, contents: (file) => files[file] };
const boundary = (overrides = {}) => ({
  id: 'TB-01', name: 'Front door', direction: 'inbound', counterpart: 'Anyone', trust: 'None',
  entries: ['route /admin'], guards: [{ file: 'src/guard.ts', contains: 'export function guard' }],
  tests: [{ file: 'test/a.test.ts', title: 'refuses the forged thing' }], ...overrides,
});

test('discovers routes, handlers, Durable Objects, public routers and Fetcher bindings', () => {
  const index = [
    "app.route('/auth', authRoutes);", "app.get('/views/*', async (c) => {", 'app.get(CUSTOM_ICON_SPRITE_PATH, async (c) => {',
    '  app.route(basePath ?? \'/\', router);', 'export default {', '  async fetch(request) {', '  async queue(batch) {',
    "export { PageSyncDO } from './core/durable-objects/page-sync';",
  ].join('\n');
  assert.deepEqual(indexEntries(index), ['route /auth', 'get /views/*', 'get CUSTOM_ICON_SPRITE_PATH', 'handler fetch', 'handler queue', 'durable-object PageSyncDO']);
  assert.deepEqual(publicRouterEntries('export const adminRouterEntries = [{ router: a }];\nexport const publicRouterEntries = [{ id: "m", router: mediaPublicRoutes }];'), ['public mediaPublicRoutes']);
  assert.deepEqual(fetcherBindings('export interface Env {\n  VIEWS: Fetcher;\n  MEDIA_SCANNER?: Fetcher;\n  DB: D1Database;\n}'), ['binding VIEWS', 'binding MEDIA_SCANNER']);
});

test('finds global fetch calls but not fetch methods or member calls', () => {
  assert.deepEqual(globalFetchFiles([
    { file: 'src/a.ts', source: 'await fetch(url)' },
    { file: 'src/b.ts', source: 'return globalThis.fetch(url)' },
    { file: 'src/c.ts', source: '  async fetch(request: Request) {}\n  env.VIEWS.fetch(url)\n  // fetch(x) in a comment' },
  ]), ['fetch src/a.ts', 'fetch src/b.ts']);
});

test('a complete trust-boundary register passes', () => {
  assert.deepEqual(checkRegister({ boundaries: [boundary()] }, ['route /admin'], io), []);
});

test('fails on unregistered or vanished entry points, missing guards and missing tests', () => {
  const errors = checkRegister({ boundaries: [boundary({
    entries: ['route /gone'],
    guards: [{ file: 'src/guard.ts', contains: 'removed check' }, { file: 'src/missing.ts', contains: 'x' }],
    tests: [{ file: 'test/a.test.ts', title: 'renamed' }],
  })] }, ['route /admin'], io);
  assert.deepEqual(errors, [
    'TB-01: src/guard.ts no longer contains "removed check"',
    'TB-01: guard file src/missing.ts does not exist',
    'TB-01: test/a.test.ts has no test titled "renamed"',
    'unregistered entry point: route /admin',
    'TB-01: route /gone no longer exists',
  ]);
  assert.match(checkRegister({ boundaries: [boundary({ tests: [] })] }, ['route /admin'], io).join('\n'), /no negative tests/);
});

test('counts risky patterns but skips vendored and test files', () => {
  const counts = countOccurrences([
    { file: 'src/a.ts', source: 'db.prepare(`SELECT * FROM t ORDER BY ${sort} LIMIT ${n}`); Math.random();' },
    { file: 'src/b.js', source: 'el.innerHTML = html; el.innerHTML === x; el.insertAdjacentHTML("beforeend", y);' },
    { file: 'src/c.liquid', source: '{{ body | raw }} {{ name }}' },
    { file: 'src/d.min.js', source: 'eval(x); a.innerHTML = b' },
    { file: 'src/e.test.ts', source: 'eval(x)' },
  ]);
  assert.deepEqual(counts, { 'SC-01': { 'src/a.ts': 2 }, 'SC-02': { 'src/b.js': 2 }, 'SC-03': { 'src/c.liquid': 1 }, 'SC-04': {}, 'SC-05': { 'src/a.ts': 1 } });
});

test('the pattern ratchet fails on new occurrences and on loose allowances', () => {
  const rules = Object.fromEntries(['SC-01', 'SC-02', 'SC-03', 'SC-04', 'SC-05'].map((rule) => [rule, { tests: [{ file: 'test/a.test.ts', title: 'refuses the forged thing' }] }]));
  const counts = { 'SC-01': { 'src/a.ts': 2 }, 'SC-02': {}, 'SC-03': { 'src/c.liquid': 1 }, 'SC-04': {}, 'SC-05': {} };
  const register = { rules, allowances: [
    { rule: 'SC-01', file: 'src/a.ts', count: 1, reason: 'Sort comes from an allowlist.' },
    { rule: 'SC-03', file: 'src/c.liquid', count: 3, reason: 'Server-built markup from escaped parts.' },
  ] };
  assert.deepEqual(checkPatterns(register, counts, io).map((error) => error.split(':')[0]), ['SC-01 src/a.ts', 'SC-03 src/c.liquid']);
  register.allowances[0].count = 2;
  register.allowances[1].count = 1;
  assert.deepEqual(checkPatterns(register, counts, io), []);
});
