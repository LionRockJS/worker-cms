// Plugin pages are part of the admin site, so their forms are same-origin and
// carry the admin's session. Approving a plugin therefore needs a token that
// only the CMS's own plugin management pages receive.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import worker from '../src/index';
import { ADMIN_FORM_FIELD, ADMIN_FORM_HEADER } from '../src/core/http/admin-form-token';
import { clearDataClassCache } from '../src/core/compliance/classification/resolve';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';
import { adminRoutes } from '../src/routes/admin';
import { signJWT } from './auth-fixtures';

const PLUGIN_URL = 'https://shop.invalid/plugin';
const manifest = { id: 'shop', name: 'Shop', version: '1', trustLevel: 'trusted-ui', capabilities: ['tenants:write'],
  contentTypes: { blueprint: { product: ['@sku'] }, writeTypes: ['article'] } };
let id: number, cookie: string;

const session = async (sub = '7401') => `access_token=${await signJWT({ sub, name: 'Admin', email: `${sub}@example.invalid`, role: 'admin',
  type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
async function send(path: string, init: RequestInit = {}, on: Env = env as Env): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`http://localhost${path}`, { redirect: 'manual', ...init,
    headers: { Cookie: cookie, Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin', ...init.headers as Record<string, string> } }), on, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const form = (path: string, fields: Record<string, string>, on?: Env) => send(path, { method: 'POST', body: new URLSearchParams(fields) }, on);
/** The token the browser is given with a page, or undefined. */
const tokenOn = async (path: string) => /"adminFormToken":"([\w-]+)"/.exec(await (await send(path)).text())?.[1];
const approved = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM plugin_page_type_approvals WHERE plugin_id = 'shop'").first<{ n: number }>())!.n;
const approval = { page_type: 'article', access: 'write' };

async function clean() {
  for (const table of ['plugin_approval_proposals', 'plugin_page_type_approvals', 'plugin_capability_approvals', 'plugin_identity_approvals', 'plugins', 'publication_approvals']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
}
beforeEach(async () => {
  await clean();
  id = (await env.DB.prepare("INSERT INTO plugins (label, url, enabled, secret, config) VALUES ('Shop', ?, 1, 'shop-secret', '{\"cmsTrustedUi\":true}') RETURNING id").bind(PLUGIN_URL).first<{ id: number }>())!.id;
  await env.DB.prepare("INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (?, 'shop')").bind(id).run();
  __injectPluginFetcher(PLUGIN_URL, { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path === '/__plugin/manifest') return Response.json(manifest);
    // Keeps the method and the body, so the browser would post the form again.
    if (init?.method === 'POST') return new Response(null, { status: 307, headers: { location: `/admin/plugins-manage/${id}/page-types/approve` } });
    return new Response('<form method="post" action="/admin/plugins-manage/1/page-types/approve"><button>Open</button></form>',
      { headers: { 'content-type': 'text/html', 'x-cms-chrome': '1' } });
  } } as unknown as Fetcher);
  cookie = await session();
});
afterEach(clean);

it('approves from the CMS page, and refuses the same form without its token', async () => {
  const path = `/admin/plugins-manage/${id}/page-types/approve`;
  const forged = await form(path, approval);
  expect(forged.status).toBe(403);
  expect(forged.headers.get('X-CMS-Error')).toBe('form-token-required');
  expect(await approved()).toBe(0);

  const token = (await tokenOn(`/admin/plugins-manage/${id}/page-types`))!;
  expect((await form(path, { ...approval, [ADMIN_FORM_FIELD]: token })).status).toBe(302);
  expect(await approved()).toBe(1);
});

it('guards every change under plugin management', async () => {
  const count = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM plugins WHERE enabled = 1').first<{ n: number }>())!.n;
  for (const action of ['', '/toggle', '/delete', '/identity', '/rotate-secret', '/connect', '/disconnect', '/tenant-config', '/limits', '/credits',
    '/assets/approve', '/assets/approve-all', '/assets/revoke', '/files/approve', '/page-types/approve-all', '/capabilities/approve',
    '/capabilities/taxonomy-create/approve', '/labels/approve']) {
    expect((await form(`/admin/plugins-manage/${id}${action}`, {})).status, action).toBe(403);
  }
  expect((await form('/admin/plugins-manage', { label: 'Evil', url: 'https://evil.invalid', enabled: '1' })).status).toBe(403);
  expect(await count()).toBe(1);
  expect(await approved()).toBe(0);
});

it('never gives the token to a page that shows plugin HTML', async () => {
  const html = await (await send('/admin/plugins/shop')).text();
  expect(html).toContain('plugins-manage/1/page-types/approve'); // The plugin's own form is on the page.
  expect(html).not.toContain('adminFormToken');
  expect(await tokenOn('/admin')).toBeUndefined();
  expect(await tokenOn('/admin/plugins-manage')).toBeDefined();
  // A plugin route may bounce the form to the approval, but it still has no token.
  const bounced = await form('/admin/plugins/shop/open', approval);
  expect(bounced.status).toBe(307);
  expect((await form(bounced.headers.get('location')!, approval)).status).toBe(403);
  expect(await approved()).toBe(0);
});

it('accepts only the token of the current session', async () => {
  const path = `/admin/plugins-manage/${id}/page-types/approve`;
  const token = (await tokenOn('/admin/plugins-manage'))!;
  const own = cookie;
  for (const other of [await session(), await session('7402')]) {
    cookie = other;
    expect((await form(path, { ...approval, [ADMIN_FORM_FIELD]: token })).status).toBe(403);
  }
  cookie = own;
  for (const bad of ['', 'x', `${token}x`]) expect((await form(path, { ...approval, [ADMIN_FORM_FIELD]: bad })).status).toBe(403);
  // A URL is not proof: a link or form action can carry one.
  expect((await form(`${path}?${ADMIN_FORM_FIELD}=${token}`, approval)).status).toBe(403);
  expect(await approved()).toBe(0);
});

it('does not take JSON as proof, because a CMS script posts JSON to an address in the page', async () => {
  const strict = { ...env, INDEPENDENT_APPROVAL_REQUIRED: 'true' } as Env;
  const token = (await tokenOn('/admin/plugins-manage'))!;
  expect((await form(`/admin/plugins-manage/${id}/page-types/approve`, { ...approval, [ADMIN_FORM_FIELD]: token }, strict)).headers.get('location')).toContain('flash=proposed');
  const proposal = (await env.DB.prepare('SELECT id FROM plugin_approval_proposals').first<{ id: string }>())!.id;

  cookie = await session('7402');
  const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    send(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }, strict);
  const path = `/admin/plugins-manage/proposals/${proposal}/approve`;
  expect((await json(path, { reorder: [] })).status).toBe(403);
  expect(await approved()).toBe(0);
  const listed = (await send('/admin/plugins-manage/proposals')).headers.get(ADMIN_FORM_HEADER)!;
  expect((await json(path, {}, { [ADMIN_FORM_HEADER]: listed })).status).toBe(200);
  expect(await approved()).toBe(1);
});

it('guards publication approvals, also against a form that spells out JSON', async () => {
  const path = '/admin/settings/publication-approvals';
  const body = JSON.stringify({ version: 0, rules: [] });
  const count = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM publication_approvals').first<{ n: number }>())!.n;
  for (const type of ['text/plain', 'application/json']) {
    expect((await send(path, { method: 'POST', body, headers: { 'content-type': type } })).status).toBe(403);
  }
  expect(await count()).toBe(0);
  const token = (await send(path)).headers.get(ADMIN_FORM_HEADER)!;
  expect((await send(path, { method: 'POST', body, headers: { 'content-type': 'application/json', [ADMIN_FORM_HEADER]: token } })).status).toBeLessThan(300);
  expect(await count()).toBe(1);
});

it('guards every change under users, roles, settings, erasure and classification, including routes added later', async () => {
  const paths = [...new Set(adminRoutes.routes
    .filter(route => !['GET', 'ALL'].includes(route.method) && /^\/(users|roles|settings|erasure|audit\/classes)(\/|$)/.test(route.path))
    .map(route => `${route.method} ${route.path}`))];
  // One from each router, so an empty or partial list cannot pass.
  for (const known of ['/users/:id', '/users/:id/ip-access', '/users/:id/credits', '/users/shared-credits', '/roles/:name', '/settings/system',
    '/settings/transfer/apply', '/settings/languages', '/settings/content/delete', '/settings/publication-operations/:id/resolve',
    '/erasure/erase', '/audit/classes', '/audit/classes/declassify']) {
    expect(paths).toContain(`POST ${known}`);
  }
  for (const route of paths) {
    const [method, path] = route.split(' ');
    const response = await send(`/admin${path.replace(/:\w+/g, '1')}`, { method, body: new URLSearchParams({ label: 'x' }) });
    expect([response.status, response.headers.get('X-CMS-Error')], route).toEqual([403, 'form-token-required']);
  }
});

it('changes a role from its own page, and refuses a forged form that would add permissions', async () => {
  const granted = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM role_permissions WHERE role = 'form-token' AND permission = 'users:manage'").first<{ n: number }>())!.n;
  const fields = { label: 'Form token', permissions: 'users:manage' };
  await env.DB.prepare("INSERT INTO roles (name, label, builtin) VALUES ('form-token', 'Form token', 0)").run();
  try {
    expect((await form('/admin/roles/form-token', fields)).status).toBe(403);
    expect(await granted()).toBe(0);
    const token = (await tokenOn('/admin/roles/form-token/edit'))!;
    expect((await form('/admin/roles/form-token', { ...fields, [ADMIN_FORM_FIELD]: token })).status).toBe(302);
    expect(await granted()).toBe(1);
  } finally {
    await env.DB.prepare("DELETE FROM role_permissions WHERE role = 'form-token'").run();
    await env.DB.prepare("DELETE FROM roles WHERE name = 'form-token'").run();
  }
});

it('gives the token to each page that holds a guarded form', async () => {
  for (const path of ['/admin/users', '/admin/roles', '/admin/roles/new', '/admin/settings/system', '/admin/settings/transfer',
    '/admin/settings/languages', '/admin/settings/translations', '/admin/settings/content', '/admin/erasure', '/admin/audit/classes']) {
    expect(await tokenOn(path), path).toBeDefined();
  }
});

it('still records a missing permission as a denial, not as a missing token', async () => {
  cookie = `access_token=${await signJWT({ sub: '7403', name: 'Editor', email: '7403@example.invalid', role: 'editor', type: 'access',
    exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  for (const path of ['/admin/users/1', '/admin/roles', '/admin/settings/system', '/admin/settings/transfer/apply',
    '/admin/erasure/erase', '/admin/audit/classes/declassify']) {
    const response = await form(path, {});
    expect([response.status, response.headers.get('X-CMS-Error')], path).toEqual([403, null]);
  }
});

it('lowers a classification from its own page, and refuses the same change from a forged form', async () => {
  const label = async () => (await env.DB.prepare("SELECT class FROM data_classes WHERE container_key = 'form-token'").first<{ class: string }>())?.class;
  const fields = { container_kind: 'page_type', container_key: 'form-token', class: 'none', reason: 'Type retired' };
  await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('page_type', 'form-token', 'pii')").run();
  clearDataClassCache();
  try {
    expect((await form('/admin/audit/classes/declassify', fields)).status).toBe(403);
    expect(await label()).toBe('pii');
    const token = (await tokenOn('/admin/audit/classes'))!;
    expect((await form('/admin/audit/classes/declassify', { ...fields, [ADMIN_FORM_FIELD]: token })).status).toBe(302);
    expect(await label()).toBeUndefined();
  } finally {
    await env.DB.prepare("DELETE FROM data_classes WHERE container_key = 'form-token'").run();
    clearDataClassCache();
  }
});
