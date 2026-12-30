import { authorizedPluginFetch } from './authorized-plugin-fetch';
// POST /__cms/pages/lookup finds a contact by one exact email address for a
// plugin that sees addresses as ***. It has its own approval, is capped and
// audited, and must not turn into a way to search labelled fields.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { runSealedFieldSweep } from '../src/core/pages/sealed-field-sweep';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { signActingToken } from '../src/features/plugins/acting-user';
import { LOOKUPS_PER_HOUR } from '../src/features/plugins/api/lookup';
import { approvePageTypeAccess } from '../src/features/plugins/page-types';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';
import { signJWT, formAuth } from './auth-fixtures';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const keyed = {
  ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined,
  PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } }),
} as Env;
const VIEWER = 7401, SESSION = 74010;
const EMAIL = { class: 'pii', search: 'exact+ngram', kind: 'email' };
const CONTACTS = { id: 'people', name: 'People', version: '1', trustLevel: 'trusted-ui', contentTypes: {
  blueprint: { person: [{ email: ['@email'] }, { position: ['@email', '@general_email'] }, { assistant: ['@email'] }, '@badge', '@mobile'] },
  sensitiveFields: { person: { fields: {
    'email[*].email': EMAIL, 'position[*].email': EMAIL, 'assistant[*].email': EMAIL,
    badge: { class: 'pii', search: 'exact', kind: 'id' }, mobile: { class: 'pii', search: 'exact', kind: 'phone' },
  } } },
} };
const FIELDS = ['email[*].email', 'position[*].email'];
let reader: Record<string, unknown>, rowId: number, count = 0;

async function send(url: string, init: RequestInit, headers: Record<string, string>): Promise<Response> {
  count++;
  const ctx = createExecutionContext();
  const response = await authorizedPluginFetch(worker, new Request(url, { redirect: 'manual', ...init, headers: { 'CF-Connecting-IP': `10.96.${Math.floor(count / 250)}.${count % 250 + 1}`, ...headers } }), keyed, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
async function api(plugin: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const response = await send(`https://cms.example.com/__cms${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) },
    { 'content-type': 'application/json', 'x-plugin-id': plugin, 'x-plugin-secret': `${plugin}-secret`, ...headers });
  return { status: response.status, body: await response.json() };
}
const lookup = (value: unknown, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  api('reader', 'POST', '/pages/lookup', { page_type: 'person', fields: FIELDS, value, ...extra }, headers);
async function admin(path: string, form?: Record<string, string>): Promise<Response> {
  const cookie = `access_token=${await signJWT({ sub: '7301', name: 'Admin', email: 'admin@example.invalid', role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  return send(`http://localhost/admin/plugins-manage/${path}`, { method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined },
    { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin' });
}
const decide = async (decision: 'approve' | 'revoke', capability = 'lookup:person') => (await admin(`${rowId}/capabilities/${decision}`, { capability })).status;
const audits = async () => (await env.DB.prepare("SELECT * FROM audit_events WHERE action = 'plugin.email-lookup' ORDER BY seq DESC").all<Record<string, unknown>>()).results;

let jane: number, boss: number;
beforeEach(async () => {
  for (const table of ['page_versions', 'page_tags', 'pages', 'page_keys', 'page_blind_tokens', 'plugin_page_type_approvals', 'plugin_capability_approvals', 'plugin_identity_approvals', 'plugins']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings WHERE key LIKE 'plugin.email-lookup.%'"),
    env.DB.prepare("INSERT INTO users (id, oauth_id, email, name, role) VALUES (?, 'test:7401', 'user7401@example.com', 'Test User', 'contact_viewer') ON CONFLICT(id) DO UPDATE SET role = excluded.role, disabled_at = NULL").bind(VIEWER),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(VIEWER),
    env.DB.prepare("INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (?, ?, 'hash-74010', datetime('now', '+1 day'))").bind(SESSION, VIEWER),
  ]);
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
  reader = { id: 'reader', name: 'Reader', version: '1', trustLevel: 'trusted-ui', capabilities: ['lookup:person'], contentTypes: { readTypes: ['person'] } };
  for (const [id, manifest] of [['people', () => CONTACTS], ['reader', () => reader]] as const) {
    const url = `https://${id}.invalid/plugin`;
    const row = (await env.DB.prepare('INSERT INTO plugins (label, url, enabled, secret) VALUES (?, ?, 1, ?) RETURNING id').bind(id, url, `${id}-secret`).first<{ id: number }>())!.id;
    await env.DB.prepare('INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (?, ?)').bind(row, id).run();
    __injectPluginFetcher(url, { fetch: async () => Response.json(manifest()) } as unknown as Fetcher);
    if (id === 'reader') rowId = row;
  }
  await approvePageTypeAccess(env.DB, 'people', 'person', 'write', 'test');
  await approvePageTypeAccess(env.DB, 'reader', 'person', 'read', 'test');
  const create = async (name: string, lect: unknown) => {
    const created = await api('people', 'POST', '/pages', { page_type: 'person', name, lect });
    expect(created.status).toBe(201);
    return created.body.page.id as number;
  };
  jane = await create('Jane', { email: [{ email: 'Jane@example.com' }], position: [{ email: 'j.work@example.net', general_email: 'info@example.net' }], badge: 'K4471', mobile: '91234567' });
  boss = await create('Boss', { email: [{ email: 'boss@example.com' }], assistant: [{ email: 'jane@example.com' }] });
  await create('Longer', { email: [{ email: 'jane@example.com.test' }] });
});
afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

/** The answer for these pages: each id with the uuid of its page. */
const found = async (...ids: number[]) => ({ ids, uuids: await Promise.all(ids.map(async (id) =>
  (await env.DB.prepare('SELECT uuid FROM pages WHERE id = ?').bind(id).first<{ uuid: string }>())!.uuid)) });

it('finds the page holding exactly this address, and nothing for an unknown one', async () => {
  expect(await decide('approve')).toBe(302);
  for (const value of ['jane@example.com', ' JANE@example.com ', 'j.work@example.net']) {
    expect(await lookup(value), value).toEqual({ status: 200, body: await found(jane) });
  }
  for (const value of ['stranger@example.com', 'jane', 'ane@example.com', 'jane@example.', '@example.com', '%', 'info@example.net']) {
    expect(await lookup(value), value).toEqual({ status: 200, body: await found() });
  }
  // Only in the fields asked for: Boss's assistant is not Boss.
  expect((await lookup('jane@example.com', { fields: ['assistant[*].email'] })).body).toEqual(await found(boss));
});

describe('contacts stored before their email was labelled', () => {
  // As the row was before the label: clear text, no page key, no index rows.
  const unsealed = async (name: string, lect: unknown) => (await env.DB.prepare("INSERT INTO pages (uuid, page_type, name, slug, lect) VALUES (?, 'person', ?, ?, ?) RETURNING id")
    .bind(crypto.randomUUID(), name, name.toLowerCase(), JSON.stringify(lect)).first<{ id: number }>())!.id;
  const stored = async (id: number) => (await env.DB.prepare('SELECT lect FROM pages WHERE id = ?').bind(id).first<{ lect: string }>())!.lect;
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM settings WHERE key = 'sealed_field_sweep'").run();
    await decide('approve');
  });

  it('finds an unsealed one, ignoring case, and still finds it once the sweep has sealed it', async () => {
    const old = await unsealed('Old', { email: [{ email: 'Old@Example.com ' }] });
    for (const value of ['old@example.com', 'OLD@example.com']) expect((await lookup(value)).body, value).toEqual(await found(old));
    // Finding it does not show it.
    expect((await api('reader', 'GET', `/pages/${old}`)).body.page.lect.email[0].email).toBe('***');
    while (await runSealedFieldSweep(keyed));
    expect(await stored(old)).toContain('enc:1:');
    expect((await lookup('old@example.com')).body).toEqual(await found(old));
  });

  it('finds sealed and unsealed ones together, each once, lowest id first', async () => {
    const old = await unsealed('Old', { position: [{ email: 'jane@example.com' }] });
    // One contact with a sealed address and a clear one.
    const half = JSON.parse(await stored(jane));
    half.position.push({ email: 'jane@example.com' });
    await env.DB.prepare('UPDATE pages SET lect = ? WHERE id = ?').bind(JSON.stringify(half), jane).run();
    expect((await lookup('jane@example.com')).body).toEqual(await found(...[jane, old].sort((a, b) => a - b)));
  });

  it('does not match a near miss, or the address in a field not asked for', async () => {
    await unsealed('Prefix', { email: [{ email: 'xold@example.com' }] });
    await unsealed('Suffix', { email: [{ email: 'old@example.com.test' }] });
    await unsealed('Sentence', { email: [{ email: 'Old <old@example.com>' }] });
    await unsealed('Elsewhere', { note: 'old@example.com', position: [{ general_email: 'old@example.com' }] });
    const helper = await unsealed('Helper', { assistant: [{ email: 'old@example.com' }] });
    for (const value of ['old@example.com', 'old', '@', '%@example.com', '"']) expect((await lookup(value)).body, value).toEqual(await found());
    expect((await lookup('old@example.com', { fields: ['assistant[*].email'] })).body).toEqual(await found(helper));
  });
});

it('needs its own approval, the declaration and read access', async () => {
  const before = (await audits()).length;
  const refused = { status: 403, body: { error: 'forbidden_capability', capability: 'lookup:person' } };
  expect(await lookup('jane@example.com')).toEqual(refused);
  expect(await audits()).toHaveLength(before);
  const screen = await (await admin(`${rowId}/page-types`)).text();
  expect(screen).toContain('"capability":"lookup:person"');
  for (const capability of ['lookup:', 'lookup:*', 'lookup:story']) expect(await decide('approve', capability), capability).toBe(400);
  expect(await decide('approve')).toBe(302);
  expect((await lookup('jane@example.com')).status).toBe(200);

  expect(await decide('revoke')).toBe(302);
  expect(await lookup('jane@example.com')).toEqual(refused);
  expect(await decide('approve')).toBe(302);
  reader = { ...reader, capabilities: [] };
  clearManifestCache();
  expect(await lookup('jane@example.com')).toEqual(refused);

  reader = { ...reader, capabilities: ['lookup:person'] };
  await env.DB.prepare("DELETE FROM plugin_page_type_approvals WHERE plugin_id = 'reader'").run();
  clearManifestCache();
  expect((await lookup('jane@example.com')).body).toMatchObject({ error: 'forbidden_page_type' });
});

it('takes only labelled email fields and one whole value', async () => {
  await decide('approve');
  for (const fields of [['badge'], ['mobile'], ['position[*].general_email'], ['email'], ['position[*].email', 'name'], ['constructor'], [], 'email[*].email', [1]]) {
    expect(await lookup('jane@example.com', { fields }), JSON.stringify(fields)).toEqual({ status: 400, body: { error: 'invalid_fields' } });
  }
  for (const value of ['', '***', 'j***@ex***e.com', ['jane@example.com'], undefined, 'a'.repeat(321)]) {
    expect(await lookup(value)).toEqual({ status: 400, body: { error: 'invalid_value' } });
  }
});

it('leaves the search rules as they were', async () => {
  await decide('approve');
  expect((await api('reader', 'POST', '/pages/search', { page_type: 'person', criteria: [{ term: 'jane@example.com', path: 'email[*].email' }] })).status).toBe(403);
  expect((await api('reader', 'POST', '/pages/search', { page_type: 'person', criteria: [{ term: 'jane@example.com' }] })).body.total).toBe(0);
  expect((await api('reader', 'GET', `/pages/${jane}`)).body.page.lect.email[0].email).toBe('***');
});

it('is audited without the address, and capped apart for the plugin and each user', async () => {
  await decide('approve');
  const token = { 'x-acting-user-token': (await signActingToken(keyed, { tenantId: pluginTenantId(keyed), pluginId: 'reader', userId: VIEWER, sid: String(SESSION) }))! };
  const before = (await audits()).length;
  await lookup('jane@example.com');
  // The user has no pii:reveal: a lookup answers them, a search does not.
  expect((await lookup('jane@example.com', {}, token)).body).toEqual(await found(jane));
  expect((await api('reader', 'POST', '/pages/search', { page_type: 'person', criteria: [{ term: 'jane@example.com', path: 'email[*].email' }] }, token)).status).toBe(403);
  await lookup('stranger@example.com', {}, token);
  const rows = await audits();
  expect(rows).toHaveLength(before + 3);
  expect(rows[0]).toMatchObject({ acting_via: 'reader', target_id: 'reader', actor_user_id: String(VIEWER) });
  expect(JSON.stringify(rows)).not.toMatch(/jane@|stranger@/i);

  await env.DB.prepare("UPDATE settings SET value = json_set(value, '$.count', ?) WHERE key = 'plugin.email-lookup.reader.plugin'").bind(LOOKUPS_PER_HOUR).run();
  expect(await lookup('jane@example.com')).toEqual({ status: 429, body: { error: 'lookup_limited' } });
  // Naming a user without proof does not open their allowance; a signed-in one keeps theirs.
  expect((await lookup('jane@example.com', {}, { 'x-acting-user-id': String(VIEWER) })).status).toBe(429);
  expect(await lookup('jane@example.com', {}, token)).toEqual({ status: 200, body: await found(jane) });
  await env.DB.prepare("UPDATE settings SET value = json_set(value, '$.hour', '2000-01-01T00') WHERE key LIKE 'plugin.email-lookup.%'").run();
  expect((await lookup('jane@example.com')).status).toBe(200);
});

it('H64 excludes a limited page from lookup for the plugin and a user without access', async () => {
  await decide('approve');
  const { uuids } = await found(jane);
  await env.DB.prepare('INSERT INTO page_access_policies(page_uuid,owner_id,mode) VALUES (?,?,600)').bind(uuids[0],VIEWER+100).run();
  try {
    await env.DB.prepare("UPDATE users SET role='editor' WHERE id=?").bind(VIEWER).run();
    const proof = await signActingToken(keyed, { tenantId: pluginTenantId(keyed), pluginId: 'reader', userId: VIEWER, sid: String(SESSION) });
    expect(await lookup('jane@example.com')).toEqual({ status: 200, body: await found() });
    expect(await lookup('jane@example.com', {}, { 'x-acting-user-token':proof! })).toEqual({ status: 200, body: await found() });
  } finally {
    await env.DB.prepare('DELETE FROM page_access_policies WHERE page_uuid=?').bind(uuids[0]).run();
  }
});
