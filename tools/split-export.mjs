// ============================================================
// Make a D1 export importable when rows exceed D1's statement limit
// (W11; A.8.13, A.5.30).
//
// `wrangler d1 export` writes one INSERT per row, whatever its size, but D1
// refuses a statement over 100 kB, so the import of a row holding a large
// value fails with SQLITE_TOOBIG. This rewrites only those INSERTs: their
// largest literals go into a scratch table in pieces, and the INSERT reads
// them back whole. The row is still written by one statement, so CHECK
// constraints and triggers see the complete value. Everything else is copied
// byte for byte, and the scratch table is dropped at the end.
//
// The output holds every row, personal data included, like the export itself:
// it is created readable by the owner only, never over an existing file. Keep
// it in the restricted evidence system and delete it with the export.
//
// Usage: node tools/split-export.mjs --file <export.sql> --out <split.sql>
// Then:  npx wrangler d1 execute <database> --remote --file <split.sql>
// ============================================================

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** D1 refuses a statement over 100,000 bytes. */
export const MAX_STATEMENT_BYTES = 100_000;
/** Bytes of one piece as written, leaving room for the INSERT around it. */
const PIECE_BYTES = 90_000;
const SCRATCH = 'restore_pieces';

const bytes = (text) => Buffer.byteLength(text, 'utf8');

/** Top-level statements as [start, end) offsets. Quotes and comments may hold semicolons. */
function* statements(sql) {
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const char = sql[i];
    if (char === "'" || char === '"' || char === '`') {
      // A doubled quote reads as two adjacent strings, which ends in the same place.
      const close = sql.indexOf(char, i + 1);
      if (close < 0) throw new Error(`Unterminated ${char} at offset ${i}: the export is incomplete`);
      i = close + 1;
    } else if (char === '-' && sql[i + 1] === '-') {
      const newline = sql.indexOf('\n', i);
      i = newline < 0 ? sql.length : newline + 1;
    } else if (char === ';') {
      yield [start, ++i];
      start = i;
    } else i++;
  }
  if (start < sql.length) yield [start, sql.length];
}

/** String and blob literals of one INSERT, as { start, end, blob } offsets. */
function literals(statement) {
  const found = [];
  let i = 0;
  while (i < statement.length) {
    const char = statement[i];
    if (char === '"' || char === '`') { i = statement.indexOf(char, i + 1) + 1; continue; }
    if (char !== "'") { i++; continue; }
    const blob = /[xX]/.test(statement[i - 1] ?? '') && !/\w/.test(statement[i - 2] ?? '');
    let end = i + 1;
    for (;;) {
      end = statement.indexOf("'", end) + 1;
      if (statement[end] !== "'") break;
      end++;
    }
    found.push({ start: blob ? i - 1 : i, end, blob });
    i = end;
  }
  return found;
}

/** The value cut into quoted pieces, never inside a character or an escaped quote. */
function pieces(value) {
  const result = [];
  let piece = '';
  let size = 0;
  for (const char of value) {
    const written = char === "'" ? "''" : char;
    const width = bytes(written);
    if (size + width > PIECE_BYTES) { result.push(piece); piece = ''; size = 0; }
    piece += written;
    size += width;
  }
  result.push(piece);
  return result.map((text) => `'${text}'`);
}

/** { sql, split }: the export with every oversized INSERT rewritten, and how many were. */
export function splitExport(sql) {
  if (sql.includes(SCRATCH)) throw new Error(`The export already mentions ${SCRATCH}; it looks split already`);
  const output = [];
  let values = 0;
  let split = 0;
  for (const [start, end] of statements(sql)) {
    const statement = sql.slice(start, end);
    // UTF-8 takes at most three bytes per UTF-16 unit, so most rows skip the count.
    if (statement.length * 3 <= MAX_STATEMENT_BYTES || bytes(statement) <= MAX_STATEMENT_BYTES) { output.push(statement); continue; }
    if (!/^\s*INSERT\s/i.test(statement)) {
      throw new Error(`A statement over ${MAX_STATEMENT_BYTES} bytes is not an INSERT: ${statement.trim().slice(0, 60)}`);
    }
    if (!split++) output.push(`\nCREATE TABLE ${SCRATCH} (value_id INTEGER NOT NULL, piece INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (value_id, piece));`);
    const moved = [];
    let size = bytes(statement);
    for (const literal of literals(statement).sort((a, b) => (b.end - b.start) - (a.end - a.start))) {
      if (size <= PIECE_BYTES) break;
      const text = statement.slice(literal.start, literal.end);
      const value = literal.blob ? text.slice(2, -1) : text.slice(1, -1).replaceAll("''", "'");
      values++;
      pieces(value).forEach((piece, index) => output.push(`\nINSERT INTO ${SCRATCH} VALUES(${values},${index},${piece});`));
      const whole = `(SELECT group_concat(content, '' ORDER BY piece) FROM ${SCRATCH} WHERE value_id = ${values})`;
      const replacement = literal.blob ? `unhex(${whole})` : whole;
      moved.push({ ...literal, replacement });
      size += bytes(replacement) - bytes(text);
    }
    let rewritten = statement;
    for (const { start: from, end: to, replacement } of moved.sort((a, b) => b.start - a.start)) {
      rewritten = rewritten.slice(0, from) + replacement + rewritten.slice(to);
    }
    if (bytes(rewritten) > MAX_STATEMENT_BYTES) throw new Error(`Cannot bring this INSERT under ${MAX_STATEMENT_BYTES} bytes: ${statement.trim().slice(0, 60)}`);
    output.push(rewritten);
  }
  if (split) output.push(`\nDROP TABLE ${SCRATCH};\n`);
  return { sql: output.join(''), split };
}

function main() {
  const option = (name) => { const index = process.argv.indexOf(name); return index > 0 ? process.argv[index + 1] : undefined; };
  const [file, out] = [option('--file'), option('--out')];
  if (!file || !out) throw new Error('Usage: node tools/split-export.mjs --file <export.sql> --out <split.sql>');
  const { sql, split } = splitExport(readFileSync(file, 'utf8'));
  writeFileSync(out, sql, { mode: 0o600, flag: 'wx' });
  console.log(`${split} oversized INSERT(s) split; wrote ${path.basename(out)}. It holds personal data: delete it with the export.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
