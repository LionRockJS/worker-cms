// Run inside the current CMS image. Wrangler has prepared a fresh DB in its
// disposable state directory. Only a stopped copy of the site is writable.
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { copySql, sequenceSql, verifyCutover } from '../tools/cutover.mjs';

const d1 = 'v3/d1/miniflare-D1DatabaseObject';

function open(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  return {
    db,
    all(sql) {
      const statement = db.prepare(sql);
      // The cutover library paginates by rowid. Avoid rounding a 64-bit cursor.
      if (sql.startsWith('SELECT rowid AS cutover_rowid')) statement.setReadBigInts(true);
      return statement.all();
    },
  };
}

// Same two constraints as familySchemaReady in src/features/profiles/family.ts.
function supportsFamilies(db) {
  const oauth = db.prepare(`SELECT "notnull" AS required FROM pragma_table_info('users')
    WHERE name = 'oauth_id'`).get();
  const uniqueEmail = db.prepare(`SELECT 1 FROM pragma_index_list('users') l
    WHERE l."unique" = 1 AND (SELECT group_concat(name) FROM pragma_index_info(l.name)) = 'email'`).get();
  return oauth?.required === 0 && !uniqueEmail;
}

function checkDatabase(db) {
  if (!supportsFamilies(db)) throw new Error('The CMS image still requires individual logins.');
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('SQLite integrity check failed.');
  db.prepare('SELECT user_id FROM profile_pins LIMIT 1').get();
}

function privateDatabase(fresh) {
  // Only the private binding was initialized in the disposable container.
  // Match its filename exactly, even when the clone also holds stale databases.
  const files = readdirSync(join(fresh, d1)).filter(name => /^[a-f0-9]{64}\.sqlite$/.test(name));
  if (files.length !== 1) throw new Error('Expected exactly one fresh private DB.');
  return join(d1, files[0]);
}

export async function upgradeClone(clone, fresh) {
  const relative = privateDatabase(fresh);
  const current = join(clone, relative);
  const replacement = join(fresh, relative);
  if (!existsSync(current)) throw new Error('The image and cloned state have different DB bindings.');

  const source = open(current);
  const destination = open(replacement);
  try {
    checkDatabase(destination.db);
    if (supportsFamilies(source.db)) throw new Error('This database already supports family accounts.');
    if (destination.db.prepare('SELECT 1 FROM users LIMIT 1').get()) throw new Error('Destination already has users.');
    if (!source.db.prepare('SELECT 1 FROM users LIMIT 1').get()) throw new Error('No users in the selected database.');
    if (source.db.prepare("SELECT 1 FROM login_accounts WHERE login_mode = 'profiles'").get()) {
      throw new Error('Existing family accounts require review before conversion.');
    }

    destination.db.exec('BEGIN');
    destination.db.exec(await copySql(source, destination));
    destination.db.exec(await sequenceSql(source));
    destination.db.exec('COMMIT');
    const problems = await verifyCutover(source, destination);
    if (problems.length) throw new Error(problems.join('\n'));
    // Close both WALs before replacing the main file in the clone.
    for (const { db } of [source, destination]) {
      if (db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') {
        throw new Error('Failed to checkpoint the private DB.');
      }
    }
  } finally {
    destination.db.close();
    source.db.close();
  }
  for (const file of [current, replacement]) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (existsSync(file + suffix)) throw new Error('Unexpected SQLite journal after checkpoint.');
    }
  }
  copyFileSync(replacement, current);
  const installed = open(current);
  try {
    checkDatabase(installed.db);
  } finally {
    installed.db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fresh = '/app/.wrangler/state';
  if (process.argv[2] === 'check') {
    const file = privateDatabase(fresh);
    if (!existsSync(join('/original', file))) throw new Error('Image DB binding missing from the site volume.');
    const db = new DatabaseSync(join(fresh, file), { readOnly: true });
    try {
      checkDatabase(db);
    } finally {
      db.close();
    }
  } else if (process.argv[2] === 'prepare') {
    await upgradeClone('/clone', fresh);
    console.log('Verified the database copy, account mappings, foreign keys and family schema.');
  } else {
    throw new Error('Use docker/family-upgrade.sh to run this tool.');
  }
}
