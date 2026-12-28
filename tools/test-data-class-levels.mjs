// The data class level migrations on a database that already holds classified
// content: every level is carried over, nothing is lowered or lost, and the
// triggers work for the two new classes, in drafts and in trash.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const FIRST = '0027';
const root = fileURLToPath(new URL('../migrations/', import.meta.url));
const files = readdirSync(root).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
const read = (name) => readFileSync(root + name, 'utf8');

/** The baseline as it was before these migrations: two classes, levels 1 and 2. */
function oldSchema(sql) {
  return sql
    .replaceAll('CHECK(level IN (10, 20, 30, 40))', 'CHECK(level IN (1, 2))')
    .replaceAll("WHEN 'phi' THEN 40 WHEN 'spi' THEN 30 WHEN 'confidential' THEN 20 ELSE 10 END", "WHEN 'phi' THEN 2 ELSE 1 END")
    .replaceAll("IN ('pii', 'confidential', 'spi', 'phi')", "IN ('pii', 'phi')");
}

const rows = (db, sql) => db.prepare(sql).all().map((row) => Object.values(row));
const classify = (db, kind, key, value) => db.prepare('INSERT INTO data_classes (container_kind, container_key, class) VALUES (?, ?, ?)').run(kind, key, value);
const triggers = (db) => rows(db, "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").flat();

function oldDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of files.filter((file) => file < FIRST)) db.exec(oldSchema(read(name)));
  return db;
}
const migrate = (db) => files.filter((file) => file >= FIRST && /data_class_levels/.test(file)).forEach((name) => db.exec(read(name)));

test('carries every level over and keeps the triggers', () => {
  const db = oldDatabase();
  const before = triggers(db);
  db.exec("INSERT INTO pages (id, uuid, name, slug, page_type) VALUES (1, 'health', 'a', 'a', 'chart'), (2, 'person', 'b', 'b', 'contact'), (3, 'plain', 'c', 'c', 'article')");
  classify(db, 'page_type', 'chart', 'phi');
  classify(db, 'page_type', 'contact', 'pii');
  // A level kept after its policy row was removed must survive too.
  classify(db, 'taxonomy', 'retired', 'phi');
  db.exec("DELETE FROM data_classes WHERE container_key = 'retired'");
  const version = rows(db, 'SELECT version FROM classification_policy_version')[0][0];

  migrate(db);
  assert.deepEqual(rows(db, 'SELECT container_key, level FROM data_class_floors ORDER BY container_key'), [['chart', 40], ['contact', 10], ['retired', 40]]);
  assert.deepEqual(rows(db, 'SELECT uuid, level FROM page_sensitivity_floors ORDER BY uuid'), [['health', 40], ['person', 10]]);
  assert.deepEqual(triggers(db), before);
  assert.ok(rows(db, 'SELECT version FROM classification_policy_version')[0][0] > version);
  assert.deepEqual(rows(db, "SELECT name FROM sqlite_master WHERE name LIKE '%_copy'"), []);
});

test('raises pages for the new classes, in drafts and trash, and never lowers them', () => {
  const db = oldDatabase();
  migrate(db);
  db.exec("INSERT INTO pages (id, uuid, name, slug, page_type) VALUES (1, 'draft', 'a', 'a', 'contract')");
  db.exec("INSERT INTO trash_pages (id, uuid, name, slug, page_type) VALUES (2, 'trashed', 'b', 'b', 'contract')");
  const levels = () => rows(db, 'SELECT uuid, level FROM page_sensitivity_floors ORDER BY uuid');
  classify(db, 'page_type', 'contract', 'confidential');
  assert.deepEqual(levels(), [['draft', 20], ['trashed', 20]]);
  db.exec("UPDATE data_classes SET class = 'spi'");
  assert.deepEqual(levels(), [['draft', 30], ['trashed', 30]]);
  db.exec("UPDATE data_classes SET class = 'pii'");
  assert.deepEqual(levels(), [['draft', 30], ['trashed', 30]]);
  assert.throws(() => db.exec("UPDATE page_sensitivity_floors SET level = 2"), /CHECK/);
});

test('changes nothing on a fresh install', () => {
  const db = new DatabaseSync(':memory:');
  for (const name of files) db.exec(read(name));
  const schema = () => rows(db, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name");
  const before = schema();
  migrate(db);
  assert.deepEqual(schema(), before);
});
