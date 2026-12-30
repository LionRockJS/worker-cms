import { authorizedPluginFetch } from './authorized-plugin-fetch';
// Phase 2 of field encryption: declared lect fields are sealed wherever a page
// is written and opened (or masked) wherever one is read.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { cmsConfig } from '../src/cms-config';
import { clearRolePermissionsCache } from '../src/core/auth/access/roles';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { LectFieldCrypto, SEALED_MASK } from '../src/core/compliance/field-crypto/lect-fields';
import { isSealed } from '../src/core/compliance/field-crypto/seal';
import { replaceLectText } from '../src/core/pages/lect/replace-text';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';
import { signJWT } from './auth-fixtures';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const PII_KEYRING = JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } });
const keyed = { ...env, PII_KEYRING, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined } as Env;

const declared = {
  default: { fields: { private: { class: 'pii' as const }, name: { class: 'pii' as const }, 'items[*].name': { class: 'pii' as const } } },
};
let saved: typeof cmsConfig.sensitiveFields;
beforeAll(() => { saved = cmsConfig.sensitiveFields; cmsConfig.sensitiveFields = declared; });
afterAll(() => { cmsConfig.sensitiveFields = saved; });

const fields = () => new LectFieldCrypto(keyed, {
  default: { publish: 'strip', fields: Object.fromEntries(Object.keys(declared.default.fields).map((path) => [path, { class: 'pii', search: 'none', kind: 'text' }])) },
});

describe('lect walker', () => {
  beforeEach(async () => { await env.DB.prepare('DELETE FROM page_keys').run(); });

  it('seals scalars, language maps and item fields, and leaves the rest alone', async () => {
    const lect = JSON.stringify({ private: 'secret', name: { en: 'Alice', 'zh-hant': '陳大文' }, body: 'public', items: [{ _id: 'a', name: 'Bob', role: 'guest' }] });
    const sealed = JSON.parse((await fields().seal({ pageType: 'default', pageUuid: 'walk-1', lect }))!);
    expect(isSealed(sealed.private)).toBe(true);
    expect(isSealed(sealed.name.en) && isSealed(sealed.name['zh-hant'])).toBe(true);
    expect(isSealed(sealed.items[0].name)).toBe(true);
    expect([sealed.body, sealed.items[0].role, sealed.items[0]._id]).toEqual(['public', 'guest', 'a']);

    const opened = await fields().open({ pageType: 'default', pageUuid: 'walk-1', lect: JSON.stringify(sealed) }, true);
    expect(JSON.parse(opened.lect!)).toEqual(JSON.parse(lect));
    expect(opened.sensitive).toBe(true);
    const masked = JSON.parse((await fields().open({ pageType: 'default', pageUuid: 'walk-1', lect: JSON.stringify(sealed) }, false)).lect!);
    expect([masked.private, masked.name.en, masked.items[0].name, masked.body]).toEqual([SEALED_MASK, SEALED_MASK, SEALED_MASK, 'public']);
  });

  it('keeps ciphertext for unchanged values, pairing reordered items by _id', async () => {
    const crypto = fields();
    const first = (await crypto.seal({ pageType: 'default', pageUuid: 'walk-2', lect: JSON.stringify({ private: 'x', items: [{ _id: 'a', name: 'A' }, { _id: 'b', name: 'B' }] }) }))!;
    const stored = JSON.parse(first);
    const next = JSON.parse((await crypto.seal({ pageType: 'default', pageUuid: 'walk-2', previous: first,
      lect: JSON.stringify({ private: 'x', items: [{ _id: 'b', name: 'B' }, { _id: 'a', name: 'A2' }] }) }))!);
    expect(next.private).toBe(stored.private);
    expect(next.items[0].name).toBe(stored.items[1].name);
    expect(next.items[1].name).not.toBe(stored.items[0].name);
  });

  it('keeps stored values for a writer who was shown masks', async () => {
    const crypto = fields();
    const first = (await crypto.seal({ pageType: 'default', pageUuid: 'walk-3', lect: JSON.stringify({ private: 'x' }) }))!;
    const next = await crypto.seal({ pageType: 'default', pageUuid: 'walk-3', previous: first, keepPrevious: true, lect: JSON.stringify({ private: SEALED_MASK }) });
    expect(next).toBe(first);
  });

  it('re-seals a copy under its own page key', async () => {
    const crypto = fields();
    const source = (await crypto.seal({ pageType: 'default', pageUuid: 'walk-src', lect: JSON.stringify({ private: 'x' }) }))!;
    const [copy] = await crypto.sealMany([{ pageType: 'default', pageUuid: 'walk-copy', lect: source, sourceUuid: 'walk-src' }]);
    expect(JSON.parse(copy!).private).not.toBe(JSON.parse(source).private);
    expect(JSON.parse((await crypto.open({ pageType: 'default', pageUuid: 'walk-copy', lect: copy }, true)).lect!).private).toBe('x');
    await expect(crypto.seal({ pageType: 'default', pageUuid: 'walk-other', lect: source })).rejects.toThrow('enc:');
  });

  it('passes undeclared page types through untouched', async () => {
    const lect = JSON.stringify({ private: 'secret' });
    expect(await fields().seal({ pageType: 'article', pageUuid: 'walk-4', lect })).toBe(lect);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM page_keys').first('n')).toBe(0);
  });

  it('never rewrites a sealed value in find and replace', async () => {
    const sealed = JSON.parse((await fields().seal({ pageType: 'default', pageUuid: 'walk-5', lect: JSON.stringify({ private: 'x', body: 'enc:1 text' }) }))!);
    const fragment = String(sealed.private).slice(8, 12);
    expect(replaceLectText({ ...sealed, body: fragment }, fragment, 'zz').lect.private).toBe(sealed.private);
  });
});

describe('admin pages', () => {
  const id = 9931, uuid = '99310000-0000-4000-8000-000000000001';
  let count = 0;
  async function cookie(role: string) {
    return `access_token=${await signJWT({ sub: '9930', email: 'actor@example.invalid', name: 'Actor', role, type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  }
  async function request(path: string, role = 'admin', body?: Record<string, string>, overrides: Partial<Env> = {}) {
    count++;
    const ctx = createExecutionContext();
    const response = await authorizedPluginFetch(worker, new Request(`https://cms.example.com${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'manual', body: body ? new URLSearchParams(body) : undefined,
      headers: { Cookie: await cookie(role), 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.93.${Math.floor(count / 250)}.${count % 250 + 1}` },
    }), { ...keyed, ...overrides }, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  const save = (value: string, role = 'admin', overrides: Partial<Env> = {}) => request(`/admin/pages/${id}`, role,
    { name: 'Page', slug: 'field-crypto-page', page_type: 'default', weight: '5', '.name|mis': value, action: 'update' }, overrides);
  const stored = async () => (await env.DB.prepare('SELECT lect FROM pages WHERE id = ?').bind(id).first<{ lect: string }>())!.lect;
  const open = async () => JSON.parse((await fields().open({ pageType: 'default', pageUuid: uuid, lect: await stored() }, true)).lect!);

  beforeEach(async () => {
    for (const table of ['audit_events', 'audit_mutation_outbox', 'page_versions', 'page_tags', 'pages', 'page_keys', 'data_classes']) {
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    }
    // A role that may edit pages but was not granted cleartext PII.
    await env.DB.prepare("INSERT INTO roles (name, label) VALUES ('writer', 'writer') ON CONFLICT(name) DO NOTHING").run();
    await env.DB.prepare("DELETE FROM role_permissions WHERE role = 'writer'").run();
    for (const permission of ['content:read', 'content:write']) {
      await env.DB.prepare("INSERT INTO role_permissions (role, permission) VALUES ('writer', ?)").bind(permission).run();
    }
    clearRolePermissionsCache();
    clearConfigCache();
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, 'Page', 'field-crypto-page', 'default', ?)")
      .bind(id, uuid, JSON.stringify({ name: { mis: 'legacy plaintext' } })).run();
  });

  it('stores the value and its new version sealed', async () => {
    expect((await save('new confidential body')).status).toBe(302);
    const lect = await stored();
    expect(lect).not.toContain('confidential');
    expect(isSealed(JSON.parse(lect).name.mis)).toBe(true);
    const versions = await env.DB.prepare('SELECT lect FROM page_versions WHERE page_id = ?').bind(id).all<{ lect: string }>();
    expect(versions.results.map((row) => row.lect)).toEqual([lect]);
    expect((await open()).name.mis).toBe('new confidential body');
  });

  it('opens the value for a viewer with pii:reveal and masks it for one without', async () => {
    await save('new confidential body');
    const revealed = await (await request(`/admin/pages/${id}/edit`)).text();
    expect(revealed).toContain('new confidential body');
    // Only the raw lect box (content:raw) shows the stored ciphertext.
    const sealed = JSON.parse(await stored()).name.mis as string;
    expect(revealed).toContain('"showRawLect":true');
    expect(revealed).toContain(sealed);
    const masked = await (await request(`/admin/pages/${id}/edit`, 'writer')).text();
    expect(masked).not.toContain('new confidential body');
    expect(masked).not.toContain('enc:1:');
    expect(masked).toContain('"showRawLect":false');
    const read = await (await request(`/admin/pages/${id}/read`, 'writer')).text();
    expect(read).not.toContain('new confidential body');
  });

  it('marks the declared fields a viewer sees decrypted, and only those', async () => {
    await request(`/admin/pages/${id}`, 'admin', { name: 'Page', slug: 'field-crypto-page', page_type: 'default', weight: '5',
      '.name|mis': 'secret', '.body|mis': 'open text', '.items[0].name|mis': 'item secret', action: 'update' });
    type Field = { data: { field: { inputName: string; sensitive: boolean } } };
    const marked = async (role: string) => {
      const html = await (await request(`/admin/pages/${id}/edit`, role)).text();
      const payload = JSON.parse(html.match(/<script id="cms-render-payload"[^>]*>(.*?)<\/script>/s)![1]);
      const model = payload.bodyView.data.structuredModel as { contentFields: Field[]; itemGroups: Array<{ rows: Array<{ contentFields: Field[] }> }> };
      const fields = [...model.contentFields, ...model.itemGroups.flatMap((group) => group.rows.flatMap((row) => row.contentFields))];
      return Object.fromEntries(fields.map(({ data }) => [data.field.inputName, data.field.sensitive]));
    };
    expect(await marked('admin')).toMatchObject({ '.name|mis': true, '.body|mis': false, '.items[0].name|mis': true });
    expect(Object.values(await marked('writer')).some(Boolean)).toBe(false);
  });

  it('keeps the stored value when a writer without pii:reveal saves the mask back', async () => {
    await save('new confidential body');
    expect((await save(SEALED_MASK, 'writer')).status).toBe(302);
    expect((await open()).name.mis).toBe('new confidential body');
  });

  it('seals a complete replacement from a restricted writer', async () => {
    await save('first body');
    expect((await save('replacement body', 'writer')).status).toBe(302);
    expect((await open()).name.mis).toBe('replacement body');
    expect(await stored()).not.toContain('replacement body');
  });

  it('restores an older sealed version', async () => {
    await save('first body');
    await save('second body');
    const first = await env.DB.prepare("SELECT id FROM page_versions WHERE page_id = ? ORDER BY id ASC LIMIT 1").bind(id).first<{ id: number }>();
    expect((await request(`/admin/pages/${id}`, 'admin', { name: 'Page', slug: 'field-crypto-page', page_type: 'default', action: `revert:${first!.id}` })).status).toBe(302);
    expect((await open()).name.mis).toBe('first body');
  });

  const saveRaw = (lect: string, role = 'admin') => request(`/admin/pages/${id}`, role,
    { name: 'Page', slug: 'field-crypto-page', page_type: 'default', lect_json: lect, action: 'save-raw-lect' });

  it('saves the raw lect verbatim, sealing plaintext and keeping ciphertext that opens', async () => {
    await save('first body');
    const before = JSON.parse(await stored());
    expect((await saveRaw(JSON.stringify({ ...before, private: 'typed in raw', body: 'raw body' }))).status).toBe(302);
    const after = JSON.parse(await stored());
    expect(after.name.mis).toBe(before.name.mis);
    expect(after.body).toBe('raw body');
    expect(isSealed(after.private)).toBe(true);
    expect((await open()).private).toBe('typed in raw');
    const version = await env.DB.prepare('SELECT lect, action FROM page_versions WHERE page_id = ? ORDER BY id DESC LIMIT 1').bind(id).first<{ lect: string; action: string }>();
    expect(version).toEqual({ lect: await stored(), action: 'raw-edit' });
  });

  it('refuses a raw save that is not a JSON object or carries a foreign enc: value', async () => {
    await save('first body');
    const before = await stored();
    expect((await saveRaw('{not json')).status).toBe(422);
    expect((await saveRaw('[1]')).status).toBe(422);
    expect((await saveRaw(JSON.stringify({ name: { mis: 'enc:1:1:AAAA' } }))).status).toBe(422);
    expect(await stored()).toBe(before);
  });

  it('ignores raw lect from a writer without content:raw', async () => {
    await save('first body');
    const before = await stored();
    expect((await saveRaw(JSON.stringify({ body: 'injected' }), 'writer')).status).toBe(403);
    expect((await request(`/admin/pages/${id}`, 'writer', { name: 'Page', slug: 'field-crypto-page', page_type: 'default',
      '.name|mis': SEALED_MASK, lect_json: JSON.stringify({ body: 'injected' }), action: 'update' })).status).toBe(302);
    expect(await stored()).not.toContain('injected');
    expect(JSON.parse(await stored()).name.mis).toBe(JSON.parse(before).name.mis);
  });

  it('refuses a typed enc: value, and refuses to write without keys', async () => {
    const refused = await save('enc:1:1:AAAA');
    expect(refused.status).toBe(422);
    const unkeyed = await save('another body', 'admin', { PII_KEYRING: undefined });
    expect(unkeyed.status).toBe(503);
    expect(await unkeyed.json()).toEqual({ error: 'Field encryption unavailable' });
    expect(JSON.parse(await stored()).name.mis).toBe('legacy plaintext');
  });
});

describe('plugin API', () => {
  const url = 'https://field-crypto.invalid/plugin', pluginId = 'field-crypto-plugin', secret = 'field-crypto-secret';
  let count = 0;
  async function call(method: string, path: string, body?: unknown) {
    count++;
    const ctx = createExecutionContext();
    const response = await authorizedPluginFetch(worker, new Request(`https://cms.example.com/__cms${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-plugin-id': pluginId, 'x-plugin-secret': secret, 'CF-Connecting-IP': `10.94.${Math.floor(count / 250)}.${count % 250 + 1}` },
    }), keyed, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  const storedGuest = async (id: number) => (await env.DB.prepare('SELECT lect FROM pages WHERE id = ?').bind(id).first<{ lect: string }>())!.lect;

  beforeEach(async () => {
    for (const table of ['audit_events', 'page_versions', 'page_tags', 'pages', 'page_keys', 'plugin_page_type_approvals', 'plugin_identity_approvals', 'plugins']) {
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    }
    await env.DB.prepare("INSERT INTO plugins(id,uuid,label,url,enabled,config,secret) VALUES (24510,'field-crypto-registry','Plugin',?,1,'{}',?)").bind(url, secret).run();
    await env.DB.prepare('INSERT INTO plugin_identity_approvals(plugin_row_id,manifest_id) VALUES (24510,?)').bind(pluginId).run();
    await env.DB.prepare("INSERT INTO plugin_page_type_approvals(plugin_id,page_type,access,approved_by) VALUES (?,'guest','write','admin')").bind(pluginId).run();
    clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
    __injectPluginFetcher(url, { fetch: async (input: RequestInfo | URL) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(href).pathname === '/__plugin/manifest') return Response.json({ id: pluginId, name: 'Guests', version: '1', trustLevel: 'trusted-ui',
        contentTypes: { blueprint: { guest: ['@status', 'email'] }, sensitiveFields: { guest: { fields: { email: { class: 'pii', search: 'exact' } } } } } });
      return new Response('ok');
    } } as Fetcher);
  });
  afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

  it('seals plugin writes and withholds originals even with page write approval', async () => {
    const created = await call('POST', '/pages', { page_type: 'guest', name: 'Guest', lect: { status: 'invited', email: 'guest@example.com' } });
    expect(created.status).toBe(201);
    const { page } = await created.json<{ page: { id: number; lect: { email: string } } }>();
    expect(page.lect.email).toBe(SEALED_MASK);
    const lect = await storedGuest(page.id);
    expect(lect).not.toContain('guest@example.com');
    expect(lect).toContain('"status":"invited"');

    const read = await (await call('GET', `/pages/${page.id}`)).json<{ page: { lect: { email: string } } }>();
    expect(read.page.lect.email).toBe(SEALED_MASK);
    const listed = await (await call('GET', '/pages?page_type=guest&fields=lect')).json<{ pages: Array<{ lect: { email: string } }> }>();
    expect(listed.pages[0].lect.email).toBe(SEALED_MASK);

    const before = JSON.parse(lect).email;
    expect((await call('PUT', `/pages/${page.id}`, { lect: { status: 'attending', email: SEALED_MASK } })).status).toBe(200);
    expect(JSON.parse(await storedGuest(page.id)).email).toBe(before);
    const updated = await call('PUT', `/pages/${page.id}`, { lect: { email: 'new@example.com' } });
    expect((await updated.json<{ page: { lect: { email: string } } }>()).page.lect.email).toBe(SEALED_MASK);
    expect(await storedGuest(page.id)).not.toContain('new@example.com');
  });

  it('matches if_lect against the lect the plugin read, not the sealed row', async () => {
    const created = await call('POST', '/pages', { page_type: 'guest', name: 'Guest', lect: { status: 'invited', email: 'guest@example.com' } });
    const { page } = await created.json<{ page: { id: number } }>();
    const read = await (await call('GET', `/pages/${page.id}`)).json<{ page: { lect: Record<string, unknown> } }>();

    const stale = await call('PUT', `/pages/${page.id}`, { lect: { status: 'attending' }, if_lect: { ...read.page.lect, email: 'other@example.com' } });
    expect(stale.status).toBe(409);
    const fresh = await call('PUT', `/pages/${page.id}`, { lect: { status: 'attending' }, if_lect: read.page.lect });
    expect(fresh.status).toBe(200);
    expect((await fresh.json<{ page: { lect: { status: string; email: string } } }>()).page.lect).toMatchObject({ status: 'attending', email: SEALED_MASK });
  });
});
