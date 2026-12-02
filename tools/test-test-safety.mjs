import assert from 'node:assert/strict';
import { test } from 'node:test';
import { denyOutbound, testConfigRefusals } from './isolate-tests.mjs';
import { isIssuableSsn, isReservedDomain, scanText } from './check-test-data.mjs';

test('accepts the example config and configs under test/', () => {
  assert.deepEqual(testConfigRefusals('./wrangler.example.toml', {}), []);
  assert.deepEqual(testConfigRefusals('test/fixtures/isolated.toml', {}), []);
});

test('refuses deployment configs as the test runtime', () => {
  for (const file of ['wrangler.toml', './wrangler.production.toml', 'wrangler.eventuai.toml', 'test/../wrangler.toml']) {
    assert.match(testConfigRefusals(file, {})[0], /not an isolated test config/, file);
  }
});

test('refuses a test config with a remote binding', () => {
  const config = {
    d1_databases: [{ binding: 'DB', database_id: 'x', remote: true }],
    r2_buckets: [{ binding: 'MEDIA_BUCKET', bucket_name: 'media' }],
    services: [{ binding: 'SYNC', service: 'sync', experimental_remote: true }],
  };
  const refusals = testConfigRefusals('wrangler.example.toml', config);
  assert.equal(refusals.length, 2);
  assert.match(refusals[0], /d1_databases\.0 \(DB\) is a remote binding/);
  assert.match(refusals[1], /services\.0 \(SYNC\) is a remote binding/);
});

test('blocks every outbound request from the test runtime', () => {
  for (const url of ['https://id.eventuai.com/oauth/token', 'http://localhost:8787/', 'https://cms.example.com/']) {
    const response = denyOutbound(new Request(url));
    assert.equal(response.status, 502, url);
    assert.equal(response.headers.get('x-test-isolation'), 'blocked', url);
  }
});

test('accepts only reserved test email domains', () => {
  for (const domain of ['example.com', 'mail.example.org', 'cms.test', 'plugin.local', 'x.invalid', 'localhost']) {
    assert.equal(isReservedDomain(domain), true, domain);
  }
  for (const domain of ['gmail.com', 'x.io', 'b.co', 'example.com.evil.net', 'notexample.com']) {
    assert.equal(isReservedDomain(domain), false, domain);
  }
});

test('treats never-issued SSN ranges as synthetic', () => {
  assert.equal(isIssuableSsn('123', '45', '6789'), true);
  for (const [area, group, serial] of [['000', '12', '3456'], ['666', '12', '3456'], ['987', '65', '4321'], ['123', '00', '4567'], ['123', '45', '0000']]) {
    assert.equal(isIssuableSsn(area, group, serial), false, `${area}-${group}-${serial}`);
  }
});

test('flags secrets and personal data in fixtures', () => {
  // Assembled at runtime so this file passes the scan it tests.
  const findings = scanText([
    `const key = '-----BEGIN ${'PRIVATE'} KEY-----';`,
    `const token = 'ghp_${'a'.repeat(36)}';`,
    `const user = { email: 'patient@${'gmail'}.com', ssn: '${['123', '45', '6789'].join('-')}' };`,
    "const ok = { email: 'ada@example.com', ssn: '900-12-3456', date: '2026-12-01' };",
    "const parser = 'real@gmail.com'; // test-data: synthetic, parser keeps the domain",
  ].join('\n'));
  assert.deepEqual(findings.map(({ line, kind }) => [line, kind]), [
    [1, 'private key'],
    [2, 'GitHub token'],
    [3, 'email outside a reserved test domain'],
    [3, 'issuable SSN'],
  ]);
});
