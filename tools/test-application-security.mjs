import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { baselineDigest, checkDiscovery, validateBaseline } from './check-application-security.mjs';

const read = (name) => JSON.parse(readFileSync(new URL(`../docs/compliance/${name}.json`, import.meta.url)));
const readFeatures = () => JSON.parse(readFileSync(new URL('../cms.features.json', import.meta.url))).features;

function fixture() {
  const baseline = read('application-security-baseline');
  const { assets } = read('asset-inventory');
  const { controls: annex } = read('control-register');
  for (const asset of assets) asset.owner = 'asset-owner';
  for (const control of baseline.controls) {
    Object.assign(control, { owner: 'control-owner', reviewer: 'independent-reviewer', reviewDue: '2027-02-01' });
  }
  for (const risk of baseline.risks) risk.owner = 'risk-owner';
  const features = { ...readFeatures(), audit: true, publish: true };
  const digest = baselineDigest(baseline, assets, features, annex);
  const authorities = { library: ['security-lead'], ordinary: ['application-owner'], regulated: ['application-owner'] };
  const approvals = Object.entries(authorities).map(([scope, [by]]) => ({
    scope, by, digest, on: '2026-11-30', evidence: 'fixture-review-record',
  }));
  return { baseline, assets, annex, features, reviews: { authorities, approvals }, today: '2026-12-01', sourceExists: () => true };
}

test('ordinary and regulated targets each accept review of their current revision', () => {
  for (const profile of ['ordinary', 'regulated']) {
    assert.deepEqual(validateBaseline({ ...fixture(), profile }), []);
  }
});

test('an approved target requires the matching profile, revision and authorized reviewer', () => {
  const input = { ...fixture(), profile: 'regulated' };
  const approval = input.reviews.approvals.find(({ scope }) => scope === 'regulated');
  approval.scope = 'ordinary';
  assert.match(validateBaseline(input).join('\n'), /regulated: missing current authorized target approval/);
  approval.scope = 'regulated';
  approval.by = 'untrusted';
  assert.match(validateBaseline(input).join('\n'), /regulated: missing current authorized target approval/);
  approval.by = 'application-owner';
  input.baseline.revision++;
  assert.match(validateBaseline(input).join('\n'), /missing current authorized target approval/);
});

test('draft validation rejects unknown assets, duplicate IDs, untreated risks, and expired decisions', () => {
  const input = fixture();
  const [session, publication] = input.baseline.risks;
  input.baseline.controls.push(input.baseline.controls[0]);
  session.assets = ['unknown'];
  session.treatment = {};
  publication.treatment = { acceptance: { by: 'risk-owner', rationale: 'test', on: '2026-11-29', expires: input.today } };
  const errors = validateBaseline(input).join('\n');
  for (const error of ['duplicate ID', 'unknown asset', 'specify control treatment', 'expired risk acceptance']) {
    assert.match(errors, new RegExp(error));
  }
});

test('a current residual risk acceptance needs its own authorized review', () => {
  const input = { ...fixture(), profile: 'ordinary' };
  const risk = {
    ...input.baseline.risks[0],
    id: 'RISK-99',
    profiles: ['ordinary'],
    treatment: { acceptance: { by: 'risk-approver', rationale: 'Fixture residual risk', on: '2026-11-30', expires: '2027-01-01' } },
  };
  input.baseline.risks.push(risk);
  const digest = baselineDigest(input.baseline, input.assets, input.features, input.annex);
  for (const approval of input.reviews.approvals) approval.digest = digest;
  assert.match(validateBaseline(input).join('\n'), /missing authorized acceptance for RISK-99/);

  input.reviews.authorities.risk = ['risk-approver'];
  input.reviews.approvals.push({
    scope: 'risk', risk: risk.id, by: 'risk-approver', on: '2026-11-30', digest, evidence: 'fixture-risk-review',
  });
  assert.deepEqual(validateBaseline(input), []);
});

test('approval rejects an unowned asset, unowned control and overdue review', () => {
  const input = { ...fixture(), profile: 'ordinary' };
  input.assets.find(({ id }) => id === 'table:DB.sessions').owner = null;
  Object.assign(input.baseline.controls[0], { owner: null, reviewDue: '2026-11-30' });
  const errors = validateBaseline(input).join('\n');
  assert.match(errors, /needs a named owner/);
  assert.match(errors, /requires a named owner and independent reviewer/);
  assert.match(errors, /overdue review date/);
});

test('required selections and the regulated audit feature cannot be omitted', () => {
  const input = fixture();
  input.features.audit = false;
  assert.match(validateBaseline(input).join('\n'), /regulated: ASC-03 requires disabled feature/);
  input.features.audit = true;
  input.baseline.profiles.regulated.selection.pop();
  assert.match(validateBaseline(input).join('\n'), /regulated: missing required selection ASC-03/);
});

test('discovery requires the exact suite, test name and file', () => {
  const [control] = fixture().baseline.controls;
  const discoveries = control.tests.map(({ file, name }) => ({ file: fileURLToPath(new URL(`../${file}`, import.meta.url)), name }));
  assert.deepEqual(checkDiscovery([control], discoveries), []);
  discoveries[0].name = 'another suite > refuses a refresh token presented as the access token';
  assert.match(checkDiscovery([control], discoveries).join('\n'), /ASC-01: undiscoverable test/);
});
