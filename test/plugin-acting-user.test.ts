import { signedFetch } from './signed-fetch';
import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearManifestCache, __injectPluginFetcher, __clearInjectedFetchers } from './plugin-fixtures';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { getCreditBalances } from '../src/features/credits/balances';
import { ACTING_TOKEN_TTL_SECONDS, signActingToken, verifyActingToken } from '../src/features/plugins/acting-user';
import { pluginTenantId, pluginUserHeader } from '../src/features/plugins/proxy';
import type { PluginManifest } from '../src/features/plugins/types';

// A plugin names the user it acts for. The bare x-acting-user-id header is the
// plugin's assertion; a host-signed x-acting-user-token proves the user. The
// rules under test: only a valid token makes a user pay, a contradicting header
// or an invalid token rejects the call, and strict mode ignores the bare header.

const worker = (exports as unknown as { default: Fetcher }).default;
const testEnv = env as unknown as Record<string, unknown>;

const PLUGIN_ID = 'messaging';
const PLUGIN_SECRET = 'test-plugin-secret-value';
const PAYER_ID = 911;
const OTHER_ID = 912;

const MANIFEST = {
  id: PLUGIN_ID,
  name: 'Messaging Suite',
  version: '1.0.0',
  contentTypes: { blueprint: { broadcast: ['name:text/title'], memo: ['name:text/title'] } },
  credits: [
    { key: 'send_edm', label: 'Send EDM', charge: 'metered', unit: 'recipient', default: 2 },
    { key: 'create_broadcast', label: 'Broadcast', charge: 'page_create', page_type: 'broadcast', default: 7 },
    { key: 'storage', label: 'Storage', charge: 'recurring', unit: 'record', per: 10, default: 5 },
  ],
} as unknown as PluginManifest;

const tenantId = () => pluginTenantId(env);

async function registerPlugin(): Promise<void> {
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  await env.DB.prepare('INSERT INTO plugins (label, url, enabled, secret) VALUES (?, ?, 1, ?)')
    .bind('Messaging', url, PLUGIN_SECRET).run();
  __injectPluginFetcher(url, {
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(href).pathname === '/__plugin/manifest') return Response.json(MANIFEST);
      return new Response('nf', { status: 404 });
    },
  } as unknown as Fetcher);
}

async function seedUser(id: number, credits: number, disabled = false): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, oauth_id, email, name, role, disabled_at) VALUES (?, ?, ?, 'Test User', 'viewer', ?)
       ON CONFLICT(id) DO UPDATE SET disabled_at = excluded.disabled_at`,
    ).bind(id, `test:${id}`, `user${id}@example.com`, disabled ? '2026-01-01 00:00:00' : null),
    env.DB.prepare(
      `INSERT INTO credit_wallets (user_id, currency, balance) VALUES (?, 'credit', ?)
       ON CONFLICT(user_id, currency) DO UPDATE SET balance = excluded.balance`,
    ).bind(id, credits),
  ]);
}

function charge(headers: Record<string, string>): Promise<Response> {
  return signedFetch(worker, new Request('http://localhost/__cms/credits/charge', {
    method: 'POST',
    headers: { 'x-plugin-secret': PLUGIN_SECRET, 'x-plugin-id': PLUGIN_ID, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ key: 'send_edm', quantity: 5, charge_id: crypto.randomUUID() }),
  }));
}

async function tokenFor(userId: number, overrides: { pluginId?: string; sid?: string | null; now?: number } = {}) {
  return (await signActingToken(env, {
    tenantId: tenantId(), pluginId: overrides.pluginId ?? PLUGIN_ID, userId, sid: overrides.sid ?? null,
  }, overrides.now))!;
}

let savedSecret: unknown;
let savedStrict: unknown;

beforeEach(async () => {
  clearConfigCache();
  clearManifestCache();
  __clearInjectedFetchers();
  await env.DB.prepare('DELETE FROM plugins').run();
  await env.DB.prepare('DELETE FROM credit_ledger').run();
  await env.DB.prepare('DELETE FROM plugin_charge_receipts').run();
  await env.DB.prepare('DELETE FROM credit_subscriptions').run();
  savedSecret = testEnv.PLUGIN_SECRET;
  savedStrict = testEnv.PLUGIN_ACTING_USER_STRICT;
  testEnv.PLUGIN_SECRET = PLUGIN_SECRET;
  testEnv.PLUGIN_ACTING_USER_STRICT = 'false'; // legacy compatibility cases
  await registerPlugin();
  await seedUser(PAYER_ID, 100);
  await seedUser(OTHER_ID, 100);
});

afterEach(() => {
  testEnv.PLUGIN_SECRET = savedSecret;
  testEnv.PLUGIN_ACTING_USER_STRICT = savedStrict;
});

describe('acting tokens', () => {
  const binding = () => ({ tenantId: tenantId(), pluginId: PLUGIN_ID });

  it('verifies the user it was signed for', async () => {
    expect(await verifyActingToken(env, await tokenFor(PAYER_ID), binding())).toBe(PAYER_ID);
  });

  it('rejects another plugin, another tenant, expiry and tampering', async () => {
    const token = await tokenFor(PAYER_ID);
    expect(await verifyActingToken(env, await tokenFor(PAYER_ID, { pluginId: 'events' }), binding())).toBeNull();
    expect(await verifyActingToken(env, token, { tenantId: 'https://other.example.com', pluginId: PLUGIN_ID })).toBeNull();
    const old = await tokenFor(PAYER_ID, { now: Date.now() - (ACTING_TOKEN_TTL_SECONDS + 5) * 1000 });
    expect(await verifyActingToken(env, old, binding())).toBeNull();
    expect(await verifyActingToken(env, token.replace(`v1.${PAYER_ID}.`, `v1.${OTHER_ID}.`), binding())).toBeNull();
  });

  it('rejects a disabled user and a session that no longer exists', async () => {
    const token = await tokenFor(PAYER_ID);
    await seedUser(PAYER_ID, 100, true);
    expect(await verifyActingToken(env, token, binding())).toBeNull();
    await seedUser(PAYER_ID, 100);
    expect(await verifyActingToken(env, await tokenFor(PAYER_ID, { sid: '987654321' }), binding())).toBeNull();
  });

  it('accepts a live session that belongs to the user', async () => {
    const row = await env.DB.prepare(
      "INSERT INTO sessions (user_id, refresh_token_hash, expires_at) VALUES (?, ?, datetime('now', '+1 day')) RETURNING id",
    ).bind(PAYER_ID, `hash-${crypto.randomUUID()}`).first<{ id: number }>();
    expect(await verifyActingToken(env, await tokenFor(PAYER_ID, { sid: String(row!.id) }), binding())).toBe(PAYER_ID);
    expect(await verifyActingToken(env, await tokenFor(OTHER_ID, { sid: String(row!.id) }), binding())).toBeNull();
  });

  it('H05 rejects the same acting proof after expiry or revocation', async () => {
    const row = await env.DB.prepare(
      "INSERT INTO sessions (user_id, refresh_token_hash, expires_at) VALUES (?, ?, datetime('now', '+1 day')) RETURNING id",
    ).bind(PAYER_ID, crypto.randomUUID()).first<{ id: number }>();
    const proof = { 'x-acting-user-token': await tokenFor(PAYER_ID, { sid: String(row!.id) }) };
    expect((await charge(proof)).status).toBe(200);
    await env.DB.prepare("UPDATE sessions SET expires_at = datetime('now', '-1 minute') WHERE id = ?").bind(row!.id).run();
    expect((await charge(proof)).status).toBe(401);
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(row!.id).run();
    expect(await (await charge(proof)).json()).toEqual({ error: 'invalid_acting_token' });
  });

  it('H09 rejects mixed contexts and unknown service tokens before charging', async () => {
    const service = { 'x-cms-service-token': 'unknown' };
    for (const user of [{ 'x-acting-user-id': String(PAYER_ID) }, { 'x-acting-user-token': await tokenFor(PAYER_ID) }]) {
      const response = await charge({ ...service, ...user });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'acting_context_conflict' });
    }
    const response = await charge(service);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_service_token' });
  });

  it('travels to the plugin inside x-cms-user', () => {
    const header = JSON.parse(pluginUserHeader({ sub: PAYER_ID, email: 'a@b.c', name: 'A', role: 'viewer' }, [], false, 'v1.token'));
    expect(header.acting_token).toBe('v1.token');
  });
});

describe('payer on /__cms', () => {
  it('charges the user a valid token names', async () => {
    const res = await charge({ 'x-acting-user-token': await tokenFor(PAYER_ID) });
    expect(res.status).toBe(200);
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(90);
  });

  it('rejects a header that contradicts the token, charging no one', async () => {
    const res = await charge({ 'x-acting-user-token': await tokenFor(PAYER_ID), 'x-acting-user-id': String(OTHER_ID) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'acting_user_conflict' });
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(100);
    expect((await getCreditBalances(env, OTHER_ID)).credit).toBe(100);
  });

  it('rejects an invalid token instead of falling back to the header', async () => {
    const forged = (await tokenFor(PAYER_ID)).replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    const res = await charge({ 'x-acting-user-token': forged, 'x-acting-user-id': String(PAYER_ID) });
    expect(res.status).toBe(401);
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(100);
  });

  it('charges no one on the bare header alone, also outside strict mode', async () => {
    const res = await charge({ 'x-acting-user-id': String(PAYER_ID) });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'acting_token_required' });
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(100);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM credit_ledger').first()).toEqual({ n: 0 });
  });

  it('creates and copies priced pages only for a proven user', async () => {
    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await signedFetch(worker, new Request(`http://localhost/__cms${path}`, { method: 'POST',
        headers: { 'x-plugin-secret': PLUGIN_SECRET, 'x-plugin-id': PLUGIN_ID, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const count = async (type: string) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE page_type = ?').bind(type).first<{ n: number }>())!.n;
    const bare = { 'x-acting-user-id': String(PAYER_ID) }, proven = { 'x-acting-user-token': await tokenFor(PAYER_ID) };
    const priced = { page_type: 'broadcast', name: 'Priced' };
    const before = await count('broadcast');

    expect(await post('/pages', priced, bare)).toMatchObject({ status: 401, body: { error: 'acting_token_required' } });
    expect(await post('/pages/batch', { pages: [priced, priced] }, bare)).toMatchObject({ status: 401, body: { error: 'acting_token_required' } });
    expect(await count('broadcast')).toBe(before);
    const made = await post('/pages', priced, proven);
    expect(made.status).toBe(201);
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(93);

    const folder = await post('/pages', { page_type: 'memo', name: 'Broadcast folder' }, proven);
    expect(folder.status).toBe(201);
    const copy = { source_page_type: 'broadcast', source_page_id: folder.body.page.id, target_page_id: folder.body.page.id };
    await env.DB.prepare('UPDATE pages SET page_id = ? WHERE id = ?').bind(folder.body.page.id, made.body.page.id).run();
    expect(await post('/pages/duplicate', copy, bare)).toMatchObject({ status: 401, body: { error: 'acting_token_required' } });
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(93);
    expect(await post('/pages/duplicate', copy, proven)).toMatchObject({ body: { count: 1 } });
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(86);

    // Free page types, and public flows that name no one, work as before.
    expect((await post('/pages', { page_type: 'memo', name: 'Free' }, bare)).status).toBe(201);
    expect((await post('/pages', priced)).status).toBe(201);
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(86);
  });

  it('starts monthly billing only for a proven user, and lets a scheduled report update it', async () => {
    const usage = async (quantity: number, headers: Record<string, string> = {}) => {
      const res = await signedFetch(worker, new Request('http://localhost/__cms/credits/usage', { method: 'POST',
        headers: { 'x-plugin-secret': PLUGIN_SECRET, 'x-plugin-id': PLUGIN_ID, 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ key: 'storage', quantity, user_id: PAYER_ID }) }));
      return { status: res.status, body: await res.json() };
    };
    const row = () => env.DB.prepare('SELECT quantity, status FROM credit_subscriptions WHERE user_id = ?').bind(PAYER_ID).first();
    const refused = { status: 401, body: { error: 'acting_token_required' } };

    expect(await usage(10)).toEqual(refused);
    expect(await usage(10, { 'x-acting-user-id': String(PAYER_ID) })).toEqual(refused);
    expect(await row()).toBeNull();
    expect((await usage(10, { 'x-acting-user-token': await tokenFor(PAYER_ID) })).status).toBe(200);
    expect((await usage(20)).status).toBe(200);
    expect(await row()).toEqual({ quantity: 20, status: 'active' });
    // A canceled one is over: billing again is a new decision.
    await env.DB.prepare("UPDATE credit_subscriptions SET status = 'canceled' WHERE user_id = ?").bind(PAYER_ID).run();
    expect(await usage(30)).toEqual(refused);
    expect(await row()).toEqual({ quantity: 20, status: 'canceled' });
    expect((await usage(0)).status).toBe(200);
  });

  it('ignores the bare header in strict mode', async () => {
    testEnv.PLUGIN_ACTING_USER_STRICT = 'true';
    const bare = await charge({ 'x-acting-user-id': String(PAYER_ID) });
    expect(bare.status).toBe(401);
    expect(await bare.json()).toMatchObject({ error: 'acting_token_required' });
    expect((await getCreditBalances(env, PAYER_ID)).credit).toBe(100);
    const verified = await charge({ 'x-acting-user-token': await tokenFor(PAYER_ID) });
    expect(verified.status).toBe(200);
  });
});
