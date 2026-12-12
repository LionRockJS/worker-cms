// ============================================================
// Fresh-database cutover for login accounts (docs/sub-account-plan.md,
// stage 1). A database created before login accounts keeps users.email
// unique and users.oauth_id required, so it cannot hold families; rebuilding
// `users` in place is unsafe on D1, where DROP TABLE cascades through its
// foreign keys. Instead the data is copied into a fresh database that has run
// every migration, and the copy is verified before the Worker is rebound.
//
//   copy    Replace every row in the destination with the source's rows,
//           preserving rowids, then map each user to a login account and
//           record identities known only by the legacy users.oauth_id.
//   verify  Compare source and destination by key and content, check the
//           account mapping, sequences and foreign keys. Exit 1 on any
//           discrepancy.
//
// Usage (writes to the source must already be paused: WRITE_PAUSE = "true"):
//   node tools/cutover.mjs copy   --from <source config> --to <destination config> --writes-paused [--local]
//   node tools/cutover.mjs verify --from <source config> --to <destination config> [--local]
// The destination must be fresh (no users) unless --replace-destination <its
// database id> names it, which a retry of the same copy needs.
//
// Values travel as SQLite quote() literals, so integers above 2^53, blobs and
// value types are copied and compared exactly. The copy file holds personal
// data: it is written owner-only to a temporary directory and deleted after.
// ============================================================

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const PAGE = 500;

/** Tables the cutover never copies: migration bookkeeping and D1/SQLite internals. */
const skipTable = (name) => name === 'd1_migrations' || name.startsWith('sqlite_') || name.startsWith('_cf_');
const ident = (name) => `"${name.replaceAll('"', '""')}"`;
const literal = (text) => `'${String(text).replaceAll("'", "''")}'`;

async function tables(db) {
  const rows = await db.all("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name");
  return new Map(rows.filter((row) => !skipTable(row.name)).map((row) => [row.name, {
    withoutRowid: /\bWITHOUT\s+ROWID\b/i.test(row.sql ?? ''),
  }]));
}

async function tableInfo(db, table) {
  const columns = await db.all(`PRAGMA table_info(${ident(table)})`);
  const primaryKey = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
  return {
    columns: columns.map((column) => column.name),
    primaryKey: primaryKey.map((column) => column.name),
    // An INTEGER PRIMARY KEY is the rowid itself, so it carries the rowid.
    rowidAlias: primaryKey.length === 1 && String(primaryKey[0].type).toUpperCase() === 'INTEGER',
  };
}

/** Parents before children, by the destination's foreign keys. Cycles keep name order. */
async function dependencyOrder(db, names) {
  const parents = new Map();
  for (const name of names) {
    const keys = await db.all(`PRAGMA foreign_key_list(${ident(name)})`);
    parents.set(name, new Set(keys.map((key) => key.table).filter((parent) => parent !== name && names.includes(parent))));
  }
  const ordered = [];
  const placed = new Set();
  while (ordered.length < names.length) {
    const ready = names.filter((name) => !placed.has(name) && [...parents.get(name)].every((parent) => placed.has(parent)));
    for (const name of ready.length ? ready : [names.find((name) => !placed.has(name))]) { ordered.push(name); placed.add(name); }
  }
  return ordered;
}

/** Every row as { key, values }, values being quote() literals of `columns`. */
async function* rows(db, table, columns, withoutRowid, primaryKey) {
  const quoted = columns.map((column) => `quote(${ident(column)})`).join(', ');
  if (withoutRowid) {
    const order = primaryKey.map(ident).join(', ');
    for (let offset = 0; ; offset += PAGE) {
      const page = await db.all(`SELECT ${quoted} FROM ${ident(table)} ORDER BY ${order} LIMIT ${PAGE} OFFSET ${offset}`);
      for (const row of page) {
        const values = Object.values(row);
        yield { key: primaryKey.map((column) => values[columns.indexOf(column)]).join('|'), values };
      }
      if (page.length < PAGE) return;
    }
  }
  for (let after = null; ;) {
    const where = after === null ? '' : `WHERE rowid > ${after}`;
    const page = await db.all(`SELECT rowid AS cutover_rowid, ${quoted} FROM ${ident(table)} ${where} ORDER BY rowid LIMIT ${PAGE}`);
    for (const row of page) {
      const [key, ...values] = Object.values(row);
      after = key;
      yield { key: String(key), values };
    }
    if (page.length < PAGE) return;
  }
}

/** The login-account mapping in migrations/0019, and legacy-only identities. */
export function mappingStatements() {
  const migration = readFileSync(path.join(rootDir, 'migrations/0019_login_accounts.sql'), 'utf8')
    .split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
  const backfill = migration.split(';').map((statement) => statement.trim())
    .filter((statement) => /^(INSERT INTO login_accounts|UPDATE users SET login_account_id)/.test(statement));
  if (backfill.length !== 2) throw new Error('0019_login_accounts.sql no longer has its two backfill statements');
  return [
    // An identity known only by users.oauth_id becomes a linked identity,
    // unless its provider subject is linked already (verify reports that).
    `INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, oauth_id)
      SELECT u.id, substr(u.oauth_id, 1, instr(u.oauth_id, ':') - 1), substr(u.oauth_id, instr(u.oauth_id, ':') + 1), u.oauth_id
      FROM users u WHERE instr(u.oauth_id, ':') > 1
        AND NOT EXISTS (SELECT 1 FROM user_oauth_identities i WHERE i.oauth_id = u.oauth_id
          OR (i.provider = substr(u.oauth_id, 1, instr(u.oauth_id, ':') - 1) AND i.provider_user_id = substr(u.oauth_id, instr(u.oauth_id, ':') + 1)))`,
    ...backfill,
  ];
}

/** The SQL that makes `destination` hold exactly the source's rows, then maps accounts. */
export async function copySql(source, destination) {
  const sourceTables = await tables(source);
  const destinationTables = await tables(destination);
  const missing = [...sourceTables.keys()].filter((name) => !destinationTables.has(name));
  if (missing.length) throw new Error(`Destination lacks source tables: ${missing.join(', ')}`);
  const order = await dependencyOrder(destination, [...destinationTables.keys()]);
  const triggers = await destination.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name");
  const out = ['PRAGMA defer_foreign_keys = ON;'];
  // Triggers would recompute derived rows (sensitivity floors, the
  // classification version) and refuse audit deletes; the copy is pure data.
  for (const { name } of triggers) out.push(`DROP TRIGGER IF EXISTS ${ident(name)};`);
  for (const name of [...order].reverse()) out.push(`DELETE FROM ${ident(name)};`);
  for (const name of order) {
    if (!sourceTables.has(name)) continue;
    const { columns, primaryKey, rowidAlias } = await tableInfo(source, name);
    const destinationColumns = new Set((await tableInfo(destination, name)).columns);
    const absent = columns.filter((column) => !destinationColumns.has(column));
    if (absent.length) throw new Error(`Destination ${name} lacks columns: ${absent.join(', ')}`);
    const { withoutRowid } = sourceTables.get(name);
    const withRowid = !withoutRowid && !rowidAlias;
    const list = (withRowid ? ['rowid', ...columns] : columns).map(ident).join(', ');
    for await (const row of rows(source, name, columns, withoutRowid, primaryKey)) {
      out.push(`INSERT INTO ${ident(name)} (${list}) VALUES (${(withRowid ? [row.key, ...row.values] : row.values).join(', ')});`);
    }
  }
  for (const statement of mappingStatements()) out.push(`${statement};`);
  for (const { sql } of triggers) out.push(`${sql};`);
  return out.join('\n');
}

/** AUTOINCREMENT high-water marks, applied after the copy: never lower than the source's. */
export async function sequenceSql(source) {
  const sequences = await source.all('SELECT name, seq FROM sqlite_sequence ORDER BY name');
  return sequences.map(({ name, seq }) => `UPDATE sqlite_sequence SET seq = MAX(seq, ${Number(seq)}) WHERE name = ${literal(name)};
INSERT INTO sqlite_sequence (name, seq) SELECT ${literal(name)}, ${Number(seq)} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ${literal(name)});`).join('\n');
}

/** Rows the mapping adds: allowed in the destination only where they are exactly the mapping's. */
const MAPPED_EXTRAS = {
  login_accounts: `SELECT a.rowid AS extra_rowid FROM login_accounts a WHERE a.login_mode = 'individual'
    AND (SELECT COUNT(*) FROM users u WHERE u.login_account_id = a.id) = 1
    AND EXISTS (SELECT 1 FROM users u WHERE u.login_account_id = a.id AND u.id = a.id AND u.email = a.email)`,
  user_oauth_identities: `SELECT i.rowid AS extra_rowid FROM user_oauth_identities i JOIN users u ON u.id = i.user_id AND u.oauth_id = i.oauth_id
    WHERE i.oauth_id = i.provider || ':' || i.provider_user_id`,
};

const INVARIANTS = [
  ['users without a login account', 'SELECT id FROM users WHERE login_account_id IS NULL OR login_account_id NOT IN (SELECT id FROM login_accounts)'],
  ['individual accounts with more than one user', "SELECT a.id FROM login_accounts a WHERE a.login_mode = 'individual' AND (SELECT COUNT(*) FROM users u WHERE u.login_account_id = a.id) > 1"],
  ['individual accounts whose email differs from their user', "SELECT a.id FROM login_accounts a JOIN users u ON u.login_account_id = a.id WHERE a.login_mode = 'individual' AND u.email IS NOT a.email"],
  ['legacy OAuth IDs not linked to their own user', `SELECT u.id FROM users u WHERE instr(u.oauth_id, ':') > 1
    AND NOT EXISTS (SELECT 1 FROM user_oauth_identities i WHERE i.oauth_id = u.oauth_id AND i.user_id = u.id)`],
];

/** Every discrepancy between source and destination; empty means the cutover may proceed. */
export async function verifyCutover(source, destination) {
  const problems = [];
  const sourceTables = await tables(source);
  const destinationTables = await tables(destination);
  for (const [name, { withoutRowid }] of sourceTables) {
    if (!destinationTables.has(name)) { problems.push(`${name}: missing from destination`); continue; }
    const { columns, primaryKey } = await tableInfo(source, name);
    const destinationColumns = new Set((await tableInfo(destination, name)).columns);
    const absent = columns.filter((column) => !destinationColumns.has(column));
    if (absent.length) { problems.push(`${name}: destination lacks ${absent.join(', ')}`); continue; }
    const expected = new Map();
    for await (const row of rows(source, name, columns, withoutRowid, primaryKey)) expected.set(row.key, row.values.join(','));
    const extras = MAPPED_EXTRAS[name] ? new Set((await destination.all(MAPPED_EXTRAS[name])).map((row) => String(row.extra_rowid))) : new Set();
    let differing = 0;
    let unexpected = 0;
    for await (const row of rows(destination, name, columns, withoutRowid, primaryKey)) {
      const want = expected.get(row.key);
      if (want === undefined) { if (!extras.has(row.key)) unexpected += 1; continue; }
      if (want !== row.values.join(',')) differing += 1;
      expected.delete(row.key);
    }
    if (expected.size) problems.push(`${name}: ${expected.size} source row(s) missing (first key ${[...expected.keys()][0]})`);
    if (differing) problems.push(`${name}: ${differing} row(s) differ`);
    if (unexpected) problems.push(`${name}: ${unexpected} row(s) not in the source`);
  }
  for (const [name] of destinationTables) {
    if (sourceTables.has(name) || MAPPED_EXTRAS[name]) continue;
    const [{ n }] = await destination.all(`SELECT COUNT(*) AS n FROM ${ident(name)}`);
    if (n) problems.push(`${name}: ${n} row(s) in a table the source does not have`);
  }
  const applied = new Set((await destination.all('SELECT name FROM d1_migrations')).map((row) => row.name));
  for (const { name } of await source.all('SELECT name FROM d1_migrations')) {
    if (!applied.has(name)) problems.push(`d1_migrations: destination has not applied ${name}`);
  }
  const destinationSequences = new Map((await destination.all('SELECT name, seq FROM sqlite_sequence')).map((row) => [row.name, Number(row.seq)]));
  for (const { name, seq } of await source.all('SELECT name, seq FROM sqlite_sequence')) {
    if ((destinationSequences.get(name) ?? 0) < Number(seq)) problems.push(`sqlite_sequence: ${name} is below the source's ${seq}`);
  }
  for (const [label, sql] of INVARIANTS) {
    const found = await destination.all(sql);
    if (found.length) problems.push(`${label}: ${found.length} (first id ${Object.values(found[0])[0]})`);
  }
  const broken = await destination.all('PRAGMA foreign_key_check');
  if (broken.length) problems.push(`foreign_key_check: ${broken.length} violation(s), first in ${broken[0].table}`);
  return problems;
}

/** Destination must be fresh, or named exactly so a retried copy may replace it. */
export async function assertReplaceable(destination, destinationId, replaceId) {
  const [{ n }] = await destination.all('SELECT COUNT(*) AS n FROM users');
  if (n && replaceId !== destinationId) {
    throw new Error(`Destination already holds ${n} user(s). To replace it with a retried copy, pass --replace-destination ${destinationId ?? '<its database id>'}`);
  }
}

// ── wrangler-backed databases ────────────────────────────────────────────────

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function wranglerDatabase(config, location) {
  const base = ['wrangler', 'd1', 'execute', 'DB', '-c', config, location];
  return {
    async all(sql) {
      const result = spawnSync(npx, [...base, '--json', '--command', sql], { cwd: rootDir, encoding: 'utf8', maxBuffer: 1 << 28 });
      if (result.status !== 0) throw new Error(`wrangler d1 execute failed for ${config}`);
      return JSON.parse(result.stdout).flatMap((entry) => entry.results ?? []);
    },
    async runFile(file) {
      const result = spawnSync(npx, [...base, '--file', file], { cwd: rootDir, stdio: 'inherit' });
      if (result.status !== 0) throw new Error(`wrangler d1 execute --file failed for ${config}`);
    },
  };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1] ?? null;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const from = option(args, '--from');
  const to = option(args, '--to');
  if (!['copy', 'verify'].includes(command) || !from || !to) {
    throw new Error('Usage: node tools/cutover.mjs copy|verify --from <source config> --to <destination config> [--writes-paused] [--local]');
  }
  const { describeTarget, resolveTarget, withUtilityRecord } = await import('./privileged-utility.mjs');
  const [sourceTarget, destinationTarget] = await Promise.all([resolveTarget(from), resolveTarget(to)]);
  const sourceId = sourceTarget.databases.find((db) => db.binding === 'DB')?.id;
  const destinationId = destinationTarget.databases.find((db) => db.binding === 'DB')?.id;
  if (!sourceId || !destinationId || sourceId === destinationId) throw new Error('Source and destination must bind DB to two different databases');
  console.log(`Source: ${describeTarget(sourceTarget)}\nDestination: ${describeTarget(destinationTarget)}`);
  const location = args.includes('--local') ? '--local' : '--remote';
  const source = wranglerDatabase(from, location);
  const destination = wranglerDatabase(to, location);

  await withUtilityRecord({ tool: 'cutover', action: `${command} DB`, target: { source: sourceTarget, destination: destinationTarget }, args }, async () => {
    if (command === 'copy') {
      if (!args.includes('--writes-paused')) throw new Error('Pause writes to the source first (WRITE_PAUSE = "true"), then pass --writes-paused');
      await assertReplaceable(destination, destinationId, option(args, '--replace-destination'));
      const directory = mkdtempSync(path.join(os.tmpdir(), 'cms-cutover-'));
      try {
        const copyFile = path.join(directory, 'copy.sql');
        writeFileSync(copyFile, await copySql(source, destination), { mode: 0o600 });
        await destination.runFile(copyFile);
        const sequenceFile = path.join(directory, 'sequences.sql');
        writeFileSync(sequenceFile, await sequenceSql(source), { mode: 0o600 });
        await destination.runFile(sequenceFile);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
      console.log('Copied. Run verify before binding the Worker to the destination.');
    }
    const problems = await verifyCutover(source, destination);
    for (const problem of problems) console.error(`✗ ${problem}`);
    if (problems.length) throw new Error(`Cutover verification found ${problems.length} discrepancy(ies); do not rebind`);
    console.log('✓ Destination matches the source and every user has a login account.');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
