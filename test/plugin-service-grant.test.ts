import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, afterEach, expect, it } from 'vitest';
import worker from '../src/index';
import { signActingToken } from '../src/features/plugins/acting-user';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { clearManifestCache, __clearInjectedFetchers, __injectPluginFetcher } from '../src/features/plugins/registry';
import { signedFetch } from './signed-fetch';

const token = 'synthetic-grant-for-this-test-only-0123456789abcdef';
const secret = 'synthetic-job-plugin-secret-1234567890';
const registration = crypto.randomUUID();
const plugin = 'job-test';
const url = 'https://job-plugin.example.invalid';
const uuid = crypto.randomUUID();
const type = 'job_record';
let grant: Record<string, unknown>;
let requestNumber = 0;
let priced = false;

beforeEach(async () => {
  priced = false;
  clearManifestCache();
  __clearInjectedFetchers();
  const sha = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  grant = {
    tenant: pluginTenantId(env), registration, plugin, job: 'import', actions: ['page-update'],
    sha256: Array.from(new Uint8Array(sha), b => b.toString(16).padStart(2, '0')).join(''),
    expires: Math.floor(Date.now() / 1000) + 900, types: [type], records: [uuid], prefixes: ['job/reports/'],
  };
  for (const table of ['plugin_page_type_approvals', 'plugin_identity_approvals','plugin_file_prefix_approvals','plugins','pages']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO plugins (id,uuid,label,url,enabled,secret) VALUES (8855,?,'Job',?,1,?)").bind(registration,url,secret),
    env.DB.prepare("INSERT INTO plugin_identity_approvals(plugin_row_id,manifest_id,approved_by) VALUES (8855,?,'test')").bind(plugin),
    env.DB.prepare("INSERT INTO plugin_page_type_approvals(plugin_id,page_type,access,approved_by) VALUES (?,?,'write','test')").bind(plugin,type),
    env.DB.prepare("INSERT INTO plugin_file_prefix_approvals(plugin_id,prefix,approved_by) VALUES (?,'job/','test')").bind(plugin),
    env.DB.prepare("INSERT INTO pages(id,uuid,name,slug,page_type,lect) VALUES (8856,?,'First','first',?,'{}'),(8857,?,'Other','other',?,'{}')").bind(uuid,type,crypto.randomUUID(),type),
  ]);
  __injectPluginFetcher(url, { fetch: async () => Response.json({
    id: plugin, name: 'Job', version: '1', trustLevel: 'server-only',
    requiresSecurity: ['scoped-service-identity'], contentTypes: { blueprint: { [type]: ['title'] }, writeTypes: [type] }, filePrefixes: ['job/'],
    credits: priced ? [{ key: 'job_create', charge: 'page_create', page_type: type, default: 5 }] : [],
  }) } as Fetcher);
});
afterEach(() => { clearManifestCache(); __clearInjectedFetchers(); });

async function call(method: string, path: string, body?: unknown, extras: Record<string,string> = {}, withToken = true) {
  const ctx = createExecutionContext();
  const response = await signedFetch(worker, new Request('https://cms.example.com/__cms' + path, {
    method, headers: {
      'x-plugin-id':plugin, 'x-plugin-secret':secret, 'content-type':'application/json',
      'cf-connecting-ip': '10.115.0.' + (++requestNumber), 'x-cms-operation-id':crypto.randomUUID(),
      ...(withToken ? { 'x-cms-service-token': token } : {}), ...extras,
    }, body: JSON.stringify(body),
  }), { ...env, PLUGIN_SERVICE_GRANTS: JSON.stringify([grant]) }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it('H07/H08 limits a service update to the selected record, action and fields', async () => {
  const edit = { name: 'Changed' };
  expect((await call('PUT','/pages/8856',edit,{},false)).status).toBe(401);
  expect((await call('PUT','/pages/8856',edit,{'x-acting-user-id':'1'},false)).status).toBe(401);
  expect((await call('PUT','/pages/8856',edit)).status).toBe(200);
  expect((await call('PUT','/pages/8857',edit)).status).toBe(403);
  expect((await call('PUT','/pages/8856',{start:'2027-01-01'})).status).toBe(403);
  expect((await call('DELETE','/pages/8856')).status).toBe(403);
  expect((await env.DB.prepare('SELECT name FROM pages ORDER BY id').all()).results).toEqual([{name:'Changed'},{name:'Other'}]);
});

it('H09 rejects conflicting or stale credentials', async () => {
  for (const header of ['x-acting-user-id','x-acting-user-token']) {
    const response = await call('PATCH','/pages/8856',{}, {[header]:'1'});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error:'acting_context_conflict' });
  }
  const original = grant;
  for (const field of [{expires:1},{tenant:'https://other.invalid'},{registration:'other'},{revoked:true},{plugin:'other'}]) {
    grant = {...original,...field};
    const response = await call('PATCH','/pages/8856',{});
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error:'invalid_service_token' });
  }
});

it('H28 requires a matching create grant', async () => {
  const input = { page_type:type, name:'New' };
  expect((await call('POST','/pages',input,{},false)).status).toBe(401);
  grant.actions = ['page-create'];
  grant.types = ['other'];
  expect((await call('POST','/pages',input)).status).toBe(403);
  grant.types = [type];
  expect((await call('POST','/pages',input)).status).toBe(201);
});

it('H46 separates upload and deletion and narrows file prefixes', async () => {
  const path = '/files?key=job/reports/test.json';
  grant.actions = ['file-upload'];
  expect((await call('PUT','/files?key=job/other.json',{})).status).toBe(403);
  expect((await call('PUT',path,{})).status).toBe(200);
  expect((await call('DELETE',path)).status).toBe(403);
  grant.actions = ['file-delete'];
  expect((await call('PUT',path,{})).status).toBe(403);
  expect((await call('DELETE',path)).status).toBe(200);
  expect(await env.MEDIA_BUCKET!.head('job/reports/test.json')).toBeNull();
  const events = await env.DB.prepare("SELECT action FROM audit_events WHERE acting_via=? AND actor_user_id IS NULL AND action LIKE 'media.plugin-%' ORDER BY seq")
    .bind('plugin:job-test:job:import').all();
  expect(events.results.map(row => row.action)).toEqual([
    'media.plugin-upload-intent', 'media.plugin-upload-outcome', 'media.plugin-delete-intent', 'media.plugin-delete',
  ]);
});

it('does not let a service grant bypass a positive page fee', async () => {
  priced = true;
  grant.actions = ['page-create'];
  const response = await call('POST','/pages',{ page_type:type, name:'Priced' });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error:'forbidden_service_action' });
  expect(await env.DB.prepare("SELECT 1 FROM pages WHERE name='Priced'").first()).toBeNull();
});

it('rechecks user authority and refuses a demoted token holder', async () => {
  await env.DB.prepare("INSERT INTO users(id,name,role,email,oauth_id) VALUES (8858,'Job tester','editor','tester@example.invalid','test:job')").run();
  const proof = await signActingToken(env, { tenantId: pluginTenantId(env), pluginId:plugin, userId:8858 });
  const update = () => call('PATCH','/pages/8856',{name:'Edited'},{'x-acting-user-token':proof!},false);
  expect((await update()).status).toBe(200);
  await env.DB.prepare("INSERT INTO roles(name,label) VALUES ('writeronly','Writer')").run();
  await env.DB.prepare("INSERT INTO role_permissions(role,permission) VALUES ('writeronly','content:write')").run();
  await env.DB.prepare("UPDATE users SET role='writeronly' WHERE id=8858").run();
  expect((await update()).status).toBe(200);
  expect((await call('PATCH','/pages/8856',{start:'2027-01-01',pages:[]},{'x-acting-user-token':proof!},false)).status).toBe(403);
  await env.DB.prepare("UPDATE users SET role='viewer' WHERE id=8858").run();
  expect((await update()).status).toBe(403);
});
