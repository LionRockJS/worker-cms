import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { artifactDigest, controlResults, deploymentConfig, releaseRefusals } from './verified-release.mjs';
import { drillRefusals } from './check-release-drill.mjs';

const requiredTest = { file: 'test/security.test.ts', name: 'security > refuses' };
const baseline = {
  controls: [{ id: 'ASC-01', tests: [requiredTest] }],
  profiles: { regulated: { selection: [{ control: 'ASC-01' }] } },
};
const expected = {
  commit: 'a'.repeat(40), artifactDigest: 'b'.repeat(64), profile: 'regulated',
  targetRevision: 1, targetDigest: 'c'.repeat(64), run: '123:1',
};

function evidence(status = 'passed') {
  const testResults = [{ name: path.resolve(requiredTest.file), assertionResults: [
    { ancestorTitles: ['security'], title: 'refuses', status },
  ] }];
  return {
    ...expected,
    testSuite: 'success',
    scans: { dependencyAudit: 'success', codeql: 'success' },
    controls: controlResults(baseline, 'regulated', { testResults, success: true }, process.cwd()),
  };
}

test('accepts matching artifact and target evidence when each required assertion ran and passed', () => {
  assert.deepEqual(releaseRefusals(expected, evidence(), baseline), []);
});

test('refuses skipped or missing tests, missing scan evidence and a mismatched identity', () => {
  assert.match(releaseRefusals(expected, evidence('skipped'), baseline).join('\n'), /required test did not pass/);
  const receipt = evidence();
  receipt.controls = [];
  receipt.testSuite = 'failure';
  receipt.scans.codeql = undefined;
  for (const field of ['commit', 'artifactDigest', 'profile', 'targetRevision', 'targetDigest', 'run']) receipt[field] = 'different';
  const errors = releaseRefusals(expected, receipt, baseline).join('\n');
  for (const field of ['commit', 'artifactDigest', 'profile', 'targetRevision', 'targetDigest', 'run']) {
    assert.match(errors, new RegExp(`mismatched ${field}`));
  }
  assert.match(errors, /Missing successful codeql/);
  assert.match(errors, /Missing successful full test suite result/);
  assert.match(errors, /required test did not pass/);
});

test('hashes artifact contents and relative names and refuses external members', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'w16-artifact-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'worker.js'), 'verified');
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'assets/logo.txt'), 'logo');
  const digest = artifactDigest(dir);
  assert.equal(digest, '8d64535d91adbe123c50534c85f483c3aec5972650547a213a406f4265b486dc');
  writeFileSync(path.join(dir, 'worker.js'), 'modified');
  assert.notEqual(artifactDigest(dir), digest);
  symlinkSync('worker.js', path.join(dir, 'outside'));
  assert.throws(() => artifactDigest(dir), /Unsupported artifact member/);
});

test('does not accept a config for a different runtime profile or another build entry point', () => {
  const config = {
    name: 'cms-fixture', vars: { REGULATED_MODE: 'true' },
    assets: { binding: 'VIEWS' }, version_metadata: { binding: 'CF_VERSION_METADATA' },
  };
  assert.equal(deploymentConfig(config, 'regulated').main, 'worker/index.js');
  assert.throws(() => deploymentConfig(config, 'ordinary'), /REGULATED_MODE/);
  assert.throws(() => deploymentConfig({ ...config, build: { command: 'npm run build' } }, 'regulated'), /resolved target config/);
});

test('requires a matching deployed version and correlated acknowledgements within the response window', () => {
  const version = '03d0b8df-d275-4a8e-98e7-9645f4b55441';
  const runtime = { profile: expected.profile, commit: expected.commit, versionId: version,
    source: 'cms-example', drillId: 'f66cc869-cdb7-468d-8181-a9ef4842b18c',
    sentAt: '2026-11-30T00:00:00.000Z', receivedAt: '2026-11-30T00:00:01.000Z' };
  const operator = { source: runtime.source, drillId: runtime.drillId,
    acknowledgedAt: '2026-11-30T00:00:50.000Z', reference: 'DRILL-1' };
  assert.deepEqual(drillRefusals(expected, version, runtime, operator, 60), []);
  assert.match(drillRefusals(expected, version, runtime, null, 60).join('\n'), /operator acknowledgement/);
  assert.match(drillRefusals(expected, version, runtime, operator, 30).join('\n'), /response window/);
  assert.match(drillRefusals(expected, version, { ...runtime, versionId: 'other' }, operator, 60).join('\n'), /release mismatch/);
});
