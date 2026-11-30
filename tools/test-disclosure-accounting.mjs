import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openLedger, prepareAccounting, recordDisclosure, recordResponse } from './disclosure-accounting.mjs';

const cli = fileURLToPath(new URL('./disclosure-accounting.mjs', import.meta.url));
const tenant = 'staging-blue';
const base = {
  tenant, subject: 'person-1', reference: 'disclosure-1', disclosedOn: '2026-01-10',
  recipient: 'Example recipient', address: '123 Test Street', description: 'Synthetic record',
  purpose: 'Example purpose', disposition: 'include',
  evidence: { source: 'manual', sourceId: 'manual-1', reviewRef: 'review-1' },
};
const request = {
  tenant, subject: base.subject, reference: 'request-1', from: '2026-01-01', through: '2026-01-31',
  receivedAt: '2026-02-01T00:00:00.000Z', coverageRef: 'coverage-1',
};

function directory(t) {
  const temp = mkdtempSync(path.join(tmpdir(), 'cms-w17-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return path.join(temp, 'ledger');
}

function ledger(t) {
  const db = openLedger(directory(t), tenant, true);
  t.after(() => db.close());
  return db;
}

function publication(id, result = 'returned') {
  const detail = { destination: 'adapter-1', operation: 'page', delivery_id: id };
  return {
    source: 'publication', reviewRef: 'review-publish',
    intent: { action: 'publish.delivery-intent', outcome: 'success', event_id: `${id}-intent`, target_id: id,
      occurred_at: '2026-01-10T06:00:00.000Z', detail: JSON.stringify({ ...detail, phase: 'intent' }) },
    outcome: { action: 'publish.delivery-outcome', outcome: 'success', event_id: `${id}-outcome`, target_id: id,
      occurred_at: '2026-01-10T06:00:01.000Z', detail: { ...detail, phase: 'outcome', result } },
  };
}

test('accounts for confirmed and manual disclosures once and preserves the response snapshot', (t) => {
  const db = ledger(t);
  recordDisclosure(db, base);
  recordDisclosure(db, base);
  const transfer = { ...base, reference: 'delivery-1', recipient: 'Other recipient', evidence: publication('attempt-1') };
  recordDisclosure(db, transfer);
  recordDisclosure(db, { ...transfer, evidence: publication('attempt-2') });
  assert.throws(() => recordDisclosure(db, { ...transfer, reference: 'duplicate' }), /already recorded/);
  assert.throws(() => recordDisclosure(db, { ...base, purpose: 'different' }), /different details/);
  const report = prepareAccounting(db, request);
  assert.match(report, /Address: 123 Test Street/);
  assert.match(report, /Information disclosed: Synthetic record/);
  assert.match(report, /Purpose: Example purpose/);
  assert.equal((report.match(/^Recipient:/gm) ?? []).length, 2);
  recordDisclosure(db, { ...base, reference: 'added-later', evidence: { ...base.evidence, sourceId: 'manual-2' } });
  assert.equal(prepareAccounting(db, request), report);
  assert.throws(() => prepareAccounting(db, { ...request, from: '2026-01-02' }), /different parameters/);
  const response = { tenant, reference: request.reference, respondedAt: '2026-02-02T00:00:00.000Z', deliveryRef: 'receipt-1' };
  recordResponse(db, response);
  recordResponse(db, response);
  assert.deepEqual(JSON.parse(db.prepare('SELECT response FROM requests').get().response),
    { respondedAt: response.respondedAt, deliveryRef: response.deliveryRef });
  assert.throws(() => recordResponse(db, { ...response, deliveryRef: 'receipt-2' }), /already recorded/);
});

test('rejects intent-only, uncertain, withheld and mismatched outcomes', (t) => {
  const db = ledger(t);
  for (const evidence of [
    { ...publication('delivery'), outcome: undefined },
    publication('delivery', 'uncertain'),
    publication('delivery', 'withheld'),
    { ...publication('delivery'), intent: publication('other').intent },
  ]) {
    assert.throws(() => recordDisclosure(db, { ...base, evidence }), /matching publication intent/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM disclosures').get().n, 0);
});

test('isolates tenants and subjects and omits exclusions, suspensions and out-of-range entries', (t) => {
  const db = ledger(t);
  const add = (ref, props) => recordDisclosure(db, {
    ...base, reference: ref, recipient: ref, evidence: { ...base.evidence, sourceId: ref }, ...props,
  });
  add('included', {});
  add('excluded', { disposition: 'exclude', exclusion: 'Approved exception' });
  add('suspended', {});
  add('out-of-range', { disclosedOn: '2025-01-10' });
  add('other-subject', { subject: 'person-2' });
  const inputs = { ...request, suspended: [{ reference: 'suspended', reviewRef: 'legal-case' }] };
  const report = prepareAccounting(db, inputs);
  assert.match(report, /Recipient: included/);
  assert.doesNotMatch(report, /excluded|suspended|out-of-range|other-subject|legal-case/);
  assert.throws(() => prepareAccounting(db, { ...request, tenant: 'wrong' }), /tenant mismatch/);
  assert.throws(() => recordDisclosure(db, { ...base, tenant: 'wrong' }), /tenant mismatch/);
  assert.throws(() => prepareAccounting(db, { ...inputs, reference: 'request-2',
    suspended: [{ reference: 'other-subject', reviewRef: 'legal-case' }] }), /does not match this subject/);
});

test('CLI creates private output and rejects cross-tenant or shared storage', (t) => {
  const dir = directory(t);
  const run = (...args) => execFileSync(process.execPath, ['--no-warnings', cli, ...args], { stdio: 'pipe' });
  const input = path.join(path.dirname(dir), 'input.json');
  run('init', dir, tenant);
  writeFileSync(input, JSON.stringify(base), { mode: 0o600 });
  assert.throws(() => run('record', dir, 'wrong', input), /Ledger tenant mismatch/);
  run('record', dir, tenant, input);
  writeFileSync(input, JSON.stringify(request));
  assert.equal(run('prepare', dir, tenant, input).length, 0);
  run('prepare', dir, tenant, input);
  const report = path.join(dir, 'accounting-request-1.txt');
  const reportFd = openSync(report, constants.O_RDWR | constants.O_NOFOLLOW);
  t.after(() => closeSync(reportFd));
  assert.equal(fstatSync(reportFd).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(dir, 'disclosures.sqlite')).mode & 0o777, 0o600);
  assert.match(readFileSync(reportFd, 'utf8'), /Recipient: Example recipient/);
  writeFileSync(input, JSON.stringify({ tenant, reference: request.reference,
    respondedAt: '2026-02-02T00:00:00.000Z', deliveryRef: 'receipt-1' }));
  run('respond', dir, tenant, input);
  writeSync(reportFd, 'changed', 0, 'utf8');
  assert.throws(() => run('respond', dir, tenant, input), /report differs/);
  chmodSync(input, 0o644);
  assert.throws(() => run('prepare', dir, tenant, input), /private ledger directory and files/);
});
