import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';
import worker from '../src/index';
import type { WorkerEnv } from '../src/types';

const future = new Date(Date.now() + 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const email = 'mailto:security@example.org';

async function fetchDisclosure(contact: string, expires: string, method = 'GET') {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request('https://cms.example.com/.well-known/security.txt', { method }), {
    ...env, SECURITY_TXT_CONTACT: contact, SECURITY_TXT_EXPIRES: expires,
  } as unknown as WorkerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it.each([email, 'https://example.org/disclose'])('publishes a configured disclosure contact %s', async contact => {
  const response = await fetchDisclosure(contact, future);
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.has('Cross-Origin-Resource-Policy')).toBe(false);
  expect(await response.text()).toBe(`Contact: ${contact}\nExpires: ${future}\n`);
  const head = await fetchDisclosure(contact, future, 'HEAD');
  expect(head.status).toBe(200);
  expect(await head.text()).toBe('');
});

it.each([
  ['', ''], ['', future], [email, ''], [email, 'invalid'], [email, '2000-01-01T00:00:00Z'],
  ['http://example.org', future], [email + '\nContact: mailto:x@example.org', future],
])('withholds missing, invalid or expired disclosure settings (%s, %s)', async (contact, expires) => {
  expect((await fetchDisclosure(contact, expires)).status).toBe(404);
});
