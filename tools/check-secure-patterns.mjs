// ============================================================
// Secure-coding pattern ratchet (G5; A.8.28).
//
// docs/secure-coding.md states the patterns. The ones a pattern match can
// check are enforced here:
//
//   SC-01  SQL: no value interpolated after ORDER BY, LIMIT or OFFSET
//   SC-02  Client code: no innerHTML/outerHTML/insertAdjacentHTML/document.write
//   SC-03  Views: no Liquid `| raw` (views auto-escape)
//   SC-04  No eval, new Function or string timers
//   SC-05  No Math.random in Worker code (use crypto)
//
// Existing occurrences are listed per file, with a reason, in
// docs/compliance/secure-patterns.json. A file with more occurrences than its
// allowance fails (a new use needs review); one with fewer fails too, so the
// allowance is lowered and the ratchet stays tight. Each rule also names
// negative tests, which must exist. Vendored *.min.js files are not scanned.
//
// Usage: node tools/check-secure-patterns.mjs [--quiet]
// ============================================================

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTitles } from './registered-tests.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(path.join(rootDir, file), 'utf8');

export const RULES = {
  'SC-01': { files: /^src\/.*\.ts$/, pattern: /\b(?:ORDER BY|LIMIT|OFFSET)\s+\$\{/g },
  'SC-02': { files: /^(src|assets-source)\/.*\.(js|liquid)$/, pattern: /\.(?:innerHTML|outerHTML)\s*=(?!=)|\binsertAdjacentHTML\(|\bdocument\.write(?:ln)?\(/g },
  'SC-03': { files: /^src\/.*\.liquid$/, pattern: /\|\s*raw\b/g },
  'SC-04': { files: /^(src|assets-source)\/.*\.(ts|js|liquid)$/, pattern: /\beval\(|\bnew Function\(|\bset(?:Timeout|Interval)\(\s*['"`]/g },
  'SC-05': { files: /^src\/.*\.ts$/, pattern: /\bMath\.random\(/g },
};

function walk(dir) {
  if (!existsSync(path.join(rootDir, dir))) return [];
  return readdirSync(path.join(rootDir, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (name === 'node_modules' || name === 'generated') return [];
    return statSync(path.join(rootDir, rel)).isDirectory() ? walk(rel) : [rel];
  });
}

/** Occurrences per rule and file: { 'SC-02': { 'src/x.js': 2 } }. */
export function countOccurrences(files) {
  const counts = Object.fromEntries(Object.keys(RULES).map((rule) => [rule, {}]));
  for (const { file, source } of files) {
    if (file.endsWith('.min.js') || /\.test\.ts$/.test(file)) continue;
    for (const [rule, { files, pattern }] of Object.entries(RULES)) {
      if (!files.test(file)) continue;
      const found = source.match(pattern)?.length ?? 0;
      if (found) counts[rule][file] = found;
    }
  }
  return counts;
}

export function checkPatterns(register, counts, { exists, contents }) {
  const errors = [];
  const allowed = Object.fromEntries(Object.keys(RULES).map((rule) => [rule, {}]));
  for (const { rule, file, count, reason } of register.allowances ?? []) {
    if (!RULES[rule]) { errors.push(`allowance names unknown rule ${rule}`); continue; }
    if (typeof reason !== 'string' || reason.trim().length < 10) errors.push(`${rule} ${file}: give a reason`);
    if (allowed[rule][file] !== undefined) errors.push(`${rule} ${file}: listed twice`);
    allowed[rule][file] = count;
  }
  for (const rule of Object.keys(RULES)) {
    for (const [file, found] of Object.entries(counts[rule])) {
      const limit = allowed[rule][file] ?? 0;
      if (found > limit) errors.push(`${rule} ${file}: ${found} occurrence(s), ${limit} allowed. Use the safe pattern in docs/secure-coding.md, or add a reviewed allowance`);
    }
    for (const [file, limit] of Object.entries(allowed[rule])) {
      const found = counts[rule][file] ?? 0;
      if (found < limit) errors.push(`${rule} ${file}: allowance is ${limit} but ${found} remain; lower it to ${found}${found ? '' : ' (remove the entry)'}`);
    }
  }
  const titles = new Map();
  for (const rule of Object.keys(RULES)) {
    const tests = register.rules?.[rule]?.tests ?? [];
    if (!tests.length) errors.push(`${rule}: name at least one negative test`);
    for (const { file, title } of tests) {
      if (!titles.has(file)) titles.set(file, file?.startsWith('test/') && exists(file) ? testTitles(contents(file)) : null);
      if (!titles.get(file)) errors.push(`${rule}: test file ${file} does not exist`);
      else if (!titles.get(file).has(title)) errors.push(`${rule}: ${file} has no test titled "${title}"`);
    }
  }
  return errors;
}

function main() {
  const quiet = process.argv.includes('--quiet');
  const register = JSON.parse(read('docs/compliance/secure-patterns.json'));
  const files = [...walk('src'), ...walk('assets-source')].map((file) => ({ file, source: read(file) }));
  const counts = countOccurrences(files);
  const errors = checkPatterns(register, counts, {
    exists: (file) => typeof file === 'string' && !file.split('/').includes('..') && existsSync(path.join(rootDir, file)),
    contents: read,
  });
  for (const error of errors) console.error(`ERROR secure patterns: ${error}`);
  if (!quiet || errors.length) {
    const total = Object.values(counts).reduce((sum, byFile) => sum + Object.values(byFile).reduce((a, b) => a + b, 0), 0);
    console.log(`Secure patterns: ${Object.keys(RULES).length} rules, ${total} reviewed occurrence(s)${errors.length ? `, ${errors.length} problem(s)` : ''}.`);
  }
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
