import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { migrationBindings } from './migrate-remote.mjs';
import { configPath, optionNames, requireExplicitConfig, targetFrom, withUtilityRecord } from './privileged-utility.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const config = {
  name: 'worker-cms', account_id: 'acct',
  d1_databases: [
    { binding: 'DB', database_name: 'cms', database_id: 'id-1' },
    { binding: 'PUBLISHED_DB', database_name: 'cms-published', database_id: 'id-2' },
  ],
};
const target = targetFrom(config, 'wrangler.production.toml', 'name = "worker-cms"');

test('privileged tools have no default target', () => {
  assert.throws(() => requireExplicitConfig(['--dry-run'], 'npm run deploy -- -c <config>'), /No target given \(A\.8\.18\)/);
  assert.equal(requireExplicitConfig(['-c', 'wrangler.production.toml'], ''), 'wrangler.production.toml');
  assert.equal(configPath(['--dry-run', '--config=wrangler.eventuai.toml']), 'wrangler.eventuai.toml');
  assert.equal(configPath(['-c']), null);
});

test('resolves the Worker, account and databases a config targets', () => {
  assert.equal(target.config, 'wrangler.production.toml');
  assert.equal(target.worker, 'worker-cms');
  assert.equal(target.accountId, 'acct');
  assert.match(target.configSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(target.databases, [
    { binding: 'DB', name: 'cms', id: 'id-1' },
    { binding: 'PUBLISHED_DB', name: 'cms-published', id: 'id-2' },
  ]);
});

test('records option names but never their values', () => {
  assert.deepEqual(optionNames(['-c', 'wrangler.toml', '--var', 'API_KEY:secret-value', '--dry-run', '--message=x']),
    ['-c', '--var', '--dry-run', '--message']);
});

test('records a started and a finished entry for each use', async () => {
  const entries = [];
  const result = await withUtilityRecord({ tool: 'deploy', action: 'deploy', target, args: ['-c', 'wrangler.production.toml'] },
    () => 'done', { record: (entry) => entries.push(entry) });
  assert.equal(result, 'done');
  assert.deepEqual(entries.map(({ outcome }) => outcome), ['started', 'succeeded']);
  assert.equal(entries[0].id, entries[1].id);
  assert.equal(entries[1].target.worker, 'worker-cms');
  assert.deepEqual(entries[1].options, ['-c']);
  assert.ok(entries[1].operator);
});

test('records a failed use without the error text and rethrows', async () => {
  const entries = [];
  await assert.rejects(withUtilityRecord({ tool: 'migrate-remote', action: 'apply', target },
    () => { throw new Error('wrangler --var KEY:leaked failed'); }, { record: (entry) => entries.push(entry) }), /leaked/);
  assert.deepEqual(entries.map(({ outcome }) => outcome), ['started', 'failed']);
  assert.doesNotMatch(JSON.stringify(entries), /leaked/);
});

test('migrates DB, and PUBLISHED_DB only when publishing is installed', () => {
  assert.deepEqual(migrationBindings(target, { publish: true }), ['DB', 'PUBLISHED_DB']);
  assert.deepEqual(migrationBindings(target, { publish: false }), ['DB']);
  assert.throws(() => migrationBindings(targetFrom({ d1_databases: [] }, 'x.toml', ''), { publish: true }), /no DB binding/);
});

test('deploy, remote migration and the remote schema check refuse to run without a target', () => {
  for (const args of [['tools/deploy.mjs', '--dry-run'], ['tools/migrate-remote.mjs'], ['--no-warnings', 'tools/check-schema.mjs']]) {
    const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /No target given \(A\.8\.18\)/, args.join(' '));
  }
});
