#!/usr/bin/env node

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { resolveTarget, targetFrom, withUtilityRecord } from './privileged-utility.mjs';
import {
  DEFAULT_EXPIRES_IN_DAYS,
  MAX_EXPIRES_IN_DAYS,
  createAppleClientSecret,
  isAppleId,
  isExpiresInDays,
  keyIdFromFileName,
  loadApplePrivateKey,
} from './apple-client-secret.mjs';

const CONFIG_PATH = new URL('../wrangler.toml', import.meta.url);
const UPGRADE_CONFIG_PATH = new URL('../.wrangler-upgrade.toml', import.meta.url);
const EXAMPLE_CONFIG_PATH = new URL('../wrangler.example.toml', import.meta.url);
const FEATURES_PATH = new URL('../cms.features.json', import.meta.url);
const DEV_VARS_PATH = new URL('../.dev.vars', import.meta.url);
const WRANGLER_STATE_PATH = new URL('../.wrangler/', import.meta.url);
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const LOCAL_ORIGIN = 'http://localhost:8787';
const PROVIDERS = {
  github: {
    clientId: 'GITHUB_CLIENT_ID',
    secret: 'GITHUB_CLIENT_SECRET',
    instructions: 'https://github.com/settings/developers',
  },
  google: {
    clientId: 'GOOGLE_CLIENT_ID',
    secret: 'GOOGLE_CLIENT_SECRET',
    instructions: 'https://console.cloud.google.com/apis/credentials',
  },
  microsoft: {
    clientId: 'MICROSOFT_CLIENT_ID',
    secret: 'MICROSOFT_CLIENT_SECRET',
    instructions: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  },
  apple: {
    clientId: 'APPLE_CLIENT_ID',
    secret: 'APPLE_CLIENT_SECRET',
    instructions: 'https://developer.apple.com/account/resources/identifiers/list/serviceId',
  },
  eventuai: {
    clientId: 'EVENTUAI_CLIENT_ID',
    secret: 'EVENTUAI_CLIENT_SECRET',
    instructions: 'Register the CMS with your Eventuai OAuth Worker using POST /admin/setup-clients.',
  },
};

const upgradeMode = process.argv.includes('--upgrade');
const operation = upgradeMode ? 'Upgrade' : 'Setup';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(upgradeMode ? `0xCMS OAuth upgrade

Usage:
  npm run upgrade

Add one OAuth provider to the Worker configured in this clone's wrangler.toml.
The wizard uses the deployed callback URL and updates the Worker's settings.
` : `0xCMS interactive setup

Usage:
  npm run setup             choose Wrangler development or full hosting setup
  npm run setup -- --local  full hosting setup on this machine, including OAuth

For Wrangler development, setup creates wrangler.toml if needed, configures
.dev.vars for localhost:8787, and applies the local D1 migrations. When no
OAuth provider is configured, it offers to add providers, client IDs, and
secrets to .dev.vars.

With an existing wrangler.toml, continue to configure .dev.vars or start over
with a fresh setup. Starting over saves the old config files under .wrangler/.

The wizard asks for one namespace and derives every resource name from it
(<ns>, <ns>-published, <ns>-media, <ns>-admin-jobs, <ns>-audit,
<ns>-plugin-views); each can still be overridden. It creates or reuses D1, R2, and Queue resources, updates
wrangler.toml and the feature switches in cms.features.json, applies migrations,
optionally provisions the plugin view cache, and configures OAuth secrets and
the first admin. It also sets the default timezone for new page schedules.
The first bootstrap deploy bypasses the release gate. Later
releases go through "npm run deploy".

A local setup runs the CMS on this machine instead of Cloudflare Workers:
nothing is created in Cloudflare, migrations go to the local D1 state shared by
"npm run dev", server.mjs, and server-workerd.mjs. Local secrets go to .dev.vars.
An http://localhost:<port> origin is always local. A public https origin
(e.g. https://cms.example.com) can be local too, with either server behind a
tunnel or reverse proxy that forwards that domain to this machine.`);
  process.exit(0);
}

if (upgradeMode && process.argv.length !== 3) {
  console.error('Usage: npm run upgrade');
  process.exit(1);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(`${operation} is interactive and must be run in a terminal.`);
  process.exit(1);
}

let hiddenInput = false;
const promptOutput = new Writable({
  write(chunk, encoding, done) {
    if (hiddenInput) done();
    else process.stdout.write(chunk, encoding, done);
  },
});
const rl = createInterface({
  input: process.stdin,
  output: promptOutput,
  terminal: true,
  historySize: 0,
});

function command(args, { capture = false, input } = {}) {
  const interactive = !capture && input === undefined;
  if (interactive) rl.pause();
  const result = spawnSync(NPX, ['wrangler', ...args], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    input,
    stdio: input !== undefined
      ? ['pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit']
      : capture ? 'pipe' : 'inherit',
  });
  if (interactive) rl.resume();

  if (result.error) throw result.error;
  return result;
}

function run(args, options) {
  const result = command(args, options);
  if (result.status !== 0) {
    const detail = options?.capture ? `\n${result.stderr || result.stdout}` : '';
    throw new Error(`wrangler ${args.join(' ')} failed.${detail}`);
  }
  return result;
}

function runNpm(args, { stdin = 'inherit' } = {}) {
  rl.pause();
  const result = spawnSync(NPM, args, {
    cwd: new URL('..', import.meta.url),
    stdio: [stdin, 'inherit', 'inherit'],
  });
  rl.resume();
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed.`);
}

async function ask(label, defaultValue, validate = (value) => Boolean(value)) {
  while (true) {
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    const answer = (await rl.question(`${label}${suffix}: `)).trim() || defaultValue || '';
    if (validate(answer)) return answer;
    console.log('Please enter a valid value.');
  }
}

async function confirm(label, defaultValue = true) {
  const hint = defaultValue ? 'Y/n' : 'y/N';
  const answer = (await rl.question(`${label} [${hint}]: `)).trim().toLowerCase();
  if (!answer) return defaultValue;
  return answer === 'y' || answer === 'yes';
}

/** Record a remote setup step against wrangler.toml in .audit/privileged-utilities.jsonl (A.8.18). */
async function recorded(action, step) {
  const target = await resolveTarget(fileURLToPath(CONFIG_PATH));
  return withUtilityRecord({ tool: 'setup', action, target }, step);
}

async function ensureDependencies() {
  if (existsSync(new URL('../node_modules/wrangler/package.json', import.meta.url))) return;
  console.log('Dependencies are not installed.');
  if (!await confirm('Run npm install now?')) throw new Error('Run "npm install" first.');
  runNpm(['install']);
}

async function askSecret(label, optional = false) {
  while (true) {
    process.stdout.write(`${label}: `);
    hiddenInput = true;
    try {
      const value = await rl.question('');
      if (optional || value.trim()) return value;
    } finally {
      hiddenInput = false;
      process.stdout.write('\n');
    }
  }
}

function resourceName(value) {
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value);
}

function isLocalOrigin(value) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
}

function origin(value) {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocalOrigin(value)))
      && Boolean(parsed.hostname)
      && parsed.pathname === '/'
      && !parsed.search
      && !parsed.hash
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}

function parseJsonOutput(output) {
  const start = output.indexOf('[');
  const end = output.lastIndexOf(']');
  if (start === -1 || end === -1) return [];
  return JSON.parse(output.slice(start, end + 1));
}

async function ensureD1(name) {
  const listed = run(['d1', 'list', '--json'], { capture: true });
  const databases = parseJsonOutput(listed.stdout);
  let database = databases.find((item) => item.name === name);
  const reused = Boolean(database);

  if (reused) {
    console.log(`Reusing D1 database ${name}.`);
  } else {
    console.log(`Creating D1 database ${name}...`);
    run(['d1', 'create', name]);
    const refreshed = run(['d1', 'list', '--json'], { capture: true });
    database = parseJsonOutput(refreshed.stdout).find((item) => item.name === name);
  }

  const id = database?.uuid || database?.id || database?.database_id;
  if (!id) throw new Error(`Could not find the database ID for ${name}.`);
  return { id, reused };
}

function outputContainsName(output, name) {
  return output.split('\n').some((line) => line.split(/\s+/).includes(name));
}

function ensureR2(name) {
  const listed = run(['r2', 'bucket', 'list'], { capture: true });
  if (outputContainsName(`${listed.stdout}\n${listed.stderr}`, name)) {
    console.log(`Reusing R2 bucket ${name}.`);
    return;
  }
  console.log(`Creating R2 bucket ${name}...`);
  run(['r2', 'bucket', 'create', name]);
}

function ensureQueue(name) {
  const listed = run(['queues', 'list'], { capture: true });
  if (outputContainsName(`${listed.stdout}\n${listed.stderr}`, name)) {
    console.log(`Reusing Queue ${name}.`);
    return;
  }
  console.log(`Creating Queue ${name}...`);
  run(['queues', 'create', name]);
}

function setRootValue(lines, key, value) {
  const index = lines.findIndex((line) => new RegExp(`^${key}\\s*=`).test(line));
  if (index === -1) throw new Error(`Could not find ${key} in wrangler.toml.`);
  lines[index] = `${key} = ${JSON.stringify(value)}`;
}

const DISABLED_BINDING_NOTE = '# Disabled by setup while publishing is off.';

function sectionRanges(lines, section) {
  const ranges = [];
  for (let start = 0; start < lines.length; start += 1) {
    if (lines[start].trim() !== `[[${section}]]`) continue;
    let end = start + 1;
    while (end < lines.length && !lines[end].trim().startsWith('[')) end += 1;
    ranges.push({ start, end });
  }
  return ranges;
}

function bindingRange(lines, section, binding) {
  return sectionRanges(lines, section).find(({ start, end }) =>
    lines.slice(start, end).some((line) =>
      new RegExp(`^\\s*binding\\s*=\\s*["']${binding}["']`).test(line),
    ),
  );
}

function setBindingValues(lines, section, binding, values) {
  const range = bindingRange(lines, section, binding);
  if (!range) throw new Error(`Could not find ${binding} in [[${section}]].`);

  for (const [key, value] of Object.entries(values)) {
    const index = lines.slice(range.start, range.end)
      .findIndex((line) => new RegExp(`^\\s*${key}\\s*=`).test(line));
    if (index === -1) throw new Error(`Could not find ${key} for ${binding}.`);
    lines[range.start + index] = `${key} = ${JSON.stringify(value)}`;
  }
}

/**
 * Activates a binding that ships commented out, by stripping the leading `# `
 * from its `[[section]]` header, its `binding` line and the key=value lines
 * under it. The prose comment above the block is left alone.
 *
 * AUDIT_BUCKET ships commented out because an active binding to a bucket that
 * does not exist fails the deploy, and the audit sweep is inert without one.
 * Turning it on is therefore part of provisioning, not of the checked-in
 * config. Returns false when there is nothing commented out to activate.
 */
function uncommentBinding(lines, section, binding, disabledBySetup = false) {
  const matcher = new RegExp(`^#\\s*binding\\s*=\\s*["']${binding}["']\\s*(?:#.*)?$`);
  const bindingIndex = lines.findIndex((line, index) =>
    matcher.test(line) && (!disabledBySetup || lines[index - 2] === DISABLED_BINDING_NOTE));
  if (bindingIndex === -1) return false;

  const headerIndex = bindingIndex - 1;
  if (lines[headerIndex]?.trim() !== `# [[${section}]]`) {
    throw new Error(`Expected "# [[${section}]]" directly above the commented ${binding} binding.`);
  }
  const uncomment = (index) => { lines[index] = lines[index].replace(/^#\s?/, ''); };
  uncomment(headerIndex);
  uncomment(bindingIndex);
  for (let index = bindingIndex + 1; index < lines.length; index += 1) {
    if (!/^#(?!\s*\[)/.test(lines[index])) break;
    if (/^#\s*[a-z_]+\s*=/.test(lines[index])) uncomment(index);
  }
  if (lines[headerIndex - 1] === DISABLED_BINDING_NOTE) lines.splice(headerIndex - 1, 1);
  return true;
}

/** Support fresh templates, existing bindings, and configs predating an optional binding. */
function ensureR2Binding(lines, binding, bucketName) {
  const active = sectionRanges(lines, 'r2_buckets').some(({start, end}) =>
    lines.slice(start, end).some((line) =>
      new RegExp(`^\\s*binding\\s*=\\s*["']${binding}["']\\s*$`).test(line)));
  if (!active && !uncommentBinding(lines, 'r2_buckets', binding)) {
    lines.push('', '[[r2_buckets]]', `binding = ${JSON.stringify(binding)}`, `bucket_name = ${JSON.stringify(bucketName)}`);
  }
  setBindingValues(lines, 'r2_buckets', binding, { bucket_name: bucketName });
}

function disableBinding(lines, section, binding, remember = false) {
  const range = bindingRange(lines, section, binding);
  if (!range) return;
  lines[range.start] = `# ${lines[range.start].trimStart()}`;
  for (let index = range.start + 1; index < range.end; index += 1) {
    if (/^\s*[a-z_]+\s*=/.test(lines[index])) lines[index] = `# ${lines[index]}`;
  }
  if (remember) lines.splice(range.start, 0, DISABLED_BINDING_NOTE);
}

function setFirstSectionValue(lines, section, key, value) {
  const [range] = sectionRanges(lines, section);
  if (!range) throw new Error(`Could not find [[${section}]].`);
  const index = lines.slice(range.start, range.end)
    .findIndex((line) => new RegExp(`^\\s*${key}\\s*=`).test(line));
  if (index === -1) throw new Error(`Could not find ${key} in [[${section}]].`);
  lines[range.start + index] = `${key} = ${JSON.stringify(value)}`;
}

function varsRange(lines) {
  const start = lines.findIndex((line) => line.trim() === '[vars]');
  if (start === -1) throw new Error('Could not find [vars] in wrangler.toml.');
  let end = start + 1;
  while (end < lines.length && !lines[end].trim().startsWith('[')) end += 1;
  return { start, end };
}

function setVar(lines, key, value) {
  const { start, end } = varsRange(lines);
  const matcher = new RegExp(`^\\s*#?\\s*${key}\\s*=`);
  const entries = lines.slice(start + 1, end);
  const active = entries.findIndex((line) => matcher.test(line) && !line.trimStart().startsWith('#'));
  const index = active === -1 ? entries.findIndex((line) => matcher.test(line)) : active;
  const replacement = `${key} = ${JSON.stringify(value)}`;
  if (index === -1) lines.splice(end, 0, replacement);
  else lines[start + 1 + index] = replacement;
}

function isDefaultTimezone(value) {
  if (/^[+-]/.test(value)) return /^[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?$/.test(value);
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function configuredDefaultTimezone(config) {
  const lines = config.split('\n');
  const { start, end } = varsRange(lines);
  for (const line of lines.slice(start + 1, end)) {
    const match = /^\s*DEFAULT_TIMEZONE\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    const value = (match?.[1] ?? match?.[2])?.trim();
    if (value && isDefaultTimezone(value)) return value;
  }
  return '+0800';
}

async function updateConfig(settings) {
  // wrangler.toml is gitignored: it is this clone's own deployment config. A
  // fresh clone has none yet, so it starts from the checked-in example.
  const existing = await readFile(CONFIG_PATH, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const original = existing ?? await readFile(EXAMPLE_CONFIG_PATH, 'utf8');
  const lines = original.split('\n');

  setRootValue(lines, 'name', settings.workerName);
  // A local setup has no Cloudflare database IDs; it keeps whatever IDs the
  // config already holds, since wrangler keys local D1 state by them.
  setBindingValues(lines, 'd1_databases', 'DB', {
    database_name: settings.databaseName,
    ...(settings.databaseId ? { database_id: settings.databaseId } : {}),
  });
  if (settings.publishedDatabaseName) {
    if (!bindingRange(lines, 'd1_databases', 'PUBLISHED_DB')
      && !uncommentBinding(lines, 'd1_databases', 'PUBLISHED_DB')) {
      lines.push('', '[[d1_databases]]', 'binding = "PUBLISHED_DB"', 'database_name = ""',
        'database_id = "00000000-0000-0000-0000-000000000000"', 'migrations_dir = "migrations/published"');
    }
    setBindingValues(lines, 'd1_databases', 'PUBLISHED_DB', {
      database_name: settings.publishedDatabaseName,
      ...(settings.publishedDatabaseId ? { database_id: settings.publishedDatabaseId } : {}),
    });
    if (!bindingRange(lines, 'r2_buckets', 'PUBLISH_BUCKET')) {
      uncommentBinding(lines, 'r2_buckets', 'PUBLISH_BUCKET', true);
    }
  } else {
    disableBinding(lines, 'd1_databases', 'PUBLISHED_DB');
    disableBinding(lines, 'r2_buckets', 'PUBLISH_BUCKET', true);
  }
  setBindingValues(lines, 'r2_buckets', 'MEDIA_BUCKET', {
    bucket_name: settings.bucketName,
  });
  if (settings.pluginViewsBucketName) {
    ensureR2Binding(lines, 'PLUGIN_VIEWS_BUCKET', settings.pluginViewsBucketName);
  }
  if (settings.auditBucketName) {
    uncommentBinding(lines, 'r2_buckets', 'AUDIT_BUCKET');
    setBindingValues(lines, 'r2_buckets', 'AUDIT_BUCKET', {
      bucket_name: settings.auditBucketName,
    });
  }
  setBindingValues(lines, 'queues.producers', 'ADMIN_JOBS_QUEUE', {
    queue: settings.queueName,
  });
  setFirstSectionValue(lines, 'queues.consumers', 'queue', settings.queueName);
  setVar(lines, 'ENABLED_PROVIDERS', settings.providers.join(','));
  setVar(lines, 'OAUTH_REDIRECT_URI', `${settings.canonicalOrigin}/auth/callback`);
  setVar(lines, 'CANONICAL_ORIGIN', settings.canonicalOrigin);
  if (settings.defaultTimezone) setVar(lines, 'DEFAULT_TIMEZONE', settings.defaultTimezone);

  for (const provider of settings.providers) {
    setVar(lines, PROVIDERS[provider].clientId, settings.clientIds[provider]);
  }
  if (settings.microsoftTenant) {
    setVar(lines, 'MICROSOFT_TENANT', settings.microsoftTenant);
  }

  await writeFile(CONFIG_PATH, lines.join('\n'));
  console.log(existing === null ? 'Created wrangler.toml from wrangler.example.toml.' : 'Updated wrangler.toml.');
}

function setDevVar(lines, key, value) {
  const assignment = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*(?:=|:\\s)`);
  let index = lines.findLastIndex((line) => assignment.test(line));
  if (index === -1) index = lines.findIndex((line) => new RegExp(`^#\\s*${key}=`).test(line));
  const replacement = `${key}=${value}`;
  if (index !== -1) lines[index] = replacement;
  else if (lines.at(-1) === '') lines.splice(lines.length - 1, 0, replacement);
  else lines.push(replacement);
}

async function firstAdminGrant(providers, prompt) {
  if (!await confirm(prompt, false)) return null;

  const provider = (providers.length === 1 ? providers[0] : await ask(
    `First admin's OAuth provider (${providers.join(', ')})`,
    providers[0],
    (value) => providers.includes(value.toLowerCase()),
  )).toLowerCase();
  if (provider === 'github') {
    const providerUserId = await ask('First admin\'s GitHub numeric user ID', undefined, (value) => /^[1-9]\d*$/.test(value));
    return JSON.stringify([{ provider, providerUserId, roles: ['admin'] }]);
  }
  // Only Google and Apple send the email_verified claim an email grant needs;
  // the CMS treats every other provider's email as unverified.
  if (provider === 'google' || provider === 'apple') {
    // Same pattern as initialUserRoles(): one bad entry rejects the whole config.
    const value = await ask(`First admin's ${provider} email or account subject (sub)`, undefined,
      (answer) => Boolean(answer) && (!answer.includes('@') || /^[^\s@*]+@[^\s@*]+$/.test(answer)));
    return JSON.stringify([value.includes('@')
      ? { provider, email: value, roles: ['admin'] }
      : { provider, providerUserId: value, roles: ['admin'] }]);
  }
  const providerUserId = await ask(
    `First admin's ${provider} account subject (sub, not an email)`,
    undefined,
    (value) => Boolean(value) && !value.includes('@'),
  );
  return JSON.stringify([{ provider, providerUserId, roles: ['admin'] }]);
}

/**
 * Local setup: secrets go to .dev.vars, which wrangler dev reads and git
 * ignores. CANONICAL_ORIGIN and OAUTH_REDIRECT_URI are written too, because
 * .dev.vars overrides [vars] and a stale value there would win over the
 * origin just entered. Existing secrets are kept unless replaced.
 */
async function writeLocalSecrets({ canonicalOrigin, providers = [], clientIds = {}, vars: oauthVars = {} }) {
  const existing = await readFile(DEV_VARS_PATH, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const vars = parseEnv(existing ?? '');
  const lines = (existing ?? '# Local development only. Gitignored; never reuse these values in a deployed Worker.\n').split('\n');

  setDevVar(lines, 'CANONICAL_ORIGIN', canonicalOrigin);
  setDevVar(lines, 'OAUTH_REDIRECT_URI', `${canonicalOrigin}/auth/callback`);
  for (const [key, value] of Object.entries(oauthVars)) setDevVar(lines, key, value);
  if (vars.JWT_SECRET?.length >= 32 && vars.JWT_SECRET !== 'replace-with-a-random-32-byte-hex-string') {
    console.log('Keeping the existing JWT_SECRET in .dev.vars.');
  } else {
    setDevVar(lines, 'JWT_SECRET', randomBytes(32).toString('hex'));
    console.log('Generated JWT_SECRET.');
  }

  for (const provider of providers) {
    const key = PROVIDERS[provider].secret;
    if (vars[key] && !await confirm(`Replace the existing ${key} in .dev.vars?`, false)) continue;
    const secret = provider === 'apple'
      ? await appleClientSecret(clientIds.apple)
      : (await askSecret(`${provider} client secret (input hidden, blank to add later)`, true)).trim();
    if (secret) setDevVar(lines, key, secret);
    else console.log(`Add ${key} to .dev.vars before signing in with ${provider}.`);
  }

  if (lines.some((line) => /^\s*(?:export\s+)?INITIAL_USER_ROLES\s*(?:=|:\s)/.test(line))) {
    console.log('Keeping the existing INITIAL_USER_ROLES in .dev.vars.');
  } else if (providers.length) {
    const grant = await firstAdminGrant(providers, 'Configure a first admin in .dev.vars?');
    if (grant) {
      // Keep the dotenv quoting and any variable expansion out of the JSON value.
      const json = grant.replaceAll("'", '\\u0027').replaceAll('$', '\\u0024');
      setDevVar(lines, 'INITIAL_USER_ROLES', `'${json}'`);
    }
  }

  await writeFile(DEV_VARS_PATH, lines.join('\n'), { mode: 0o600 });
  console.log(existing === null ? 'Created .dev.vars.' : 'Updated .dev.vars.');
}

async function featureEnabled(id) {
  const { features } = JSON.parse(await readFile(FEATURES_PATH, 'utf8'));
  return features[id] === true;
}

/**
 * Flips one switch in cms.features.json in place, so the rest of the file
 * (its escaped "//" note included) is left byte-for-byte alone. Returns
 * whether anything changed.
 */
async function setFeature(id, enabled) {
  const original = await readFile(FEATURES_PATH, 'utf8');
  const pattern = new RegExp(`("${id}"\\s*:\\s*)(true|false)`);
  if (!pattern.test(original)) throw new Error(`Could not find "${id}" in cms.features.json.`);
  const updated = original.replace(pattern, `$1${enabled}`);
  if (updated === original) return false;
  await writeFile(FEATURES_PATH, updated);
  console.log(`${enabled ? 'Enabled' : 'Disabled'} the ${id} feature in cms.features.json.`);
  return true;
}

/**
 * Apple has no static client secret: the secret is an ES256 JWT signed with the
 * .p8 key downloaded from the developer portal. Collect the pieces and mint it
 * here so nobody has to run a second tool mid-setup.
 */
async function appleClientSecret(clientId) {
  console.log(`
Apple does not issue a client secret string. It expects a signed JWT built from
the .p8 key you download once from
  https://developer.apple.com/account/resources/authkeys/list`);

  let privateKey;
  let keyFile;
  while (!privateKey) {
    keyFile = await ask('Path to the Apple .p8 private key');
    try {
      privateKey = await loadApplePrivateKey(keyFile);
    } catch (error) {
      console.log(error.message);
    }
  }

  const keyId = await ask('Apple key ID', keyIdFromFileName(keyFile), isAppleId);
  const teamId = await ask('Apple team ID', undefined, isAppleId);
  const expiresInDays = await ask(
    `Client secret lifetime in days (max ${MAX_EXPIRES_IN_DAYS})`,
    String(DEFAULT_EXPIRES_IN_DAYS),
    isExpiresInDays,
  );

  const { token, expiresAt } = createAppleClientSecret({
    privateKey,
    teamId,
    keyId,
    clientId,
    expiresInDays: Number(expiresInDays),
  });
  console.log(`Signed an Apple client secret that expires ${expiresAt.toISOString()}.`);
  console.log('Re-run "npm run apple:client-secret" before then to mint a replacement.');
  return token;
}

function oauthUpgradeConfig(original, vars) {
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(newline);
  for (const [name, value] of Object.entries(vars)) setVar(lines, name, value);
  return lines.join(newline);
}

function oauthProviders(value) {
  return typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter(Boolean) : [];
}

function workerVariable(bindings, name) {
  return bindings.find((binding) => binding.name === name && binding.type === 'plain_text')?.text;
}

function oauthUpgradeVars(bindings, provider, clientId, microsoftTenant) {
  const enabledBinding = bindings.find(({ name }) => name === 'ENABLED_PROVIDERS');
  if (enabledBinding && enabledBinding.type !== 'plain_text') {
    throw new Error('The deployed ENABLED_PROVIDERS binding must be a text variable.');
  }
  const providers = oauthProviders(workerVariable(bindings, 'ENABLED_PROVIDERS'));
  if (!providers.some((name) => name.toLowerCase() === provider)) providers.push(provider);
  return {
    ENABLED_PROVIDERS: providers.join(','),
    [PROVIDERS[provider].clientId]: clientId,
    ...(provider === 'microsoft' ? { MICROSOFT_TENANT: microsoftTenant } : {}),
  };
}

function oauthSettingsForm(bindings, vars, secretName, secret) {
  const changes = [
    ...Object.entries(vars).map(([name, text]) => ({ name, type: 'plain_text', text })),
    { name: secretName, type: 'secret_text', text: secret },
  ];
  const changedNames = new Set(changes.map(({ name }) => name));
  // The settings API replaces the binding list. Name and type alone inherit an
  // existing binding, including secrets whose values are omitted on reads.
  const retained = bindings.filter(({ name }) => !changedNames.has(name))
    .map(({ name, type }) => ({ name, type }));
  const form = new FormData();
  form.set('settings', JSON.stringify({ bindings: [...retained, ...changes] }));
  return form;
}

async function workerSettings(accountId, workerName, headers, body) {
  const method = body ? 'PATCH' : 'GET';
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/settings`;
  const response = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.success !== true) {
    // The API can report fields from the submitted bindings. Log only codes.
    const codes = payload?.errors?.map(({ code }) => code).filter(Number.isInteger).join(', ');
    throw new Error(`Cloudflare could not ${body ? 'update' : 'read'} the settings for ${workerName} (HTTP ${response.status}${codes ? `, codes ${codes}` : ''}).`);
  }
  if (!body && !Array.isArray(payload.result?.bindings)) throw new Error('Cloudflare did not return the Worker bindings.');
  return payload.result;
}

function cloudflareCredentials(config) {
  const authResult = command(['auth', 'token', '--json', '--config', 'wrangler.toml'], { capture: true });
  if (authResult.status !== 0) throw new Error('Run npx wrangler login or set CLOUDFLARE_API_TOKEN.');
  let auth;
  try {
    auth = JSON.parse(authResult.stdout);
  } catch {
    throw new Error('Could not read credentials from Wrangler.');
  }
  const headers = auth.type === 'api_key'
    ? { 'X-Auth-Key': auth.key, 'X-Auth-Email': auth.email }
    : { Authorization: `Bearer ${auth.token}` };
  let accountId = config.account_id || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID;
  if (!accountId) {
    const { accounts } = JSON.parse(run(['whoami', '--json', '--config', 'wrangler.toml'], { capture: true }).stdout);
    if (accounts?.length === 1) accountId = accounts[0].id;
  }
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? '')) {
    throw new Error('Set account_id in wrangler.toml or set CLOUDFLARE_ACCOUNT_ID to select the Worker account.');
  }
  return { accountId, headers };
}

async function upgrade() {
  const original = await readFile(CONFIG_PATH, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') throw new Error('Expected an existing deployment config at wrangler.toml.');
    throw error;
  });
  const { unstable_readConfig } = await import('wrangler');
  const config = unstable_readConfig({ config: fileURLToPath(CONFIG_PATH) });
  const { name, vars } = config;
  if (!name) throw new Error('Set the deployed Worker name in wrangler.toml.');
  const { accountId, headers } = cloudflareCredentials(config);
  const { bindings } = await workerSettings(accountId, name, headers);
  const callback = workerVariable(bindings, 'OAUTH_REDIRECT_URI');
  if (!callback || URL.parse(callback)?.protocol !== 'https:') {
    throw new Error('Set an HTTPS OAUTH_REDIRECT_URI on the deployed Worker.');
  }
  const enabled = workerVariable(bindings, 'ENABLED_PROVIDERS');
  const providers = oauthProviders(enabled);
  const localProviders = oauthProviders(vars.ENABLED_PROVIDERS);
  const available = Object.keys(PROVIDERS).filter((provider) => [providers, localProviders]
    .some((list) => !list.some((entry) => entry.toLowerCase() === provider)));
  if (!available.length) {
    console.log('All supported OAuth providers are already enabled.');
    return;
  }

  console.log(`\nWorker: ${name} (account ${accountId})\nCurrent OAuth providers: ${providers.join(', ') || '(none)'}\nCallback: ${callback}\n`);
  const provider = await ask(
    `OAuth provider to add (${available.join(', ')})`, undefined,
    (value) => available.includes(value.toLowerCase()),
  ).then((value) => value.toLowerCase());
  console.log(`Register ${callback} with ${provider}.\n${PROVIDERS[provider].instructions}`);
  const clientIdName = PROVIDERS[provider].clientId;
  const clientId = await ask(`${provider} client ID`, workerVariable(bindings, clientIdName) || vars[clientIdName] || undefined);
  const microsoftTenant = provider === 'microsoft'
    ? await ask('Microsoft tenant', workerVariable(bindings, 'MICROSOFT_TENANT') || vars.MICROSOFT_TENANT || 'common')
    : undefined;
  const secret = provider === 'apple'
    ? await appleClientSecret(clientId)
    : await askSecret(`${provider} client secret (input hidden)`);
  if (!await confirm(`Apply ${provider} settings to ${name}?`, false)) return;
  const target = targetFrom(config, fileURLToPath(CONFIG_PATH), original);
  await withUtilityRecord({ tool: 'upgrade', action: `enable OAuth provider ${provider}`, target }, () => applyUpgrade());
  console.log(`\nEnabled ${provider} on ${name} and updated wrangler.toml.`);

  async function applyUpgrade() {
    const changes = oauthUpgradeVars(bindings, provider, clientId, microsoftTenant);
    await writeFile(UPGRADE_CONFIG_PATH, oauthUpgradeConfig(original, changes), { flag: 'wx', mode: 0o600 });
    try {
      if (await readFile(CONFIG_PATH, 'utf8') !== original) {
        throw new Error('wrangler.toml changed during the upgrade. Rerun npm run upgrade.');
      }
      const latest = (await workerSettings(accountId, name, headers)).bindings;
      if (workerVariable(latest, 'OAUTH_REDIRECT_URI') !== callback || workerVariable(latest, 'ENABLED_PROVIDERS') !== enabled) {
        throw new Error('The deployed OAuth settings changed during the upgrade. Rerun npm run upgrade.');
      }
      const body = oauthSettingsForm(latest, changes, PROVIDERS[provider].secret, secret);
      await workerSettings(accountId, name, headers, body);
      if (await readFile(CONFIG_PATH, 'utf8') !== original) {
        throw new Error(`Cloudflare enabled ${provider}, but wrangler.toml changed during the update. Rerun npm run upgrade to sync it.`);
      }
      await rename(UPGRADE_CONFIG_PATH, CONFIG_PATH);
    } finally {
      await rm(UPGRADE_CONFIG_PATH, { force: true });
    }
  }
}

async function askOAuthClients(callback, defaults = {}) {
  let providers;
  while (!providers) {
    const answer = await ask('OAuth providers (comma-separated)', defaults.providers?.join(',') || 'github');
    const selected = [...new Set(answer.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))];
    const invalid = selected.filter((provider) => !Object.hasOwn(PROVIDERS, provider));
    if (selected.length && !invalid.length) providers = selected;
    else console.log(`Choose from: ${Object.keys(PROVIDERS).join(', ')}.`);
  }

  console.log(`\nRegister this callback URL with every OAuth provider:\n  ${callback}\n`);
  const clientIds = {};
  let microsoftTenant;
  for (const provider of providers) {
    console.log(`${provider}: ${PROVIDERS[provider].instructions}`);
    clientIds[provider] = await ask(`${provider} client ID`, defaults.clientIds?.[provider]);
    if (provider === 'microsoft') {
      microsoftTenant = await ask('Microsoft tenant', defaults.microsoftTenant || 'common');
    }
  }
  return { providers, clientIds, microsoftTenant };
}

/**
 * Local counterpart of the provider prompts: the choices go to .dev.vars,
 * which overrides wrangler.toml's [vars] under wrangler dev. Providers found
 * in the existing config are only defaults, so they can be dropped or changed.
 */
async function askLocalOAuthClients(canonicalOrigin, defaults = {}) {
  const question = defaults.providers?.length
    ? 'Set up local OAuth sign-in (providers, client IDs, secrets)?'
    : 'No OAuth provider is configured for local sign-in. Set one up now?';
  if (!await confirm(question, !defaults.providers?.length)) return {};
  const { providers, clientIds, microsoftTenant } = await askOAuthClients(`${canonicalOrigin}/auth/callback`, defaults);
  const vars = { ENABLED_PROVIDERS: providers.join(',') };
  for (const provider of providers) vars[PROVIDERS[provider].clientId] = clientIds[provider];
  if (microsoftTenant) vars.MICROSOFT_TENANT = microsoftTenant;
  return { providers, clientIds, vars };
}

async function setupLocalDevelopment() {
  const template = await readFile(EXAMPLE_CONFIG_PATH, 'utf8');
  try {
    await writeFile(CONFIG_PATH, template, { flag: 'wx' });
    console.log('Created wrangler.toml from wrangler.example.toml.');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('Keeping the existing wrangler.toml.');
  }

  const oauth = await askLocalOAuthClients(LOCAL_ORIGIN);
  await writeLocalSecrets({ canonicalOrigin: LOCAL_ORIGIN, ...oauth });
  runNpm(['run', 'db:migrate'], { stdin: 'ignore' });
  console.log(`\nLocal setup complete. Start with npm run dev and open ${LOCAL_ORIGIN}.`);
  if (!oauth.providers) {
    console.log(`For sign-in, configure an OAuth client with callback ${LOCAL_ORIGIN}/auth/callback.`);
  }
}

async function continueLocalSetup(localHosting) {
  const { unstable_readConfig } = await import('wrangler');
  const { vars } = unstable_readConfig({ config: fileURLToPath(CONFIG_PATH) });
  const localVars = parseEnv(await readFile(DEV_VARS_PATH, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  }));
  const canonicalOrigin = origin(localVars.CANONICAL_ORIGIN)
    ? new URL(localVars.CANONICAL_ORIGIN).origin
    : origin(vars.CANONICAL_ORIGIN) && (localHosting || isLocalOrigin(vars.CANONICAL_ORIGIN))
      ? new URL(vars.CANONICAL_ORIGIN).origin
      : LOCAL_ORIGIN;

  console.log(`Keeping wrangler.toml. Local OAuth callback is ${canonicalOrigin}/auth/callback.`);
  const clientIds = {};
  const sources = new Set();
  for (const name of oauthProviders(localVars.ENABLED_PROVIDERS ?? vars.ENABLED_PROVIDERS)) {
    const provider = name.toLowerCase();
    if (!Object.hasOwn(PROVIDERS, provider)) continue;
    const { clientId } = PROVIDERS[provider];
    const value = localVars[clientId] ?? vars[clientId];
    // wrangler.example.toml ships GITHUB_CLIENT_ID = "your-github-oauth-client-id".
    if (typeof value !== 'string' || !value.trim() || /^your-.*-client-id$/.test(value)) continue;
    clientIds[provider] = value;
    sources.add(Object.hasOwn(localVars, clientId) ? '.dev.vars' : 'wrangler.toml');
  }
  const configured = Object.keys(clientIds);
  if (configured.length) {
    console.log(`Found OAuth client IDs for ${configured.join(', ')} in ${[...sources].join(' and ')}.`);
  }
  const oauth = await askLocalOAuthClients(canonicalOrigin, {
    providers: configured,
    clientIds,
    microsoftTenant: localVars.MICROSOFT_TENANT ?? vars.MICROSOFT_TENANT,
  });
  await writeLocalSecrets({ canonicalOrigin, ...oauth });
  const port = new URL(canonicalOrigin).port;
  const portOption = isLocalOrigin(canonicalOrigin) && port && port !== '8787' ? ` -- --port ${port}` : '';
  console.log(`\nLocal settings are ready. Start with npm run dev${portOption}.`);
}

async function backUpSetup() {
  await mkdir(WRANGLER_STATE_PATH, { recursive: true });
  const directory = await mkdtemp(fileURLToPath(new URL('setup-backup-', WRANGLER_STATE_PATH)));
  console.log(`Saving previous setup files in ${directory}.`);
  await rename(CONFIG_PATH, join(directory, 'wrangler.toml'));
  try {
    await rename(DEV_VARS_PATH, join(directory, '.dev.vars'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      await rename(join(directory, 'wrangler.toml'), CONFIG_PATH);
      throw error;
    }
  }
}

async function main() {
  console.log('\n0xCMS setup\n');

  const localHosting = process.argv.includes('--local');
  const existingConfig = await readFile(CONFIG_PATH, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existingConfig !== null) {
    console.log('Found wrangler.toml. Continue to configure .dev.vars, or start over with a backup.');
    const mode = await ask('Setup mode (continue/start over)', 'continue', (value) =>
      ['continue', 'start over'].includes(value.toLowerCase()));
    if (mode.toLowerCase() === 'continue') {
      await continueLocalSetup(localHosting);
      return;
    }
    await backUpSetup();
  }
  if (!localHosting && await confirm('Set up this clone for local development with Wrangler?')) {
    await setupLocalDevelopment();
    return;
  }

  const canonicalOrigin = (await ask(
    'Public HTTPS origin (custom domain or workers.dev URL; http://localhost:port for local dev)',
    localHosting ? LOCAL_ORIGIN : undefined,
    origin,
  )).replace(/\/$/, '');
  const callback = `${canonicalOrigin}/auth/callback`;
  // "local" means the CMS runs on this machine. A public origin can still be
  // local: server.mjs serves it behind a tunnel or reverse proxy.
  const loopback = isLocalOrigin(canonicalOrigin);
  const local = loopback
    || localHosting
    || await confirm('Run it on this machine behind a tunnel or proxy?', false);

  if (local) {
    console.log('Local setup: nothing is created in Cloudflare and secrets go to .dev.vars.');
  } else {
    const auth = command(['whoami'], { capture: true });
    if (auth.status !== 0) {
      if (!await confirm('Wrangler is not signed in. Open Cloudflare login now?')) {
        throw new Error('Cloudflare login is required.');
      }
      run(['login']);
    } else {
      console.log('Cloudflare authentication confirmed.');
    }
  }

  const config = await readFile(CONFIG_PATH, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return readFile(EXAMPLE_CONFIG_PATH, 'utf8');
    throw error;
  });
  const defaultTimezone = await ask(
    'Default timezone for new page schedules (for example +0800 or Asia/Hong_Kong)',
    configuredDefaultTimezone(config),
    isDefaultTimezone,
  );

  // Every resource name derives from one namespace. The longest suffix is
  // "-plugin-views" (13 chars), and R2/Queue names stop at 63.
  const namespace = await ask(
    'Deployment namespace (prefixes every resource name)',
    'cms',
    (value) => resourceName(value) && value.length <= 50,
  );
  const publishEnabled = await featureEnabled('publish');
  const derived = {
    workerName: namespace,
    databaseName: namespace,
    publishedDatabaseName: `${namespace}-published`,
    bucketName: `${namespace}-media`,
    pluginViewsBucketName: `${namespace}-plugin-views`,
    queueName: `${namespace}-admin-jobs`,
    auditBucketName: `${namespace}-audit`,
  };
  console.log(`
  Worker              ${derived.workerName}
  Private D1          ${derived.databaseName}
  Published D1        ${publishEnabled ? derived.publishedDatabaseName : 'disabled'}
  Media R2 bucket     ${derived.bucketName}
  Plugin views R2     ${derived.pluginViewsBucketName} (if enabled)
  Admin job Queue     ${derived.queueName}
  Audit R2 bucket     ${derived.auditBucketName} (if enabled)
`);
  const customize = !await confirm('Use these names?');
  const name = (label, value, validate = resourceName) =>
    customize ? ask(label, value, validate) : value;

  const workerName = await name('Worker name', derived.workerName);
  const databaseName = await name('Private D1 database name', derived.databaseName);
  const publishedDatabaseName = publishEnabled ? await name(
    'Published D1 database name',
    derived.publishedDatabaseName,
    (value) => resourceName(value) && value !== databaseName,
  ) : null;
  const bucketName = await name('Private R2 media bucket name', derived.bucketName);
  const queueName = await name('Admin job Queue name', derived.queueName);
  const pluginViewsBucketName = await featureEnabled('plugins')
    && await confirm('Enable the optional plugin view R2 cache?', false)
    ? await name('Private R2 plugin view bucket name', derived.pluginViewsBucketName,
      (value) => resourceName(value) && value.length <= 63 && value !== bucketName)
    : null;

  // Recording audit_events is core and always on; the feature is the review
  // screens plus the archive sweep, so the bucket only matters with it on.
  console.log(
    '\nThe audit feature adds the /admin/audit review screens and the archive sweep.\n'
    + 'Audit events are recorded either way. Without the feature, the core cron deletes\n'
    + 'events from D1 once they pass their retention window (90 or 365 days), unarchived.',
  );
  const auditEnabled = await confirm('Enable the audit feature?', await featureEnabled('audit'));
  // Default on: the sweep is what archives *and* prunes audit_events. Declining
  // falls back to the core cron's unarchived prune by the same windows.
  if (auditEnabled) {
    console.log(
      '\nThe audit archive seals audit events to R2 and is what prunes them from D1.\n'
      + 'Without it the audit log is still written, but never archived or trimmed.',
    );
  }
  const auditBucketName = auditEnabled && await confirm('Enable the audit archive?')
    ? await name('Audit archive R2 bucket name', derived.auditBucketName)
    : null;

  const { providers, clientIds, microsoftTenant } = await askOAuthClients(callback);

  let databaseId;
  let publishedDatabaseId;
  let databaseReused = false;
  if (local) {
    console.log('\nwrangler dev simulates D1, R2 and Queues locally under .wrangler/state.');
  } else {
    console.log('\nCreating or reusing Cloudflare resources...');
    ({ id: databaseId, reused: databaseReused } = await ensureD1(databaseName));
    if (publishedDatabaseName) ({ id: publishedDatabaseId } = await ensureD1(publishedDatabaseName));
    ensureR2(bucketName);
    if (pluginViewsBucketName) ensureR2(pluginViewsBucketName);
    if (auditBucketName) ensureR2(auditBucketName);
    ensureQueue(queueName);
  }

  await updateConfig({
    workerName,
    databaseName,
    databaseId,
    publishedDatabaseName,
    publishedDatabaseId,
    bucketName,
    pluginViewsBucketName,
    auditBucketName,
    queueName,
    canonicalOrigin,
    defaultTimezone,
    providers,
    clientIds,
    microsoftTenant,
  });
  await setFeature('audit', auditEnabled);
  runNpm(['run', 'build:features']);
  runNpm(['run', 'build:migrations']);

  if (await confirm(local ? 'Apply D1 migrations to the local databases now?' : 'Apply production D1 migrations now?')) {
    const target = local ? '--local' : '--remote';
    const migrate = () => {
      run(['d1', 'migrations', 'apply', databaseName, target]);
      if (publishedDatabaseName) run(['d1', 'migrations', 'apply', publishedDatabaseName, target]);
    };
    if (local) migrate();
    else await recorded('d1 migrations apply', migrate);
  }

  // Schema changes go into the baseline only (see README "Schema changes"), so
  // a database created by an older revision may be missing tables or columns.
  if (databaseReused) {
    console.log(`
${databaseName} already existed. Numbered migrations cannot add what changed in the
baseline since it was created. If it predates the current schema, recreate it or
patch it by hand before deploying: the code fails closed (sign-in included).
`);
  }

  // Default off for a reused database: deploying onto an out-of-date schema
  // locks everyone out.
  const deployed = !local && await confirm('Deploy 0xCMS now?', !databaseReused);
  if (deployed) {
    const grant = await firstAdminGrant(
      providers,
      'Configure a first admin in Cloudflare (replaces any existing INITIAL_USER_ROLES secret)?',
    );
    // Create the Worker before uploading secrets. Wrangler otherwise prompts
    // to create a missing Worker, which is incompatible with piped secrets.
    // This is a bootstrap that bypasses the release gate in tools/deploy.mjs:
    // setup may have just flipped cms.features.json and regenerated files, and
    // a first install should not wait on the full test suite.
    await recorded('bootstrap deploy (release gate bypassed)', () => {
      runNpm(['run', 'build']);
      run(['deploy', '--message', 'setup bootstrap (release gate bypassed)']);
    });
    console.log(
      'Bootstrap deploy bypassed the release gate; record it as a W14 exception.\n'
      + 'Release later changes with "npm run deploy" from a committed, pushed revision.',
    );
    if (grant) {
      await recorded('secret put INITIAL_USER_ROLES', () => run(['secret', 'put', 'INITIAL_USER_ROLES'], { input: `${grant}\n` }));
      console.log('Uploaded INITIAL_USER_ROLES.');
    }
  } else if (!local) {
    console.log('Skipping secret uploads because the Worker was not deployed.');
  }

  if (deployed && await confirm('Generate and upload a new JWT_SECRET?')) {
    const jwtSecret = randomBytes(32).toString('hex');
    await recorded('secret put JWT_SECRET', () => run(['secret', 'put', 'JWT_SECRET'], { input: `${jwtSecret}\n` }));
    console.log('Uploaded JWT_SECRET.');
  }

  for (const provider of providers) {
    if (!deployed) break;
    if (!await confirm(`Upload ${PROVIDERS[provider].secret} now?`)) continue;
    if (provider === 'apple') {
      const secret = await appleClientSecret(clientIds.apple);
      await recorded(`secret put ${PROVIDERS[provider].secret}`, () => run(['secret', 'put', PROVIDERS[provider].secret], { input: `${secret}\n` }));
      console.log(`Uploaded ${PROVIDERS[provider].secret}.`);
      continue;
    }
    console.log(`Enter the ${provider} client secret at Wrangler's secure prompt.`);
    await recorded(`secret put ${PROVIDERS[provider].secret}`, () => run(['secret', 'put', PROVIDERS[provider].secret]));
  }

  if (local) await writeLocalSecrets({ canonicalOrigin, providers, clientIds });

  console.log(`\nSetup complete.\nCMS origin: ${canonicalOrigin}\nOAuth callback: ${callback}`);
  console.log('\nSee "Set the first user\'s role" in README.md for manual grants and promotion of existing users.');
  if (local && loopback) {
    const port = new URL(canonicalOrigin).port || '80';
    const portSetting = port === '8787' ? '' : `PORT=${port} `;
    console.log(`Start it with: npm run dev${port === '8787' ? '' : ` -- --port ${port}`}`);
    console.log(`         or: ${portSetting}node server.mjs --build`);
    console.log(`         or: ${portSetting}${port === '8788' ? 'CRON_PORT=8789 ' : ''}node server-workerd.mjs --build --serve`);
  } else if (local) {
    const host = new URL(canonicalOrigin).host;
    console.log(`
Start it with: node server.mjs --build
           or: node server-workerd.mjs --build --serve
It listens on http://127.0.0.1:8787 (set PORT/HOST to change). Route ${host}
to that address with a tunnel or reverse proxy, for example:
  Cloudflare Tunnel  cloudflared tunnel route dns <tunnel> ${host}
                     ingress: hostname ${host} -> service http://127.0.0.1:8787
  nginx              proxy_pass http://127.0.0.1:8787;
                     proxy_set_header CF-Connecting-IP $remote_addr;
The proxy terminates HTTPS. It must send the client's address as CF-Connecting-IP
(Cloudflare Tunnel already does), or every visitor shares one sign-in rate limit
and the audit log records the proxy's address. Keep port 8787 unreachable from
anywhere but the proxy.`);
  }
}

try {
  await ensureDependencies();
  await (upgradeMode ? upgrade() : main());
} catch (error) {
  console.error(`\n${operation} stopped: ${error.message}`);
  process.exitCode = 1;
} finally {
  rl.close();
}
