import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyVulnerabilityPolicy, auditFindings, cycloneDx, deployedCommit, exceptionErrors,
  licenseAllowed, licenseDenied, licenseErrors, lockPackages, renderNotices,
} from './check-dependencies.mjs';

const policy = (exceptions = []) => ({
  vulnerabilities: { block: { shipped: ['critical', 'high'], tooling: ['critical'] }, fixWindowDays: { critical: 7, high: 30, moderate: 90, low: 180 }, maxExceptionDays: 90 },
  licenses: { shipped: ['MIT', 'ISC', 'Apache-2.0'], toolingDenied: ['GPL-3.0', 'AGPL-3.0'] },
  exceptions,
});
const lock = {
  name: 'worker-cms', version: '0.1.0',
  packages: {
    '': { name: 'worker-cms' },
    'assets-source': { name: 'worker-cms-admin-assets' },
    'node_modules/worker-cms-admin-assets': { resolved: 'assets-source', link: true },
    'node_modules/hono': { version: '4.0.0', license: 'MIT', integrity: 'sha512-AAAA' },
    'node_modules/@scope/lib': { version: '1.0.0', license: '(MPL-2.0 OR Apache-2.0)' },
    'node_modules/sharp': { version: '0.1.0', license: 'Apache-2.0 AND LGPL-3.0-or-later', dev: true },
    'node_modules/a/node_modules/b': { version: '2.0.0', license: 'ISC', devOptional: true },
  },
};
const packages = lockPackages(lock);

test('reads third-party packages from the lockfile and marks what ships', () => {
  assert.deepEqual(packages.map(({ name, shipped }) => [name, shipped]), [['hono', true], ['@scope/lib', true], ['sharp', false], ['b', false]]);
});

test('evaluates SPDX expressions against the licence policy', () => {
  assert.equal(licenseAllowed('(MPL-2.0 OR Apache-2.0)', ['MIT', 'Apache-2.0']), true);
  assert.equal(licenseAllowed('MIT AND GPL-3.0', ['MIT']), false);
  assert.equal(licenseAllowed(null, ['MIT']), false);
  assert.equal(licenseDenied('GPL-3.0-or-later', ['GPL-3.0']), true);
  assert.equal(licenseDenied('Apache-2.0 AND LGPL-3.0-or-later', ['GPL-3.0']), false);
});

test('shipped packages need an allowed licence; tooling only avoids denied ones', () => {
  assert.deepEqual(licenseErrors(packages, policy()), []);
  const gpl = lockPackages({ packages: { 'node_modules/x': { version: '1.0.0', license: 'GPL-3.0-only' }, 'node_modules/y': { version: '1.0.0', dev: true } } });
  assert.deepEqual(licenseErrors(gpl, policy()).map((error) => error.split(' ')[0]), ['x@1.0.0', 'y@1.0.0']);
  assert.deepEqual(licenseErrors(gpl, policy([{ kind: 'license', package: 'x' }, { kind: 'license', package: 'y' }])), []);
});

test('exceptions are owned, reasoned and time-bounded', () => {
  const ok = { id: 'EX-1', kind: 'vulnerability', advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'Not reachable from the Worker', owner: 'security-lead', created: '2026-11-20', expires: '2027-01-15' };
  assert.deepEqual(exceptionErrors(policy([ok]), '2026-12-01'), []);
  assert.match(exceptionErrors(policy([ok]), '2027-01-16').join(), /expired on 2027-01-15/);
  assert.match(exceptionErrors(policy([{ ...ok, expires: '2027-06-01' }]), '2026-12-01').join(), /longer than 90 days/);
  assert.match(exceptionErrors(policy([{ ...ok, owner: '' }]), '2026-12-01').join(), /owner is required/);
});

const report = {
  vulnerabilities: {
    hono: { severity: 'high', nodes: ['node_modules/hono'], via: [{ source: 1, url: 'https://github.com/advisories/GHSA-hono-high-0001', severity: 'high', title: 'Header injection' }] },
    sharp: { severity: 'high', nodes: ['node_modules/sharp'], via: [{ source: 2, url: 'https://github.com/advisories/GHSA-shrp-high-0002', severity: 'high', title: 'Overflow' }] },
    b: { severity: 'critical', nodes: ['node_modules/a/node_modules/b'], via: ['a'] },
  },
};

test('blocks high findings in shipped packages but only critical ones in tooling', () => {
  const findings = auditFindings(report, packages);
  assert.deepEqual(findings.map(({ package: name, advisory, scope }) => [name, advisory, scope]), [
    ['hono', 'GHSA-hono-high-0001', 'shipped'], ['sharp', 'GHSA-shrp-high-0002', 'tooling'],
  ]);
  const { blocking, reported, stale } = applyVulnerabilityPolicy(findings, policy());
  assert.deepEqual(blocking.map(({ package: name }) => name), ['hono']);
  assert.deepEqual(reported.map(({ package: name, fixWithinDays }) => [name, fixWithinDays]), [['sharp', 30]]);
  assert.deepEqual(stale, []);
});

test('an exception unblocks its finding, and one matching nothing is stale', () => {
  const findings = auditFindings(report, packages);
  const covering = { id: 'EX-1', kind: 'vulnerability', advisory: 'GHSA-hono-high-0001' };
  const unused = { id: 'EX-2', kind: 'vulnerability', package: 'left-pad' };
  const { blocking, reported, stale } = applyVulnerabilityPolicy(findings, policy([covering, unused]));
  assert.deepEqual(blocking, []);
  assert.equal(reported.find(({ package: name }) => name === 'hono').exception, 'EX-1');
  assert.deepEqual(stale.map(({ id }) => id), ['EX-2']);
});

test('renders notices and an SBOM for shipped packages only', () => {
  const notices = renderNotices(packages, (pkg) => `${pkg.name} licence text`);
  assert.match(notices, /## @scope\/lib\n[\s\S]*## hono\n/);
  assert.doesNotMatch(notices, /4\.0\.0/);
  assert.doesNotMatch(notices, /sharp/);
  const sbom = cycloneDx(lock, packages, { commit: 'abc1234', timestamp: '2026-12-01T00:00:00.000Z' });
  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.deepEqual(sbom.components.map(({ purl }) => purl), ['pkg:npm/hono@4.0.0', 'pkg:npm/%40scope/lib@1.0.0']);
  assert.deepEqual(sbom.components[0].hashes, [{ alg: 'SHA-512', content: '000000' }]);
  assert.deepEqual(sbom.metadata.component.properties, [{ name: 'git:commit', value: 'abc1234' }]);
});

test('finds the commit the Worker runs from its deployment and version tag', () => {
  const deployments = [
    { created_on: '2026-11-01T00:00:00Z', versions: [{ version_id: 'v-old', percentage: 100 }] },
    { created_on: '2026-11-30T00:00:00Z', versions: [{ version_id: 'v-canary', percentage: 10 }, { version_id: 'v-main', percentage: 90 }] },
  ];
  const versions = [
    { id: 'v-main', annotations: { 'workers/tag': 'e877a5dcb0f0' } },
    { id: 'v-canary', annotations: { 'workers/tag': 'not-a-commit' } },
  ];
  assert.deepEqual(deployedCommit(deployments, versions), { versionId: 'v-main', commit: 'e877a5dcb0f0' });
  assert.deepEqual(deployedCommit([deployments[1]], [{ id: 'v-main', annotations: {} }]), { versionId: 'v-main', commit: null });
});
