// Erasing a person: find their pages through the blind index, then destroy the
// pages' keys and clear their encrypted fields, here and in published copies.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { cmsConfig } from '../src/cms-config';
import { clearRolePermissionsCache } from '../src/core/auth/access/roles';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { LectFieldCrypto } from '../src/core/compliance/field-crypto/lect-fields';
import { resolveSensitiveFields } from '../src/core/compliance/field-crypto/sensitive-fields';
import { reindexPages } from '../src/core/search/blind-index';
import type { Env } from '../src/types';
import { signJWT, formAuth } from './auth-fixtures';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const cfg = {
  ...env,
  PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } }),
  PII_PUBLISH_KEK: root(),
  REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined,
} as unknown as Env;
const pages = {
  alice: { id: 9971, uuid: '99710000-0000-4000-8000-000000000001', email: 'alice@example.com' },
  held: { id: 9972, uuid: '99720000-0000-4000-8000-000000000002', email: 'alice@example.com' },
  bob: { id: 9973, uuid: '99730000-0000-4000-8000-000000000003', email: 'bob@example.com' },
};

let saved: typeof cmsConfig.sensitiveFields;
beforeAll(() => {
  saved = cmsConfig.sensitiveFields;
  cmsConfig.sensitiveFields = { default: { publish: 'ciphertext', fields: {
    name: { class: 'pii', search: 'ngram', kind: 'name' }, email: { class: 'pii', search: 'exact', kind: 'email' },
  } } };
});
afterAll(() => { cmsConfig.sensitiveFields = saved; });

let count = 0;
async function request(path: string, role = 'admin', body?: Record<string, string | string[]>) {
  count++;
  const cookie = `access_token=${await signJWT({ sub: '9970', email: 'actor@example.invalid', name: 'Actor', role, type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body ?? {})) for (const item of [value].flat()) form.append(key, item);
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://cms.example.com${path}`, {
    method: body ? 'POST' : 'GET', redirect: 'manual', body: body ? form : undefined,
    headers: { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.97.${Math.floor(count / 250)}.${count % 250 + 1}` },
  }), cfg, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
async function role(name: string, permissions: string[]) {
  await env.DB.prepare('INSERT INTO roles (name, label) VALUES (?1, ?1) ON CONFLICT(name) DO NOTHING').bind(name).run();
  await env.DB.prepare('DELETE FROM role_permissions WHERE role = ?').bind(name).run();
  for (const permission of permissions) await env.DB.prepare('INSERT INTO role_permissions (role, permission) VALUES (?, ?)').bind(name, permission).run();
  clearRolePermissionsCache();
}
const liveKeys = async (uuid: string) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM page_keys WHERE page_uuid = ? AND wrapped_dek IS NOT NULL').bind(uuid).first<{ n: number }>())!.n;
const tokens = async (uuid: string) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM page_blind_tokens WHERE page_uuid = ?').bind(uuid).first<{ n: number }>())!.n;

beforeEach(async () => {
  for (const table of ['audit_events', 'audit_mutation_outbox', 'page_versions', 'page_tags', 'pages', 'page_keys', 'page_blind_tokens', 'record_holds', 'data_classes']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  for (const table of ['pages', 'published_page_keys']) await env.PUBLISHED_DB!.prepare(`DELETE FROM ${table}`).run();
  clearConfigCache();
  const fields = new LectFieldCrypto(cfg, await resolveSensitiveFields(cfg));
  for (const page of Object.values(pages)) {
    const lect = await fields.seal({ pageType: 'default', pageUuid: page.uuid, lect: JSON.stringify({ name: { mis: '陳大文' }, email: page.email, body: { mis: 'kept' } }) });
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, ?, ?, 'default', ?)").bind(page.id, page.uuid, `Page ${page.id}`, `page-${page.id}`, lect).run();
  }
  await reindexPages(cfg, Object.values(pages).map((page) => page.uuid));
  await env.DB.prepare("INSERT INTO record_holds (page_uuid, reason, placed_by) VALUES (?, 'litigation', 1)").bind(pages.held.uuid).run();
  const published = (await env.DB.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(pages.alice.uuid).first<{ lect: string }>())!.lect;
  await env.PUBLISHED_DB!.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, 'Page', 'page', 'default', ?)").bind(pages.alice.id, pages.alice.uuid, published).run();
  await env.PUBLISHED_DB!.prepare("INSERT INTO published_page_keys (page_uuid, version, wrapped_dek) VALUES (?, 1, 'wrapped')").bind(pages.alice.uuid).run();
});

describe('data erasure', () => {
  it('lists the pages holding a value, marking held ones, and keeps the value out of the URL', async () => {
    const body = await (await request('/admin/erasure', 'admin', { value: 'ALICE@example.com' })).text();
    expect(body).toContain(pages.alice.uuid);
    expect(body).toContain(pages.held.uuid);
    expect(body).not.toContain(pages.bob.uuid);
    expect(body).toMatch(/"held":true/);
  });

  it('requires the typed confirmation', async () => {
    const body = await (await request('/admin/erasure/erase', 'admin', { value: 'alice@example.com', uuid: [pages.alice.uuid] })).text();
    expect(body).toContain('erasure.confirm_required');
    expect(await liveKeys(pages.alice.uuid)).toBe(1);
  });

  it('erases the selected pages, refuses held ones, and clears published copies', async () => {
    const response = await request('/admin/erasure/erase', 'admin', { value: 'alice@example.com', uuid: [pages.alice.uuid, pages.held.uuid, pages.bob.uuid], confirm: 'ERASE' });
    expect(response.status).toBe(302);
    // bob does not hold the value, so selecting him does nothing.
    expect(response.headers.get('Location')).toBe('/admin/erasure?erased=1&held=1&published=1');

    expect(await liveKeys(pages.alice.uuid)).toBe(0);
    expect(await tokens(pages.alice.uuid)).toBe(0);
    for (const kept of [pages.held, pages.bob]) {
      expect(await liveKeys(kept.uuid)).toBe(1);
      expect(await tokens(kept.uuid)).toBeGreaterThan(0);
    }

    const draft = JSON.parse((await env.DB.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(pages.alice.uuid).first<{ lect: string }>())!.lect);
    expect(draft).toMatchObject({ name: { mis: '' }, email: '', body: { mis: 'kept' } });
    const latest = await env.DB.prepare("SELECT lect FROM page_versions WHERE page_id = ? AND action = 'erase'").bind(pages.alice.id).first<{ lect: string }>();
    expect(JSON.parse(latest!.lect)).toEqual(draft);

    const live = JSON.parse((await env.PUBLISHED_DB!.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(pages.alice.uuid).first<{ lect: string }>())!.lect);
    expect(live).toMatchObject({ name: { mis: '' }, email: '', body: { mis: 'kept' } });
    expect(await env.PUBLISHED_DB!.prepare('SELECT 1 FROM published_page_keys WHERE page_uuid = ?').bind(pages.alice.uuid).first()).toBeNull();

    const event = await env.DB.prepare("SELECT outcome, detail FROM audit_events WHERE action = 'page.erase'").first<{ outcome: string; detail: string }>();
    expect(event?.outcome).toBe('success');
    expect(JSON.parse(event!.detail)).toMatchObject({ page_uuids: [pages.alice.uuid], refused_held: 1, published_copies: 1 });
    expect(event!.detail).not.toContain('alice@example.com');
  });

  it('needs pii:erase, and pii:reveal to search', async () => {
    await role('steward', ['content:read', 'pii:erase']);
    await role('editor-only', ['content:read', 'content:write']);
    expect((await request('/admin/erasure', 'editor-only')).status).toBe(403);
    const body = await (await request('/admin/erasure', 'steward', { value: 'alice@example.com' })).text();
    expect(body).toContain('erasure.reveal_required');
    expect(body).not.toContain(pages.alice.uuid);
  });
});
