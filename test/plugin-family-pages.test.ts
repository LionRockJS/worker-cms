import { signedFetch } from './signed-fetch';
import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearManifestCache, __injectPluginFetcher, __clearInjectedFetchers } from './plugin-fixtures';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { signActingToken } from '../src/features/plugins/acting-user';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { signJWT } from './auth-fixtures';

// docs/sub-account-plan.md, stage 3: a plugin acting for a family member sees
// and changes only what that member's page access allows, never pages without
// a policy, and a member's new page is private to them in the same batch.

const worker = (exports as unknown as { default: Fetcher }).default;
const testEnv = env as unknown as Record<string, unknown>;

const PLUGIN_ID = 'mindmap';
const PLUGIN_SECRET = 'test-plugin-secret-value';
const SAM = 8601;
const JO = 8602;
const PAGE = { legacy: 8651, sam: 8652, jo: 8653, shared: 8654 };

const MANIFEST = { id: PLUGIN_ID, name: 'Mindmap', version: '1.0.0', contentTypes: { blueprint: { mindmap: ['name:text/title'] } } };

const ENTERPRISE_FORM = { ...MANIFEST, id: 'enterprise-form', name: 'Enterprise Form',
  contentTypes: { blueprint: { eform_definition: ['name:text/title'], eform: ['name:text/title'] } } };

async function registerPlugin(manifest: typeof MANIFEST | typeof ENTERPRISE_FORM = MANIFEST): Promise<void> {
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  await env.DB.prepare('INSERT INTO plugins (label, url, enabled, secret) VALUES (?, ?, 1, ?)').bind('Mindmap', url, PLUGIN_SECRET).run();
  __injectPluginFetcher(url, {
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(href).pathname === '/__plugin/manifest') return Response.json(manifest);
      return new Response('nf', { status: 404 });
    },
  } as unknown as Fetcher);
}

const token = async (userId: number) => (await signActingToken(env, { tenantId: pluginTenantId(env), pluginId: PLUGIN_ID, userId }))!;

function cmsApi(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return signedFetch(worker, new Request(`http://localhost${path}`, {
    method,
    headers: { 'x-plugin-secret': PLUGIN_SECRET, 'x-plugin-id': PLUGIN_ID, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));
}

async function listed(headers: Record<string, string> = {}): Promise<number[]> {
  const response = await cmsApi('GET', '/__cms/pages?page_type=mindmap&fields=id', undefined, headers);
  expect(response.status).toBe(200);
  return ((await response.json()) as { pages: Array<{ id: number }> }).pages.map((page) => page.id).sort();
}

let savedSecret: unknown;

beforeEach(async () => {
  clearConfigCache();
  clearManifestCache();
  __clearInjectedFetchers();
  for (const table of ['page_edit_grants', 'page_access_policies']) await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM plugins'),
    env.DB.prepare("DELETE FROM pages WHERE page_type IN ('mindmap','eform_definition','eform')"),
    env.DB.prepare('DELETE FROM users WHERE login_account_id = 8600'),
    env.DB.prepare('DELETE FROM login_accounts WHERE id = 8600'),
  ]);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO login_accounts (id, email, login_mode) VALUES (8600, 'maps@example.invalid', 'profiles')"),
    env.DB.prepare(`INSERT INTO users (id, oauth_id, email, name, role, login_account_id) VALUES
      (${SAM}, NULL, 'maps@example.invalid', 'Sam', 'viewer', 8600), (${JO}, NULL, 'maps@example.invalid', 'Jo', 'viewer', 8600)`),
    env.DB.prepare(`INSERT INTO pages (id, uuid, name, slug, page_type) VALUES
      (${PAGE.legacy}, 'fa000000-0000-4000-8000-000000008651', 'Legacy', 'fm-legacy', 'mindmap'),
      (${PAGE.sam}, 'fa000000-0000-4000-8000-000000008652', 'Sam map', 'fm-sam', 'mindmap'),
      (${PAGE.jo}, 'fa000000-0000-4000-8000-000000008653', 'Jo map', 'fm-jo', 'mindmap'),
      (${PAGE.shared}, 'fa000000-0000-4000-8000-000000008654', 'Shared map', 'fm-shared', 'mindmap')`),
    env.DB.prepare(`INSERT INTO page_access_policies (page_uuid, owner_id, mode) VALUES
      ('fa000000-0000-4000-8000-000000008652', ${SAM}, 600), ('fa000000-0000-4000-8000-000000008653', ${JO}, 600),
      ('fa000000-0000-4000-8000-000000008654', ${JO}, 600)`),
    env.DB.prepare(`INSERT INTO page_edit_grants (page_uuid, user_id) VALUES ('fa000000-0000-4000-8000-000000008654', ${SAM})`),
  ]);
  savedSecret = testEnv.PLUGIN_SECRET;
  testEnv.PLUGIN_SECRET = PLUGIN_SECRET;
  await registerPlugin();
});

afterEach(() => {
  if (savedSecret === undefined) delete testEnv.PLUGIN_SECRET;
  else testEnv.PLUGIN_SECRET = savedSecret;
});

describe('plugin calls for a family member', () => {
  it('limits shared definition management to verified Enterprise Form administrators', async () => {
    const plugin = ENTERPRISE_FORM.id;
    await registerPlugin(ENTERPRISE_FORM);
    await env.DB.prepare("UPDATE users SET role='viewer, admin' WHERE id=?").bind(SAM).run();
    expect(await listed({ 'x-acting-user-token': await token(SAM) })).toEqual([PAGE.sam, PAGE.shared]);
    await env.DB.prepare("UPDATE pages SET page_type='eform_definition' WHERE id IN (?,?)")
      .bind(PAGE.legacy, PAGE.jo).run();
    await env.DB.prepare("INSERT INTO pages (name, slug, page_type) VALUES ('Submission', 'shared-submission', 'eform')").run();
    const signed = async (id: number) => ({
      'x-plugin-id': plugin, 'x-acting-user-id': String(id),
      'x-acting-user-token': (await signActingToken(env, { tenantId: pluginTenantId(env), pluginId: plugin, userId: id }))!,
    });
    const admin = await signed(SAM);
    const path = '/__cms/pages/' + PAGE.legacy;
    const list = async (type: string) => (await cmsApi('GET', '/__cms/pages?fields=id&page_type=' + type, undefined, admin)).json();
    expect(await list('eform_definition')).toMatchObject({ total: 1, pages: [{ id: PAGE.legacy }] });
    expect(await list('eform')).toMatchObject({ total: 0, pages: [] });
    expect((await cmsApi('DELETE', path, undefined, { 'x-plugin-id': plugin, 'x-acting-user-id': String(SAM) })).status).toBe(401);
    await env.DB.prepare("UPDATE users SET role='editor' WHERE id=?").bind(JO).run();
    expect((await cmsApi('DELETE', path, undefined, await signed(JO))).status).toBe(404);
    expect((await cmsApi('DELETE', '/__cms/pages/' + PAGE.jo, undefined, admin)).status).toBe(404);
    expect((await cmsApi('GET', path, undefined, admin)).status).toBe(200);
    expect((await cmsApi('PUT', path, { name: 'Updated' }, admin)).status).toBe(200);
    expect((await cmsApi('DELETE', path, undefined, admin)).status).toBe(200);
    const created = await cmsApi('POST', '/__cms/pages', { page_type: 'eform_definition', name: 'Shared' }, admin);
    expect(created.status).toBe(201);
    const { page } = await created.json() as { page: { id: number } };
    expect((await cmsApi('GET', '/__cms/pages/' + page.id, undefined, { 'x-plugin-id': plugin })).status).toBe(200);
    await env.DB.prepare("UPDATE users SET role='editor' WHERE id=?").bind(SAM).run();
    expect((await cmsApi('DELETE', '/__cms/pages/' + page.id, undefined, admin)).status).toBe(404);
  });

  it("lists only the member's own and granted pages, never pages without a policy", async () => {
    expect(await listed({ 'x-acting-user-token': await token(SAM) })).toEqual([PAGE.sam, PAGE.shared]);
    expect(await listed({ 'x-acting-user-token': await token(JO) })).toEqual([PAGE.jo, PAGE.shared]);
    // A service call keeps the pages without a policy, and nothing private.
    expect(await listed()).toEqual([PAGE.legacy]);
  });

  it("refuses a bare header naming a member, and hides another member's page", async () => {
    const bare = await cmsApi('GET', '/__cms/pages?page_type=mindmap', undefined, { 'x-acting-user-id': String(SAM) });
    expect(bare.status).toBe(401);
    expect(await bare.json()).toEqual({ error: 'acting_token_required' });
    const headers = { 'x-acting-user-token': await token(SAM) };
    expect((await cmsApi('GET', `/__cms/pages/${PAGE.jo}`, undefined, headers)).status).toBe(404);
    expect((await cmsApi('GET', `/__cms/pages/${PAGE.legacy}`, undefined, headers)).status).toBe(404);
    expect((await cmsApi('GET', `/__cms/pages/${PAGE.sam}`, undefined, headers)).status).toBe(200);
    // Refused like any service write to a page with a policy, and unchanged.
    const hidden = await cmsApi('PATCH', `/__cms/pages/${PAGE.jo}`, { name: 'Taken' }, headers);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ error: 'not_found' });
    expect((await env.DB.prepare('SELECT name FROM pages WHERE id = ?').bind(PAGE.jo).first<{ name: string }>())?.name).toBe('Jo map');
    expect((await cmsApi('PATCH', `/__cms/pages/${PAGE.sam}`, { name: 'Renamed' }, headers)).status).toBe(200);
  });

  it("makes a member's new page private to them in the same write", async () => {
    await env.DB.prepare("UPDATE users SET role='editor' WHERE id=?").bind(SAM).run();
    const created = await cmsApi('POST', '/__cms/pages', { page_type: 'mindmap', name: 'New map' }, { 'x-acting-user-token': await token(SAM) });
    expect(created.status).toBe(201);
    const { page } = (await created.json()) as { page: { id: number; uuid: string } };
    expect(await env.DB.prepare('SELECT owner_id, enabled, group_role, mode FROM page_access_policies WHERE page_uuid = ?').bind(page.uuid).first())
      .toEqual({ owner_id: SAM, enabled: 1, group_role: null, mode: 600 });
    expect(await listed({ 'x-acting-user-token': await token(SAM) })).toContain(page.id);
    expect(await listed({ 'x-acting-user-token': await token(JO) })).not.toContain(page.id);
    expect(await listed()).not.toContain(page.id);
  });

  it("keeps a member's page from being shared with a role or everyone, by any writer", async () => {
    await expect(env.DB.prepare("UPDATE page_access_policies SET mode = 644 WHERE owner_id = ?").bind(SAM).run()).rejects.toThrow(/family_page_policy/);
    await expect(env.DB.prepare("UPDATE page_access_policies SET group_role = 'viewer' WHERE owner_id = ?").bind(SAM).run()).rejects.toThrow(/family_page_policy/);
    await expect(env.DB.prepare("INSERT INTO page_access_policies (page_uuid, owner_id, mode) VALUES ('fa000000-0000-4000-8000-000000008651', ?, 606)").bind(JO).run()).rejects.toThrow(/family_page_policy/);

    const now = Math.floor(Date.now() / 1000);
    const admin = `access_token=${await signJWT({ sub: '8690', email: 'admin@example.invalid', name: 'Admin', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;
    const response = await signedFetch(worker, new Request(`https://cms.example.com/admin/pages/${PAGE.sam}/access`, {
      method: 'POST', redirect: 'manual', headers: { Cookie: admin, 'Sec-Fetch-Site': 'same-origin' },
      body: new URLSearchParams({ revision: '1', action: 'mode', owner: '6', group: '0', others: '4' }),
    }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('stays private');
  });
});
