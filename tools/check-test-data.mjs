// ============================================================
// Test-data hygiene (G5; A.8.33).
//
// Tests and assessment probes must use synthetic data. This scans them for
// values that look like real secrets or personal data:
//
// - credentials: private keys and the token formats of providers we use;
// - email addresses outside reserved test domains (RFC 2606/6761);
// - US Social Security numbers outside the never-issued ranges.
//
// A line that must keep such a value (a parser test, say) carries the marker
// `test-data: synthetic` with a reason, so the exception is visible in review.
// Detection is a backstop, not proof that every fixture is safe.
//
// Usage: node tools/check-test-data.mjs [--quiet]
// ============================================================

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const quiet = process.argv.includes('--quiet');
const MARKER = 'test-data: synthetic';

const SECRETS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['Slack token', /\bxox[abpors]-[A-Za-z0-9-]{10,}/],
  ['Stripe live key', /\b[rs]k_live_[A-Za-z0-9]{16,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
];
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
const SSN = /(?<![\d-])(\d{3})-(\d{2})-(\d{4})(?![\d-])/g;

/** Reserved for documentation and testing, so never a real mailbox. */
export function isReservedDomain(domain) {
  const d = domain.toLowerCase();
  return /(^|\.)example\.(com|net|org)$/.test(d) || /(^|\.)(example|invalid|test|localhost|local)$/.test(d);
}

/** An SSN the SSA could have issued: not area 000, 666 or 9xx, group 00 or serial 0000. */
export function isIssuableSsn(area, group, serial) {
  return area !== '000' && area !== '666' && area[0] !== '9' && group !== '00' && serial !== '0000';
}

/** Findings for one file's text: [{ line, kind, value }]. */
export function scanText(text) {
  const findings = [];
  text.split('\n').forEach((line, index) => {
    if (line.includes(MARKER)) return;
    const at = index + 1;
    for (const [kind, pattern] of SECRETS) {
      const match = line.match(pattern);
      if (match) findings.push({ line: at, kind, value: `${match[0].slice(0, 12)}…` });
    }
    for (const match of line.matchAll(EMAIL)) {
      if (!isReservedDomain(match[1])) findings.push({ line: at, kind: 'email outside a reserved test domain', value: match[0] });
    }
    for (const match of line.matchAll(SSN)) {
      if (isIssuableSsn(match[1], match[2], match[3])) findings.push({ line: at, kind: 'issuable SSN', value: match[0] });
    }
  });
  return findings;
}

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

/** Tests, test tools and assessment probes. */
export function scannedFiles() {
  const tools = readdirSync(path.join(rootDir, 'tools')).filter((name) => /^test-.*\.mjs$/.test(name)).map((name) => path.join(rootDir, 'tools', name));
  const probes = readdirSync(path.join(rootDir, 'docs/audit/reviews')).filter((name) => name.includes('probes')).map((name) => path.join(rootDir, 'docs/audit/reviews', name));
  return [...walk(path.join(rootDir, 'test')), ...tools, ...probes].filter((file) => /\.(m?[jt]s|json|csv|sql|txt|html|liquid)$/.test(file));
}

function main() {
  const files = scannedFiles();
  const errors = files.flatMap((file) => scanText(readFileSync(file, 'utf8'))
    .map(({ line, kind, value }) => `${path.relative(rootDir, file)}:${line}: ${kind} (${value})`));
  if (errors.length) {
    console.error(`Test data check failed (A.8.33). Use synthetic values, or mark the line "${MARKER}" with a reason:\n  ${errors.join('\n  ')}`);
    process.exitCode = 1;
  } else if (!quiet) {
    console.log(`Test data check passed: ${files.length} files.`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
