// ============================================================
// Privileged utility targets and records (G2; A.8.18).
//
// Tools that write to, or read from, a deployed Worker or its D1 databases
// (deploy, remote migrations, the remote schema check, setup's remote steps)
// must name their target and leave a record of each use:
//
// - The target is an explicit `-c <wrangler config>`; there is no default,
//   so a clone's wrangler.toml is never used by accident.
// - Before acting, the tool prints the resolved Worker, account and databases.
// - Each use appends started and finished entries to
//   .audit/privileged-utilities.jsonl (gitignored, owner-only): time, tool,
//   action, operator, commit, the target and a digest of its config, the
//   option names passed, and the outcome. Option values are left out, since
//   wrangler options such as --var can carry secrets.
//
// This file is the operator-side record. The Cloudflare account audit log
// remains the provider-side record of the same operations.
// ============================================================

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
export const LOG_FILE = path.join(rootDir, '.audit/privileged-utilities.jsonl');

/** The -c/--config value in an argument list, or null. */
export function configPath(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '--config') return args[i + 1] ?? null;
    if (args[i].startsWith('--config=')) return args[i].slice('--config='.length);
  }
  return null;
}

/** The config named by -c, or throw: privileged tools have no default target. */
export function requireExplicitConfig(args, usage) {
  const config = configPath(args);
  if (!config) throw new Error(`No target given (A.8.18). Name the Worker config explicitly: ${usage}`);
  return config;
}

/** The deployed resources a wrangler config points at. */
export function targetFrom(config, file, text) {
  return {
    config: path.relative(rootDir, path.resolve(rootDir, file)).split(path.sep).join('/'),
    configSha256: createHash('sha256').update(text).digest('hex'),
    worker: config.name ?? null,
    accountId: config.account_id ?? null,
    databases: (config.d1_databases ?? []).map(({ binding, database_name: name, database_id: id }) => ({ binding, name, id })),
  };
}

export async function resolveTarget(file) {
  const full = path.resolve(rootDir, file);
  const { unstable_readConfig } = await import('wrangler');
  return targetFrom(unstable_readConfig({ config: full }), file, readFileSync(full));
}

export function describeTarget(target) {
  const databases = target.databases.map(({ binding, name, id }) => `${binding}=${name} (${id ?? 'no id'})`).join(', ') || 'none';
  return `Target ${target.config}: Worker ${target.worker ?? '(unnamed)'}, account ${target.accountId ?? '(from login)'}, D1 ${databases}`;
}

/** Option names only: values such as --var KEY:VALUE may be secrets. */
export function optionNames(args) {
  return args.filter((arg) => arg.startsWith('-')).map((arg) => arg.split('=')[0]);
}

function quiet(command, args) {
  try { return execFileSync(command, args, { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

export function operator() {
  return quiet('git', ['config', 'user.email']) ?? os.userInfo().username;
}

export function commit() {
  const head = quiet('git', ['rev-parse', 'HEAD']);
  return head && { head, dirty: Boolean(quiet('git', ['status', '--porcelain'])) };
}

export function recordUtilityUse(entry, file = LOG_FILE) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/**
 * Run `action` between a started and a finished record. Both carry one id, so
 * a started entry without its finish shows a use that was interrupted.
 */
export async function withUtilityRecord({ tool, action, target, args = [] }, run, { record = recordUtilityUse, now = () => new Date() } = {}) {
  const base = { id: crypto.randomUUID(), tool, action, operator: operator(), commit: commit(), target, options: optionNames(args) };
  record({ at: now().toISOString(), ...base, outcome: 'started' });
  try {
    const result = await run();
    record({ at: now().toISOString(), ...base, outcome: 'succeeded' });
    return result;
  } catch (error) {
    // No error text: a failed wrangler command line can echo option values.
    record({ at: now().toISOString(), ...base, outcome: 'failed' });
    throw error;
  }
}
