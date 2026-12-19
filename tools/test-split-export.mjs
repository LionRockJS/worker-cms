import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MAX_STATEMENT_BYTES, splitExport } from './split-export.mjs';

const SCHEMA = `PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE jobs (id TEXT PRIMARY KEY, "body" TEXT CHECK(body IS NULL OR json_valid(body)), note TEXT, data BLOB);
CREATE TABLE log (id TEXT, size INTEGER);
CREATE TRIGGER jobs_log AFTER INSERT ON jobs BEGIN INSERT INTO log VALUES(NEW.id, length(NEW.body)); INSERT INTO log VALUES('; it''s', 0); END;
`;
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
const insert = (id, body, note, data) => `INSERT INTO "jobs" ("id","body","note","data") VALUES(${quote(id)},${quote(body)},${note === null ? 'NULL' : quote(note)},X'${data.toString('hex')}');\n`;

function load(sql) {
  const db = new DatabaseSync(':memory:');
  db.exec(sql);
  return {
    jobs: db.prepare('SELECT id, body, note, hex(data) AS data, typeof(data) AS type FROM jobs ORDER BY id').all(),
    log: db.prepare('SELECT * FROM log').all(),
    tables: db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => name),
  };
}

test('restores oversized rows exactly, within the statement limit', () => {
  const body = JSON.stringify({ text: "it's; -- 中文 🙂 \"quoted\"\n".repeat(20_000) });
  const sql = SCHEMA
    + insert('small', '{}', "a; b -- 'c'", Buffer.from('ok'))
    + insert('large', body, '中'.repeat(60_000), Buffer.alloc(80_000, 0xa7))
    + insert('quotes', '{}', "'".repeat(120_000), Buffer.from('ok'))
    + insert('after', '[]', null, Buffer.alloc(0));
  const result = splitExport(sql);
  assert.equal(result.split, 2);
  assert.deepEqual(load(result.sql), load(sql));
  // Every statement the import sends ends a line here, except inside values, so check each piece row.
  for (const statement of result.sql.split(/(?<=\);)\n(?=INSERT|CREATE|DROP)/)) {
    assert.ok(Buffer.byteLength(statement) <= MAX_STATEMENT_BYTES, `${Buffer.byteLength(statement)} bytes: ${statement.slice(0, 60)}`);
  }
});

test('copies an export with no oversized row unchanged', () => {
  const sql = SCHEMA + insert('small', '{}', 'x'.repeat(50_000), Buffer.from('ok'));
  assert.deepEqual(splitExport(sql), { sql, split: 0 });
});

test('refuses a truncated export, a second split and an oversized statement it cannot split', () => {
  assert.throws(() => splitExport("INSERT INTO t VALUES('cut off"), /incomplete/);
  const once = splitExport(`CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES(${quote('x'.repeat(200_000))});`).sql;
  assert.throws(() => splitExport(once), /split already/);
  assert.throws(() => splitExport(`CREATE VIEW v AS SELECT ${quote('x'.repeat(200_000))};`), /not an INSERT/);
});
