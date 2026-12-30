// `identity:email`: an administrator may let one plugin know the address of the
// person using it. Without that, and for sub-accounts, the plugin gets `***`.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import worker from '../src/index';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';
import { signJWT, formAuth } from './auth-fixtures';

const USER = 7601, ACCOUNT = 7601;
let manifest: Record<string, unknown>, rowId: number, count = 0;
let seen: Array<{ path: string; user: Record<string, unknown> }> = [];

async function visit(path: string, form?: Record<string, string>): Promise<Response> {
  count++;
  const cookie = `access_token=${await signJWT({ sub: String(USER), name: 'Pat Person', email: 'pat@example.com', role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`http://localhost/admin/${path}`, {
    redirect: 'manual', method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined,
    headers: { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.98.0.${count % 250 + 1}` },
  }), env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const decide = async (decision: 'approve' | 'revoke') => (await visit(`plugins-manage/${rowId}/capabilities/${decision}`, { capability: 'identity:email' })).status;
/** Who the plugin is told is using its admin page. */
async function told(): Promise<Record<string, unknown>> {
  seen = [];
  await visit('plugins/desk/home?__cms_sandbox=1');
  return seen.find((call) => call.path.endsWith('/admin/home'))!.user;
}

beforeEach(async () => {
  for (const table of ['plugin_capability_approvals', 'plugin_identity_approvals', 'plugins']) await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO login_accounts (id, email, login_mode) VALUES (?, 'pat@example.com', 'individual') ON CONFLICT(id) DO UPDATE SET login_mode = 'individual'").bind(ACCOUNT),
    env.DB.prepare("INSERT INTO users (id, oauth_id, email, name, role, login_account_id) VALUES (?, 'test:7601', 'pat@example.com', 'Pat Person', 'admin', ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email").bind(USER, ACCOUNT),
  ]);
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
  manifest = { id: 'desk', name: 'Desk', version: '1', trustLevel: 'trusted-ui', capabilities: ['identity:email'] };
  const url = 'https://desk.invalid/plugin';
  rowId = (await env.DB.prepare("INSERT INTO plugins (label, url, enabled, secret) VALUES ('desk', ?, 1, 'desk-secret') RETURNING id").bind(url).first<{ id: number }>())!.id;
  await env.DB.prepare("INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (?, 'desk')").bind(rowId).run();
  __injectPluginFetcher(url, { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/manifest')) return Response.json(manifest);
    seen.push({ path, user: JSON.parse(request.headers.get('x-cms-user') ?? '{}') });
    return new Response('ok');
  } } as unknown as Fetcher);
});
afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

it('tells the plugin the address only while it is approved, and never the name', async () => {
  expect(await told()).toMatchObject({ id: String(USER), email: '***', name: '***' });
  expect(await decide('approve')).toBe(302);
  expect(await told()).toMatchObject({ id: String(USER), email: 'pat@example.com', name: '***' });
  expect(await decide('revoke')).toBe(302);
  expect((await told()).email).toBe('***');
});

it('hides the address again when the plugin stops asking for it', async () => {
  await decide('approve');
  manifest = { ...manifest, capabilities: [] };
  clearManifestCache();
  expect((await told()).email).toBe('***');
});

it('cannot be approved for a plugin that does not ask, or for another detail', async () => {
  expect((await visit(`plugins-manage/${rowId}/capabilities/approve`, { capability: 'identity:name' })).status).toBe(400);
  manifest = { ...manifest, capabilities: ['identity:name'] };
  clearManifestCache();
  expect(await decide('approve')).toBe(400);
  expect((await visit(`plugins-manage/${rowId}/capabilities/approve`, { capability: 'identity:name' })).status).toBe(400);
});

it('never tells the address that sub-accounts share', async () => {
  await decide('approve');
  await env.DB.prepare("UPDATE login_accounts SET login_mode = 'profiles' WHERE id = ?").bind(ACCOUNT).run();
  expect((await told()).email).toBe('***');
});

it('sends an address with letters outside ASCII', async () => {
  await decide('approve');
  await env.DB.prepare("UPDATE users SET email = 'zoë@例え.example' WHERE id = ?").bind(USER).run();
  expect((await told()).email).toBe('zoë@例え.example');
});

it('leaves the address out of requests for the plugin\'s own view files', async () => {
  await decide('approve');
  await env.DB.prepare(`UPDATE plugins SET config = '{"cmsTrustedUi":true}' WHERE id = ?`).bind(rowId).run();
  clearManifestCache();
  seen = [];
  await visit('plugins/desk/views/sections/home.liquid');
  expect(seen.map((call) => call.user.email)).toEqual(['***']);
});

it('shows the request on the approval page', async () => {
  const page = await (await visit(`plugins-manage/${rowId}/page-types`)).text();
  expect(page).toContain('"titleKey":"view_strings.sections_plugin_page_types.identity"');
  expect(page).toContain('{"capability":"identity:email","approved":false');
});

it('offers the permits a plugin asks for on its approval screen, and no other', async () => {
  const permit = async (capability: string) => (await visit(`plugins-manage/${rowId}/capabilities/approve`, { capability })).status;
  expect(await permit('permit:own-pages')).toBe(400);
  manifest = { ...manifest, capabilities: ['permit:own-pages'] };
  clearManifestCache();
  const page = await (await visit(`plugins-manage/${rowId}/page-types`)).text();
  expect(page).toContain('"titleKey":"view_strings.sections_plugin_page_types.permits"');
  expect(await permit('permit:own-pages')).toBe(302);
  expect(await permit('permit:everything')).toBe(400);
  expect((await env.DB.prepare('SELECT capability FROM plugin_capability_approvals').all()).results).toEqual([{ capability: 'permit:own-pages' }]);
});
