import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPluginAgreements } from './check-plugin-agreements.mjs';

const registration = { uuid: 'one', url: 'https://example.org', enabled: 0 };
const reviewed = { ...registration, operator: 'Example', ownershipRef: 'record-1', party: 'third-party', agreementRef: 'record-2' };
const list = (...plugins) => ({ deployment: 'staging', plugins });

test('matches both parties by registration and destination regardless of order', () => {
  const local = { ...registration, uuid: 'two', url: 'https://example.net' };
  const internal = { ...reviewed, ...local, party: 'in-house', agreementRef: undefined };
  assert.deepEqual(checkPluginAgreements(list(local, registration), list(reviewed, internal)), []);
  assert.deepEqual(checkPluginAgreements(list(), list()), []);
});

test('requires evidence even for disabled registrations and rejects stale reviews', () => {
  for (const change of [{ agreementRef: ' ' }, { ownershipRef: null }, { operator: '' },
    { party: 'unknown' }, { url: 'https://example.net' }, { uuid: 'removed' }]) {
    const errors = checkPluginAgreements(list(registration), list({ ...reviewed, ...change }));
    assert.ok(errors.length);
    assert.doesNotMatch(errors.join(), /example|record-/i);
  }
  assert.ok(checkPluginAgreements(list(registration), list()).length);
  assert.ok(checkPluginAgreements(list(registration), list(reviewed, reviewed)).length);
});

test('rejects mismatched deployments and ambiguous inventories', () => {
  assert.throws(() => checkPluginAgreements(list(), { ...list(), deployment: 'other' }));
  assert.throws(() => checkPluginAgreements(list(registration, registration), list(reviewed)));
  assert.throws(() => checkPluginAgreements({}, {}));
});
