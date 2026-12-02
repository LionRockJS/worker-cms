// ============================================================
// Dependency policy check (G1; A.5.7, A.5.21, A.5.32, A.5.36, A.8.8).
//
// One check over package-lock.json and docs/compliance/dependency-policy.json:
//
//   (default)   offline: exception register (owner, reason, expiry no more
//               than maxExceptionDays, not expired); licence policy for
//               shipped packages and tooling; THIRD_PARTY_NOTICES.md is current.
//   --audit     also runs `npm audit` and blocks findings at the policy's
//               severities, unless an unexpired exception covers them. An
//               exception that matches no finding fails, so it is removed.
//   --deployed -c <config>
//               reads which commit the named Worker runs (its version tag,
//               set by npm run deploy), audits that commit's lockfile, and
//               lists each finding with whether HEAD still has it and whether
//               an exception covers it: the triage list for what is live.
//               Recorded in .audit/ like the other privileged tools.
//   --notices   rewrites THIRD_PARTY_NOTICES.md.
//   --sbom <file>  writes a CycloneDX 1.5 SBOM of the shipped packages.
//
// Usage: node tools/check-dependencies.mjs [--audit | --deployed -c <config> | --notices | --sbom <file>] [--quiet]
// ============================================================

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeTarget, requireExplicitConfig, resolveTarget, withUtilityRecord } from './privileged-utility.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(path.join(rootDir, file), 'utf8');
const NOTICES = 'THIRD_PARTY_NOTICES.md';
const DAY = 86_400_000;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/** Third-party packages in a v2/v3 lockfile; workspace links and their sources are skipped. */
export function lockPackages(lock) {
  return Object.entries(lock.packages ?? {})
    .filter(([key, entry]) => key.includes('node_modules/') && !entry.link)
    .map(([key, entry]) => ({
      path: key,
      name: entry.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length),
      version: entry.version,
      license: entry.license ?? null,
      integrity: entry.integrity ?? null,
      shipped: !entry.dev && !entry.devOptional,
    }));
}

/** Whether an SPDX expression can be satisfied with allowed licences only. */
export function licenseAllowed(expression, allowed) {
  if (!expression) return false;
  const alternatives = expression.replace(/[()]/g, '').split(/\s+OR\s+/i);
  return alternatives.some((alternative) => alternative.split(/\s+AND\s+/i).every((id) => allowed.includes(id.trim())));
}

/** Whether any licence in the expression is on the tooling deny list (GPL-3.0 matches GPL-3.0-or-later, not LGPL). */
export function licenseDenied(expression, denied) {
  return (expression ?? '').replace(/[()]/g, '').split(/\s+(?:OR|AND)\s+/i)
    .some((id) => denied.some((deny) => id.trim() === deny || id.trim().startsWith(`${deny}-`) || id.trim() === `${deny}+`));
}

const excepted = (exceptions, kind, match) => exceptions.find((exception) => exception.kind === kind && match(exception));

export function exceptionErrors(policy, today) {
  const errors = [];
  for (const [index, exception] of (policy.exceptions ?? []).entries()) {
    const where = `exception ${exception.id ?? index}`;
    if (!['vulnerability', 'license'].includes(exception.kind)) errors.push(`${where}: kind must be vulnerability or license`);
    if (exception.kind === 'vulnerability' && !exception.advisory && !exception.package) errors.push(`${where}: name the advisory or package`);
    if (exception.kind === 'license' && !exception.package) errors.push(`${where}: name the package`);
    for (const field of ['reason', 'owner']) {
      if (typeof exception[field] !== 'string' || !exception[field].trim()) errors.push(`${where}: ${field} is required`);
    }
    const created = Date.parse(exception.created ?? '');
    const expires = Date.parse(exception.expires ?? '');
    if (!Number.isFinite(created) || !Number.isFinite(expires)) { errors.push(`${where}: created and expires must be dates`); continue; }
    if (expires < Date.parse(today)) errors.push(`${where}: expired on ${exception.expires}; fix it or renew with a new review`);
    if ((expires - created) / DAY > policy.vulnerabilities.maxExceptionDays) errors.push(`${where}: runs longer than ${policy.vulnerabilities.maxExceptionDays} days`);
  }
  return errors;
}

export function licenseErrors(packages, policy) {
  const errors = [];
  const exceptions = policy.exceptions ?? [];
  for (const pkg of packages) {
    const covered = excepted(exceptions, 'license', (exception) => exception.package === pkg.name);
    if (covered) continue;
    if (pkg.shipped && !licenseAllowed(pkg.license, policy.licenses.shipped)) {
      errors.push(`${pkg.name}@${pkg.version} ships under ${pkg.license ?? 'no declared licence'}, which the shipped-licence policy does not allow`);
    } else if (!pkg.shipped && (!pkg.license || licenseDenied(pkg.license, policy.licenses.toolingDenied))) {
      errors.push(`${pkg.name}@${pkg.version} (tooling) is under ${pkg.license ?? 'no declared licence'}`);
    }
  }
  return errors;
}

/** Advisory findings from `npm audit --json`, one per advisory and package. */
export function auditFindings(report, packages) {
  const shippedPaths = new Set(packages.filter(({ shipped }) => shipped).map(({ path: p }) => p));
  const findings = [];
  for (const [name, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
    const shipped = (vulnerability.nodes ?? []).some((node) => shippedPaths.has(node));
    for (const via of vulnerability.via ?? []) {
      if (typeof via !== 'object') continue;
      const advisory = via.url?.match(/GHSA-[a-z0-9-]+/i)?.[0] ?? String(via.source);
      findings.push({ package: name, advisory, severity: via.severity ?? vulnerability.severity, title: via.title ?? '', range: via.range ?? '', scope: shipped ? 'shipped' : 'tooling' });
    }
  }
  return findings;
}

/** { blocking, reported, stale } for findings under the policy. */
export function applyVulnerabilityPolicy(findings, policy) {
  const exceptions = (policy.exceptions ?? []).filter(({ kind }) => kind === 'vulnerability');
  const matches = (exception, finding) => (!exception.advisory || exception.advisory === finding.advisory) && (!exception.package || exception.package === finding.package);
  const used = new Set();
  const blocking = [];
  const reported = [];
  for (const finding of findings) {
    const exception = exceptions.find((candidate) => matches(candidate, finding));
    if (exception) used.add(exception);
    const entry = { ...finding, exception: exception?.id ?? null, fixWithinDays: policy.vulnerabilities.fixWindowDays[finding.severity] ?? null };
    if (!exception && policy.vulnerabilities.block[finding.scope].includes(finding.severity)) blocking.push(entry);
    else reported.push(entry);
  }
  return { blocking, reported, stale: exceptions.filter((exception) => !used.has(exception)) };
}

const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;

/** THIRD_PARTY_NOTICES.md for the shipped packages, from their installed licence files. */
export function renderNotices(packages, licenseText) {
  // Keyed by name and licence, not version, so a routine version bump (a
  // Dependabot pull request) leaves the file current unless the licence changes.
  const byName = new Map();
  for (const pkg of packages.filter(({ shipped }) => shipped)) {
    const section = `## ${pkg.name}\n\nLicense: ${pkg.license}\n\n\`\`\`\n${licenseText(pkg).trim()}\n\`\`\`\n`;
    if (!byName.get(pkg.name)?.includes(section)) byName.set(pkg.name, [...(byName.get(pkg.name) ?? []), section]);
  }
  const sections = [...byName.keys()].sort((a, b) => a.localeCompare(b)).flatMap((name) => byName.get(name));
  return `# Third-party notices\n\nThe CMS Worker and its browser assets include the packages below. Generated by \`npm run build:notices\` from package-lock.json and the installed licence files; \`npm test\` fails when it is out of date.\n\n${sections.join('\n')}`;
}

function installedLicense(pkg) {
  const dir = path.join(rootDir, pkg.path);
  if (!existsSync(path.join(dir, 'package.json'))) throw new Error(`${pkg.name}@${pkg.version} is not installed at ${pkg.path}; run npm ci`);
  const file = readdirSync(dir).find((name) => LICENSE_FILE.test(name));
  if (file) return readFileSync(path.join(dir, file), 'utf8');
  // Some packages publish no licence file; record what the package declares.
  const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name;
  const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
  return [`The package publishes no licence file. It declares the ${pkg.license} licence.`,
    author && `Author: ${author}`, repository && `Source: ${repository}`].filter(Boolean).join('\n');
}

/** A CycloneDX 1.5 JSON SBOM of the shipped packages. */
export function cycloneDx(lock, packages, { commit = null, timestamp = new Date().toISOString() } = {}) {
  const hash = (integrity) => {
    const match = integrity?.match(/^sha512-(.+)$/);
    return match ? [{ alg: 'SHA-512', content: Buffer.from(match[1], 'base64').toString('hex') }] : [];
  };
  const purl = (pkg) => `pkg:npm/${pkg.name.startsWith('@') ? `%40${pkg.name.slice(1)}` : pkg.name}@${pkg.version}`;
  return {
    bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
    metadata: {
      timestamp,
      component: { type: 'application', name: lock.name, version: lock.version ?? '0.0.0', ...(commit ? { properties: [{ name: 'git:commit', value: commit }] } : {}) },
    },
    components: packages.filter(({ shipped }) => shipped).map((pkg) => ({
      type: 'library', name: pkg.name, version: pkg.version, purl: purl(pkg), 'bom-ref': purl(pkg),
      licenses: pkg.license ? [{ expression: pkg.license }] : [], hashes: hash(pkg.integrity),
    })),
  };
}

/** The commit the Worker runs: the tag on the version with the largest share of the latest deployment. */
export function deployedCommit(deployments, versions) {
  const latest = [...deployments].sort((a, b) => String(b.created_on).localeCompare(String(a.created_on)))[0];
  const main = [...(latest?.versions ?? [])].sort((a, b) => (b.percentage ?? 0) - (a.percentage ?? 0))[0];
  const version = versions.find(({ id }) => id === main?.version_id);
  const tag = version?.annotations?.['workers/tag'] ?? null;
  return { versionId: main?.version_id ?? null, commit: /^[0-9a-f]{7,40}$/.test(tag ?? '') ? tag : null };
}

function runAudit(cwd, packageLockOnly = false) {
  const result = spawnSync(npm, ['audit', '--json', ...(packageLockOnly ? ['--package-lock-only'] : [])], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const report = JSON.parse(result.stdout || 'null');
  if (!report || report.error) throw new Error(`npm audit failed: ${report?.error?.summary ?? result.stderr.split('\n')[0]}`);
  return report;
}

function wranglerJson(args) {
  return JSON.parse(execFileSync('npx', ['wrangler', ...args, '--json'], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
}

function auditCommit(commit) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cms-deployed-'));
  try {
    for (const file of ['package.json', 'package-lock.json', 'assets-source/package.json']) {
      const content = spawnSync('git', ['show', `${commit}:${file}`], { cwd: rootDir, encoding: 'utf8' });
      if (content.status !== 0) continue;
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content.stdout);
    }
    return { lock: JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8')), report: runAudit(dir, true) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const quiet = args.includes('--quiet');
  const policy = JSON.parse(read('docs/compliance/dependency-policy.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const packages = lockPackages(lock);
  const today = new Date().toISOString().slice(0, 10);

  if (args.includes('--notices')) {
    writeFileSync(path.join(rootDir, NOTICES), renderNotices(packages, installedLicense));
    console.log(`Wrote ${NOTICES}.`);
    return;
  }
  if (args.includes('--sbom')) {
    const out = args[args.indexOf('--sbom') + 1];
    if (!out) throw new Error('--sbom needs an output file');
    const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: rootDir, encoding: 'utf8' }).stdout.trim() || null;
    writeFileSync(out, `${JSON.stringify(cycloneDx(lock, packages, { commit }), null, 2)}\n`);
    console.log(`Wrote a CycloneDX SBOM of ${packages.filter(({ shipped }) => shipped).length} shipped packages to ${out}.`);
    return;
  }

  const errors = [...exceptionErrors(policy, today), ...licenseErrors(packages, policy)];
  try {
    if (read(NOTICES) !== renderNotices(packages, installedLicense)) errors.push(`${NOTICES} is out of date; run npm run build:notices`);
  } catch (error) {
    errors.push(error.code === 'ENOENT' ? `${NOTICES} is missing; run npm run build:notices` : error.message);
  }

  if (args.includes('--audit')) {
    const { blocking, reported, stale } = applyVulnerabilityPolicy(auditFindings(runAudit(rootDir), packages), policy);
    for (const finding of blocking) errors.push(`${finding.severity} ${finding.advisory} in ${finding.package} (${finding.scope}): ${finding.title}. Fix within ${finding.fixWithinDays} days or add a reviewed exception`);
    for (const exception of stale) errors.push(`exception ${exception.id} matches no current finding; remove it`);
    for (const finding of reported) console.log(`REVIEW ${finding.severity} ${finding.advisory} in ${finding.package} (${finding.scope})${finding.exception ? `, excepted by ${finding.exception}` : `, fix within ${finding.fixWithinDays} days`}`);
  }

  if (args.includes('--deployed')) {
    const config = requireExplicitConfig(args, 'npm run check:dependencies -- --deployed -c <wrangler config>');
    const target = await resolveTarget(config);
    console.log(describeTarget(target));
    await withUtilityRecord({ tool: 'check-dependencies', action: 'audit deployed version', target, args }, () => {
      const { versionId, commit } = deployedCommit(wranglerJson(['deployments', 'list', '-c', config]), wranglerJson(['versions', 'list', '-c', config]));
      if (!commit) throw new Error(`The deployed version ${versionId ?? '(none)'} has no commit tag; it was not deployed through npm run deploy`);
      const deployed = auditCommit(commit);
      const current = new Set(auditFindings(runAudit(rootDir, true), packages).map((finding) => `${finding.advisory} ${finding.package}`));
      const { blocking, reported } = applyVulnerabilityPolicy(auditFindings(deployed.report, lockPackages(deployed.lock)), policy);
      console.log(`Deployed version ${versionId} runs commit ${commit}: ${blocking.length + reported.length} finding(s).`);
      for (const finding of [...blocking, ...reported]) {
        const state = current.has(`${finding.advisory} ${finding.package}`) ? 'still in HEAD' : 'fixed in HEAD, redeploy';
        console.log(`TRIAGE ${finding.severity} ${finding.advisory} in ${finding.package} (${finding.scope}): ${state}${finding.exception ? `, excepted by ${finding.exception}` : ''}`);
      }
      if (blocking.length) errors.push(`${blocking.length} blocking finding(s) in the deployed version`);
    });
  }

  for (const error of errors) console.error(`ERROR dependencies: ${error}`);
  if (!quiet || errors.length) {
    const shipped = packages.filter(({ shipped }) => shipped).length;
    console.log(`Dependencies: ${shipped} shipped, ${packages.length - shipped} tooling, ${(policy.exceptions ?? []).length} exception(s)${errors.length ? `, ${errors.length} problem(s)` : ''}.`);
  }
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(`\n${error.message}`); process.exitCode = 1; });
}
