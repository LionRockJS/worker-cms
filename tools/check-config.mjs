// ============================================================
// Deployment configuration baseline, separation and drift (G2; A.8.9, A.8.22).
//
// Baseline: each named Wrangler config must keep the settings the CMS relies
// on for its security controls (CB rules below). `npm run deploy` runs this
// before anything else.
//
// Separation: given configs for different environments (say staging and
// production), no Worker, D1 database, R2 bucket, queue or canonical origin
// may be shared, and each should pin its own account.
//
// Drift (--deployed): reads the deployed Worker's settings and workers.dev
// state from the Cloudflare API (read-only) and compares them with the config:
// compatibility settings, variables, storage bindings and the secrets the
// config needs. Only names are reported, never values. Each read is recorded
// in .audit/privileged-utilities.jsonl (A.8.18).
//
// Usage: npm run check:config -- -c <config> [-c <other environment> ...] [--deployed]
// Exit 1 on any error; warnings are listed for review.
// ============================================================

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeTarget, targetFrom, withUtilityRecord } from './privileged-utility.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const SECRET_NAME = /SECRET|KEYRING|KEK|TOKEN|PASSWORD|PRIVATE|INITIAL_USER_ROLES/;
const PLACEHOLDER_ID = /^0{8}-0{4}-0{4}-0{4}-0{11}\d$/;
const PROVIDER_SECRETS = { github: 'GITHUB_CLIENT_SECRET', google: 'GOOGLE_CLIENT_SECRET', microsoft: 'MICROSOFT_CLIENT_SECRET', apple: 'APPLE_CLIENT_SECRET', eventuai: 'EVENTUAI_CLIENT_SECRET' };

const httpsOrigin = (value) => {
  const url = URL.parse(value ?? '');
  return url?.protocol === 'https:' && url.origin === value ? url : null;
};

/** CB rules: { errors, warnings } for one resolved Wrangler config. */
export function baselineFindings(config) {
  const errors = [];
  const warnings = [];
  const vars = config.vars ?? {};
  const flags = config.compatibility_flags ?? [];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(config.name ?? '')) errors.push('CB-01 the Worker name must be explicit');
  if (config.env && Object.keys(config.env).length) errors.push('CB-02 use one config per environment, not [env] sections');
  for (const flag of ['nodejs_compat', 'global_fetch_strictly_public']) {
    if (!flags.includes(flag)) errors.push(`CB-03 compatibility_flags must include ${flag}`);
  }
  if (config.assets?.binding !== 'VIEWS' || config.assets?.run_worker_first !== true) {
    errors.push('CB-04 assets must bind VIEWS with run_worker_first = true, so the Worker checks every request');
  }
  if (config.version_metadata?.binding !== 'CF_VERSION_METADATA') errors.push('CB-05 version_metadata must bind CF_VERSION_METADATA');
  const canonical = httpsOrigin(vars.CANONICAL_ORIGIN);
  if (!canonical) errors.push('CB-06 CANONICAL_ORIGIN must be an https origin with no path; without it other hostnames are served');
  const callback = URL.parse(vars.OAUTH_REDIRECT_URI ?? '');
  if (!callback || callback.protocol !== 'https:' || (canonical && callback.origin !== canonical.origin) || callback.pathname !== '/auth/callback') {
    errors.push('CB-07 OAUTH_REDIRECT_URI must be https://<canonical origin>/auth/callback');
  }
  for (const name of Object.keys(vars).filter((name) => SECRET_NAME.test(name))) {
    errors.push(`CB-08 ${name} is a plain-text variable; upload it with wrangler secret put instead`);
  }
  if (config.keep_vars) errors.push('CB-09 keep_vars must be off, so deployed variables are exactly the config');
  if (vars.REGULATED_MODE !== undefined && !['true', 'false'].includes(vars.REGULATED_MODE)) errors.push('CB-10 REGULATED_MODE must be "true" or "false"');
  const databases = config.d1_databases ?? [];
  const db = databases.find(({ binding }) => binding === 'DB');
  if (!db?.database_id || PLACEHOLDER_ID.test(db.database_id)) errors.push('CB-11 DB must name a real D1 database_id');
  for (const { binding, database_id: id } of databases) {
    if (binding !== 'DB' && (!id || PLACEHOLDER_ID.test(id))) errors.push(`CB-11 ${binding} must name a real D1 database_id`);
  }
  const limiters = new Set((config.unsafe?.bindings ?? []).filter(({ type }) => type === 'ratelimit').map(({ name }) => name));
  for (const name of ['AUTH_RATE_LIMITER', 'UPLOAD_RATE_LIMITER']) {
    if (!limiters.has(name)) errors.push(`CB-12 the ${name} rate-limit binding is missing`);
  }
  if (!config.account_id) warnings.push('CB-13 no account_id: the target account comes from whoever is logged in');
  if (config.workers_dev !== false) warnings.push('CB-14 workers.dev is not disabled; CANONICAL_ORIGIN redirects it, but workers_dev = false removes it');
  if (config.preview_urls !== false) warnings.push('CB-15 preview URLs are not disabled (preview_urls = false)');
  return { errors, warnings };
}

/** Resources two environments must not share: [{ file, config }] → errors. */
export function separationFindings(entries) {
  const errors = [];
  const owners = new Map();
  const claim = (kind, value, file) => {
    if (!value) return;
    const key = `${kind}\u0000${value}`;
    const owner = owners.get(key);
    if (owner && owner !== file) errors.push(`${kind} ${value} is shared by ${owner} and ${file}`);
    else owners.set(key, file);
  };
  for (const { file, config } of entries) {
    claim('Worker', `${config.account_id ?? '(login account)'}/${config.name}`, file);
    for (const { database_id: id } of config.d1_databases ?? []) claim('D1 database', id, file);
    for (const { bucket_name: name } of config.r2_buckets ?? []) claim('R2 bucket', `${config.account_id ?? '(login account)'}/${name}`, file);
    for (const { queue } of config.queues?.producers ?? []) claim('Queue', `${config.account_id ?? '(login account)'}/${queue}`, file);
    claim('Canonical origin', config.vars?.CANONICAL_ORIGIN, file);
  }
  if (entries.length > 1) {
    const accounts = entries.map(({ config }) => config.account_id);
    if (accounts.some((id) => !id)) errors.push('Every environment must pin account_id before separation can be shown');
  }
  return errors;
}

/** Differences between a config and the deployed Worker settings. Names only. */
export function driftFindings(config, deployed, subdomain) {
  const errors = [];
  const bindings = deployed.bindings ?? [];
  const byName = new Map(bindings.map((binding) => [binding.name, binding]));
  if (deployed.compatibility_date !== config.compatibility_date) errors.push('compatibility_date differs from the config');
  const flags = (list) => [...(list ?? [])].sort().join(',');
  if (flags(deployed.compatibility_flags) !== flags(config.compatibility_flags)) errors.push('compatibility_flags differ from the config');

  const vars = config.vars ?? {};
  for (const [name, text] of Object.entries(vars)) {
    const binding = byName.get(name);
    if (!binding) errors.push(`variable ${name} is not deployed`);
    else if (binding.type !== 'plain_text' || binding.text !== text) errors.push(`variable ${name} differs from the config`);
  }
  for (const { name, type } of bindings) {
    if (type === 'plain_text' && !Object.hasOwn(vars, name)) errors.push(`variable ${name} is deployed but not in the config`);
  }
  const expect = (name, type, field, value) => {
    const binding = byName.get(name);
    if (!binding || binding.type !== type) errors.push(`${type} binding ${name} is not deployed`);
    else if (binding[field] !== value) errors.push(`${type} binding ${name} points at a different resource`);
  };
  for (const { binding, database_id: id } of config.d1_databases ?? []) expect(binding, 'd1', 'id', id);
  for (const { binding, bucket_name: name } of config.r2_buckets ?? []) expect(binding, 'r2_bucket', 'bucket_name', name);
  for (const { binding, queue } of config.queues?.producers ?? []) expect(binding, 'queue', 'queue_name', queue);
  const declared = new Set([
    ...Object.keys(vars), ...(config.d1_databases ?? []).map(({ binding }) => binding),
    ...(config.r2_buckets ?? []).map(({ binding }) => binding), ...(config.queues?.producers ?? []).map(({ binding }) => binding),
  ]);
  for (const { name, type } of bindings) {
    if (['d1', 'r2_bucket', 'queue', 'kv_namespace', 'service'].includes(type) && !declared.has(name)
      && !(config.kv_namespaces ?? []).some(({ binding }) => binding === name)
      && !(config.services ?? []).some(({ binding }) => binding === name)) {
      errors.push(`${type} binding ${name} is deployed but not in the config`);
    }
  }

  const secrets = new Set(bindings.filter(({ type }) => type === 'secret_text').map(({ name }) => name));
  const providers = (vars.ENABLED_PROVIDERS ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  for (const name of ['JWT_SECRET', ...providers.map((provider) => PROVIDER_SECRETS[provider]).filter(Boolean)]) {
    if (!secrets.has(name)) errors.push(`secret ${name} is not set`);
  }
  if (subdomain && Boolean(subdomain.enabled) !== (config.workers_dev !== false)) {
    errors.push(`workers.dev is ${subdomain.enabled ? 'enabled' : 'disabled'} but the config says ${config.workers_dev !== false ? 'enabled' : 'disabled'}`);
  }
  return errors;
}

function parseArgs(argv) {
  const args = { configs: [], deployed: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-c' || argv[i] === '--config') args.configs.push(argv[++i]);
    else if (argv[i].startsWith('--config=')) args.configs.push(argv[i].slice('--config='.length));
    else if (argv[i] === '--deployed') args.deployed = true;
    else if (argv[i] === '--quiet') args.quiet = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!args.configs.length || args.configs.some((file) => !file)) {
    throw new Error('No target given (A.8.18). Name each Worker config: npm run check:config -- -c <config> [-c <config>]');
  }
  return args;
}

/** Wrangler's credentials and the config's account, for read-only API calls. */
function cloudflare(file, config) {
  const auth = JSON.parse(execFileSync('npx', ['wrangler', 'auth', 'token', '--json', '-c', file], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const headers = auth.type === 'api_key' ? { 'X-Auth-Key': auth.key, 'X-Auth-Email': auth.email } : { Authorization: `Bearer ${auth.token}` };
  const accountId = config.account_id || process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? '')) throw new Error(`${file}: set account_id (or CLOUDFLARE_ACCOUNT_ID) to read the deployed Worker`);
  const get = async (suffix) => {
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${encodeURIComponent(config.name)}${suffix}`;
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.success !== true) throw new Error(`Cloudflare could not read ${config.name}${suffix} (HTTP ${response.status})`);
    return payload.result;
  };
  return { settings: () => get('/settings'), subdomain: () => get('/subdomain') };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { unstable_readConfig } = await import('wrangler');
  const entries = args.configs.map((file) => ({ file, config: unstable_readConfig({ config: path.resolve(rootDir, file) }) }));
  let failed = false;
  const report = (label, errors, warnings = []) => {
    if (errors.length) failed = true;
    if (args.quiet && !errors.length) return;
    console.log(`\n[${label}] ${errors.length ? `${errors.length} error(s)` : 'ok'}`);
    for (const error of errors) console.log(`  ERROR ${error}`);
    for (const warning of warnings) console.log(`  REVIEW ${warning}`);
  };
  for (const { file, config } of entries) {
    const { errors, warnings } = baselineFindings(config);
    report(`baseline ${file}`, errors, warnings);
  }
  if (entries.length > 1) report('separation', separationFindings(entries));
  if (args.deployed) {
    for (const { file, config } of entries) {
      const target = targetFrom(config, file, readFileSync(path.resolve(rootDir, file)));
      console.log(`\n${describeTarget(target)}`);
      const api = cloudflare(file, config);
      const errors = await withUtilityRecord({ tool: 'check-config', action: 'read deployed settings', target, args: ['-c', '--deployed'] },
        async () => driftFindings(config, await api.settings(), await api.subdomain()));
      report(`drift ${file}`, errors);
    }
  }
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(`\n${error.message}`); process.exitCode = 1; });
}
