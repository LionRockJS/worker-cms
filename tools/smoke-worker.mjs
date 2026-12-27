// Exercise the actual Wrangler output, including runtime imports and DO exports.
// Use only in-memory test bindings, independent of the operator's config.
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

export async function smokeWorker(worker) {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    cf: false, port: 0,
    workers: [{
      name: 'cms-smoke', compatibilityDate: '2026-07-14', compatibilityFlags: ['nodejs_compat'],
      modules: [{ type: 'ESModule', path: 'index.js', contents: worker.toString() }],
      durableObjects: { PAGE_SYNC: 'PageSyncDO', FORM_ONCE: 'FormOnceDO' },
      d1Databases: ['DB'],
      bindings: {
        JWT_SECRET: 'local-smoke-test-0123456789abcdef',
        SECURITY_TXT_CONTACT: 'mailto:contact@example.invalid', SECURITY_TXT_EXPIRES: '2099-01-01T00:00:00Z',
      },
    }],
  }));
  try {
    const app = await runtime.getWorker();
    const response = await app.fetch('https://cms.example.invalid/.well-known/security.txt');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'Contact: mailto:contact@example.invalid\nExpires: 2099-01-01T00:00:00Z\n');
    const login = await app.fetch('https://cms.example.invalid/login', { redirect: 'manual' });
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/auth/login');
  } finally {
    await runtime.dispose();
  }
}
