import { env, exports } from 'cloudflare:workers';
import { beforeEach, expect, it } from 'vitest';
import type { Env, Page } from '../src/types';
import { publishPagesToTargets, publishPageToTargets, publishTagToTargets, removeTagFromTargets, unpublishPageFromTargets } from '../src/features/publish';
import { retryWithdrawals } from '../src/features/publish/withdrawals';
import { r2Adapter } from '../src/features/publish/r2';
import { pluginAdapter } from '../src/features/publish/plugin-adapter';
import { MAX_RECONCILE_ATTEMPTS, reconcileOperation, reconcileOperations } from '../src/features/publish/operations';
import { operationRecord } from '../src/core/compliance/operations/external-operations';
import { signJWT, formAuth } from './auth-fixtures';

// W4b R5b/R5c: destination markers, lookups and reconciliation.
const worker = (exports as unknown as { default: Fetcher }).default;
const uuid = 'operations-story-5800';
const actor = { userId: '5801', roles: 'editor', sessionSid: null, via: null };
const testEnv = (targets = 'd1') => ({ ...env, PUBLISH_TARGETS: targets, PUBLISH_BUCKET: env.MEDIA_BUCKET }) as unknown as Env;
const operations = async (kind?: string) => (await env.DB.prepare(
  `SELECT id FROM external_operations ${kind ? 'WHERE kind = ?' : ''} ORDER BY rowid`,
).bind(...(kind ? [kind] : [])).all<{ id: string }>()).results.map(({ id }) => id);
const live = () => env.PUBLISHED_DB!.prepare('SELECT name, last_operation_id FROM pages WHERE uuid = ?').bind(uuid)
  .first<{ name: string; last_operation_id: string | null }>();
const uncertain = (id: string) => env.DB.prepare("UPDATE external_operations SET state = 'uncertain' WHERE id = ?").bind(id).run();

beforeEach(async () => {
  for (const table of ['publish_recipients', 'publish_store_leases', 'publish_withdrawals', 'external_operations', 'audit_events', 'page_tags', 'pages', 'tags', 'users', 'data_classes']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  for (const table of ['page_tags', 'pages', 'tags']) await env.PUBLISHED_DB!.prepare(`DELETE FROM ${table}`).run();
  await env.MEDIA_BUCKET!.delete([`pages/${uuid}.json`, 'index.json', `ops/pages/${uuid}.json`, 'ops/index.json']);
  await env.DB.prepare("INSERT INTO users (id, oauth_id, name, email, role) VALUES (5801, 'test:5801', 'Editor', 'editor@example.com', 'editor')").run();
  await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (5800, ?, 'First', 'first', 'story', '{}')").bind(uuid).run();
});

it('writes the operation id beside the published page and tag', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  const [publish] = await operations('publish.page');
  expect(await live()).toEqual({ name: 'First', last_operation_id: publish });

  await env.DB.prepare("INSERT INTO tags (id, name, slug, taxonomy_slug) VALUES (5850, 'Topic', 'topic', 'category')").run();
  await publishTagToTargets(testEnv(), 5850, actor);
  const [tags] = await operations('publish.tags');
  expect(await env.PUBLISHED_DB!.prepare("SELECT last_operation_id FROM tags WHERE slug = 'topic'").first()).toEqual({ last_operation_id: tags });
});

it('confirms an uncertain operation whose effect landed', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  const [id] = await operations();
  await uncertain(id);
  expect(await reconcileOperations(testEnv())).toEqual({ confirmed: 1 });
  expect(await operationRecord(env, id)).toMatchObject({ state: 'resolved', attempts: 1 });
  expect(await env.DB.prepare('SELECT resolution FROM external_operations WHERE id = ?').bind(id).first()).toEqual({ resolution: 'confirmed' });
});

it('re-applies the page under the same operation id when the effect is missing', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  const [id] = await operations();
  await uncertain(id);
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages WHERE uuid = ?').bind(uuid).run();

  expect(await reconcileOperation(testEnv(), (await operationRecord(env, id))!)).toBe('reapplied');
  expect(await live()).toEqual({ name: 'First', last_operation_id: id });
  expect(await operationRecord(env, id)).toMatchObject({ state: 'resolved', attempts: 2 });
  expect(await operations()).toEqual([id]);
  // The re-apply is audited like any publication: a second intent under the same delivery id.
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'publish.delivery-intent' AND json_extract(detail, '$.delivery_id') = ?")
    .bind(id).first()).toEqual({ n: 2 });
});

it('does not publish a draft that was saved since, and still re-applies the others', async () => {
  const other = 'operations-story-5810';
  await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (5810, ?, 'Other', 'other', 'story', '{}')").bind(other).run();
  const pages = (await env.DB.prepare('SELECT * FROM pages WHERE id IN (5800, 5810)').all<Page>()).results;
  await publishPagesToTargets(testEnv(), pages, actor);
  const [id] = await operations();
  await uncertain(id);
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages').run();
  // 5800 was saved a minute after the publication, 5810 was not.
  await env.DB.prepare("UPDATE external_operations SET created_at = datetime('now', '-1 minute') WHERE id = ?").bind(id).run();
  await env.DB.prepare('DELETE FROM pages WHERE id = 5810').run();
  await env.DB.prepare(`INSERT INTO pages (id, uuid, name, slug, page_type, lect, updated_at)
    VALUES (5810, ?, 'Other', 'other', 'story', '{}', datetime('now', '-2 minutes'))`).bind(other).run();

  expect(await reconcileOperation(testEnv(), (await operationRecord(env, id))!)).toBe('reapplied');
  expect(await live()).toBeNull();
  expect(await env.PUBLISHED_DB!.prepare('SELECT name FROM pages WHERE uuid = ?').bind(other).first()).toEqual({ name: 'Other' });
});

it('closes the operation when every missing page was saved since', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  const [id] = await operations();
  await uncertain(id);
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages').run();
  await env.DB.prepare("UPDATE external_operations SET created_at = datetime('now', '-1 minute') WHERE id = ?").bind(id).run();

  expect(await reconcileOperation(testEnv(), (await operationRecord(env, id))!)).toBe('superseded');
  expect(await live()).toBeNull();
  expect(await operationRecord(env, id)).toMatchObject({ state: 'resolved', attempts: 1 });
});

it('does not confirm a lost publish because an earlier one left the page live', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  await env.DB.prepare("UPDATE pages SET name = 'Second' WHERE id = 5800").run();
  await publishPageToTargets(testEnv(), 5800, actor);
  const [first, second] = await operations();
  // The second send was lost: the live row still holds the first operation's content.
  await env.PUBLISHED_DB!.prepare("UPDATE pages SET name = 'First', last_operation_id = ? WHERE uuid = ?").bind(first, uuid).run();
  await uncertain(second);

  expect(await reconcileOperation(testEnv(), (await operationRecord(env, second))!)).toBe('reapplied');
  expect(await live()).toEqual({ name: 'Second', last_operation_id: second });
});

it('leaves a target to the later operation that touched it', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  await unpublishPageFromTargets(testEnv(), uuid, false, actor);
  const [publish] = await operations('publish.page');
  await uncertain(publish);

  expect(await reconcileOperation(testEnv(), (await operationRecord(env, publish))!)).toBe('superseded');
  expect(await live()).toBeNull();
});

it('withholds a re-apply once the actor may no longer publish', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  const [id] = await operations();
  await uncertain(id);
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages WHERE uuid = ?').bind(uuid).run();
  await env.DB.prepare("UPDATE users SET role = 'viewer' WHERE id = 5801").run();

  expect(await reconcileOperation(testEnv(), (await operationRecord(env, id))!)).toBe('withheld');
  expect(await live()).toBeNull();
  expect((await operationRecord(env, id))?.state).toBe('withheld');
});

it('re-applies a missing withdrawal, and abandons a publication whose draft is gone', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  await unpublishPageFromTargets(testEnv(), uuid, false, actor);
  const [publish, unpublish] = await operations();
  await uncertain(unpublish);
  // The withdrawal was lost: the page is live again from an unrelated write.
  await env.PUBLISHED_DB!.prepare("INSERT INTO pages (id, uuid, name, slug) VALUES (5800, ?, 'Stale', 'first')").bind(uuid).run();
  expect(await reconcileOperation(testEnv(), (await operationRecord(env, unpublish))!)).toBe('reapplied');
  expect(await live()).toBeNull();

  await env.DB.prepare("UPDATE external_operations SET state = 'uncertain', resolution = NULL WHERE id = ?").bind(publish).run();
  await env.DB.prepare("UPDATE external_operations SET state = 'withheld' WHERE id = ?").bind(unpublish).run();
  await env.DB.prepare('DELETE FROM pages WHERE id = 5800').run();
  expect(await reconcileOperation(testEnv(), (await operationRecord(env, publish))!)).toBe('abandoned');
});

it('leaves operations it cannot look up, or has retried enough, to an operator', async () => {
  await publishPageToTargets(testEnv(), 5800, actor);
  const [id] = await operations();
  await env.DB.prepare("UPDATE external_operations SET state = 'uncertain', destination = 'plugin:archive' WHERE id = ?").bind(id).run();
  expect(await reconcileOperation(testEnv(), (await operationRecord(env, id))!)).toBe('unknown');

  await env.DB.prepare("UPDATE external_operations SET destination = 'd1', attempts = ? WHERE id = ?").bind(MAX_RECONCILE_ATTEMPTS, id).run();
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages WHERE uuid = ?').bind(uuid).run();
  expect(await reconcileOperation(testEnv(), (await operationRecord(env, id))!)).toBe('capped');
  expect((await operationRecord(env, id))?.state).toBe('uncertain');
});

it('counts an R2 page as published only when its object and index entry both exist', async () => {
  const adapter = r2Adapter(env.MEDIA_BUCKET!, 'ops/');
  const page = { id: 5800, uuid, name: 'First', slug: 'first', weight: 5, start: null, end: null, timezone: null, page_type: 'story', lect: '{}' } as unknown as Page;
  await adapter.publish({ page, tags: [], tagCatalogue: [], publishedAt: '2026-12-01T00:00:00Z' }, { operationId: 'op-r2' });
  expect(await adapter.operationMarkers!('page', [uuid, 'missing'])).toEqual(new Map([[uuid, 'op-r2']]));
  await env.MEDIA_BUCKET!.put('ops/index.json', JSON.stringify({ generated_at: '', pages: [] }));
  expect(await adapter.operationMarkers!('page', [uuid])).toEqual(new Map([[uuid, null]]));
  await adapter.unpublish(uuid);
  expect(await adapter.operationMarkers!('page', [uuid])).toEqual(new Map());
});

it('sends the operation id to plugin publish targets', async () => {
  const sent: Array<string | undefined> = [];
  const adapter = pluginAdapter({ id: 'archive', send: async (_path, _body, operationId) => { sent.push(operationId); return new Response('ok'); } });
  await adapter.unpublish(uuid, { operationId: 'op-plugin' });
  expect(sent).toEqual(['op-plugin']);
});

it('lets an administrator list and resolve uncertain operations, with the reason audited', async () => {
  await env.DB.prepare("INSERT INTO users (id, oauth_id, name, email, role) VALUES (5802, 'test:5802', 'Operator', 'operator@example.com', 'admin')").run();
  const token = await signJWT({ sub: '5802', name: 'Operator', email: 'operator@example.com', role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET);
  const call = async (path: string, method = 'GET', body?: unknown) => worker.fetch(new Request(`http://localhost/admin/settings/publication-operations${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
    headers: { ...await formAuth(`access_token=${token}`), 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
  }));
  await publishPageToTargets(testEnv(), 5800, actor);
  const [id] = await operations();
  await env.DB.prepare("UPDATE external_operations SET state = 'uncertain', destination = 'plugin:archive' WHERE id = ?").bind(id).run();

  const listed = await call('');
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({ operations: [{ id, kind: 'publish.page', destination: 'plugin:archive', targets: [uuid], capped: false }] });
  expect((await call(`/${id}/resolve`, 'POST', { reason: 'short' })).status).toBe(400);
  const resolved = await call(`/${id}/resolve`, 'POST', { reason: 'Plugin confirmed the page by its own log.' });
  expect(resolved.status).toBe(200);
  expect(await env.DB.prepare('SELECT state, resolution FROM external_operations WHERE id = ?').bind(id).first()).toEqual({ state: 'resolved', resolution: 'manual' });
  expect(await env.DB.prepare("SELECT json_extract(detail, '$.reason') AS reason FROM audit_events WHERE action = 'publish.operation-resolve'").first())
    .toEqual({ reason: 'Plugin confirmed the page by its own log.' });
  expect((await call(`/${id}/resolve`, 'POST', { reason: 'Plugin confirmed the page by its own log.' })).status).toBe(409);
});

it('lets an administrator close many uncertain operations at once, by filter or by id, under one audited reason', async () => {
  await env.DB.prepare("INSERT INTO users (id, oauth_id, name, email, role) VALUES (5803, 'test:5803', 'Operator', 'bulk@example.com', 'admin')").run();
  const token = await signJWT({ sub: '5803', name: 'Operator', email: 'bulk@example.com', role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET);
  const bulk = async (body: unknown) => worker.fetch(new Request('http://localhost/admin/settings/publication-operations/resolve-bulk', {
    method: 'POST', body: JSON.stringify(body), redirect: 'manual',
    headers: { ...await formAuth(`access_token=${token}`), 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
  }));
  const add = (id: string, kind: string, destination: string, state = 'uncertain', createdAt = '2026-12-01 10:00:00') => env.DB.prepare(
    `INSERT INTO external_operations (id, kind, destination, targets, actor, data_class, state, lease_until, created_at)
     VALUES (?, ?, ?, '["t"]', '{}', 'none', ?, 0, ?)`).bind(id, kind, destination, state, createdAt).run();
  await add('hook-a', 'plugin.hook', 'plugin:events');
  await add('hook-b', 'plugin.hook', 'plugin:events', 'uncertain', '2026-12-01 12:00:00');
  await add('hook-other', 'plugin.hook', 'plugin:contacts');
  await add('hook-done', 'plugin.hook', 'plugin:events', 'done');
  await add('pub-a', 'publish.page', 'plugin:events');
  const reason = 'Events plugin was down 10:00-12:30; its hooks are replayed by the plugin.';

  // Malformed selections and short reasons are refused before anything changes.
  for (const body of [
    { reason: 'short', filter: { destination: 'plugin:events' } },
    { reason },
    { reason, ids: ['hook-a'], filter: { destination: 'plugin:events' } },
    { reason, filter: {} },
    { reason, filter: { state: 'uncertain' } },
    { reason, filter: { createdBefore: 'not a date' } },
    { reason, ids: [] },
  ]) expect((await bulk(body)).status).toBe(400);

  // Filter: one destination, one kind, before a cut-off. Only uncertain rows match.
  const byFilter = await bulk({ reason, filter: { kind: 'plugin.hook', destination: 'plugin:events', createdBefore: '2026-12-01T11:00:00Z' } });
  expect(byFilter.status).toBe(200);
  expect(await byFilter.json()).toEqual({ resolved: 1, ids: ['hook-a'], more: false });

  // By id: an id that is not uncertain is simply not selected.
  const byIds = await bulk({ reason, ids: ['hook-b', 'pub-a', 'hook-done'] });
  expect(await byIds.json()).toEqual({ resolved: 2, ids: ['hook-b', 'pub-a'], more: false });
  expect((await env.DB.prepare("SELECT id, state, resolution FROM external_operations ORDER BY id").all()).results).toEqual([
    { id: 'hook-a', state: 'resolved', resolution: 'manual' },
    { id: 'hook-b', state: 'resolved', resolution: 'manual' },
    { id: 'hook-done', state: 'done', resolution: null },
    { id: 'hook-other', state: 'uncertain', resolution: null },
    { id: 'pub-a', state: 'resolved', resolution: 'manual' },
  ]);

  // One audit event per call, carrying the reason and every id it closed.
  const events = (await env.DB.prepare(`SELECT json_extract(detail, '$.reason') AS reason, json_extract(detail, '$.count') AS count,
    json_extract(detail, '$.ids') AS ids FROM audit_events WHERE action = 'publish.operation-resolve-bulk' ORDER BY seq`).all()).results;
  expect(events).toEqual([
    { reason, count: 1, ids: '["hook-a"]' },
    { reason, count: 2, ids: '["hook-b","pub-a"]' },
  ]);

  // Nothing left to close for that selection.
  expect((await bulk({ reason, filter: { destination: 'plugin:events' } })).status).toBe(404);
});

// Operations stored before tags were named by uuid hold the id of the draft.
it.each(['uuid', 'id'] as const)('reconciles tag operations that hold a %s', async (form) => {
  const tagUuid = 'f0000000-0000-4000-8000-000000005850';
  await env.DB.prepare("INSERT INTO tags (id, uuid, name, slug) VALUES (5850, ?, 'Topic', 'topic')").bind(tagUuid).run();
  const target = JSON.stringify([form === 'uuid' ? tagUuid : '5850']);
  const store = (id: string) => env.DB.prepare('UPDATE external_operations SET targets = ? WHERE id = ?').bind(target, id).run();
  const published = async () => (await env.PUBLISHED_DB!.prepare('SELECT uuid FROM tags').all<{ uuid: string }>()).results.map((row) => row.uuid);

  await publishTagToTargets(testEnv(), 5850, actor);
  const [publish] = await operations('publish.tags');
  expect((await operationRecord(env, publish))?.targets).toEqual([tagUuid]);
  await store(publish);
  await uncertain(publish);
  await env.PUBLISHED_DB!.prepare('DELETE FROM tags').run();
  expect(await reconcileOperation(testEnv(), (await operationRecord(env, publish))!)).toBe('reapplied');
  expect(await published()).toEqual([tagUuid]);

  await env.DB.prepare('DELETE FROM tags WHERE id = 5850').run();
  await removeTagFromTargets(testEnv(), 5850, actor, undefined, tagUuid);
  const [removal] = await operations('publish.remove-tag');
  expect((await operationRecord(env, removal))?.targets).toEqual([tagUuid]);
  await store(removal);
  await uncertain(removal);
  // The withdrawal was lost. Before the published database gave its own ids, this tag had the id of its draft.
  await env.PUBLISHED_DB!.prepare("INSERT INTO tags (id, uuid, name, slug) VALUES (5850, ?, 'Topic', 'topic')").bind(tagUuid).run();
  expect(await reconcileOperation(testEnv(), (await operationRecord(env, removal))!)).toBe('reapplied');
  expect(await published()).toEqual([]);
});

it.each(['d1', 'r2'])('resumes %s withdrawal after a busy store, and a newer publication supersedes a pending retry', async target => {
  const cfg = testEnv(target);
  const pending = () => env.DB.prepare('SELECT operation_id FROM publish_withdrawals WHERE target_id=?').bind(target).first();
  const busy = async () => {
    await env.DB.prepare("INSERT INTO publish_store_leases VALUES (?, 'busy', unixepoch()+900)").bind(target).run();
    const outcome = await unpublishPageFromTargets(cfg, uuid, false, actor);
    expect(outcome.failures).toEqual([target]);
    expect(await pending()).toBeTruthy();
    await env.DB.prepare("UPDATE publish_store_leases SET expires=0").run();
    await env.DB.prepare("UPDATE publish_withdrawals SET retry_at=0").run();
  };
  const markers = async () => target === 'd1' ? !!(await live()) :
    (await r2Adapter(env.MEDIA_BUCKET!).operationMarkers!('page', [uuid])).has(uuid);
  expect((await publishPageToTargets(cfg, 5800, actor))?.failures).toEqual([]);
  await busy();
  expect(await markers()).toBe(true);
  expect(await retryWithdrawals(cfg)).toBe(1);
  expect(await markers()).toBe(false);
  expect(await pending()).toBeNull();
  await busy();
  expect((await publishPageToTargets(cfg, 5800, actor))?.failures).toEqual([]);
  expect(await retryWithdrawals(cfg)).toBe(0);
  expect(await markers()).toBe(true);
  expect(await pending()).toBeNull();
});
