// Phase 3 of field encryption: sealed fields are searchable through the blind
// index, by searchers who may see them, and only through tokens.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { cmsConfig } from '../src/cms-config';
import { clearRolePermissionsCache } from '../src/core/auth/access/roles';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { queryGrams, valueGrams } from '../src/core/search/blind-index';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { SensitiveFieldRule } from '../src/contracts/sensitive-fields';
import type { Env } from '../src/types';
import { signJWT } from './auth-fixtures';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const PII_KEYRING = JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } });
const keyed = { ...env, PII_KEYRING, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined } as Env;
const rule = (search: SensitiveFieldRule['search'], kind: SensitiveFieldRule['kind'] = 'text'): SensitiveFieldRule => ({ class: 'pii', search, kind });

describe('grams', () => {
  it('indexes an email exactly and by trigrams, case-insensitively', async () => {
    const grams = await valueGrams('Alice@Example.com', rule('exact+ngram', 'email'));
    expect(grams).toContain('E|alice@example.com');
    expect(grams).toEqual(expect.arrayContaining(['G|ali', 'G|exa', 'G|com']));
    for (const gram of await queryGrams('ALICE', rule('exact+ngram', 'email'))) expect(grams).toContain(gram);
  });

  it('indexes a phone by its digits and its last eight', async () => {
    const grams = await valueGrams('+852 9123 4567', rule('exact', 'phone'));
    expect(grams).toEqual(['E|85291234567', 'E|91234567']);
    expect(await queryGrams('9123-4567', rule('exact', 'phone'))).toEqual(['E|91234567']);
  });

  it('indexes Chinese by single characters and pairs, folding Traditional and Simplified', async () => {
    const grams = await valueGrams('陳大文', rule('ngram', 'name'));
    expect(grams).toEqual(expect.arrayContaining(['U|大', 'U|文', 'G|大文']));
    for (const term of ['陈', '陳', '大文']) {
      for (const gram of await queryGrams(term, rule('ngram', 'name'))) expect(grams).toContain(gram);
    }
  });

  it('adds no single-character tokens to a value without Chinese', async () => {
    const grams = await valueGrams('Chan Tai Man', rule('ngram', 'name'));
    expect(grams.some((gram) => gram.startsWith('U|'))).toBe(false);
    expect(grams).toEqual(expect.arrayContaining(['G|cha', 'G|tai', 'G|man']));
  });

  it('searches an exact-only field by whole value alone', async () => {
    expect(await queryGrams(' a123 ', rule('exact', 'id'))).toEqual(['E|a123']);
    expect(await queryGrams('anything', rule('none'))).toEqual([]);
  });
});

describe('admin search', () => {
  const id = 9941, uuid = '99410000-0000-4000-8000-000000000001';
  let count = 0, saved: typeof cmsConfig.sensitiveFields;
  beforeAll(() => {
    saved = cmsConfig.sensitiveFields;
    cmsConfig.sensitiveFields = { default: { fields: { name: { class: 'pii', search: 'ngram', kind: 'name' } } } };
  });
  afterAll(() => { cmsConfig.sensitiveFields = saved; });

  async function request(path: string, role = 'admin', body?: Record<string, string>) {
    count++;
    const cookie = `access_token=${await signJWT({ sub: '9940', email: 'actor@example.invalid', name: 'Actor', role, type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(`https://cms.example.com${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'manual', body: body ? new URLSearchParams(body) : undefined,
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.95.${Math.floor(count / 250)}.${count % 250 + 1}` },
    }), keyed, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  const search = async (term: string, path = 'name', role = 'admin') =>
    (await request(`/admin/advanced-search/default?operator=AND&search1=${encodeURIComponent(term)}&path1=${path}`, role)).text();

  beforeEach(async () => {
    for (const table of ['audit_events', 'audit_mutation_outbox', 'page_versions', 'page_tags', 'pages', 'trash_page_versions', 'trash_page_tags', 'trash_pages', 'page_keys', 'page_blind_tokens', 'data_classes']) {
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    }
    await env.DB.prepare("INSERT INTO roles (name, label) VALUES ('reader', 'reader') ON CONFLICT(name) DO NOTHING").run();
    await env.DB.prepare("DELETE FROM role_permissions WHERE role = 'reader'").run();
    await env.DB.prepare("INSERT INTO role_permissions (role, permission) VALUES ('reader', 'content:read')").run();
    clearRolePermissionsCache();
    clearConfigCache();
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, 'Blind Page', 'blind-page', 'default', '{}')").bind(id, uuid).run();
    const saved = await request(`/admin/pages/${id}`, 'admin', { name: 'Blind Page', slug: 'blind-page', page_type: 'default', weight: '5', '.name|mis': '陳大文', action: 'update' });
    expect(saved.status).toBe(302);
  });

  it('indexes the saved value with tokens only', async () => {
    const rows = await env.DB.prepare('SELECT field, token FROM page_blind_tokens WHERE page_uuid = ?').bind(uuid).all<{ field: string; token: string }>();
    expect(rows.results.length).toBeGreaterThan(0);
    expect(new Set(rows.results.map((row) => row.field))).toEqual(new Set(['name']));
    expect(JSON.stringify(rows.results)).not.toMatch(/陳|大|文/);
  });

  it('finds the page by a sealed field, in either script, with or without a path', async () => {
    expect(await search('陈')).toContain('Blind Page');
    expect(await search('大文')).toContain('Blind Page');
    expect(await search('大文', '')).toContain('Blind Page');
    expect(await search('小明')).not.toContain('Blind Page');
  });

  it('matches nothing in a sealed field for a searcher without pii:reveal', async () => {
    expect(await search('大文', 'name', 'reader')).not.toContain('Blind Page');
    expect(await search('Blind', '', 'reader')).toContain('Blind Page');
  });

  it('keeps the index through trash, and removes it and shreds the key on purge', async () => {
    const tokens = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM page_blind_tokens WHERE page_uuid = ?').bind(uuid).first<{ n: number }>())!.n;
    expect((await request(`/admin/pages/${id}/delete`, 'admin', {})).status).toBe(302);
    expect(await tokens()).toBeGreaterThan(0);
    expect(await search('大文')).not.toContain('Blind Page');
    const trashed = await env.DB.prepare('SELECT id FROM trash_pages WHERE uuid = ?').bind(uuid).first<{ id: number }>();
    expect((await request(`/admin/trash/${trashed!.id}/delete`, 'admin', {})).status).toBe(302);
    expect(await env.DB.prepare('SELECT 1 FROM trash_pages WHERE uuid = ?').bind(uuid).first()).toBeNull();
    expect(await tokens()).toBe(0);
    const keys = await env.DB.prepare('SELECT wrapped_dek, shredded_at FROM page_keys WHERE page_uuid = ?').bind(uuid).all<{ wrapped_dek: string | null; shredded_at: string | null }>();
    expect(keys.results.length).toBeGreaterThan(0);
    expect(keys.results.every((row) => row.wrapped_dek === null && row.shredded_at)).toBe(true);
  });

  it('follows edits: the old value stops matching', async () => {
    await request(`/admin/pages/${id}`, 'admin', { name: 'Blind Page', slug: 'blind-page', page_type: 'default', weight: '5', '.name|mis': '李小明', action: 'update' });
    expect(await search('大文')).not.toContain('Blind Page');
    expect(await search('小明')).toContain('Blind Page');
  });
});

describe('plugin search and filters', () => {
  const url = 'https://blind-search.invalid/plugin', pluginId = 'blind-search-plugin', secret = 'blind-search-secret';
  let count = 0;
  async function call(method: string, path: string, body?: unknown) {
    count++;
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(`https://cms.example.com/__cms${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-plugin-id': pluginId, 'x-plugin-secret': secret, 'CF-Connecting-IP': `10.96.${Math.floor(count / 250)}.${count % 250 + 1}` },
    }), keyed, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }

  beforeEach(async () => {
    for (const table of ['audit_events', 'page_versions', 'page_tags', 'pages', 'page_keys', 'page_blind_tokens', 'plugin_page_type_approvals', 'plugin_identity_approvals', 'plugins']) {
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    }
    await env.DB.prepare("INSERT INTO plugins(id,uuid,label,url,enabled,config,secret) VALUES (24610,'blind-search-registry','Plugin',?,1,'{}',?)").bind(url, secret).run();
    await env.DB.prepare('INSERT INTO plugin_identity_approvals(plugin_row_id,manifest_id) VALUES (24610,?)').bind(pluginId).run();
    await env.DB.prepare("INSERT INTO plugin_page_type_approvals(plugin_id,page_type,access,approved_by) VALUES (?,'guest','write','admin')").bind(pluginId).run();
    clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
    __injectPluginFetcher(url, { fetch: async (input: RequestInfo | URL) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(href).pathname === '/__plugin/manifest') return Response.json({ id: pluginId, name: 'Guests', version: '1',
        contentTypes: { blueprint: { guest: ['@status', 'email'] }, sensitiveFields: { guest: { fields: { email: { class: 'pii', search: 'exact+ngram', kind: 'email' } } } } } });
      return new Response('ok');
    } } as Fetcher);
    for (const email of ['alice@example.com', 'bob@example.org']) {
      expect((await call('POST', '/pages', { page_type: 'guest', name: email.split('@')[0], lect: { status: 'invited', email } })).status).toBe(201);
    }
  });
  afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

  const names = (body: { pages: Array<{ name: string }> }) => body.pages.map((page) => page.name).sort();

  it('withholds exact sealed matches without classification approval', async () => {
    const one = await (await call('GET', '/pages?page_type=guest&field_key=email&field_value=ALICE@example.com')).json<{ pages: Array<{ name: string }> }>();
    expect(names(one)).toEqual([]);
    const none = await (await call('GET', '/pages?page_type=guest&field_key=email&field_value=alice')).json<{ pages: Array<{ name: string }> }>();
    expect(names(none)).toEqual([]);
  });

  it('withholds partial sealed matches', async () => {
    const found = await (await call('POST', '/pages/search', { page_type: 'guest', criteria: [{ path: 'email', term: 'example.org' }] })).json<{ pages: Array<{ name: string }> }>();
    expect(names(found)).toEqual([]);
  });
  it('leaves sealed fields out when the plugin asks on behalf of someone who may not see them', async () => {
    const search = async (body: object) => (await call('POST', '/pages/search', { page_type: 'guest', criteria: [{ term: 'example.org' }], ...body })).json<{ pages: Array<{ name: string }>; sealed: boolean }>();
    expect(names(await search({}))).toEqual([]);
    expect(names(await search({ sealed: true }))).toEqual([]);
    const hidden = await search({ sealed: false });
    expect(hidden.pages).toEqual([]);
    expect(hidden.sealed).toBe(false);
    // Sorting by a sealed field would order by ciphertext, so it is ignored.
    expect((await call('POST', '/pages/search', { page_type: 'guest', criteria: [], sort: 'email' })).status).toBe(200);
  });
});
