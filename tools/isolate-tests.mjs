// ============================================================
// Test-runtime isolation (G2/G5; A.8.31, A.8.34).
//
// The Worker suite deletes and rewrites rows, so it must never reach a real
// deployment. vitest.config.mts calls this before starting workerd:
//
// - Only wrangler.example.toml or a config under test/ may back the suite. A
//   deployment config (wrangler.toml, wrangler.production.toml, ...) is refused
//   even when CMS_TEST_WRANGLER_CONFIG names it.
// - No binding may be remote. A `remote = true` D1, R2, KV or service binding
//   would send the suite's writes to the real resource.
// - Outbound network is denied. Tests stub fetch for the providers they cover;
//   anything that reaches the runtime's outbound service is refused, so a
//   missing stub fails the test instead of calling a real host. The security
//   assessment probes run in the same runtime and inherit both limits.
// ============================================================

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('..', import.meta.url));

/** Every reason a wrangler config may not back the test runtime. */
export function testConfigRefusals(configPath, config) {
  const refusals = [];
  const relative = path.relative(rootDir, path.resolve(rootDir, configPath)).split(path.sep).join('/');
  if (relative !== 'wrangler.example.toml' && !(relative.startsWith('test/') && !relative.includes('..'))) {
    refusals.push(`${relative} is not an isolated test config; use wrangler.example.toml or a file under test/`);
  }
  for (const binding of remoteBindings(config)) {
    refusals.push(`${binding} is a remote binding, so tests would write to the real resource`);
  }
  return refusals;
}

/** Paths of bindings that wrangler or miniflare would connect remotely. */
export function remoteBindings(config, at = '') {
  if (!config || typeof config !== 'object') return [];
  const found = [];
  if (config.remote === true || config.experimental_remote === true) {
    found.push(at + (config.binding ? ` (${config.binding})` : ''));
  }
  for (const [key, value] of Object.entries(config)) {
    if (value && typeof value === 'object') found.push(...remoteBindings(value, at ? `${at}.${key}` : key));
  }
  return found;
}

/** Throws unless configPath is safe to load into the test runtime. */
export async function assertIsolatedTestConfig(configPath) {
  const { unstable_readConfig } = await import('wrangler');
  const config = unstable_readConfig({ config: path.resolve(rootDir, configPath) });
  const refusals = testConfigRefusals(configPath, config);
  if (refusals.length) throw new Error(`Refusing to run tests (A.8.31):\n  - ${refusals.join('\n  - ')}`);
  return configPath;
}

/** Miniflare outbound service: no request leaves the test runtime. */
export function denyOutbound(request) {
  const message = `Outbound request to ${new URL(request.url).host} blocked by test isolation (A.8.31); stub fetch in the test`;
  return new Response(message, { status: 502, headers: { 'x-test-isolation': 'blocked' } });
}
