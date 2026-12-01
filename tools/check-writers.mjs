// ============================================================
// D1 writer register check (W4b R3; A.8.15).
//
// Every source file that writes SQL either uses an evidence mechanism itself
// or is listed in docs/compliance/writer-register.json with a category. This
// fails when:
//   - a writer is neither (a new writer must choose);
//   - an entry is stale (the file no longer writes, or now has its own evidence);
//   - a builder's usedBy file does not exist or does not import it;
//   - an `unused` symbol is referenced from another file (it is no longer unused).
//
// Usage: node tools/check-writers.mjs [--quiet]
// ============================================================

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(path.join(rootDir, file), 'utf8');

export const WRITE_SQL = /\b(?:INSERT(?: OR [A-Z]+)? INTO|UPDATE [a-z_]+ SET|DELETE FROM|REPLACE INTO)\b/;
export const EVIDENCE = /AuditEvidence\(|AuditEnvelope\(|audited-mutation\/runner|auditOutboxEvidence|recordOperation|writeBackgroundAuditRows|logAudit\(|auditBackground|recordAuthDenial/;
const CATEGORIES = ['builder', 'derived', 'key-material', 'evidence-store', 'external-store', 'unused'];

function sourceFiles(dir) {
  return readdirSync(path.join(rootDir, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(path.join(rootDir, rel)).isDirectory()) return name === 'generated' ? [] : sourceFiles(rel);
    return /\.ts$/.test(name) && !/\.(d|test)\.ts$/.test(name) ? [rel] : [];
  });
}

/** Whether `importer` imports `file` by relative path. */
export function imports(importerSource, importer, file) {
  const target = file.replace(/\.ts$/, '');
  return [...importerSource.matchAll(/from\s+['"](\.[^'"]+)['"]/g)]
    .some(([, spec]) => path.posix.join(path.posix.dirname(importer), spec).replace(/\.(ts|js)$/, '') === target);
}

/** { writers: [{ file, evidence }], errors } for the given sources and register. */
export function checkWriters(sources, register) {
  const errors = [];
  const writers = [...sources].filter(([, source]) => WRITE_SQL.test(source))
    .map(([file, source]) => ({ file, evidence: EVIDENCE.test(source) }));
  const byFile = new Map(writers.map((writer) => [writer.file, writer]));
  const entries = new Map();
  for (const entry of register.writers ?? []) {
    if (entries.has(entry.file)) errors.push(`${entry.file}: listed twice`);
    entries.set(entry.file, entry);
    if (!CATEGORIES.includes(entry.category)) errors.push(`${entry.file}: category must be one of ${CATEGORIES.join(', ')}`);
    if (typeof entry.note !== 'string' || entry.note.trim().length < 20) errors.push(`${entry.file}: give a note on how its writes are evidenced`);
    const writer = byFile.get(entry.file);
    if (!writer) { errors.push(`${entry.file}: no longer writes SQL; remove the entry`); continue; }
    if (writer.evidence) errors.push(`${entry.file}: now uses an evidence mechanism itself; remove the entry`);
    if (entry.category === 'builder') {
      if (!entry.usedBy?.length) errors.push(`${entry.file}: a builder names the audited writers that run its statements (usedBy)`);
      for (const user of entry.usedBy ?? []) {
        if (!sources.has(user)) errors.push(`${entry.file}: usedBy ${user} does not exist`);
        else if (!imports(sources.get(user), user, entry.file)) errors.push(`${entry.file}: usedBy ${user} does not import it`);
      }
    }
    if (entry.category === 'unused') {
      if (!entry.symbol || !new RegExp(`\\b${entry.symbol}\\b`).test(sources.get(entry.file) ?? '')) {
        errors.push(`${entry.file}: name the unused writing function (symbol)`);
      } else {
        const callers = [...sources].filter(([file, source]) => file !== entry.file && new RegExp(`\\b${entry.symbol}\\b`).test(source));
        if (callers.length) errors.push(`${entry.file}: ${entry.symbol} is used by ${callers.map(([file]) => file).join(', ')}; reclassify it`);
      }
    }
  }
  for (const writer of writers) {
    if (!writer.evidence && !entries.has(writer.file)) {
      errors.push(`${writer.file}: writes SQL without an evidence mechanism and is not in docs/compliance/writer-register.json`);
    }
  }
  return { writers, errors };
}

function main() {
  const quiet = process.argv.includes('--quiet');
  const register = JSON.parse(read('docs/compliance/writer-register.json'));
  const sources = new Map(sourceFiles('src').map((file) => [file, read(file)]));
  const { writers, errors } = checkWriters(sources, register);
  for (const error of errors) console.error(`ERROR writers: ${error}`);
  if (!quiet || errors.length) {
    const evidenced = writers.filter(({ evidence }) => evidence).length;
    console.log(`Writers: ${writers.length} files, ${evidenced} with their own evidence, ${register.writers.length} registered${errors.length ? `, ${errors.length} problem(s)` : ''}.`);
  }
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
