import { signJWT } from './auth-fixtures';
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
// Types of other owners: one the plugin may only read, one it may also write.
const readable = 'job_directory', shared = 'job_shared';
let grant: Record<string, unknown>;
let requestNumber = 0;
let priced = false;
let required: string[];
let provisioned = true;
let overrides: Partial<typeof env>;

beforeEach(async () => {
  priced = false;
  required = ['scoped-service-identity'];
  provisioned = true;
  overrides = {};
  clearManifestCache();
  __clearInjectedFetchers();
  const sha = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  grant = {
    tenant: pluginTenantId(env), registration, plugin, job: 'import', actions: ['page-update'],
    sha256: Array.from(new Uint8Array(sha), b => b.toString(16).padStart(2, '0')).join(''),
    expires: Math.floor(Date.now() / 1000) + 900, types: [type], records: [uuid], prefixes: ['job/reports/'],
  };
  for (const table of ['plugin_page_type_approvals', 'plugin_identity_approvals','plugin_file_prefix_approvals','plugin_capability_approvals','plugin_operation_receipts','plugin_file_deletions','plugin_file_leases','page_access_policies','record_holds','publish_withdrawals','publish_recipients','plugins','trash_pages','pages']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO plugins (id,uuid,label,url,enabled,secret) VALUES (8855,?,'Job',?,1,?)").bind(registration,url,secret),
    env.DB.prepare("INSERT INTO plugin_identity_approvals(plugin_row_id,manifest_id,approved_by) VALUES (8855,?,'test')").bind(plugin),
    env.DB.prepare("INSERT INTO plugin_page_type_approvals(plugin_id,page_type,access,approved_by) VALUES (?,?,'write','test'),(?,?,'read','test'),(?,?,'write','test')").bind(plugin,type,plugin,readable,plugin,shared),
    env.DB.prepare("INSERT INTO plugin_file_prefix_approvals(plugin_id,prefix,approved_by) VALUES (?,'job/','test')").bind(plugin),
    env.DB.prepare("INSERT INTO pages(id,uuid,name,slug,page_type,lect) VALUES (8856,?,'First','first',?,'{}'),(8857,?,'Other','other',?,'{}')").bind(uuid,type,crypto.randomUUID(),type),
  ]);
  __injectPluginFetcher(url, { fetch: async () => Response.json({
    id: plugin, name: 'Job', version: '1', trustLevel: 'server-only',
    requiresSecurity: required, capabilities: ['publish:trigger','reveal:'+type,'permit:own-pages','permit:approved-reads'],
    permissions: [{ value: plugin+':request', label: 'Request' }],
    contentTypes: { blueprint: { [type]: ['title'] }, readTypes: [readable], writeTypes: [type,shared] }, filePrefixes: ['job/'],
    credits: priced ? [{ key: 'job_create', charge: 'page_create', page_type: type, default: 5 }] : [],
  }) } as Fetcher);
});
afterEach(() => { clearManifestCache(); __clearInjectedFetchers(); });

async function call(method: string, path: string, body?: unknown, extras: Record<string,string> = {}, withToken = true, omitOperation = false) {
  const ctx = createExecutionContext();
  const response = await signedFetch(worker, new Request('https://cms.example.com/__cms' + path, {
    method, headers: {
      'x-plugin-id':plugin, 'x-plugin-secret':secret, 'content-type':'application/json',
      'cf-connecting-ip': '10.115.0.' + (++requestNumber), ...(omitOperation ? {} : { 'x-cms-operation-id':crypto.randomUUID() }),
      ...(withToken ? { 'x-cms-service-token': token } : {}), ...extras,
    }, body: JSON.stringify(body),
  }), { ...env, ...overrides, ...(provisioned ? { PLUGIN_SERVICE_GRANTS: JSON.stringify([grant]) } : {}) }, ctx);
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
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error:'acting_token_required' });
  await denied(await call('POST','/pages/batch',{ pages:[{ page_type:type, name:'Priced' }] }), 401, 'acting_token_required');
  await env.DB.prepare('UPDATE pages SET page_id=8856 WHERE id=8857').run();
  const copy = () => call('POST','/pages/duplicate',{ source_page_type:type, source_page_id:8856, target_page_id:8856 });
  await denied(await copy(), 401, 'acting_token_required');
  expect(await env.DB.prepare('SELECT COUNT(*) FROM pages').first('COUNT(*)')).toBe(2);
  priced = false;
  clearManifestCache();
  expect(await (await copy()).json()).toMatchObject({ count:1 });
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

const approve = (...capabilities: string[]) => env.DB.batch(capabilities.map(capability => env.DB.prepare(
  "INSERT INTO plugin_capability_approvals(plugin_id,capability,approved_by) VALUES (?,?,'test')").bind(plugin,capability)));
const denied = async (response: Response, status: number, error: string) => {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error });
};
let people = 8900;
async function person(role: string) {
  const id = ++people;
  await env.DB.prepare("INSERT INTO users(id,name,role,email,oauth_id) VALUES (?,?,?,?,?)")
    .bind(id,role,role,`${role}${id}@example.invalid`,`test:${id}`).run();
  return { 'x-acting-user-token': (await signActingToken(env, { tenantId: pluginTenantId(env), pluginId:plugin, userId:id }))! };
}

it('H36 requires proof for every protected action once a registration enforces it', async () => {
  await approve('publish:trigger');
  for (const [method, path, body] of [
    ['DELETE','/pages/8856',undefined], ['POST','/pages/delete-batch',{ids:[8856]}], ['POST','/pages/delete-children',{parent_id:8856}],
    ['POST','/pages/publish',{ids:[8856]}], ['POST','/pages/unpublish',{ids:[8856]}], ['POST','/holds',{holds:[{page_id:8856,keep_until:'2099-01-01',reason:'x'}]}],
    ['POST','/credits/usage',{key:'seat',quantity:1}], ['POST','/pages/duplicate',{}], ['POST','/pages/batch',{pages:[]}],
  ] as const) {
    await denied(await call(method,path,body,{},false), 401, 'acting_token_required');
  }
  expect((await call('GET','/pages/8856',undefined,{},false)).status).toBe(200);
  expect(await env.DB.prepare('SELECT COUNT(*) FROM pages').first('COUNT(*)')).toBe(2);
});

it('enforces actor proof for a registration that requires it and tells no other one', async () => {
  const controls = async () => (await (await call('GET','/protocol',undefined,{},false)).json() as { security: { capabilities: string[] } }).security.capabilities;
  provisioned = false;
  required = [];
  overrides = { PLUGIN_ACTING_USER_STRICT: 'false' };
  expect(await controls()).not.toContain('acting-user-required');
  expect((await call('PATCH','/pages/8856',{name:'Legacy'},{},false)).status).toBe(200);
  required = ['acting-user-required'];
  clearManifestCache();
  expect(await controls()).toContain('acting-user-required');
  await denied(await call('PATCH','/pages/8856',{name:'Refused'},{},false), 401, 'acting_token_required');
});

it('offers reliable-withdrawal only after the operator confirms the reconciliation', async () => {
  const controls = async () => (await (await call('GET','/protocol',undefined,{},false)).json() as { security: { capabilities: string[] } }).security.capabilities;
  expect(await controls()).not.toContain('reliable-withdrawal');
  overrides = { PUBLISH_WITHDRAWALS_RECONCILED: 'true' };
  expect(await controls()).toContain('reliable-withdrawal');
});

it('checks read, tag and publish permissions of a proven user', async () => {
  await approve('publish:trigger');
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO roles(name,label) VALUES ('nothing','Nothing')"),
    env.DB.prepare("INSERT OR IGNORE INTO roles(name,label) VALUES ('author','Author')"),
    env.DB.prepare("INSERT OR IGNORE INTO role_permissions(role,permission) VALUES ('author','content:read')"),
    env.DB.prepare("INSERT OR IGNORE INTO role_permissions(role,permission) VALUES ('author','content:write')"),
  ]);
  const nothing = await person('nothing'), author = await person('author');
  await denied(await call('GET','/pages/8856',undefined,nothing,false), 403, 'forbidden_user_action');
  expect((await call('GET','/pages/8856',undefined,author,false)).status).toBe(200);
  await denied(await call('POST','/tags/ensure',{tags:[]},author,false), 403, 'forbidden_user_action');
  await denied(await call('POST','/pages/publish',{ids:[8856]},author,false), 403, 'forbidden_user_action');
  await denied(await call('DELETE','/pages/8856',undefined,author,false), 403, 'forbidden_user_action');
});

async function staff(role: string, ...permissions: string[]) {
  await env.DB.prepare('INSERT OR IGNORE INTO roles(name,label) VALUES (?,?)').bind(role,role).run();
  for (const permission of permissions) await env.DB.prepare('INSERT OR IGNORE INTO role_permissions(role,permission) VALUES (?,?)').bind(role,permission).run();
  return person(role);
}
const others = () => env.DB.prepare("INSERT INTO pages(id,uuid,name,slug,page_type,lect) VALUES (8858,?,'Directory','directory',?,'{}'),(8859,?,'Shared','shared',?,'{}')")
  .bind(crypto.randomUUID(),readable,crypto.randomUUID(),shared).run();
const listBatch = (pageType: string) => ({ queries: [{ key:'recent', page_type:pageType, limit:10, sort:'updated_at', order:'desc' }] });

it('H65 lets a plugin permission stand in for content permissions on the plugin\'s own pages only once approved', async () => {
  const requester = await staff('requester','plugin:access',plugin+':request');
  const read = () => call('POST','/pages/list-batch',listBatch(type),requester,false);
  await denied(await read(), 403, 'forbidden_user_action');
  await approve('permit:own-pages');
  expect(await (await read()).json()).toMatchObject({ pages_by_type: { recent: { pages: [{},{}] } } });
  expect((await call('GET','/pages/8856',undefined,requester,false)).status).toBe(200);
  expect((await call('PATCH','/pages/8856',{name:'Edited'},requester,false)).status).toBe(200);
  expect((await call('POST','/pages',{page_type:type,name:'New'},requester,false)).status).toBe(201);
  expect((await call('DELETE','/pages/8857',undefined,requester,false)).status).toBe(200);
  expect((await call('PUT','/files?key=job/own.json',{},requester,false)).status).toBe(200);
  expect(await env.DB.prepare('SELECT name FROM pages WHERE id=8856').first('name')).toBe('Edited');
  await env.DB.prepare("DELETE FROM plugin_capability_approvals WHERE capability='permit:own-pages'").run();
  await denied(await read(), 403, 'forbidden_user_action');
  await denied(await call('PATCH','/pages/8856',{name:'Late'},requester,false), 403, 'forbidden_user_action');
});

it('H65 keeps other types, publication, tags and holds behind the user\'s own permissions', async () => {
  await others();
  await approve('publish:trigger','permit:own-pages');
  const requester = await staff('requester','plugin:access',plugin+':request');
  for (const [method, path, body] of [
    ['GET','/pages/8858',undefined], ['GET','/pages?page_type='+shared,undefined], ['POST','/pages/list-batch',listBatch(readable)],
    ['PATCH','/pages/8859',{name:'Changed'}], ['POST','/pages',{page_type:shared,name:'New'}], ['DELETE','/pages/8859',undefined],
    ['PATCH','/pages/8856',{start:'2027-01-01'}], ['POST','/pages/publish',{ids:[8856]}], ['POST','/pages/unpublish',{ids:[8856]}],
    ['POST','/tags/ensure',{tags:[]}], ['POST','/holds',{holds:[{page_id:8856,keep_until:'2099-01-01',reason:'x'}]}],
  ] as const) {
    await denied(await call(method,path,body,requester,false), 403, 'forbidden_user_action');
  }
  expect((await env.DB.prepare('SELECT name FROM pages ORDER BY id').all()).results.map(row => row.name)).toEqual(['First','Other','Directory','Shared']);
  // A limited page stays hidden.
  await env.DB.prepare('INSERT INTO page_access_policies(page_uuid,owner_id,mode) VALUES (?,?,600)').bind(uuid,++people).run();
  await denied(await call('GET','/pages/8856',undefined,requester,false), 404, 'not_found');
  // Someone with content permissions keeps the plugin's whole scope.
  const editor = await person('editor');
  expect((await call('PATCH','/pages/8859',{name:'Changed'},editor,false)).status).toBe(200);
  expect((await call('GET','/pages/8858',undefined,editor,false)).status).toBe(200);
});

it('H65 lets no single content permission widen what the plugin permission opens', async () => {
  await others();
  await approve('permit:own-pages');
  // Copying needs read and write: this user holds only write of their own.
  const writer = await staff('writer-requester','plugin:access',plugin+':request','content:write');
  const copy = (source: string) => call('POST','/pages/duplicate',{source_page_type:source,source_page_id:8856,target_page_id:8856},writer,false);
  await env.DB.prepare('UPDATE pages SET page_id=8856 WHERE id IN (8857,8859)').run();
  await denied(await copy(shared), 403, 'forbidden_user_action');
  expect(await (await copy(type)).json()).toMatchObject({ count:1 });
});

it('H65 needs both entry to plugins and a permission of this plugin', async () => {
  await approve('permit:own-pages');
  for (const person of [await staff('entrant','plugin:access'), await staff('outsider',plugin+':request'), await staff('neighbour','plugin:access','other:request')]) {
    await denied(await call('GET','/pages/8856',undefined,person,false), 403, 'forbidden_user_action');
    await denied(await call('PATCH','/pages/8856',{name:'Changed'},person,false), 403, 'forbidden_user_action');
  }
});

it('H65 opens approved types of other owners for reading only, by a second approval', async () => {
  await others();
  await env.DB.prepare(`UPDATE pages SET lect='{"email":"guest@example.invalid"}' WHERE id=8858`).run();
  const requester = await staff('requester','plugin:access',plugin+':request');
  const read = () => call('GET','/pages/8858',undefined,requester,false);
  await approve('permit:approved-reads');
  await denied(await read(), 403, 'forbidden_user_action');
  await approve('permit:own-pages');
  expect(await (await read()).json()).toMatchObject({ page: { lect: { email:'***' } } });
  await denied(await call('PATCH','/pages/8859',{name:'Changed'},requester,false), 403, 'forbidden_user_action');
});

it('H65 refuses a write whose approval is revoked before it commits', async () => {
  await approve('permit:own-pages');
  const requester = await staff('requester','plugin:access',plugin+':request');
  let writing = false;
  const DB: D1Database = new Proxy(env.DB, { get(db, key) {
    if (key === 'withSession') return () => DB;
    if (key === 'prepare') return (sql: string) => { writing ||= /^\s*UPDATE pages\b/i.test(sql); return db.prepare(sql); };
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
      if (writing) await db.prepare("DELETE FROM plugin_capability_approvals WHERE capability='permit:own-pages'").run();
      return db.batch(statements);
    };
    const value = Reflect.get(db, key);
    return typeof value === 'function' ? value.bind(db) : value;
  } });
  overrides = { DB };
  const response = await call('PATCH','/pages/8856',{name:'Late'},requester,false);
  expect(writing).toBe(true);
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(await env.DB.prepare('SELECT name FROM pages WHERE id=8856').first('name')).toBe('First');
});

it('limits deletion, holds and publication by a job to its records or whole types', async () => {
  await approve('publish:trigger');
  for (const [action, path, body] of [
    ['page-delete','/pages/delete-batch',{ids:[8856,8857]}],
    ['page-publish','/pages/publish',{ids:[8856,8857]}],
    ['page-publish','/pages/unpublish',{ids:[8856,8857]}],
    ['place-hold','/holds',{holds:[8856,8857].map(page_id => ({page_id,keep_until:'2099-01-01',reason:'Dispute'}))}],
  ] as const) {
    grant.actions = [action];
    delete grant.wholeTypes;
    await denied(await call('POST',path,body), 403, 'forbidden_service_action');
  }
  expect(await env.DB.prepare('SELECT COUNT(*) FROM pages').first('COUNT(*)')).toBe(2);
  expect(await env.DB.prepare('SELECT COUNT(*) FROM record_holds').first('COUNT(*)')).toBe(0);
  grant.wholeTypes = [type];
  delete grant.records;
  grant.actions = ['page-publish'];
  const published = await call('POST','/pages/publish',{ids:[8856,8857]});
  expect(await published.json()).toMatchObject({ published:[8856,8857], errors:[] });
  const withdrawn = await call('POST','/pages/unpublish',{ids:[8856]});
  expect(await withdrawn.json()).toMatchObject({ unpublished:[8856], withdrawal:'complete' });
  grant.actions = ['page-delete'];
  expect((await call('DELETE','/pages/8857')).status).toBe(200);
  expect(await env.DB.prepare('SELECT id FROM pages').all().then(r => r.results)).toEqual([{id:8856}]);
});

it('lets a job change a publication window only with page-publish', async () => {
  const window = { start:'2027-01-01T00:00' };
  await denied(await call('PATCH','/pages/8856',window), 403, 'forbidden_service_action');
  grant.actions = ['page-update','page-publish'];
  expect((await call('PATCH','/pages/8856',window)).status).toBe(200);
});

it('H64 keeps an unattended caller away from a page with limited access', async () => {
  await env.DB.prepare('INSERT INTO page_access_policies(page_uuid,owner_id,mode) VALUES (?,?,600)').bind(uuid,++people).run();
  grant.actions = ['place-hold'];
  const response = await call('POST','/holds',{holds:[{page_id:8856,keep_until:'2099-01-01',reason:'Dispute'}]});
  expect(await response.json()).toMatchObject({ holds:[{ status:'not_found' }] });
  expect(await env.DB.prepare('SELECT COUNT(*) FROM record_holds').first('COUNT(*)')).toBe(0);
});

it('reveals ordinary contact values to a job only on a read its grant and the administrator allow', async () => {
  await env.DB.prepare(`UPDATE pages SET lect='{"email":"guest@example.invalid"}'`).run();
  const email = async (id: number, extras = {}) => (await (await call('GET','/pages/'+id,undefined,extras)).json() as { page: { lect: { email: string } } }).page.lect.email;
  grant.actions = ['page-read'];
  expect(await email(8856)).not.toBe('guest@example.invalid');
  Object.assign(grant, { reveal:[type], destination:'Weekly sheet' });
  expect(await email(8856)).not.toBe('guest@example.invalid');
  await approve('reveal:'+type);
  expect(await email(8856)).toBe('guest@example.invalid');
  expect(await email(8857)).not.toBe('guest@example.invalid');
  delete grant.destination;
  expect(await email(8856)).not.toBe('guest@example.invalid');
  Object.assign(grant, { actions:['page-update'], destination:'Weekly sheet' });
  const update = await call('PATCH','/pages/8856',{name:'Renamed'});
  expect(update.status).toBe(200);
  expect(await update.text()).not.toContain('guest@example.invalid');
});

it('takes the snapshot a job read, real or masked, and still refuses a stale one', async () => {
  const stored = JSON.stringify({ email: 'guest@example.invalid', note: 'one' });
  await env.DB.prepare('UPDATE pages SET lect=? WHERE id=8856').bind(stored).run();
  await approve('reveal:'+type);
  Object.assign(grant, { actions:['page-read','page-update'], reveal:[type], destination:'Weekly sheet' });
  const read = async (withToken: boolean) => (await (await call('GET','/pages/8856',undefined,{},withToken)).json() as { page: { lect: Record<string, unknown> } }).page.lect;
  const write = (if_lect: unknown, note: string) => call('PUT','/pages/8856',{ if_lect, lect:{ note } });
  const real = await read(true);
  expect(real.email).toBe('guest@example.invalid');
  const saved = await write(real, 'two');
  expect(saved.status).toBe(200);
  expect(await saved.text()).not.toContain('guest@example.invalid');
  await denied(await write(real, 'three'), 409, 'version_conflict');
  const masked = await read(false);
  expect(masked.email).not.toBe('guest@example.invalid');
  expect((await write(masked, 'three')).status).toBe(200);
  // A job that may not read the real values cannot use a write to test for them.
  const current = await read(true);
  grant.actions = ['page-update'];
  await denied(await write(current, 'four'), 409, 'version_conflict');
});

const key = 'job/reports/recover.json';
const bucket = (change: Partial<R2Bucket>) => new Proxy(env.MEDIA_BUCKET!, { get(target, name) {
  const value = change[name as keyof R2Bucket] ?? Reflect.get(target, name);
  return typeof value === 'function' ? value.bind(target) : value;
} });
const remove = (operation: string) => call('DELETE','/files?key='+key,undefined,{'x-cms-operation-id':operation});

it('H56 resumes a deletion after a storage failure and saves only the finished answer', async () => {
  grant.actions = ['file-delete'];
  await env.MEDIA_BUCKET!.put(key,'original');
  const operation = crypto.randomUUID();
  overrides = { MEDIA_BUCKET: bucket({ delete: async () => { throw new Error('offline'); } }) };
  await denied(await remove(operation), 503, 'file_delete_unconfirmed');
  overrides = {};
  expect(await (await env.MEDIA_BUCKET!.get(key))?.text()).toBe('original');
  expect((await remove(operation)).status).toBe(200);
  expect(await env.MEDIA_BUCKET!.head(key)).toBeNull();
  await env.MEDIA_BUCKET!.put(key,'later');
  expect((await remove(operation)).status).toBe(200);
  expect(await (await env.MEDIA_BUCKET!.get(key))?.text()).toBe('later');
});

it('H56 never deletes a replacement when a lost acknowledgement is retried', async () => {
  grant.actions = ['file-delete'];
  await env.MEDIA_BUCKET!.put(key,'original');
  const operation = crypto.randomUUID();
  // Deleted, then interrupted before the answer was saved.
  overrides = { MEDIA_BUCKET: bucket({ delete: async (name) => { await env.MEDIA_BUCKET!.delete(name); throw new Error('lost'); } }) };
  await denied(await remove(operation), 503, 'file_delete_unconfirmed');
  overrides = {};
  await env.MEDIA_BUCKET!.put(key,'replacement');
  expect((await remove(operation)).status).toBe(200);
  expect(await (await env.MEDIA_BUCKET!.get(key))?.text()).toBe('replacement');
});

it('binds absence, so an upload after the request survives its retry', async () => {
  grant.actions = ['file-delete'];
  await env.MEDIA_BUCKET!.delete(key);
  const operation = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO plugin_file_leases VALUES (?,'other',unixepoch()+60)").bind(key).run();
  await denied(await remove(operation), 409, 'operation_in_progress');
  await env.MEDIA_BUCKET!.put(key,'uploaded later');
  await env.DB.prepare('UPDATE plugin_file_leases SET expires=0').run();
  expect((await remove(operation)).status).toBe(200);
  expect(await (await env.MEDIA_BUCKET!.get(key))?.text()).toBe('uploaded later');
  expect(await env.DB.prepare('SELECT 1 FROM plugin_file_leases').first()).toBeNull();
});

it('does not upload a file while a deletion holds it', async () => {
  grant.actions = ['file-upload'];
  await env.MEDIA_BUCKET!.delete(key);
  await env.DB.prepare("INSERT INTO plugin_file_leases VALUES (?,'other',unixepoch()+60)").bind(key).run();
  await denied(await call('PUT','/files?key='+key,{}), 503, 'file_busy');
  expect(await env.MEDIA_BUCKET!.head(key)).toBeNull();
});

it('H07/H28 refuses pairwise-only writes by default on unprovisioned registrations', async () => {
  required = [];
  provisioned = false;
  for (const [method, path, body] of [
    ['PATCH', '/pages/8856', { name: 'Changed' }],
    ['POST', '/pages', { name: 'New', page_type: type }],
  ] as const) {
    await denied(await call(method, path, body, {}, false), 401, 'acting_token_required');
    await denied(await call(method, path, body, { 'x-acting-user-id': '1' }, false), 401, 'acting_token_required');
  }
  expect(await env.DB.prepare('SELECT count(*) FROM pages').first('count(*)')).toBe(2);
  expect(await env.DB.prepare('SELECT name FROM pages WHERE id=8856').first('name')).toBe('First');
});

it('H64 hides limited pages on reads and rejects mutations without changing the live copy', async () => {
  await approve('publish:trigger');
  await env.DB.prepare('INSERT INTO page_access_policies(page_uuid,owner_id,mode) VALUES (?,?,600)').bind(uuid,99991).run();
  await env.PUBLISHED_DB!.prepare("INSERT INTO pages(uuid,name,slug,page_type) VALUES (?,'Live fixture','live-fixture',?)").bind(uuid,type).run();
  grant.actions=['page-read','page-update','page-delete','page-publish'];
  const editor=await person('editor');
  for (const mode of ['pair','job','user']) {
    for (const [method,path,body] of [['GET','/pages/8856',undefined],['GET','/pages?page_type='+type,undefined],['POST','/pages/search',{page_type:type,criteria:[{term:'First'}]}],['PATCH','/pages/8856',{name:'Changed'}],['POST','/pages/publish',{ids:[8856]}],['DELETE','/pages/8856',undefined]] as const){
      if (mode==='pair' && (method==='PATCH'||method==='DELETE'||path.endsWith('publish'))) continue;
      const r=await call(method,path,body,mode==='user'?editor:{},mode==='job');
      const b = await r.json<{ pages?: { id: number }[]; total?: number; error?: string; errors?: { error: string }[] }>();
      if (path.includes('?') || path.endsWith('search')) {
        expect.soft(r.status).toBe(200);
        expect.soft(b.pages?.some(page => page.id === 8856)).toBe(false);
        expect.soft(b.total).toBe(path.includes('?')?1:0);
      } else expect.soft(b.error||b.errors?.[0]?.error).toBe('not_found');
    }
  }
  expect(await env.DB.prepare('SELECT name FROM pages WHERE id=8856').first('name')).toBe('First');
  expect(await env.PUBLISHED_DB!.prepare('SELECT name FROM pages WHERE uuid=?').bind(uuid).first('name')).toBe('Live fixture');
});

it('H65 denies access before approval and after revocation', async () => {
  const user=await staff('requester','plugin:access',plugin+':request');
  for (const phase of ['before','after']){
    if(phase==='after'){
      await approve('permit:own-pages');
      expect((await call('GET','/pages/8856',undefined,user,false)).status).toBe(200);
      await env.DB.prepare("DELETE FROM plugin_capability_approvals WHERE capability='permit:own-pages'").run();
    }
    for (const [method,path,body] of [['GET','/pages/8856',undefined],['GET','/pages?page_type='+type,undefined],['POST','/pages',{page_type:type,name:'New'}],['PATCH','/pages/8856',{name:'Changed'}],['DELETE','/pages/8856',undefined]] as const)
      await denied(await call(method,path,body,user,false),403,'forbidden_user_action');
  }
});
it('H62 literal values, IDs and invalid array forms',async()=>{
  await env.DB.prepare(`UPDATE pages SET lect=CASE id WHEN 8856 THEN '{"title":"Lee,Ann"}' ELSE '{"title":""}' END`).run();
  const query = (filter:object)=>call('POST','/pages/list-batch',{queries:[{...listBatch(type).queries[0],...filter}]},{},false);
  for(const filter of [{ids:[8856,8857]},{field_key:'title',field_values:['Lee,Ann','']}]){
    const result=await query(filter);
    expect(result.status).toBe(200);
    const pages=(await result.json() as any).pages_by_type.recent.pages;
    expect(pages.map((p:any)=>p.id).sort()).toEqual([8856,8857]);
  }
  for(const bad of ['7,12',[],[null]]){
    await denied(await query({ids:bad}),400,'invalid_query');
    await denied(await query({field_key:'title',field_values:bad}),400,'invalid_query');
  }
});
it('H08 H28 H46 precise refusals',async()=>{
  await denied(await call('PATCH','/pages/8857',{name:'Denied'}),403,'forbidden_service_action');
  await denied(await call('DELETE','/pages/8856'),403,'forbidden_service_action');
  grant.actions=['page-create']; grant.types=['other'];
  await denied(await call('POST','/pages',{page_type:type,name:'New'}),403,'forbidden_service_action');
  for(const [action,method] of [['file-upload','DELETE'],['file-delete','PUT']]){
    grant.actions=[action];
    await denied(await call(method,'/files?key=job/reports/test.json',method==='PUT'?{}:undefined),403,'forbidden_service_action');
  }
});

it('H64 returns the same refusal for a missing page', async () => {
  const editor=await person('editor');
  const r=await call('PATCH','/pages/9444',{name:'Changed'},editor,false);

  await denied(r,404,'not_found');
});

it('H43 requires an operation ID for deletions and withdrawals', async () => {
  const editor=await person('editor');
  await approve('publish:trigger');
  for(const [method,path,body] of [['DELETE','/files?key=job/reports/test.json',undefined],['POST','/pages/unpublish',{ids:[8856]}]] as const){
    await denied(await call(method,path,body,editor,false,true),400,'invalid_operation');
  }
});

it('F10 protects a funded wallet on single, mixed and copy creates, then charges the user-authorized calls once', async () => {
  priced = true;
  grant.actions = ['page-create'];
  grant.types = [type,shared];
  await env.DB.prepare("INSERT OR REPLACE INTO plugin_credits(plugin_id,currency,balance) VALUES (?,'credit',50)").bind(plugin).run();
  await env.DB.prepare('UPDATE pages SET page_id=8856 WHERE id=8857').run();
  const paid = { page_type:type, name:'Paid' };
  const calls = [
    ['/pages',paid],
    ['/pages/batch',{ pages:[{page_type:shared,name:'Free'},paid] }],
    ['/pages/duplicate',{ source_page_type:type, source_page_id:8856, target_page_id:8856 }],
  ] as const;
  const balance = () => env.DB.prepare("SELECT balance FROM plugin_credits WHERE plugin_id=? AND currency='credit'").bind(plugin).first('balance');
  for (const [path,body] of calls) {
    await denied(await call('POST',path,body),401,'acting_token_required');
    expect(await balance()).toBe(50);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first('n')).toBe(2);
  }
  const user = await person('editor');
  for (const [index,[path,body]] of calls.entries()) {
    const r = await call('POST',path,body,user,false);
    expect(r.ok, path).toBe(true);
    expect(await balance(),path).toBe(50 - (index+1)*5);
  }
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first('n')).toBe(6);
});

it('H65 keeps plugin-only permissions out of the host page screens', async () => {
  const user = await staff('requester', 'plugin:access', plugin + ':request');
  await approve('permit:own-pages');
  expect((await call('GET', '/pages/8856', undefined, user, false)).status).toBe(200);

  for (const role of ['requester', 'editor']) {
    if (role === 'editor') await person(role);
    const jwt = await signJWT({
      sub: String(people), name: role, email: role + people + '@example.invalid',
      role, type: 'access', exp: Math.floor(Date.now() / 1000) + 600,
    }, env.JWT_SECRET);
    for (const screen of ['read', 'edit']) {
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request('http://localhost/admin/pages/8856/' + screen, {
        headers: { cookie: 'access_token=' + jwt, 'cf-connecting-ip': '10.115.1.1' },
      }), env, ctx);
      await waitOnExecutionContext(ctx);
      expect(response.status, role + ' ' + screen).toBe(role === 'editor' ? 200 : 404);
    }
  }
});
