// The parent_uuid migrations on databases that already hold content: every
// parent is filled in, updated_at does not move, and the triggers keep the
// column in step afterwards.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const OLD = '2020-01-01 00:00:00';
const root = fileURLToPath(new URL('../migrations/', import.meta.url));

function databaseBefore(dir, first) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const files = readdirSync(root + dir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
  const apply = (names) => names.forEach((name) => db.exec(readFileSync(root + dir + name, 'utf8')));
  apply(files.filter((name) => name < first));
  return { db, migrate: () => apply(files.filter((name) => name >= first)) };
}

const page = (db, table, id, uuid, columns = {}) => {
  const row = { id, uuid, name: uuid, slug: uuid, created_at: OLD, updated_at: OLD, ...columns };
  db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
};
const rows = (db, sql) => db.prepare(sql).all().map((row) => Object.values(row));

test('fills parents in drafts and trash without touching updated_at', () => {
  const { db, migrate } = databaseBefore('', '0025');
  page(db, 'pages', 1, 'root');
  page(db, 'pages', 2, 'child', { page_id: 1 });
  page(db, 'pages', 3, 'parent-in-trash', { page_id: 9 });
  page(db, 'pages', 4, 'parent-gone', { page_id: 777 });
  page(db, 'pages', 5, 'answer', { page_id: 2, page_type: 'rsvp_response' });
  page(db, 'pages', 6, 'later-answer', { page_id: 2, page_type: 'rsvp_response' });
  for (const id of [5, 6]) db.prepare("INSERT INTO page_versions (page_id, lect, action) VALUES (?, '{}', 'ingest-submission')").run(id);
  // A type with a page made here is not a submission type.
  page(db, 'pages', 7, 'imported-guest', { page_type: 'guest' });
  page(db, 'pages', 8, 'own-guest', { page_type: 'guest' });
  db.prepare("INSERT INTO page_versions (page_id, lect, action) VALUES (7, '{}', 'ingest-submission')").run();
  page(db, 'trash_pages', 9, 'trashed', { source_page_id: 1 });
  page(db, 'trash_pages', 10, 'trashed-child', { page_id: 9 });
  db.prepare('INSERT INTO tags (id, uuid, name, slug, updated_at) VALUES (1, ?, ?, ?, ?)').run('tag', 'tag', 'tag', OLD);
  db.prepare('INSERT INTO tags (id, uuid, name, slug, parent_tag, updated_at) VALUES (2, ?, ?, ?, 1, ?)').run('sub', 'sub', 'sub', OLD);
  migrate();

  assert.deepEqual(rows(db, 'SELECT uuid, parent_uuid, updated_at FROM pages ORDER BY id'), [
    ['root', null, OLD], ['child', 'root', OLD], ['parent-in-trash', 'trashed', OLD],
    ['parent-gone', null, OLD], ['answer', 'child', OLD], ['later-answer', 'child', OLD],
    ['imported-guest', null, OLD], ['own-guest', null, OLD],
  ]);
  assert.deepEqual(rows(db, 'SELECT uuid, parent_uuid, updated_at FROM trash_pages ORDER BY id'), [
    ['trashed', 'root', OLD], ['trashed-child', 'trashed', OLD],
  ]);
  assert.deepEqual(rows(db, 'SELECT uuid, parent_uuid, updated_at FROM tags ORDER BY id'), [['tag', null, OLD], ['sub', 'tag', OLD]]);
  assert.deepEqual(rows(db, "SELECT value FROM settings WHERE key = 'submissions.types'"), [['["rsvp_response"]']]);
  // The updated_at triggers are back.
  db.exec("UPDATE pages SET name = 'edited' WHERE id = 1; UPDATE trash_pages SET name = 'edited' WHERE id = 9; UPDATE tags SET name = 'edited' WHERE id = 1");
  for (const table of ['pages', 'trash_pages', 'tags']) assert.equal(rows(db, `SELECT COUNT(*) FROM ${table} WHERE updated_at > '${OLD}'`)[0][0], 1, table);
});

test('a site without submissions gets no list of types', () => {
  const { db, migrate } = databaseBefore('', '0025');
  migrate();
  assert.deepEqual(rows(db, "SELECT value FROM settings WHERE key = 'submissions.types'"), []);
});

test('fills parents in the published database without touching updated_at', () => {
  const { db, migrate } = databaseBefore('published/', '0005');
  page(db, 'pages', 1, 'guest');
  page(db, 'pages', -5, 'answer', { page_id: 1 });
  migrate();
  assert.deepEqual(rows(db, 'SELECT id, parent_uuid, updated_at FROM pages ORDER BY id'), [[-5, 'guest', OLD], [1, null, OLD]]);
});

test('writers that only know ids keep parent_uuid in step', () => {
  const { db, migrate } = databaseBefore('', '0025');
  migrate();
  page(db, 'pages', 1, 'a');
  page(db, 'pages', 2, 'b');
  page(db, 'pages', 3, 'child', { page_id: 1 });
  const child = () => rows(db, "SELECT page_id, parent_uuid FROM pages WHERE uuid = 'child'")[0];
  assert.deepEqual(child(), [1, 'a']);
  db.exec('UPDATE pages SET page_id = 2 WHERE id = 3');
  assert.deepEqual(child(), [2, 'b']);
  db.exec('UPDATE pages SET page_id = NULL WHERE id = 3');
  assert.deepEqual(child(), [null, null]);
  db.exec("INSERT INTO tags (id, uuid, name, slug) VALUES (1, 'x', 'x', 'x'); INSERT INTO tags (id, uuid, name, slug, parent_tag) VALUES (2, 'y', 'y', 'y', 1)");
  assert.deepEqual(rows(db, 'SELECT parent_uuid FROM tags WHERE id = 2'), [['x']]);
  db.exec('DELETE FROM tags WHERE id = 1');
  assert.deepEqual(rows(db, 'SELECT parent_tag, parent_uuid FROM tags WHERE id = 2'), [[null, null]]);
});

test('a page that arrives before its parent is linked when the parent arrives', () => {
  const { db, migrate } = databaseBefore('', '0025');
  migrate();
  page(db, 'pages', 3, 'child', { parent_uuid: 'parent' });
  const child = () => rows(db, "SELECT page_id, parent_uuid FROM pages WHERE uuid = 'child'")[0];
  assert.deepEqual(child(), [null, 'parent']);
  page(db, 'pages', 8, 'parent');
  assert.deepEqual(child(), [8, 'parent']);
  // Gone, and back under another id.
  db.exec('DELETE FROM pages WHERE id = 8');
  assert.deepEqual(child(), [8, 'parent']);
  page(db, 'pages', 9, 'parent');
  assert.deepEqual(child(), [9, 'parent']);
});

test('refuses page and tag loops at commit while allowing reparenting and late arrivals', () => {
  const { db, migrate } = databaseBefore('', '0032');
  migrate();
  for (const [table, parent] of [['pages', 'page_id'], ['tags', 'parent_tag']]) {
    page(db, table, 1, 'root');
    page(db, table, 2, 'child', { [parent]: 1 });
    page(db, table, 3, 'leaf', { [parent]: 2 });
    assert.throws(() => db.exec(`UPDATE ${table} SET ${parent}=3 WHERE id=1`), /parent_loop/);
    assert.throws(() => page(db, table, 4, 'self', { [parent]: 4 }), /parent_loop/);
    assert.throws(() => db.exec(`UPDATE ${table} SET parent_uuid='leaf' WHERE id=1`), /parent_loop/);
    assert.deepEqual(rows(db, `SELECT ${parent}, parent_uuid FROM ${table} WHERE id=1`), [[null, null]]);
    db.exec(`UPDATE ${table} SET ${parent}=1 WHERE id=3`);
    assert.deepEqual(rows(db, `SELECT parent_uuid FROM ${table} WHERE id=3`), [['root']]);
  }
  page(db, 'pages', 5, 'early', { parent_uuid: 'late' });
  assert.throws(() => page(db, 'pages', 6, 'late', { page_id: 5 }), /parent_loop/);
  page(db, 'pages', 6, 'late');
  assert.deepEqual(rows(db, 'SELECT page_id FROM pages WHERE id=5'), [[6]]);
});
