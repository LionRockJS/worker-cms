import { env } from 'cloudflare:workers';
import { it, expect, vi } from 'vitest';
import { signRequest, verifyRequest, type ReplayEnv } from '../src/core/security/plugin-signing';

const replay = env as unknown as ReplayEnv;
const secret = 'test-secret-0123456789-abcdefghij';

it('accepts each signed write exactly once across concurrent deliveries', async () => {
  const request = await signRequest(new Request('https://cms.example/__cms/pages?x=a%20b', {
    method: 'POST', body: '香港', headers: { 'x-plugin-id': 'example', 'if-match': '"123"' },
  }), secret, 'plugin-to-host');
  const verify = (r: Request) => verifyRequest(r, secret, 'plugin-to-host', 'example', replay);
  expect(await verifyRequest(request, secret, 'host-to-plugin', 'example', replay)).toBe(false);
  expect(await verifyRequest(request, secret, 'plugin-to-host', 'example', {})).toBe(false);
  const changed = request.clone();
  changed.headers.append('x-plugin-id', 'example');
  expect(await verify(changed)).toBe(false);
  expect(await verify(new Request(request.url, { method: 'POST', body: 'changed', headers: request.headers }))).toBe(false);
  expect(await verify(new Request(request.url.replaceAll('%20', '+'), request.clone()))).toBe(false);
  expect((await Promise.all([verify(request), verify(request.clone())])).sort()).toEqual([false, true]);
  expect(await request.text()).toBe('香港');
});

it('verifies both protocol section 4.7 examples and rejects stale signatures', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1775039400000);
  try {
    const post = new Request('https://example.test/__plugin/hooks/create?x=a%20b', {
      method: 'POST', body: '{"page":{"id":7,"page_type":"event"}}',
      headers: { 'content-type': 'application/json', 'user-agent': 'cms', 'x-cms-operation-id': 'op-1',
        'x-cms-request-id': '5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11', 'x-cms-tenant': 'https://cms.example.com',
        'x-cms-timestamp': '1775039400', 'x-cms-signature': 'v1=bumOXpNui8I28Iqg6HLrnU-lkF_W2_DN21uxy40fClk' },
    });
    expect(await verifyRequest(post, secret, 'host-to-plugin', crypto.randomUUID(), replay)).toBe(true);
    const get = new Request('https://example.test/__cms/protocol', { headers: {
      'x-cms-request-id': '0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d', 'x-cms-timestamp': '1775039401',
      'x-plugin-id': 'labeler', 'x-cms-signature': 'v1=4k7MQ3YYvDZ1Ku0syO3YXoI2ucmbLkXpDJXlLn7mzOs',
    } });
    expect(await verifyRequest(get, secret, 'plugin-to-host', 'labeler', replay)).toBe(true);
    clock.mockReturnValue(1775039702000);
    expect(await verifyRequest(get, secret, 'plugin-to-host', 'labeler', replay)).toBe(false);
  } finally { clock.mockRestore(); }
});
