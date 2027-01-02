import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import worker from '../src/index';
import { formAuth, signJWT } from './auth-fixtures';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache, getPlugins } from '../src/features/plugins/registry';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { signedFetch } from './signed-fetch';
import { renewServiceGrants } from '../src/features/plugins/service-jobs';
import { runFeatureScheduledWork } from '../src/features/services';
import type { Env } from '../src/types';

// Tokens for unattended jobs, issued from the Edit Plugin screen (service-jobs.ts).
const url = 'https://service-job-plugin.example.com', plugin = 'service-job', secret = 'synthetic-service-job-secret-1234567890';
const LINKS = { job: 'links', label: 'Approval links', token: 'SERVICE_TOKEN_LINKS', actions: ['page-read', 'page-update'], types: ['sj_form'],
  reveal: ['sj_form'], destination: 'The holder of a signed link' };
let manifest: Record<string, unknown>;
let stored: Record<string, string>;
let answer: 'ok' | 'refuse' | 'lost' | 'offline';
let ip = 0;

beforeEach(async () => {
  for (const table of ['plugin_service_grants', 'plugin_approval_proposals', 'plugin_page_type_approvals', 'plugin_capability_approvals', 'plugin_identity_approvals', 'plugins', 'pages', 'audit_events', 'users']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  for (const id of ['29100', '29101']) {
    await env.DB.prepare("INSERT INTO users (id, oauth_id, name, email, role) VALUES (?, ?, ?, ?, 'admin')").bind(id, `test:${id}`, `Admin ${id}`, `admin-${id}@example.com`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO plugins (id, uuid, label, url, enabled, secret) VALUES (29110, 'service-job-uuid', 'Jobs', ?, 1, ?)").bind(url, secret),
    env.DB.prepare('INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (29110, ?)').bind(plugin),
    env.DB.prepare("INSERT INTO plugin_page_type_approvals (plugin_id, page_type, access, approved_by) VALUES (?, 'sj_form', 'write', 'test')").bind(plugin),
    env.DB.prepare('INSERT INTO plugin_capability_approvals (plugin_id, capability, approved_by) VALUES (?, ?, \'test\')').bind(plugin, 'reveal:sj_form'),
    env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (29120, 'service-job-page', 'Form', 'form', 'sj_form', '{\"email\":\"rita@example.test\"}')"),
  ]);
  manifest = { id: plugin, name: 'Jobs', version: '1', trustLevel: 'server-only', requiresSecurity: ['scoped-service-identity'], capabilities: ['reveal:sj_form'],
    contentTypes: { blueprint: { sj_form: ['title', 'email'] } }, serviceJobs: [LINKS] };
  stored = {};
  answer = 'ok';
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
  __injectPluginFetcher(url, { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (answer === 'offline') throw new Error('plugin offline');
    const request = new Request(input as RequestInfo, init);
    if (new URL(request.url).pathname !== '/__plugin/tenants/config') return Response.json(manifest);
    if (request.method === 'PUT') {
      if (answer === 'refuse') return Response.json({ ok: false }, { status: 409 });
      const body = await request.json<{ vars: Record<string, string | null>; clear: string[] }>();
      for (const [name, value] of Object.entries(body.vars)) if (value) stored[name] = value;
      for (const name of body.clear) delete stored[name];
      if (answer === 'lost') throw new Error('connection lost');
    }
    return Response.json({ ok: true, vars: { SERVICE_TOKEN_LINKS: '' }, configured: Object.keys(stored) });
  } } as unknown as Fetcher);
});
afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

async function send(path: string, form?: Record<string, string>, overrides: Partial<Env> = {}, as = '29100') {
  const cookie = `access_token=${await signJWT({ sub: as, name: 'Admin', email: `admin-${as}@example.com`, role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://cms.example.com/admin/plugins-manage${path}`, {
    method: form ? 'POST' : 'GET', redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
    headers: { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.29.0.${++ip}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
  }), { ...env, ...overrides } as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
async function read(token: string, method = 'GET', body?: unknown) {
  const ctx = createExecutionContext();
  const response = await signedFetch(worker, new Request('https://cms.example.com/__cms/pages/29120', { method, body: body && JSON.stringify(body), headers: {
    'x-plugin-id': plugin, 'x-plugin-secret': secret, 'x-cms-service-token': token, 'cf-connecting-ip': `10.29.1.${++ip}`, 'content-type': 'application/json', 'x-cms-operation-id': crypto.randomUUID(),
  } }), env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const page = async (overrides?: Partial<Env>) => (await send('/29110/edit', undefined, overrides)).text();
/** The view is drawn in the browser from this data. */
const job = async (overrides?: Partial<Env>) => JSON.parse(/"serviceJobs":(\[.*?\]),"serviceJobsAction"/.exec(await page(overrides))![1])[0];
const key = async () => (await job()).key as string;
const act = async (action: 'approve' | 'renew' | 'revoke', value: Record<string, string>, overrides?: Partial<Env>) =>
  (await send(`/29110/service-jobs/${action}`, value, overrides)).headers.get('location')?.match(/flash=([\w-]+)/)?.[1];
const rows = () => env.DB.prepare('SELECT * FROM plugin_service_grants ORDER BY id').all<Record<string, unknown>>().then(({ results }) => results);

it('allows, renews and revokes a job without ever showing its token', async () => {
  expect(await job()).toMatchObject({ status: 'none', canRenew: false, canRevoke: false, destination: 'The holder of a signed link', revealPending: [] });
  expect(await act('approve', { key: await key() })).toBe('service-approved');
  const first = stored.SERVICE_TOKEN_LINKS;
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const response = await read(first);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('rita@example.test');

  expect(await job()).toMatchObject({ status: 'active', canRenew: true, canRevoke: true });
  expect(await act('renew', { key: await key() })).toBe('service-renewed');
  const second = stored.SERVICE_TOKEN_LINKS;
  expect(second).not.toBe(first);
  // The old token overlaps for ten minutes; the new one lasts ninety days.
  const now = Date.now() / 1000;
  const [old, renewed] = await rows();
  expect(Number(old.expires) - now).toBeLessThanOrEqual(600);
  expect(Number(renewed.expires) - now).toBeGreaterThan(89 * 86400);
  expect((await read(first)).status).toBe(200);
  expect((await read(second, 'PATCH', { name: 'Edited' })).status).toBe(200);

  const kept = JSON.stringify([await rows(), (await env.DB.prepare('SELECT * FROM audit_events').all()).results, await page()]);
  for (const token of [first, second]) expect(kept).not.toContain(token);
  for (const action of ['approve', 'renew', 'deliver']) expect(kept).toContain(`plugin.service_job.${action}`);

  expect(await act('revoke', { job: 'links' })).toBe('service-revoked');
  for (const token of [first, second]) expect((await read(token)).status).toBe(401);
  expect(stored).toEqual({});
  expect((await job()).status).toBe('none');
});

it('approves only what was shown, and asks again when the job needs more', async () => {
  const shown = await key();
  manifest = { ...manifest, serviceJobs: [{ ...LINKS, actions: [...LINKS.actions, 'page-delete'] }] };
  expect(await act('approve', { key: shown })).toBe('service-invalid');
  expect(await rows()).toEqual([]);
  expect(await act('approve', { key: await key() })).toBe('service-approved');

  manifest = { ...manifest, serviceJobs: [{ ...LINKS, actions: [...LINKS.actions, 'page-publish'] }] };
  clearManifestCache();
  expect(await job()).toMatchObject({ status: 'changed', canRenew: false });
  expect(await act('renew', { key: await key() })).toBe('service-invalid');
});

it('keeps the working token when a renewal is refused or its answer is lost', async () => {
  await act('approve', { key: await key() });
  const first = stored.SERVICE_TOKEN_LINKS;
  answer = 'refuse';
  expect(await act('renew', { key: await key() })).toBe('service-fetch-failed');
  expect((await read(first)).status).toBe(200);
  expect((await job()).status).toBe('unconfirmed');
  answer = 'lost';
  expect(await act('approve', { key: await key() })).toBe('service-fetch-failed');
  // The plugin did store this one, so it has to work.
  expect(stored.SERVICE_TOKEN_LINKS).not.toBe(first);
  expect((await read(stored.SERVICE_TOKEN_LINKS)).status).toBe(200);
  answer = 'ok';
  expect(await act('approve', { key: await key() })).toBe('service-approved');
  expect((await rows()).filter((row) => Number(row.expires) > Date.now() / 1000 + 600)).toHaveLength(1);
});

it('refuses a token once it expires, or once the plugin, its address or this CMS is another', async () => {
  await act('approve', { key: await key() });
  const token = stored.SERVICE_TOKEN_LINKS;
  for (const [column, value] of [['expires', 1], ['url', 'https://elsewhere.example.com'], ['tenant', 'https://copy.example.com'], ['plugin_id', 'other']] as const) {
    const [before] = await rows();
    await env.DB.prepare(`UPDATE plugin_service_grants SET ${column}=?`).bind(value).run();
    expect([column, (await read(token)).status]).toEqual([column, 401]);
    await env.DB.prepare(`UPDATE plugin_service_grants SET ${column}=?`).bind(before[column] as string).run();
  }
  expect((await read(token)).status).toBe(200);
  await env.DB.prepare('DELETE FROM plugins').run();
  expect(await rows()).toEqual([]);
});

it('waits for a second administrator, except for an unchanged renewal', async () => {
  const strict = { INDEPENDENT_APPROVAL_REQUIRED: 'true' } as Partial<Env>;
  expect(await act('approve', { key: await key() }, strict)).toBe('proposed');
  expect(stored).toEqual({});
  const { id } = (await env.DB.prepare('SELECT id FROM plugin_approval_proposals').first<{ id: string }>())!;
  expect((await send(`/proposals/${id}/approve`, {}, strict)).status).toBe(403);
  expect((await send(`/proposals/${id}/approve`, {}, strict, '29101')).status).toBe(200);
  expect(stored.SERVICE_TOKEN_LINKS).toBeTruthy();
  expect(await act('renew', { key: await key() }, strict)).toBe('service-renewed');
});

const cron = () => { clearManifestCache(); return renewServiceGrants(env as unknown as Env); };
/** Makes every grant look `age` days old, with `left` days to go. */
const aged = (left: number, age = 80) => env.DB.prepare("UPDATE plugin_service_grants SET expires=unixepoch()+?, created_at=datetime('now', ?)").bind(left * 86400, `-${age} days`).run();

it('renews an unchanged grant by itself, once it is due', async () => {
  await act('approve', { key: await key() });
  const first = stored.SERVICE_TOKEN_LINKS;
  await aged(31);
  expect(await cron()).toBeNull();
  await aged(29);
  expect((await runFeatureScheduledWork(env as unknown as Env)).join()).toContain(`service token of ${plugin}/links: renewed`);
  const second = stored.SERVICE_TOKEN_LINKS;
  expect(second).not.toBe(first);
  for (const token of [first, second]) expect((await read(token)).status).toBe(200);
  const [old, renewed] = await rows();
  expect(Number(old.expires) - Date.now() / 1000).toBeLessThanOrEqual(600);
  expect(Number(renewed.expires) - Date.now() / 1000).toBeGreaterThan(89 * 86400);
  expect(renewed).toMatchObject({ confirmed: 1, approved_by: 'admin-29100@example.com', policy: old.policy });
  const { results } = await env.DB.prepare("SELECT * FROM audit_events WHERE action='plugin.service_job.renew'").all();
  expect(JSON.stringify(results)).toContain('system:service-renewal');
  expect(JSON.stringify([results, await rows()])).not.toContain(second);
  expect(await cron()).toBeNull();
});

it('tries again a day after the plugin did not confirm, and the working token lives on', async () => {
  await act('approve', { key: await key() });
  const first = stored.SERVICE_TOKEN_LINKS;
  await aged(29);
  answer = 'refuse';
  expect(await cron()).toContain('did not confirm');
  expect((await read(first)).status).toBe(200);
  expect(await cron()).toBeNull();
  expect(await rows()).toHaveLength(2);
  await env.DB.prepare("UPDATE plugin_service_grants SET created_at=datetime('now','-25 hours')").run();
  answer = 'ok';
  expect(await cron()).toContain('renewed');
  expect((await job()).status).toBe('active');
});

it.each<[string, () => unknown]>([
  ['asks for more', () => { manifest = { ...manifest, serviceJobs: [{ ...LINKS, actions: [...LINKS.actions, 'page-delete'] }] }; }],
  ['asks for less', () => { manifest = { ...manifest, serviceJobs: [{ ...LINKS, actions: ['page-read'] }] }; }],
  ['dropped the job', () => { manifest = { ...manifest, serviceJobs: [] }; }],
  ['moves to a new URL', () => env.DB.prepare("UPDATE plugins SET url='https://moved.example.invalid' WHERE id=29110").run()],
  ['is disabled', () => env.DB.prepare('UPDATE plugins SET enabled=0').run()],
  ['was approved for another CMS', () => env.DB.prepare("UPDATE plugin_service_grants SET tenant='https://copy.example.com'").run()],
  ['has an expired grant', () => aged(-1)],
  ['was revoked', () => act('revoke', { job: 'links' })],
])('does not renew by itself when the plugin %s', async (_name, change) => {
  await act('approve', { key: await key() });
  await aged(5);
  await change();
  const token = stored.SERVICE_TOKEN_LINKS, before = await rows();
  expect(await cron()).toBeNull();
  expect(stored.SERVICE_TOKEN_LINKS).toBe(token);
  expect(await rows()).toEqual(before);
});

it('does not let one stuck job hold up another', async () => {
  const other = { ...LINKS, job: 'reminders', token: 'SERVICE_TOKEN_REMINDERS' };
  await act('approve', { key: await key() });
  manifest = { ...manifest, serviceJobs: [other] };
  await act('approve', { key: await key() });
  await aged(10);
  await env.DB.prepare("UPDATE plugin_service_grants SET expires=unixepoch()+86400 WHERE job='links'").run();
  expect(await cron()).toContain('reminders: renewed');
});

it('shows a grant from the deployment secret', async () => {
  stored.SERVICE_TOKEN_LINKS = 'set-on-the-server';
  const grant = { job: 'links', plugin, registration: 'service-job-uuid', tenant: pluginTenantId(env as unknown as Env), expires: Math.floor(Date.now() / 1000) + 9000 };
  expect(await job({ PLUGIN_SERVICE_GRANTS: JSON.stringify([grant]) } as Partial<Env>)).toMatchObject({ status: 'server', canRenew: false, canRevoke: false });
});

it.each([
  ['an unknown action', { actions: ['page-read', 'everything'] }],
  ['a wildcard type', { types: ['*'], reveal: ['*'] }],
  ['no destination', { destination: undefined }],
  ['a type it does not list', { reveal: ['contact'] }],
  ['a reserved setting', { token: 'PLUGIN_SECRET' }],
])('refuses a manifest whose job has %s', async (_name, change) => {
  manifest = { ...manifest, serviceJobs: [{ ...LINKS, ...change }] };
  expect(await getPlugins(env as unknown as Env)).toEqual([]);
});

it('H67 expires the old token after overlap and revokes all remaining tokens while offline', async () => {
  expect(await act('approve', { key: await key() })).toBe('service-approved');
  const first = stored.SERVICE_TOKEN_LINKS;
  expect(await act('renew', { key: await key() })).toBe('service-renewed');
  const second = stored.SERVICE_TOKEN_LINKS;
  const [old] = await rows();
  expect((await read(first)).status).toBe(200);
  expect((await read(second)).status).toBe(200);
  // Advance the persisted overlap deadline without expiring the admin session.
  await env.DB.prepare('UPDATE plugin_service_grants SET expires=unixepoch()-1 WHERE id=?').bind(old.id).run();
  expect((await read(first)).status).toBe(401);
  expect((await read(second)).status).toBe(200);

  answer = 'lost';
  expect(await act('renew', { key: await key() })).toBe('service-fetch-failed');
  const third = stored.SERVICE_TOKEN_LINKS;
  expect(third).not.toBe(second);
  for (const token of [second, third]) expect((await read(token)).status).toBe(200);

  answer = 'offline';
  clearManifestCache();
  expect(await act('revoke', { job: 'links' })).toBe('service-revoked');
  expect(await rows()).toEqual([]);
  expect(stored.SERVICE_TOKEN_LINKS).toBe(third);
  answer = 'ok';
  clearManifestCache();
  for (const token of [first, second, third]) expect((await read(token)).status).toBe(401);
});
