// ============================================================
// Trust-boundary register check (G5; A.8.27).
//
// docs/compliance/trust-boundaries.json names every place where data or
// control crosses into or out of the Worker, the guards that decide trust
// there and negative tests that prove a refusal. This fails when:
//
// - an entry point exists that no boundary lists: a route or handler in
//   src/index.ts, a root-mounted feature router, an exported Durable Object,
//   a server-side global fetch, or a Fetcher binding declared in Env;
// - a boundary lists an entry point that no longer exists;
// - a guard's file is gone or no longer contains its fragment;
// - a named test no longer exists, or a boundary names none.
//
// It reads source only; `vitest run` proves the tests pass.
//
// Usage: node tools/check-trust-boundaries.mjs [--quiet]
// ============================================================

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTitles } from './registered-tests.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(path.join(rootDir, file), 'utf8');

/** Inbound entry points declared in src/index.ts. */
export function indexEntries(source) {
  const entries = [];
  for (const [, prefix] of source.matchAll(/^app\.route\('([^']+)'/gm)) entries.push(`route ${prefix}`);
  for (const [, route] of source.matchAll(/^app\.get\(([^,]+),/gm)) entries.push(`get ${route.replace(/^'|'$/g, '')}`);
  const handlers = source.slice(source.indexOf('export default {'));
  for (const [, handler] of handlers.matchAll(/^\s{2}async (fetch|queue|scheduled)\(/gm)) entries.push(`handler ${handler}`);
  for (const [, name] of source.matchAll(/^export \{ (\w+) \} from/gm)) entries.push(`durable-object ${name}`);
  return entries;
}

/** Root-mounted feature routers from the generated registry. */
export function publicRouterEntries(source) {
  const block = source.slice(source.indexOf('publicRouterEntries'));
  return [...block.matchAll(/router: (\w+)/g)].map(([, name]) => `public ${name}`);
}

/** Env members typed as Fetcher: service and asset bindings the Worker calls. */
export function fetcherBindings(typesSource) {
  const env = typesSource.slice(typesSource.indexOf('export interface Env'));
  const body = env.slice(0, env.indexOf('\n}'));
  return [...body.matchAll(/^\s+([A-Z_]+)\??: Fetcher;/gm)].map(([, name]) => `binding ${name}`);
}

/** Server-side .ts files that call the global fetch (not a method definition). */
export function globalFetchFiles(files) {
  const call = /(?<![.\w])(?<!async )fetch\(|globalThis\.fetch\(/;
  return files.filter(({ source }) => source.split('\n').some((line) => call.test(line) && !/^\s*(\/\/|\*)/.test(line)))
    .map(({ file }) => `fetch ${file}`);
}

function sourceFiles(dir) {
  return readdirSync(path.join(rootDir, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(path.join(rootDir, rel)).isDirectory()) return name === 'generated' ? [] : sourceFiles(rel);
    return /\.ts$/.test(name) && !/\.d\.ts$/.test(name) ? [rel] : [];
  });
}

export function discover() {
  return [
    ...indexEntries(read('src/index.ts')),
    ...publicRouterEntries(read('src/generated/routers.ts')),
    ...fetcherBindings(read('src/types.ts')),
    ...globalFetchFiles(sourceFiles('src').map((file) => ({ file, source: read(file) }))),
  ];
}

export function checkRegister(register, discovered, { exists, contents }) {
  const errors = [];
  const ids = new Set();
  const listed = new Map();
  const titles = new Map();
  for (const boundary of register.boundaries ?? []) {
    const where = boundary.id ?? '(no id)';
    if (!/^TB-\d{2}$/.test(boundary.id ?? '') || ids.has(boundary.id)) errors.push(`${where}: id must be a unique TB-nn`);
    ids.add(boundary.id);
    if (!['inbound', 'outbound', 'data-flow'].includes(boundary.direction)) errors.push(`${where}: direction must be inbound, outbound or data-flow`);
    for (const field of ['name', 'counterpart', 'trust']) {
      if (typeof boundary[field] !== 'string' || !boundary[field].trim()) errors.push(`${where}: ${field} is required`);
    }
    for (const entry of boundary.entries ?? []) {
      if (listed.has(entry)) errors.push(`${where}: ${entry} is already listed by ${listed.get(entry)}`);
      listed.set(entry, where);
    }
    if (!boundary.guards?.length) errors.push(`${where}: no guards`);
    for (const { file, contains } of boundary.guards ?? []) {
      if (!exists(file)) errors.push(`${where}: guard file ${file} does not exist`);
      else if (!contents(file).includes(contains)) errors.push(`${where}: ${file} no longer contains ${JSON.stringify(contains)}`);
    }
    if (!boundary.tests?.length) errors.push(`${where}: no negative tests`);
    for (const { file, title } of boundary.tests ?? []) {
      if (!titles.has(file)) titles.set(file, file?.startsWith('test/') && exists(file) ? testTitles(contents(file)) : null);
      if (!titles.get(file)) errors.push(`${where}: test file ${file} does not exist`);
      else if (!titles.get(file).has(title)) errors.push(`${where}: ${file} has no test titled "${title}"`);
    }
  }
  const found = new Set(discovered);
  for (const entry of found) if (!listed.has(entry)) errors.push(`unregistered entry point: ${entry}`);
  for (const [entry, where] of listed) if (!found.has(entry)) errors.push(`${where}: ${entry} no longer exists`);
  return errors;
}

function main() {
  const quiet = process.argv.includes('--quiet');
  const register = JSON.parse(read('docs/compliance/trust-boundaries.json'));
  const discovered = discover();
  const errors = checkRegister(register, discovered, {
    exists: (file) => typeof file === 'string' && !file.split('/').includes('..') && existsSync(path.join(rootDir, file)),
    contents: read,
  });
  for (const error of errors) console.error(`ERROR trust boundaries: ${error}`);
  if (!quiet || errors.length) {
    console.log(`Trust boundaries: ${register.boundaries.length}, covering ${discovered.length} entry points${errors.length ? `, ${errors.length} problem(s)` : ''}.`);
  }
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
