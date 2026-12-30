// Interoperability check (Conformance §7): this host, the plugin SDK and the
// webhook publish target, each from its own repository, talk over HTTP inside
// workerd. Nothing leaves the machine and all data is synthetic.
//
//   npm run check:interop        # expects ../cms-plugin and ../cms-plugin-publish-webhook
//
// The administrator's approvals are written to the database directly: this
// checks what the two sides do with them, not the admin screens.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readD1Migrations } from '@cloudflare/vitest-plugin';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('..', import.meta.url));
const sibling = (name) => path.join(root, '..', name);
const HOST = 'https://cms.example.com', TARGET = 'https://webhook.example.com', EDITOR = 'https://editor.example.com', RECEIVER = 'https://receiver.example.com';
const TYPE = 'interop_note';

async function bundle(entry, outfile, options = {}) {
  await build({ entryPoints: [entry], outfile, bundle: true, format: 'esm', target: 'es2024', logLevel: 'error',
    external: ['cloudflare:*', 'node:*'], conditions: ['workerd', 'worker', 'browser'], ...options });
  return outfile;
}

test('the host, the SDK and a publish target interoperate', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cms-interop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [host, target, sdkFile, signingFile] = await Promise.all([
    bundle(path.join(root, 'src/index.ts'), path.join(dir, 'host.mjs')),
    bundle(path.join(sibling('cms-plugin-publish-webhook'), 'src/index.ts'), path.join(dir, 'target.mjs')),
    bundle(path.join(sibling('cms-plugin'), 'src/index.ts'), path.join(dir, 'sdk.mjs'), { platform: 'node' }),
    bundle(path.join(root, 'src/core/security/plugin-signing.ts'), path.join(dir, 'signing.mjs'), { platform: 'node' }),
  ]);
  const { CmsClient, CmsApiError } = await import(pathToFileURL(sdkFile).href);
  const { signRequest } = await import(pathToFileURL(signingFile).href);

  const secrets = { editor: randomBytes(32).toString('hex'), target: randomBytes(32).toString('hex'), jwt: randomBytes(32).toString('hex') };
  const registration = randomUUID(), page = randomUUID();

  // The operator's own tool issues the job's grant.
  writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ tenant: HOST, plugin: 'interop-editor', registration, job: 'interop',
    expires: Math.floor(Date.now() / 1000) + 900, actions: ['page-update', 'page-publish'], types: [TYPE], records: [page] }));
  const issued = spawnSync(process.execPath, [path.join(root, 'tools/issue-plugin-service-grant.mjs'), path.join(dir, 'policy.json'), path.join(dir, 'grant')]);
  assert.equal(issued.status, 0, String(issued.stderr));
  const serviceToken = readFileSync(path.join(dir, 'grant/plugin.token'), 'utf8');

  const received = [];      // what the receiver behind the target stored
  const toTarget = [];      // raw host → target requests, for replaying
  let receiverUp = true;
  let runtime;
  const outbound = async (request) => {
    const url = new URL(request.url);
    if (url.origin === TARGET) {
      const copy = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: await request.clone().text() };
      if (request.method === 'POST') toTarget.push(copy);
      return (await runtime.getWorker('target')).fetch(copy.url, { method: copy.method, headers: copy.headers, ...(copy.body ? { body: copy.body } : {}) });
    }
    if (url.origin === EDITOR && url.pathname === '/__plugin/manifest') {
      return Response.json({ id: 'interop-editor', name: 'Interop editor', version: '1.0.0', protocolVersion: 1, trustLevel: 'server-only',
        requiresSecurity: ['acting-user-required', 'scoped-service-identity'], capabilities: ['publish:trigger'],
        contentTypes: { blueprint: { [TYPE]: ['title'] }, writeTypes: [TYPE] } });
    }
    if (url.origin === RECEIVER) {
      if (!receiverUp) return new Response('down', { status: 503 });
      received.push(await request.json());
      return new Response('ok');
    }
    return new Response('blocked', { status: 502 });
  };
  const start = () => { runtime = new Miniflare(convertV4MiniflareOptions({
    cf: false, port: 0, resourcePersistencePath: path.join(dir, 'state'), defaultPersistRoot: path.join(dir, 'state'),
    d1Persist: path.join(dir, 'state/d1'), r2Persist: path.join(dir, 'state/r2'), durableObjectsPersist: path.join(dir, 'state/do'),
    workers: [{
      name: 'host', compatibilityDate: '2026-07-14', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      modules: [{ type: 'ESModule', path: 'index.js', contents: readFileSync(host, 'utf8') }],
      durableObjects: { CMS_REPLAY: { className: 'CmsReplay', useSQLite: true } },
      d1Databases: { DB: 'interop-private', PUBLISHED_DB: 'interop-published' }, r2Buckets: { MEDIA_BUCKET: 'interop-media' },
      bindings: { JWT_SECRET: secrets.jwt, CANONICAL_ORIGIN: HOST, PUBLISH_TARGETS: 'd1', PLUGIN_ACTING_USER_STRICT: 'true',
        PLUGIN_SERVICE_GRANTS: readFileSync(path.join(dir, 'grant/host.json'), 'utf8') },
      outboundService: outbound,
    }, {
      name: 'target', compatibilityDate: '2026-07-14', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      modules: [{ type: 'ESModule', path: 'index.js', contents: readFileSync(target, 'utf8') }],
      durableObjects: { CMS_REPLAY: { className: 'CmsReplay', useSQLite: true }, PUBLISH_REVISIONS: { className: 'PublishRevisions', useSQLite: true } },
      bindings: { PLUGIN_SECRET: secrets.target, WEBHOOK_URLS: RECEIVER }, outboundService: outbound,
    }],
  })); };
  start();
  t.after(() => runtime.dispose());

  const db = () => runtime.getD1Database('DB', 'host');
  const published = async () => (await (await runtime.getD1Database('PUBLISHED_DB', 'host')).prepare('SELECT name FROM pages').all()).results;
  const sql = async (query, ...values) => (await db()).prepare(query).bind(...values).run();
  for (const [name, folder] of [['DB', 'migrations'], ['PUBLISHED_DB', 'migrations/published']]) {
    const database = await runtime.getD1Database(name, 'host');
    for (const { queries } of await readD1Migrations(path.join(root, folder))) {
      for (const query of queries) await database.prepare(query).run();
    }
  }
  await sql("INSERT INTO plugins (id, uuid, label, url, enabled, secret) VALUES (1, ?, 'Editor', ?, 1, ?), (2, ?, 'Webhook', ?, 1, ?)",
    registration, EDITOR, secrets.editor, randomUUID(), TARGET, secrets.target);
  await sql("INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id, approved_by) VALUES (1, 'interop-editor', 'interop'), (2, 'publish-webhook', 'interop')");
  await sql("INSERT INTO plugin_capability_approvals (plugin_id, capability, approved_by) VALUES ('interop-editor', 'publish:trigger', 'interop'), ('publish-webhook', ?, 'interop')", `publish:receive:${TYPE}`);
  await sql("INSERT INTO pages (uuid, name, slug, page_type, lect) VALUES (?, 'Draft', 'interop-draft', ?, '{}')", page, TYPE);

  const toHost = [];
  const fetcher = async (input, init) => {
    const request = new Request(input, init);
    const copy = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() };
    toHost.push(copy);
    return send('host', copy);
  };
  const send = async (worker, { url, method, headers, body }) =>
    (await runtime.getWorker(worker)).fetch(url, { method, headers, redirect: 'manual', ...(body ? { body } : {}) });
  const client = (options = {}) => new CmsClient({ cmsUrl: HOST, pluginId: 'interop-editor', pluginSecret: secrets.editor, fetcher, ...options });
  const job = client({ serviceToken, requiresSecurity: ['acting-user-required', 'tenant-isolation'] });
  const approve = () => sql("INSERT INTO plugin_page_type_approvals (plugin_id, page_type, access, approved_by) VALUES ('interop-editor', ?, 'write', 'interop')", TYPE);
  const revoke = () => sql("DELETE FROM plugin_page_type_approvals WHERE plugin_id = 'interop-editor'");
  const refused = (status) => (error) => error instanceof CmsApiError && error.status === status;

  await t.test('discover the controls, then edit one approved type until it is revoked, twice', async () => {
    const { security } = await client().getProtocol();
    for (const control of ['tenant-isolation', 'acting-user-required', 'scoped-service-identity', 'operation-receipts']) assert.ok(security.capabilities.includes(control), control);
    for (const name of ['First edit', 'Second edit']) {
      await assert.rejects(job.update(page, { name: 'Refused' }), refused(403));
      await approve();
      assert.equal((await job.update(page, { name })).name, name);
      await assert.rejects(client().update(page, { name: 'No proof' }), refused(401));
      await revoke();
    }
    await approve();
    assert.equal((await (await db()).prepare('SELECT name FROM pages').first()).name, 'Second edit');
  });

  await t.test('publish and withdraw at a target, and refuse every older delivery', async () => {
    assert.deepEqual((await job.publishPages([page])).errors, []);
    assert.deepEqual(received.map(({ event, data }) => [event, data.page.name]), [['page.published', 'Second edit']]);
    assert.deepEqual(await published(), [{ name: 'Second edit' }]);

    const operation = randomUUID();
    const first = await job.unpublishPages([page], operation);
    assert.equal(first.withdrawal, 'complete');
    assert.deepEqual([received.at(-1).event, received.at(-1).data.uuid], ['page.removed', page]);
    assert.deepEqual(await published(), []);
    assert.deepEqual(await job.unpublishPages([page], operation), first);
    assert.equal(received.length, 2);
  });

  const older = () => toTarget.find(({ url }) => url.endsWith('/publish/page'));
  /** The older publication, signed afresh: only its revision is out of date. */
  const resigned = async () => {
    const { url, method, headers, body } = older();
    const request = await signRequest(new Request(url, { method, headers, body }), secrets.target, 'host-to-plugin');
    return { url, method, headers: Object.fromEntries(request.headers), body };
  };
  const stale = async () => {
    assert.equal((await send('target', older())).status, 403);
    const late = await send('target', await resigned());
    assert.equal(late.status, 409);
    assert.equal((await late.json()).error, 'stale_revision');
    // The last accepted edit: only its request id has been used before.
    const edit = toHost.findLast(({ method, body }) => method === 'PUT' && body.includes('Second edit'));
    const replayed = await send('host', edit);
    assert.deepEqual([replayed.status, await replayed.json()], [403, { error: 'forbidden' }]);
    const { headers } = await signRequest(new Request(edit.url, edit), secrets.editor, 'plugin-to-host');
    assert.equal((await send('host', { ...edit, headers: Object.fromEntries(headers) })).status, 200);
    assert.equal(received.length, 2);
  };
  await t.test('refuse replayed and late requests on both sides', stale);
  await t.test('refuse them after both Workers restart', async () => {
    await runtime.dispose();
    start();
    await stale();
  });

  await t.test('deliver a removal once the target is back', async () => {
    assert.deepEqual((await job.publishPages([page])).errors, []);
    receiverUp = false;
    assert.equal((await job.unpublishPages([page], randomUUID())).withdrawal, 'pending');
    await runtime.dispose();
    start();
    await sql('UPDATE publish_withdrawals SET retry_at = 0');
    receiverUp = true;
    await (await runtime.getWorker('host')).scheduled({ cron: '* * * * *' });
    assert.deepEqual([received.at(-1).event, received.at(-1).data.uuid], ['page.removed', page]);
    assert.equal(await (await db()).prepare('SELECT 1 FROM publish_withdrawals').first(), null);
  });
});
