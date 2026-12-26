// ============================================================
// Read-only load test against a staging Worker (G6; A.8.6, A.8.34).
//
// Sends bounded GET traffic to public, read-only paths and compares the p95
// latency and error rate with docs/compliance/capacity-budgets.json.
// Safeguards, all enforced before any request:
//   - the target is the CANONICAL_ORIGIN of an explicitly named config (-c);
//   - that host must carry a test-environment label (staging, test, dev, qa,
//     preview, sandbox) or be localhost, and a config named *production* is refused;
//   - only GET, only the paths listed under `latency` in the budgets file;
//   - at most 2000 requests and 20 in flight;
//   - each run is recorded in .audit/privileged-utilities.jsonl.
//
// Usage: node tools/load-test.mjs -c wrangler.staging.toml [--path /auth/login] [--requests 200] [--concurrency 10]
// ============================================================

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeTarget, requireExplicitConfig, resolveTarget, withUtilityRecord } from './privileged-utility.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const MAX_REQUESTS = 2000;
const MAX_CONCURRENCY = 20;
const TEST_LABELS = new Set(['staging', 'stage', 'test', 'dev', 'qa', 'preview', 'sandbox']);

/** Why this origin may not be load-tested, or null. */
export function targetRefusal(origin, configFile) {
  if (/production/i.test(path.basename(configFile))) return `${configFile} is a production config`;
  const url = URL.parse(origin ?? '');
  if (!url || !['https:', 'http:'].includes(url.protocol)) return 'the config has no CANONICAL_ORIGIN to test';
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return null;
  const labels = url.hostname.toLowerCase().split('.').flatMap((label) => label.split('-'));
  return labels.some((label) => TEST_LABELS.has(label)) ? null : `${url.hostname} has no test-environment label (${[...TEST_LABELS].join(', ')})`;
}

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Stats for one path's results and whether they meet the budget. */
export function evaluate(results, budgetMs, errorRateMax) {
  const durations = results.filter(({ ok }) => ok).map(({ ms }) => ms);
  const errorRate = results.length ? results.filter(({ ok }) => !ok).length / results.length : 0;
  // HTTP status or error name per request, so an error rate can be explained afterwards.
  const outcomes = {};
  for (const { outcome } of results) if (outcome) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  const stats = { requests: results.length, outcomes, errorRate, p50: percentile(durations, 50), p95: percentile(durations, 95), p99: percentile(durations, 99) };
  const breaches = [];
  if (errorRate > errorRateMax) breaches.push(`error rate ${(errorRate * 100).toFixed(1)}% over ${(errorRateMax * 100).toFixed(1)}%`);
  if (budgetMs != null && (stats.p95 ?? Infinity) > budgetMs) breaches.push(`p95 ${stats.p95 ?? 'n/a'} ms over ${budgetMs} ms`);
  return { stats, breaches };
}

function option(args, name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

async function run(origin, pathName, requests, concurrency) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < requests) {
      next++;
      const started = performance.now();
      try {
        const response = await fetch(new URL(pathName, origin), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15_000) });
        await response.body?.cancel();
        results.push({ ok: response.status < 500, outcome: String(response.status), ms: Math.round(performance.now() - started) });
      } catch (error) {
        results.push({ ok: false, outcome: error?.name ?? 'Error', ms: Math.round(performance.now() - started) });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const budgets = JSON.parse(readFileSync(path.join(rootDir, 'docs/compliance/capacity-budgets.json'), 'utf8'));
  const config = requireExplicitConfig(args, 'node tools/load-test.mjs -c <staging config>');
  const { unstable_readConfig } = await import('wrangler');
  const origin = unstable_readConfig({ config: path.resolve(rootDir, config) }).vars?.CANONICAL_ORIGIN;
  const refusal = targetRefusal(origin, config);
  if (refusal) throw new Error(`Refusing to load-test (A.8.34): ${refusal}`);
  const paths = args.includes('--path') ? [option(args, '--path')] : Object.keys(budgets.latency);
  const unknown = paths.filter((item) => !Object.hasOwn(budgets.latency, item));
  if (unknown.length) throw new Error(`Only the read-only paths in the budgets file may be tested: ${unknown.join(', ')}`);
  const requests = Number(option(args, '--requests', 200));
  const concurrency = Number(option(args, '--concurrency', 10));
  if (!(requests >= 1 && requests <= MAX_REQUESTS) || !(concurrency >= 1 && concurrency <= MAX_CONCURRENCY)) {
    throw new Error(`--requests must be 1–${MAX_REQUESTS} and --concurrency 1–${MAX_CONCURRENCY}`);
  }
  const target = await resolveTarget(config);
  console.log(`${describeTarget(target)}\nLoad test of ${origin}: ${paths.length} path(s), ${requests} GET requests each, ${concurrency} in flight.`);
  let failed = false;
  await withUtilityRecord({ tool: 'load-test', action: `GET ${paths.join(', ')} x${requests}`, target, args }, async () => {
    for (const pathName of paths) {
      const { stats, breaches } = evaluate(await run(origin, pathName, requests, concurrency), budgets.latency[pathName], budgets.errorRateMax);
      console.log(JSON.stringify({ path: pathName, ...stats }));
      for (const breach of breaches) console.log(`  OVER BUDGET ${pathName}: ${breach}`);
      if (breaches.length) failed = true;
    }
  });
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(`\n${error.message}`); process.exitCode = 1; });
}
