// Tests for tools/cutover.mjs: copy an old-shape database into a fresh one
// and verify it, on local SQLite (node:sqlite) with foreign keys on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { assertReplaceable, copySql, sequenceSql, verifyCutover } from './cutover.mjs';

const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));
const migrationNames = readdirSync(migrationsDir).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();

/** A database as it stood before login accounts: strict users, no 0019 or 0022. */
function legacyBaseline(sql) {
  const strict = sql
    .replace(/oauth_id TEXT UNIQUE,/, 'oauth_id TEXT UNIQUE NOT NULL,')
    .replace(/email TEXT NOT NULL,\n/, 'email TEXT UNIQUE NOT NULL,\n')
    .replace(/CREATE TABLE IF NOT EXISTS login_accounts\([\s\S]*?\n\);\n/, '')
    .replace(/CREATE TRIGGER IF NOT EXISTS family_page_policy_\w+[\s\S]*?\nEND;\n/g, '');
  assert.notEqual(strict, sql);
  assert.doesNotMatch(strict, /CREATE TABLE IF NOT EXISTS login_accounts/);
  return strict;
}

function database({ legacy }) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  for (const name of migrationNames) {
    if (legacy && ['0019_login_accounts.sql', '0022_family_page_policy.sql'].includes(name)) continue;
    const sql = readFileSync(path.join(migrationsDir, name), 'utf8');
    db.exec(legacy && name === '0001_initial_schema.sql' ? legacyBaseline(sql) : sql);
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
  }
  return {
    raw: db,
    async all(sql) { return db.prepare(sql).all(); },
    async run(sql) {
      // D1 runs a --file import as one unit; mirror that here.
      db.exec('BEGIN');
      try { db.exec(sql); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}

function seedSource() {
  const source = database({ legacy: true });
  source.raw.exec(`
    INSERT INTO users (id, oauth_id, email, name, role) VALUES (1, 'github:1', 'one@example.invalid', 'One', 'admin');
    INSERT INTO users (id, oauth_id, email, name, role, disabled_at) VALUES (2, 'google:2', 'two@example.invalid', 'Two', 'viewer', '2026-11-01 00:00:00');
    INSERT INTO users (id, oauth_id, email, name, role) VALUES (5, 'eventuai:5', 'five@example.invalid', 'Five', 'editor');
    INSERT INTO users (id, oauth_id, email, name, role) VALUES (6, 'github:6', 'six@example.invalid', 'Six', 'viewer');
    DELETE FROM users WHERE id = 6;
    INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, oauth_id) VALUES (1, 'github', '1', 'github:1');
    INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, oauth_id) VALUES (5, 'eventuai', '5', 'eventuai:5');
    INSERT INTO sessions (user_id, refresh_token_hash, expires_at) VALUES (1, 'hash-1', '2030-01-01 00:00:00');
    INSERT INTO page_access_policies (page_uuid, owner_id, mode) VALUES ('p1', 5, 600);
    INSERT INTO page_edit_grants (page_uuid, user_id) VALUES ('p1', 1);
    INSERT INTO credit_wallets (user_id, currency, balance) VALUES (1, 'credit', 10);
    INSERT INTO credit_ledger (user_id, delta, balance_after, action) VALUES (1, 10, 10, 'grant');
    INSERT INTO shared_credit_ledger (delta, balance_after, action, user_id) VALUES (5, 5, 'grant', NULL);
    INSERT INTO shared_credit_ledger (delta, balance_after, action, user_id) VALUES (-1, 4, 'spend', 5);
    INSERT INTO plugins (id, url) VALUES (9007199254740993, 'https://plugin.example.invalid');
  `);
  return source;
}

async function cutover(source, destination) {
  await destination.run(await copySql(source, destination));
  await destination.run(await sequenceSql(source));
}

test('copies an old-shape database into a fresh one, mapping every user to a login account', async () => {
  const source = seedSource();
  const destination = database({ legacy: false });
  await cutover(source, destination);

  assert.deepEqual(await verifyCutover(source, destination), []);
  assert.deepEqual(destination.raw.prepare('SELECT id, login_account_id FROM users ORDER BY id').all().map((row) => ({ ...row })),
    [{ id: 1, login_account_id: 1 }, { id: 2, login_account_id: 2 }, { id: 5, login_account_id: 5 }]);
  // The disabled user keeps its disabled state; its legacy-only identity is now linked.
  assert.equal(destination.raw.prepare('SELECT disabled_at FROM users WHERE id = 2').get().disabled_at, '2026-11-01 00:00:00');
  assert.equal(destination.raw.prepare("SELECT user_id FROM user_oauth_identities WHERE oauth_id = 'google:2'").get().user_id, 2);
  // The deleted user's id is never reused, and a 64-bit id survives exactly.
  assert.ok(destination.raw.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get().seq >= 6);
  assert.equal(destination.raw.prepare('SELECT CAST(id AS TEXT) AS id FROM plugins').get().id, '9007199254740993');
});

test('a retried copy replaces the destination and still verifies', async () => {
  const source = seedSource();
  const destination = database({ legacy: false });
  await cutover(source, destination);
  await assert.rejects(assertReplaceable(destination, 'dest-id', null), /--replace-destination dest-id/);
  await assertReplaceable(destination, 'dest-id', 'dest-id');
  await cutover(source, destination);
  assert.deepEqual(await verifyCutover(source, destination), []);
});

test('verification stops on lost rows and cleared attribution even when foreign keys pass', async () => {
  const source = seedSource();
  const destination = database({ legacy: false });
  await cutover(source, destination);
  destination.raw.exec("DELETE FROM page_edit_grants WHERE page_uuid = 'p1'");
  destination.raw.exec('UPDATE shared_credit_ledger SET user_id = NULL WHERE user_id = 5');
  assert.deepEqual(destination.raw.prepare('PRAGMA foreign_key_check').all(), []);
  const problems = await verifyCutover(source, destination);
  assert.ok(problems.some((problem) => problem.startsWith('page_edit_grants: 1 source row(s) missing')), problems.join('\n'));
  assert.ok(problems.includes('shared_credit_ledger: 1 row(s) differ'), problems.join('\n'));
});

test('verification stops when a legacy identity conflicts with another user\'s linked identity', async () => {
  const source = seedSource();
  // User 7 has only a legacy key, and that provider subject is linked to user 1.
  source.raw.exec(`INSERT INTO users (id, oauth_id, email, name, role) VALUES (7, 'google:7', 'seven@example.invalid', 'Seven', 'viewer');
    INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, oauth_id) VALUES (1, 'google', '7', 'google:7');`);
  const destination = database({ legacy: false });
  await cutover(source, destination);
  const problems = await verifyCutover(source, destination);
  assert.ok(problems.some((problem) => problem.startsWith('legacy OAuth IDs not linked to their own user: 1 (first id 7)')), problems.join('\n'));
});

test('refuses a destination that is missing a source table', async () => {
  const source = seedSource();
  source.raw.exec('CREATE TABLE extra_table (id INTEGER PRIMARY KEY)');
  const destination = database({ legacy: false });
  await assert.rejects(copySql(source, destination), /lacks source tables: extra_table/);
});
