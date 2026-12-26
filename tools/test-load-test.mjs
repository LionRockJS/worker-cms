import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, percentile, targetRefusal } from './load-test.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('load-tests only labelled test environments, never production configs', () => {
  for (const origin of ['https://cms-staging.example.com', 'https://staging.cms.example.com', 'https://qa.example.com', 'http://localhost:8787']) {
    assert.equal(targetRefusal(origin, 'wrangler.staging.toml'), null, origin);
  }
  assert.match(targetRefusal('https://cms.example.com', 'wrangler.toml'), /no test-environment label/);
  assert.match(targetRefusal('https://cms-staging.example.com', 'wrangler.production.toml'), /production config/);
  assert.match(targetRefusal(undefined, 'wrangler.staging.toml'), /no CANONICAL_ORIGIN/);
  assert.match(targetRefusal('https://latest.example.com', 'wrangler.toml'), /no test-environment label/);
});

test('computes percentiles and budget breaches', () => {
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile(Array.from({ length: 100 }, (_, index) => index + 1), 95), 95);
  const ok = evaluate(Array.from({ length: 100 }, (_, index) => ({ ok: true, ms: index })), 200, 0.01);
  assert.deepEqual(ok.breaches, []);
  const slow = evaluate([...Array.from({ length: 98 }, () => ({ ok: true, ms: 500 })), { ok: false, ms: 1 }, { ok: false, ms: 1 }], 400, 0.01);
  assert.deepEqual(slow.breaches, ['error rate 2.0% over 1.0%', 'p95 500 ms over 400 ms']);
});

test('counts each status and error, so a failed budget can be explained', () => {
  const { stats } = evaluate([{ ok: true, outcome: '200', ms: 5 }, { ok: true, outcome: '200', ms: 6 }, { ok: false, outcome: '503', ms: 7 }, { ok: false, outcome: 'TimeoutError', ms: 8 }], null, 1);
  assert.deepEqual(stats.outcomes, { 200: 2, 503: 1, TimeoutError: 1 });
});

test('refuses to run without an explicit target', () => {
  const result = spawnSync(process.execPath, ['tools/load-test.mjs'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No target given/);
});
