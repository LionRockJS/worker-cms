import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWriters, imports } from './check-writers.mjs';

const sources = (entries) => new Map(Object.entries(entries));
const note = 'Statements run inside the audited batch of its caller.';

test('a writer with its own evidence needs no entry', () => {
  const { writers, errors } = checkWriters(sources({
    'src/a.ts': "import { runAuditedMutation } from './core/compliance/evidence/audited-mutation/runner';\nconst sql = 'UPDATE pages SET name = ?';",
    'src/b.ts': 'const read = "SELECT * FROM pages";',
  }), { writers: [] });
  assert.deepEqual(writers, [{ file: 'src/a.ts', evidence: true }]);
  assert.deepEqual(errors, []);
});

test('an unregistered writer without evidence fails', () => {
  const { errors } = checkWriters(sources({ 'src/new.ts': "db.prepare('DELETE FROM pages WHERE id = ?')" }), { writers: [] });
  assert.match(errors[0], /src\/new\.ts: writes SQL without an evidence mechanism/);
});

test('a builder must be imported by the writers it names', () => {
  const files = sources({
    'src/store.ts': "export const insert = (db) => db.prepare('INSERT INTO plugins (url) VALUES (?)');",
    'src/registration-evidence.ts': "import { insert } from './store';\nconst evidence = mutationAuditEvidence(c, entry);",
    'src/other.ts': "const evidence = mutationAuditEvidence(c, entry);",
  });
  const entry = (usedBy) => ({ writers: [{ file: 'src/store.ts', category: 'builder', usedBy, note }] });
  assert.deepEqual(checkWriters(files, entry(['src/registration-evidence.ts'])).errors, []);
  assert.match(checkWriters(files, entry(['src/other.ts'])).errors[0], /does not import it/);
  assert.match(checkWriters(files, entry([])).errors[0], /names the audited writers/);
});

test('an unused writing function must really be unused', () => {
  const files = sources({ 'src/editor.ts': "export function deletePageVersion(db) { return db.prepare('DELETE FROM page_versions WHERE id = ?'); }" });
  const register = { writers: [{ file: 'src/editor.ts', category: 'unused', symbol: 'deletePageVersion', note }] };
  assert.deepEqual(checkWriters(files, register).errors, []);
  files.set('src/route.ts', "import { deletePageVersion } from './editor';");
  assert.match(checkWriters(files, register).errors[0], /deletePageVersion is used by src\/route\.ts/);
});

test('stale entries fail', () => {
  const register = { writers: [
    { file: 'src/gone.ts', category: 'derived', note },
    { file: 'src/now-audited.ts', category: 'derived', note },
  ] };
  const { errors } = checkWriters(sources({
    'src/gone.ts': 'const read = "SELECT 1";',
    'src/now-audited.ts': "const e = serviceMutationAuditEvidence(env, entry, actor); db.prepare('UPDATE tags SET name = ?');",
  }), register);
  assert.deepEqual(errors, [
    'src/gone.ts: no longer writes SQL; remove the entry',
    'src/now-audited.ts: now uses an evidence mechanism itself; remove the entry',
  ]);
});

test('resolves relative imports against the importer', () => {
  assert.equal(imports("import { x } from '../../core/settings/database/store';", 'src/features/plugins/enroll.ts', 'src/core/settings/database/store.ts'), true);
  assert.equal(imports("import { x } from '../store';", 'src/features/plugins/routes/manage.ts', 'src/core/settings/database/store.ts'), false);
});
