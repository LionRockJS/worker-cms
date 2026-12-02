import { env, exports } from 'cloudflare:workers';
import { afterEach, expect, it, vi } from 'vitest';

// Negative tests for trust boundaries in docs/compliance/trust-boundaries.json
// that had no direct refusal test. tools/check-trust-boundaries.mjs requires
// each boundary to name at least one.
const worker = (exports as unknown as { default: Fetcher }).default;
let ip = 0;

function fetchWorker(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('Sec-Fetch-Site') && !headers.has('Origin')) headers.set('Sec-Fetch-Site', 'same-origin');
  ip += 1;
  headers.set('CF-Connecting-IP', `10.9.0.${ip}`);
  return worker.fetch(new Request(new URL(path, 'http://localhost'), { redirect: 'manual', ...init, headers }));
}

afterEach(() => vi.unstubAllGlobals());

it('refuses an OAuth callback whose state does not match its cookie, before calling the provider', async () => {
  const start = await fetchWorker('/auth/start?provider=eventuai');
  const cookie = start.headers.get('Set-Cookie')?.match(/oauth_state=([^;]+)/)?.[1];
  expect(cookie).toBeTruthy();
  const provider = vi.fn(async () => Response.json({ access_token: 'provider-token' }));
  vi.stubGlobal('fetch', provider);

  const callback = await fetchWorker('/auth/callback?code=abc&state=forged-state', { headers: { Cookie: `oauth_state=${cookie}` } });

  expect(callback.status).toBe(302);
  expect(callback.headers.get('Location')).toMatch(/^\/auth\/login\?error=(state_mismatch|invalid_state)$/);
  expect(callback.headers.get('Set-Cookie') ?? '').not.toContain('access_token=');
  expect(provider).not.toHaveBeenCalled();
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>())?.n).toBe(0);
});

it('serves only the allowlisted public view files on /views/*', async () => {
  expect((await fetchWorker('/views/layout/default.liquid')).status).toBe(200);
  for (const path of ['/views/sections/users.liquid', '/views/templates/dashboard.json', '/views/../wrangler.toml']) {
    expect((await fetchWorker(path)).status, path).toBe(404);
  }
});

it('refuses a request body over the route limit before the handler runs', async () => {
  const declared = await fetchWorker('/auth/logout', {
    method: 'POST', body: 'x', headers: { 'Content-Length': String(64 * 1024 + 1), 'Content-Type': 'text/plain' },
  });
  expect(declared.status).toBe(413);
  expect(await declared.json()).toMatchObject({ error: 'body_too_large', max_bytes: 64 * 1024 });

  const streamed = await fetchWorker('/auth/logout', {
    method: 'POST', body: 'x'.repeat(64 * 1024 + 1), headers: { 'Content-Type': 'text/plain' },
  });
  expect(streamed.status).toBe(413);
});
