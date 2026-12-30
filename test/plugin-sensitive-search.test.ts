import { authorizedPluginFetch } from './authorized-plugin-fetch';
// A plugin is shown *** for a field labelled pii or phi. It must not be able to
// work the value out from which pages a filter, a range or a search returns.
// The labels decide, whatever the field is called.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { cmsConfig } from '../src/cms-config';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { signActingToken } from '../src/features/plugins/acting-user';
import { isLabelledPath, SENSITIVE_SEARCHES_PER_HOUR } from '../src/features/plugins/api/sensitive-search';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const keyed = {
  ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined,
  PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } }),
} as Env;
const URL_ = 'https://sensitive-search.invalid/plugin', PLUGIN_ID = 'sensitive-search', SECRET = 'sensitive-search-secret';
const REVEALER = 7101, VIEWER = 7102, SESSION = 71010;
const EMAIL = 'jane.example@example.com';

let count = 0;
async function api(method: string, path: string, body?: unknown, token?: string | null, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  count++;
  const ctx = createExecutionContext();
  const response = await authorizedPluginFetch(worker, new Request(`https://cms.example.com/__cms${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      'content-type': 'application/json', 'x-plugin-id': PLUGIN_ID, 'x-plugin-secret': SECRET, ...headers,
      'CF-Connecting-IP': `10.97.${Math.floor(count / 250)}.${count % 250 + 1}`, ...(token ? { 'x-acting-user-token': token } : {}),
    },
  }), keyed, ctx);
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: await response.json() };
}
const list = (query: Record<string, string>, token?: string | null) => api('GET', `/pages?${new URLSearchParams({ page_type: 'person', ...query })}`, undefined, token);
const search = (criterion: Record<string, unknown>, token?: string | null, extra: Record<string, unknown> = {}) =>
  api('POST', '/pages/search', { page_type: 'person', criteria: [criterion], ...extra }, token);
const batch = (query: Record<string, unknown>, token?: string | null) =>
  api('POST', '/pages/list-batch', { queries: [{ key: 'a', page_type: 'person', limit: 5, sort: 'name', order: 'ASC', ...query }] }, token);
const token = async (userId: number, sid: string | null) => (await signActingToken(keyed, { tenantId: pluginTenantId(keyed), pluginId: PLUGIN_ID, userId, sid }))!;

let revealer: string, viewer: string, background: string, saved: typeof cmsConfig.sensitiveFields;
beforeAll(() => {
  saved = cmsConfig.sensitiveFields;
  // `person` is labelled by the deployment. `badge` reads like nothing personal.
  cmsConfig.sensitiveFields = { person: { fields: {
    email: { class: 'pii', search: 'exact+ngram', kind: 'email' },
    badge: { class: 'phi', search: 'exact', kind: 'id' },
    'position[*].email': { class: 'pii', search: 'exact+ngram', kind: 'email' },
  } } };
});
afterAll(() => { cmsConfig.sensitiveFields = saved; });

beforeEach(async () => {
  for (const table of ['page_versions', 'page_tags', 'pages', 'page_keys', 'page_blind_tokens', 'plugin_page_type_approvals', 'plugin_identity_approvals', 'plugins']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings WHERE key LIKE 'plugin.sensitive-search.%'"),
    env.DB.prepare('DELETE FROM sessions WHERE user_id IN (?, ?)').bind(REVEALER, VIEWER),
    ...[[REVEALER, 'admin'], [VIEWER, 'contact_viewer']].map(([id, role]) => env.DB.prepare(
      `INSERT INTO users (id, oauth_id, email, name, role) VALUES (?, ?, ?, 'Test User', ?)
       ON CONFLICT(id) DO UPDATE SET role = excluded.role, disabled_at = NULL`,
    ).bind(id, `test:${id}`, `user${id}@example.com`, role)),
    ...[[SESSION, REVEALER], [SESSION + 1, VIEWER]].map(([id, user]) => env.DB.prepare(
      "INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (?, ?, ?, datetime('now', '+1 day'))",
    ).bind(id, user, `hash-${id}`)),
    env.DB.prepare("INSERT INTO plugins(id,uuid,label,url,enabled,config,secret) VALUES (24620,'sensitive-search-registry','Plugin',?,1,'{}',?)").bind(URL_, SECRET),
    env.DB.prepare('INSERT INTO plugin_identity_approvals(plugin_row_id,manifest_id) VALUES (24620,?)').bind(PLUGIN_ID),
    ...['person', 'own', 'plain'].map((type) => env.DB.prepare(
      "INSERT INTO plugin_page_type_approvals(plugin_id,page_type,access,approved_by) VALUES (?,?,'write','admin')").bind(PLUGIN_ID, type)),
  ]);
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
  __injectPluginFetcher(URL_, { fetch: async () => Response.json({ id: PLUGIN_ID, name: 'People', version: '1', trustLevel: 'trusted-ui', contentTypes: {
    blueprint: { own: ['@code', '@email'], plain: ['@email', '@mobile'] }, writeTypes: ['person'],
    sensitiveFields: { own: { fields: { code: { class: 'pii', search: 'exact+ngram' } } } },
  } }) } as unknown as Fetcher);
  await env.DB.prepare("INSERT OR IGNORE INTO roles(name,label) VALUES ('contact_viewer','Contact Viewer')").run();
  await env.DB.prepare("INSERT OR IGNORE INTO role_permissions(role,permission) VALUES ('contact_viewer','content:read')").run();
  revealer = await token(REVEALER, String(SESSION));
  viewer = await token(VIEWER, String(SESSION + 1));
  background = await token(REVEALER, null);
  expect((await api('POST', '/pages', { page_type: 'person', name: 'Jane Example', lect: {
    email: EMAIL, badge: 'K4471', work_email: 'desk@example.org', mobile: '91234567', note: 'prefers mornings',
    position: [{ title: { en: 'Director' }, email: 'director@example.net' }],
  } })).status).toBe(201);
});
afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

it('finds quotation marks and backslashes in the text, not in its JSON', async () => {
  expect((await api('POST', '/pages', { page_type: 'plain', name: 'Quote', lect: { note: { en: 'Say "yes" to C:\\fun, "yes" 开' } } })).status).toBe(201);
  for (const [term, total] of [['"yes"', 1], ['C:\\fun', 1], ['"yes" 開', 1], ['"en"', 0], ['yes\\', 0]] as const) {
    expect((await list({ page_type: 'plain', q: term })).body.total, `q=${term}`).toBe(total);
    expect((await search({ term }, null, { page_type: 'plain' })).body.total, `search ${term}`).toBe(total);
    expect((await search({ term, path: 'note' }, null, { page_type: 'plain' })).body.total, `search note ${term}`).toBe(total);
  }
});

it('takes a long term in a text search', async () => {
  const text = 'Annual dinner of the harbour society "開幕典禮暨頒獎晚會"';
  expect((await api('POST', '/pages', { page_type: 'plain', name: 'Long', lect: { note: { en: text } } })).status).toBe(201);
  for (const [term, total] of [[text, 1], ['开幕典礼暨颁奖晚会', 1], [`${text} zebra`, 0]] as const) {
    expect((await list({ page_type: 'plain', q: term })).body.total, `q=${term}`).toBe(total);
    expect((await search({ term }, null, { page_type: 'plain' })).body.total, `search ${term}`).toBe(total);
  }
});

describe('searching labelled fields', () => {
  it('gives a plugin no way to test one without a permitted user', async () => {
    for (const caller of [null, viewer, background]) {
      for (const [field, value] of [['email', EMAIL], ['badge', 'K4471']]) {
        const refused = { status: 403, body: { error: 'masked_field', field } };
        expect(await list({ field_key: field, field_value: value }, caller)).toEqual(refused);
        expect(await list({ range_key: field, range_from: 'A' }, caller)).toEqual(refused);
        expect(await batch({ field_key: field, field_values: [value] }, caller)).toEqual(refused);
        expect(await batch({ range_key: field, range_from: 'A' }, caller)).toEqual(refused);
        expect(await search({ term: value, path: field }, caller)).toEqual(refused);
        expect(await search({ term: value, path: field }, caller, { sealed: true })).toEqual(refused);
        expect(await search({ term: value, path: field }, caller, { page_type: undefined, page_types: ['plain', 'person'] })).toEqual(refused);
      }
      for (const path of ['$.email', 'email.en', 'position[*].email', 'position[0].email', 'position[*].$.email']) {
        expect((await search({ term: 'e', path }, caller)).status, path).toBe(403);
      }
      // Free text and a parent path go ahead, and find nothing in them.
      for (const term of ['jane.exa', EMAIL, 'K4471', 'director@', '@example.com']) {
        expect((await list({ q: term }, caller)).body.total, `q=${term}`).toBe(0);
        expect((await search({ term }, caller)).body, `search ${term}`).toMatchObject({ total: 0, sealed: false });
      }
      expect((await search({ term: 'director@', path: 'position' }, caller)).body.total).toBe(0);
    }
    // Naming the permitted user without proof changes nothing.
    expect((await api('GET', `/pages?page_type=person&field_key=email&field_value=${EMAIL}`, undefined, null, { 'x-acting-user-id': String(REVEALER) })).status).toBe(403);
  });

  it('goes by the label and not by the name of the field', async () => {
    // On `person`, work_email and mobile have no label. On `own`, code has one and email has none.
    expect((await list({ field_key: 'work_email', field_value: 'desk@example.org' })).body.total).toBe(1);
    expect((await search({ term: '9123', path: 'mobile' })).body.total).toBe(1);
    expect((await list({ range_key: 'mobile', range_from: '9' })).status).toBe(200);
    for (const page_type of ['own', 'plain']) {
      expect((await api('POST', '/pages', { page_type, name: 'Record', lect: { code: 'AB12', email: EMAIL } })).status).toBe(201);
      expect((await list({ page_type, field_key: 'email', field_value: EMAIL })).body.total, page_type).toBe(1);
    }
    // A plugin's own page type is no exception.
    expect(await list({ page_type: 'own', field_key: 'code', field_value: 'AB12' })).toEqual({ status: 403, body: { error: 'masked_field', field: 'code' } });
    expect((await list({ page_type: 'plain', field_key: 'code', field_value: 'AB12' })).body.total).toBe(1);
  });

  it('still finds people by name and by ordinary fields for everyone', async () => {
    for (const caller of [null, viewer, revealer]) {
      for (const term of ['Jane', 'jane example', 'mornings']) {
        expect((await list({ q: term }, caller)).body.total, `q=${term}`).toBe(1);
        expect((await search({ term }, caller)).body.total, `search ${term}`).toBe(1);
      }
      expect((await search({ term: 'Director', path: 'position[*].title' }, caller)).body.total).toBe(1);
    }
  });

  it('lets a signed-in user with pii:reveal search them, still masked in the answer', async () => {
    for (const [name, result] of Object.entries({
      field: await list({ field_key: 'email', field_value: 'JANE.example@example.com' }, revealer),
      phi: await list({ field_key: 'badge', field_value: 'K4471' }, revealer),
      part: await search({ term: 'jane.exa', path: 'email' }, revealer),
      item: await search({ term: 'director@example.net', path: 'position[*].email' }, revealer),
      text: await search({ term: 'jane.exa' }, revealer),
      q: await list({ q: 'jane.exa' }, revealer),
      'q with a filter': await list({ q: 'jane.exa', field_key: 'note', field_value: 'prefers mornings' }, revealer),
    })) {
      expect(result.status, name).toBe(200);
      expect(result.body.total, name).toBe(1);
      expect(JSON.stringify(result.body), name).not.toMatch(/jane\.example|K4471|director@/);
    }
    expect((await batch({ field_key: 'email', field_values: [EMAIL] }, revealer)).body.pages_by_type.a.pages).toHaveLength(1);
    expect((await list({ field_key: 'email', field_value: 'jane' }, revealer)).body.total).toBe(0);
    expect((await list({ q: 'jane.exa', field_key: 'note', field_value: 'other' }, revealer)).body.total).toBe(0);
    // A range gives a value away by halves, so no one gets one.
    expect((await list({ range_key: 'email', range_from: 'j' }, revealer)).status).toBe(403);
    // The plugin can ask for less on the user's behalf.
    expect((await search({ term: 'jane.exa' }, revealer, { sealed: false })).body).toMatchObject({ total: 0, sealed: false });
    expect((await search({ term: 'jane.exa', path: 'email' }, revealer, { sealed: false })).status).toBe(403);
  });

  it('stops when the user signs out or loses the permission', async () => {
    await env.DB.prepare("UPDATE users SET role = 'contact_viewer' WHERE id = ?").bind(REVEALER).run();
    expect((await list({ field_key: 'email', field_value: EMAIL }, revealer)).status).toBe(403);
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(SESSION).run();
    expect((await list({ field_key: 'email', field_value: EMAIL }, revealer)).status).toBe(401);
  });

  it('caps these searches per user and plugin, and logs each without its text', async () => {
    const logged = async () => (await env.DB.prepare("SELECT * FROM audit_events WHERE action = 'plugin.sensitive-search' AND actor_user_id = ? ORDER BY seq DESC")
      .bind(String(REVEALER)).all<Record<string, unknown>>()).results;
    const before = (await logged()).length;
    await search({ term: 'jane.exa' }, revealer);
    await search({ term: 'mornings', path: 'note' }, revealer); // names no labelled field
    await search({ term: 'Record' }, revealer, { page_type: 'plain' }); // a type without labels
    const rows = await logged();
    expect(rows).toHaveLength(before + 1);
    expect(rows[0]).toMatchObject({ acting_via: PLUGIN_ID, target_id: PLUGIN_ID });
    expect(JSON.stringify(rows[0])).not.toContain('jane.exa');

    await env.DB.prepare("UPDATE settings SET value = json_set(value, '$.count', ?) WHERE key LIKE 'plugin.sensitive-search.%'").bind(SENSITIVE_SEARCHES_PER_HOUR).run();
    expect(await search({ term: 'jane.exa' }, revealer)).toEqual({ status: 429, body: { error: 'sensitive_search_limited' } });
    expect((await search({ term: 'Jane' })).status).toBe(200);
    await env.DB.prepare("UPDATE settings SET value = json_set(value, '$.hour', '2000-01-01T00') WHERE key LIKE 'plugin.sensitive-search.%'").run();
    expect((await search({ term: 'jane.exa' }, revealer)).status).toBe(200);
  });

  it('recognizes a labelled field however the path is written', () => {
    const labels = { person: { publish: 'strip' as const, fields: { 'position[*].email': { class: 'pii' as const, search: 'none' as const, kind: 'text' as const } } } };
    for (const path of ['position[*].email', 'position[3].email', 'position.email', '$.position[0].email.en', '.position[0]..email']) {
      expect(isLabelledPath(labels, ['person'], path), path).toBe(true);
    }
    for (const path of ['email', 'position', 'position[*].emails', 'position[*].title']) expect(isLabelledPath(labels, ['person'], path), path).toBe(false);
    expect(isLabelledPath(labels, ['constructor', 'other'], 'position[*].email')).toBe(false);
  });
});
