import { signedFetch } from './signed-fetch';
// `reveal:<type>`: a plugin an administrator approved is sent real names and
// contact details for that page type, unless the user it acts for may not see them.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import worker from '../src/index';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { signActingToken } from '../src/features/plugins/acting-user';
import { approvePageTypeAccess } from '../src/features/plugins/page-types';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';
import { signJWT, formAuth } from './auth-fixtures';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
// Legacy reveal behavior remains covered separately from strict authorization.
const keyed = {
  PLUGIN_ACTING_USER_STRICT: 'false',
  ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined,
  PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } }),
} as Env;
const VIEWER = 7501, SESSION = 75010;
let manifest: Record<string, unknown>, rowId: number, count = 0;

async function send(url: string, init: RequestInit, headers: Record<string, string>): Promise<Response> {
  count++;
  const ctx = createExecutionContext();
  const response = await signedFetch(worker, new Request(url, { redirect: 'manual', ...init, headers: { 'CF-Connecting-IP': `10.97.${Math.floor(count / 250)}.${count % 250 + 1}`, ...headers } }), keyed, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const response = await send(`https://cms.example.com/__cms${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) },
    { 'content-type': 'application/json', 'x-plugin-id': 'mailer', 'x-plugin-secret': 'mailer-secret', ...headers });
  return { status: response.status, body: await response.json() };
}
async function admin(path: string, form?: Record<string, string>): Promise<Response> {
  const cookie = `access_token=${await signJWT({ sub: '7301', name: 'Admin', email: 'admin@example.invalid', role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  return send(`http://localhost/admin/plugins-manage/${path}`, { method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined },
    { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin' });
}
const decide = async (decision: 'approve' | 'revoke', capability = 'reveal:invitee') => (await admin(`${rowId}/capabilities/${decision}`, { capability })).status;
const as = async (role: string, sid: string | null = String(SESSION)) => {
  await env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(role, VIEWER).run();
  return { 'x-acting-user-token': (await signActingToken(keyed, { tenantId: pluginTenantId(keyed), pluginId: 'mailer', userId: VIEWER, sid }))! };
};
const show = async (headers?: Record<string, string>) => (await api('GET', `/pages/${ada}`, undefined, headers)).body.page;

const REAL = { name: 'Ada', lect: { email: 'ada@example.com', phone: '91234567', diagnosis: '***' } };
const HIDDEN = { name: '***', lect: { email: '***', phone: '***', diagnosis: '***' } };
let ada: number;
beforeEach(async () => {
  for (const table of ['page_versions', 'page_tags', 'pages', 'page_keys', 'page_blind_tokens', 'plugin_page_type_approvals', 'plugin_capability_approvals', 'plugin_identity_approvals', 'plugins']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, oauth_id, email, name, role) VALUES (?, 'test:7501', 'user7501@example.com', 'Test User', 'admin') ON CONFLICT(id) DO UPDATE SET role = excluded.role, disabled_at = NULL").bind(VIEWER),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(VIEWER),
    env.DB.prepare("INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (?, ?, 'hash-75010', datetime('now', '+1 day'))").bind(SESSION, VIEWER),
  ]);
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
  manifest = { id: 'mailer', name: 'Mailer', version: '1', trustLevel: 'trusted-ui', capabilities: ['reveal:invitee'], contentTypes: {
    blueprint: { invitee: ['@email', '@phone', '@diagnosis', '@status'], sponsor: ['@email'] },
    sensitiveFields: { invitee: { fields: { email: { class: 'pii', search: 'exact', kind: 'email' }, diagnosis: { class: 'phi', search: 'none' } } } },
  } };
  const url = 'https://mailer.invalid/plugin';
  rowId = (await env.DB.prepare("INSERT INTO plugins (label, url, enabled, secret) VALUES ('mailer', ?, 1, 'mailer-secret') RETURNING id").bind(url).first<{ id: number }>())!.id;
  await env.DB.prepare("INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (?, 'mailer')").bind(rowId).run();
  __injectPluginFetcher(url, { fetch: async () => Response.json(manifest) } as unknown as Fetcher);
  for (const type of ['invitee', 'sponsor']) await approvePageTypeAccess(env.DB, 'mailer', type, 'write', 'test');
  const made = await api('POST', '/pages', { page_type: 'invitee', name: 'Ada', lect: { email: 'ada@example.com', phone: '91234567', diagnosis: 'asthma', status: 'new' } });
  expect(made).toMatchObject({ status: 201, body: { page: HIDDEN } });
  ada = made.body.page.id;
});
afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

it('sends real values only for an approved, still requested type', async () => {
  expect(await show()).toMatchObject(HIDDEN);
  expect(await (await admin(`${rowId}/page-types`)).text()).toContain('"capability":"reveal:invitee"');
  for (const capability of ['reveal:', 'reveal:*', 'reveal:sponsor']) expect(await decide('approve', capability), capability).toBe(400);
  expect(await decide('approve')).toBe(302);
  expect(await show()).toMatchObject(REAL);

  const other = await api('POST', '/pages', { page_type: 'sponsor', name: 'Acme', lect: { email: 'acme@example.com' } });
  expect(other.body.page).toMatchObject({ name: '***', lect: { email: '***' } });

  manifest = { ...manifest, capabilities: [] };
  clearManifestCache();
  expect(await show()).toMatchObject(HIDDEN);
  manifest = { ...manifest, capabilities: ['reveal:invitee'] };
  clearManifestCache();
  expect(await show()).toMatchObject(REAL);
  expect(await decide('revoke')).toBe(302);
  expect(await show()).toMatchObject(HIDDEN);
});

it('lets a plugin ask for any type, each approved on its own', async () => {
  manifest = { ...manifest, capabilities: ['reveal:*'] };
  clearManifestCache();
  const sponsor = async () => (await api('POST', '/pages', { page_type: 'sponsor', name: 'Acme', lect: { email: 'acme@example.com' } })).body.page.name;
  const page = await (await admin(`${rowId}/page-types`)).text();
  for (const type of ['invitee', 'sponsor']) expect(page).toContain(`"capability":"reveal:${type}","approved":false`);
  expect(page).not.toContain('reveal:*');
  // Asking is not enough, and nobody can approve them all at once.
  expect(await show()).toMatchObject(HIDDEN);
  expect(await decide('approve', 'reveal:*')).toBe(400);

  expect(await decide('approve')).toBe(302);
  expect(await show()).toMatchObject(REAL);
  expect(await sponsor()).toBe('***');
  expect(await show(await as('contact_viewer_none'))).toMatchObject(HIDDEN);
  await as('admin');
});

it('covers every way of reading and writing pages, and never health data', async () => {
  await decide('approve');
  const pages = [
    (await api('GET', '/pages?page_type=invitee')).body.pages[0],
    (await api('POST', '/pages/search', { page_type: 'invitee', criteria: [{ term: 'Ada' }] })).body.pages[0],
    (await api('PUT', `/pages/${ada}`, { lect: { status: 'invited' } })).body.page,
    (await api('PATCH', '/pages/batch', { pages: [{ id: ada, lect: { status: 'sent' } }] })).body.updated[0],
  ];
  for (const page of pages) expect(page).toMatchObject(REAL);
  // A plugin may ask to be shown less than it is approved for.
  const partial = await show({ 'x-mask-style': 'partial' });
  expect(partial.lect.email).toBe('***');
  expect(partial.name).toContain('***');
  // Writing back what it read keeps what it was not shown.
  await api('PUT', `/pages/${ada}`, { lect: (await show()).lect });
  const stored = (await env.DB.prepare('SELECT lect FROM pages WHERE id = ?').bind(ada).first<{ lect: string }>())!.lect;
  expect(stored).not.toMatch(/ada@example\.com|asthma/);
  expect(JSON.parse(stored).diagnosis).toMatch(/^enc:/);
});

it('stays hidden from a user who may not reveal personal data', async () => {
  await decide('approve');
  expect(await show(await as('admin'))).toMatchObject(REAL);
  // A background job for a user carries no session, but still names them.
  expect(await show(await as('admin', null))).toMatchObject(REAL);
  expect(await show(await as('contact_viewer_none'))).toMatchObject(HIDDEN);
  expect(await show(await as('contact_viewer_none', null))).toMatchObject(HIDDEN);
  // The plugin's own word for who the user is counts for nothing.
  await as('admin');
  expect(await show({ 'x-acting-user-id': String(VIEWER) })).toMatchObject(HIDDEN);
});

it('sends an spi field only to a signed-in user who may reveal, and logs it as spi', async () => {
  const contentTypes = manifest.contentTypes as any;
  contentTypes.blueprint.invitee.push('@id_no');
  contentTypes.sensitiveFields.invitee.fields.id_no = { class: 'spi', search: 'exact', kind: 'id' };
  clearConfigCache(); clearManifestCache();
  await api('PUT', `/pages/${ada}`, { lect: { id_no: 'A1234567' } });
  expect(await show(await as('admin'))).toMatchObject(HIDDEN);
  await decide('approve');
  const idNo = async (headers?: Record<string, string>) => (await show(headers)).lect.id_no;
  // Neither the plugin alone nor a background job for the user is enough.
  expect(await idNo()).toBe('***');
  expect(await idNo(await as('admin', null))).toBe('***');
  expect(await idNo(await as('contact_viewer_none'))).toBe('***');
  await env.DB.prepare('DELETE FROM audit_events').run();
  expect(await show(await as('admin'))).toMatchObject({ lect: { ...REAL.lect, id_no: 'A1234567' } });
  expect((await env.DB.prepare("SELECT data_class FROM audit_events WHERE action = 'page.pii-reveal'").all()).results).toEqual([{ data_class: 'spi' }]);
});

it('logs each reveal', async () => {
  const reveals = async () => (await env.DB.prepare("SELECT acting_via, detail FROM audit_events WHERE action = 'page.pii-reveal'").all<Record<string, unknown>>()).results;
  const before = (await reveals()).length;
  await show();
  expect(await reveals()).toHaveLength(before);
  await decide('approve');
  await show();
  const after = await reveals();
  expect(after).toHaveLength(before + 1);
  expect(after.at(-1)).toMatchObject({ acting_via: 'mailer' });
  expect(JSON.stringify(after)).not.toContain('ada@');
});

it('works for a type another plugin owns, but not without access to it', async () => {
  manifest = { ...manifest, capabilities: ['reveal:visitor'], contentTypes: { blueprint: {}, writeTypes: ['visitor'] } };
  clearManifestCache();
  const { id } = (await env.DB.prepare("INSERT INTO pages (uuid, page_type, name, slug, lect) VALUES ('visitor-1', 'visitor', 'Grace', 'grace', ?) RETURNING id")
    .bind(JSON.stringify({ email: 'grace@example.com' })).first<{ id: number }>())!;
  const read = (headers?: Record<string, string>) => api('GET', `/pages/${id}`, undefined, headers);
  expect(await decide('approve', 'reveal:visitor')).toBe(302);
  expect((await read()).status).toBe(403);
  await approvePageTypeAccess(env.DB, 'mailer', 'visitor', 'write', 'test');
  expect((await read()).body.page).toMatchObject({ name: 'Grace', lect: { email: 'grace@example.com' } });
  // A page open to anyone asks for less, approved or not.
  expect((await read({ 'x-mask-style': 'partial' })).body.page).toMatchObject({ name: 'Gr***' + 'e' });
});

it('shows an event whose form has an email label by its name, without any approval', async () => {
  const lect = { _blocks: [{ _type: 'rsvp-public-form', label_email: { en: 'Your email' } }] };
  const made = await api('POST', '/pages', { page_type: 'sponsor', name: 'Launch Party', slug: 'launch', lect });
  expect(made.body.page).toMatchObject({ name: 'Launch Party', slug: 'launch' });
  expect(made.body.page.lect._blocks[0].label_email.en).toBe('Your email');
  const real = await api('POST', '/pages', { page_type: 'sponsor', name: 'Launch Party', slug: 'launch-2', lect: { ...lect, email: 'ada@example.com' } });
  expect(real.body.page).toMatchObject({ name: '***', slug: '***', lect: { email: '***' } });
});

it('keeps approved personal fields masked without proof after cutover', async () => {
  await decide('approve');
  const saved = keyed.PLUGIN_ACTING_USER_STRICT;
  try {
    keyed.PLUGIN_ACTING_USER_STRICT = 'true';
    expect(await show()).toMatchObject(HIDDEN);
    expect(await show(await as('admin'))).toMatchObject(REAL);
  } finally {
    keyed.PLUGIN_ACTING_USER_STRICT = saved;
  }
});
