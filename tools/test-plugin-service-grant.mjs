import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const issuer = fileURLToPath(new URL('./issue-plugin-service-grant.mjs', import.meta.url));
const policy = {
  tenant: 'https://cms.example.invalid', registration: 'test-registration', plugin: 'test-plugin',
  job: 'test-job', expires: Math.floor(Date.now()/1000) + 300, actions: ['file-upload'], prefixes: ['reports/'],
};

test('offline service grants separate the digest and credential and refuse unsafe scope or overwrite', t => {
  const root = mkdtempSync(join(tmpdir(), 'test-cms-grant-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'policy.json'), dir = join(root, 'grant');
  function issue(overrides = {}) {
    writeFileSync(source, JSON.stringify({ ...policy, ...overrides }));
    return spawnSync(process.execPath, [issuer, source, dir], { encoding: 'utf8' });
  }
  for (const invalid of [
    { actions: ['page-update'], types: ['report'] }, { prefixes: ['reports/../'] },
    { actions: ['page-publish'] }, { actions: ['page-publish'], types: ['report'] }, { actions: ['approve'] },
    { actions: ['page-delete'], types: ['report'], wholeTypes: ['other'] }, { actions: ['usage-report'] },
    { actions: ['page-read'], types: ['report'], wholeTypes: ['report'], reveal: ['report'] },
    { actions: ['page-read'], types: ['report'], wholeTypes: ['report'], reveal: ['other'], destination: 'Sheet' }, { expires: 1 }, { tenant: 'http://cms.example.invalid' },
  ]) {
    assert.notEqual(issue(invalid).status, 0);
    assert.equal(existsSync(dir), false);
  }
  const scope = { actions: ['page-read', 'page-publish', 'usage-report'], types: ['report'], wholeTypes: ['report'],
    prefixes: undefined, credits: ['seat'], reveal: ['report'], destination: 'Weekly sheet' };
  assert.equal(issue(scope).status, 0);
  const [{ sha256: _digest, ...issued }] = JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8'));
  assert.deepEqual(issued, JSON.parse(JSON.stringify({ ...policy, ...scope })));
  rmSync(dir, { recursive: true });
  const result = issue();
  assert.equal(result.status, 0);
  assert.equal(result.stdout + result.stderr, '');
  const secret = join(dir, 'plugin.token'), host = join(dir, 'host.json');
  const token = readFileSync(secret, 'utf8');
  assert.equal(/^[A-Za-z0-9_-]{43}$/.test(token), true);
  const sha256 = createHash('sha256').update(token).digest('hex');
  assert.deepEqual(JSON.parse(readFileSync(host, 'utf8')), [{ ...policy, sha256 }]);
  if (process.platform !== 'win32') {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const file of [secret, host]) assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  assert.notEqual(issue().status, 0);
  assert.equal(readFileSync(secret, 'utf8') === token, true);
});
