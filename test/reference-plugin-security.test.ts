import { signRequest, type ReplayEnv } from '../src/core/security/plugin-signing';
import { env as bindings } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import plugin from '../docs/examples/plugin-events/src/index';

const env = { CMS_REPLAY: (bindings as unknown as ReplayEnv).CMS_REPLAY, PLUGIN_SECRET: 'reference-plugin-dedicated-secret' };

describe('reference events plugin authentication', () => {
  it.each([
    ['missing', undefined],
    ['wrong', 'wrong-secret'],
  ])('fails closed on a %s secret for protected endpoints', async (_label, secret) => {
    const response = await plugin.fetch(new Request('https://events.example/__plugin/publish/page', {
      method: 'POST',
      headers: secret ? { 'x-plugin-secret': secret } : undefined,
      body: JSON.stringify({ uuid: 'page-1' }),
    }), env);
    expect(response.status).toBe(403);
  });

  it('H27 accepts a host signature once and refuses raw credentials', async () => {
    const request = new Request('https://events.example/__plugin/publish/page', {
      method: 'POST', headers: { 'x-plugin-secret': env.PLUGIN_SECRET },
      body: JSON.stringify({ uuid: 'page-1' }),
    });
    expect((await plugin.fetch(request.clone(), env)).status).toBe(403);
    const signed = await signRequest(request, env.PLUGIN_SECRET, 'host-to-plugin');
    expect((await plugin.fetch(signed.clone(), env)).status).toBe(200);
    expect((await plugin.fetch(signed, env)).status).toBe(403);
    expect((await plugin.fetch(new Request('https://events.example/__plugin/manifest'), {})).status).toBe(200);
  });
});
