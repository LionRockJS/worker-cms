import { authorizedPluginFetch } from './authorized-plugin-fetch';
// The host's own record of a plugin's page-type rules: publishing without the
// plugin keeps private fields private, and labels cannot be weakened unasked.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { resolveSensitiveFields } from '../src/core/compliance/field-crypto/sensitive-fields';
import { publishPagesToTargets, publishPageToTargets } from '../src/features/publish';
import { draftLectProjector, publishLectRules } from '../src/features/publish/projection';
import { approvePageTypeAccess, revokePageTypeAccess } from '../src/features/plugins/page-types';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import { strictestLabels } from '../src/features/plugins/type-rules';
import type { Env, Page } from '../src/types';
import { signJWT, formAuth } from './auth-fixtures';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const keyed = {
  ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined,
  PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } }),
} as Env;
const URL_ = 'https://clinic.invalid/plugin';
const pii = { class: 'pii' }, phi = { class: 'phi' };
let manifest: any, online: boolean, rowId: number, count = 0;

const labels = (fields: Record<string, unknown> | undefined, publish?: string) => {
  manifest.contentTypes.sensitiveFields = fields && { guest: { ...(publish && { publish }), fields } };
  clearManifestCache();
};
const offline = () => { online = false; clearManifestCache(); };
const inForce = async (type = 'guest') => (await resolveSensitiveFields(keyed))[type];
const classes = async () => Object.fromEntries(Object.entries((await inForce())?.fields ?? {}).map(([field, rule]) => [field, rule.class]));
const saved = () => env.DB.prepare('SELECT rules, saved_at FROM plugin_type_rules WHERE plugin_row_id = ?').bind(rowId).first<{ rules: string; saved_at: number }>();
const events = async (action: string) => (await env.DB.prepare('SELECT detail FROM audit_events WHERE action = ?').bind(action).all<{ detail: string }>()).results;

async function send(url: string, init: RequestInit, headers: Record<string, string>, on: Env = keyed): Promise<Response> {
  count++;
  const ctx = createExecutionContext();
  const response = await authorizedPluginFetch(worker, new Request(url, { redirect: 'manual', ...init, headers: { 'CF-Connecting-IP': `10.98.0.${count % 250 + 1}`, ...headers } }), on, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const api = async (method: string, path: string, body?: unknown): Promise<any> => (await send(`https://cms.example.com/__cms${path}`,
  { method, body: body === undefined ? undefined : JSON.stringify(body) }, { 'content-type': 'application/json', 'x-plugin-id': 'clinic', 'x-plugin-secret': 'clinic-secret' })).json();
async function admin(path: string, form?: Record<string, string>, sub = '7301', on: Env = keyed): Promise<Response> {
  const cookie = `access_token=${await signJWT({ sub, name: 'Admin', email: 'admin@example.invalid', role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  return send(`http://localhost/admin/plugins-manage/${path}`, { method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined },
    { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin' }, on);
}
/** The change the approval screen offers, or undefined. */
async function offered(): Promise<string | undefined> {
  return /"key":"(guest#[0-9a-f]{32})"/.exec(await (await admin(`${rowId}/page-types`)).text())?.[1];
}

async function seed(id: number, type = 'guest'): Promise<Page> {
  const lect = { _type: type, name: { en: 'Ada' }, phone: '91234567', remarks: 'VIP' };
  await env.DB.prepare('INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, `rules-${id}`, 'Ada', `rules-${id}`, type, JSON.stringify(lect)).run();
  return (await env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first<Page>())!;
}
const live = async (id: number) => {
  const row = await env.PUBLISHED_DB.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(`rules-${id}`).first<{ lect: string }>();
  return row && Object.keys(JSON.parse(row.lect)).sort();
};

async function clean() {
  for (const table of ['page_versions', 'page_tags', 'pages', 'page_keys', 'page_blind_tokens', 'plugin_approval_proposals', 'plugin_page_type_approvals', 'plugin_capability_approvals', 'plugin_identity_approvals', 'plugins']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.PUBLISHED_DB.prepare("DELETE FROM pages WHERE uuid LIKE 'rules-%'").run();
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
}
beforeEach(async () => {
  await clean();
  online = true;
  manifest = { id: 'clinic', name: 'Clinic', version: '1', trustLevel: 'trusted-ui', contentTypes: {
    blueprint: { guest: ['@phone', '@remarks', '@diagnosis'] },
    writeTypes: ['bulletin'],
    publishLect: { guest: { keep: ['name'] } },
  } };
  rowId = (await env.DB.prepare("INSERT INTO plugins (label, url, enabled, secret) VALUES ('clinic', ?, 1, 'clinic-secret') RETURNING id").bind(URL_).first<{ id: number }>())!.id;
  await env.DB.prepare("INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (?, 'clinic')").bind(rowId).run();
  __injectPluginFetcher(URL_, { fetch: async () => online ? Response.json(manifest) : new Response('down', { status: 503 }) } as unknown as Fetcher);
  for (const type of ['guest', 'bulletin']) await approvePageTypeAccess(env.DB, 'clinic', type, 'write', 'test');
});
afterEach(clean);

describe('publishing while the owning plugin is away', () => {
  it('applies the rules it last declared', async () => {
    await publishLectRules(keyed);
    offline();
    await seed(9801);
    expect(await publishPageToTargets(keyed, 9801)).toMatchObject({ failures: [] });
    expect(await live(9801)).toEqual(['_type', 'name']);
  });

  it('applies them to a disabled plugin, and after its access is revoked', async () => {
    await publishLectRules(keyed);
    await revokePageTypeAccess(env.DB, 'clinic', 'guest', 'write');
    expect((await publishLectRules(keyed)).guest).toEqual({ keep: ['name'] });
    await env.DB.prepare('UPDATE plugins SET enabled = 0 WHERE id = ?').bind(rowId).run();
    expect((await publishLectRules(keyed)).guest).toEqual({ keep: ['name'] });
  });

  it('keeps them when the plugin stops defining the type, and follows it when it changes them', async () => {
    await publishLectRules(keyed);
    manifest.contentTypes.publishLect.guest = { drop: ['remarks'] };
    clearManifestCache();
    expect((await publishLectRules(keyed)).guest).toEqual({ drop: ['remarks'] });
    manifest.contentTypes = { writeTypes: ['guest'] };
    clearManifestCache();
    expect((await publishLectRules(keyed)).guest).toEqual({ drop: ['remarks'] });
  });

  it('refuses a type whose rules were never recorded, until the plugin answers', async () => {
    offline();
    const pages = [await seed(9802), await seed(9803, 'default')];
    expect(await publishPageToTargets(keyed, 9802)).toMatchObject({ refused: true, refusedReason: 'rules_unavailable' });
    const bulk = await publishPagesToTargets(keyed, pages);
    expect(bulk.published.map((page) => page.id)).toEqual([9803]);
    expect(bulk.refusedRules?.map((page) => page.id)).toEqual([9802]);
    expect(await live(9802)).toBeNull();
    // Comparing a draft with its live copy is not publishing.
    expect((await draftLectProjector(keyed))(pages[0])).toBe(pages[0].lect);

    online = true;
    expect(await publishPageToTargets(keyed, 9802)).toMatchObject({ failures: [] });
    expect(await live(9802)).toEqual(['_type', 'name']);
  });

  it('does not hold back a type the plugin only writes to, once that is known', async () => {
    offline();
    expect(await publishLectRules(keyed)).toEqual({ bulletin: null, guest: null });
    online = true;
    expect(await publishLectRules(keyed)).toEqual({ guest: { keep: ['name'] } });
    offline();
    expect(await publishLectRules(keyed)).toEqual({ guest: { keep: ['name'] } });
  });

  it('works before the migration, and refuses what it cannot know', async () => {
    const DB = { prepare: (sql: string) => {
      if (/plugin_type_rules/.test(sql)) throw new Error('D1_ERROR: no such table: plugin_type_rules: SQLITE_ERROR');
      return env.DB.prepare(sql);
    }, batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements) };
    const old = { ...keyed, DB } as unknown as Env;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await publishLectRules(old)).guest).toEqual({ keep: ['name'] });
      offline();
      expect((await publishLectRules(old)).guest).toBeNull();
    } finally {
      error.mockRestore();
    }
  });

  it('still refuses when the record cannot be saved', async () => {
    await env.DB.prepare('CREATE TRIGGER refuse_rules BEFORE INSERT ON plugin_type_rules BEGIN SELECT RAISE(ABORT, \'fault\'); END').run();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await publishLectRules(keyed)).guest).toEqual({ keep: ['name'] });
      offline();
      expect((await publishLectRules(keyed)).guest).toBeNull();
    } finally {
      error.mockRestore();
      await env.DB.prepare('DROP TRIGGER refuse_rules').run();
    }
  });
});

describe('privacy labels', () => {
  beforeEach(async () => {
    labels({ phone: { ...pii, search: 'exact' }, diagnosis: phi });
    await inForce();
  });

  it('keep their protection while the plugin is away', async () => {
    offline();
    expect(await classes()).toEqual({ phone: 'pii', diagnosis: 'phi' });
  });

  it('get stricter on their own', async () => {
    labels({ phone: phi, diagnosis: phi, remarks: pii });
    expect(await classes()).toEqual({ phone: 'phi', diagnosis: 'phi', remarks: 'pii' });
    expect(await offered()).toBeUndefined();
  });

  it('get weaker only when an administrator approves it', async () => {
    labels({ diagnosis: pii });
    expect(await classes()).toEqual({ phone: 'pii', diagnosis: 'phi' });
    const key = await offered();
    expect(key).toBeDefined();
    const before = (await events('plugin.labels.approve')).length;
    expect((await admin(`${rowId}/labels/approve`, { labels: key! })).status).toBe(302);
    expect(await classes()).toEqual({ diagnosis: 'pii' });
    expect(await offered()).toBeUndefined();
    const approvals = await events('plugin.labels.approve');
    expect(approvals).toHaveLength(before + 1);
    expect(JSON.parse(approvals.at(-1)!.detail)).toMatchObject({ page_type: 'guest', changes: [
      { field: 'phone', from: 'pii', to: null }, { field: 'diagnosis', from: 'phi', to: 'pii' },
    ] });
    // The plugin may tighten again, and is then held to that.
    labels({ diagnosis: phi });
    expect(await classes()).toEqual({ diagnosis: 'phi' });
    labels({ diagnosis: pii });
    expect(await classes()).toEqual({ diagnosis: 'phi' });
  });

  it('cannot be removed by dropping them, the type or the publish mode', async () => {
    labels(undefined);
    expect(await classes()).toEqual({ phone: 'pii', diagnosis: 'phi' });
    labels({ phone: pii, diagnosis: phi }, 'ciphertext');
    expect((await inForce()).publish).toBe('strip');
    manifest.contentTypes = { writeTypes: ['guest'] };
    clearManifestCache();
    expect(await classes()).toEqual({ phone: 'pii', diagnosis: 'phi' });
  });

  it('approves only the declaration that was shown', async () => {
    labels({ phone: pii, diagnosis: pii });
    const key = await offered();
    labels(undefined);
    expect((await admin(`${rowId}/labels/approve`, { labels: key! })).status).toBe(400);
    expect((await admin(`${rowId}/labels/approve`, { labels: 'guest#' })).status).toBe(400);
    expect(await classes()).toEqual({ phone: 'pii', diagnosis: 'phi' });
  });

  it('waits for a second administrator where that is required', async () => {
    labels({ phone: pii, diagnosis: pii });
    const key = (await offered())!;
    const response = await admin(`${rowId}/labels/approve`, { labels: key }, '7301', { ...keyed, INDEPENDENT_APPROVAL_REQUIRED: 'true' } as Env);
    expect(response.headers.get('location')).toContain('flash=proposed');
    expect(await env.DB.prepare('SELECT action, approval_key FROM plugin_approval_proposals').first()).toEqual({ action: 'plugin.labels.approve', approval_key: key });
    expect(await classes()).toEqual({ phone: 'pii', diagnosis: 'phi' });
  });

  it('are not tightened again by a manifest cached before the approval', async () => {
    labels({ phone: pii });
    await inForce();
    const { rules } = (await saved())!;
    const loosened = JSON.parse(rules);
    delete loosened.guest.sensitiveFields.fields.diagnosis;
    labels({ phone: pii, diagnosis: phi });
    await resolveSensitiveFields(keyed); // caches the older manifest
    await env.DB.prepare('UPDATE plugin_type_rules SET rules = ?, saved_at = ?').bind(JSON.stringify(loosened), Date.now() + 1000).run();
    expect(await classes()).toEqual({ phone: 'pii', diagnosis: 'phi' });
    expect(JSON.parse((await saved())!.rules)).toEqual(loosened);
  });

  it('never let a plugin see health data by relabelling it', async () => {
    manifest.capabilities = ['reveal:guest'];
    clearManifestCache();
    expect((await admin(`${rowId}/capabilities/approve`, { capability: 'reveal:guest' })).status).toBe(302);
    const made = await api('POST', '/pages', { page_type: 'guest', name: 'Ada', lect: { phone: '91234567', diagnosis: 'asthma' } });
    expect(made.page.lect).toMatchObject({ phone: '91234567', diagnosis: '***' });
    labels({ phone: pii, diagnosis: pii });
    expect((await api('GET', `/pages/${made.page.id}`)).page.lect.diagnosis).toBe('***');
    // Unlabelled as well, the stored value stays sealed and hidden.
    labels({ phone: pii });
    expect((await api('GET', `/pages/${made.page.id}`)).page.lect.diagnosis).toBe('***');
  });
});

it('records once per change, also for requests that arrive together, and forgets with the registration', async () => {
  const before = (await events('plugin.type-rules.record')).length;
  await Promise.all(Array.from({ length: 6 }, () => publishLectRules(keyed)));
  await publishLectRules(keyed);
  expect(await events('plugin.type-rules.record')).toHaveLength(before + 1);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action LIKE 'audit.outage%'").first()).toEqual({ n: 0 });
  await env.DB.prepare('DELETE FROM plugins WHERE id = ?').bind(rowId).run();
  expect(await saved()).toBeNull();
});

it('combines two declarations at the stricter setting of each field', () => {
  const rule = (dataClass: 'pii' | 'spi' | 'phi', search: 'none' | 'exact' | 'ngram' = 'none') => ({ class: dataClass, search, kind: 'text' as const });
  expect(strictestLabels(undefined, undefined)).toBeUndefined();
  expect(strictestLabels(
    { publish: 'ciphertext', fields: { a: rule('phi'), b: rule('pii'), c: rule('pii'), e: rule('spi'), f: rule('spi') } },
    { publish: 'strip', fields: { a: rule('pii', 'ngram'), b: rule('phi', 'exact'), d: rule('pii'), e: rule('pii', 'ngram'), f: rule('phi') } },
  )).toEqual({ publish: 'strip', fields: { a: rule('phi'), b: rule('phi', 'exact'), c: rule('pii'), d: rule('pii'), e: rule('spi'), f: rule('phi') } });
});
