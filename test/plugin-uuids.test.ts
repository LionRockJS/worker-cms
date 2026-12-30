import { authorizedPluginFetch } from './authorized-plugin-fetch';
import { signJWT, formAuth } from './auth-fixtures';
import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearManifestCache, __injectPluginFetcher, __clearInjectedFetchers } from './plugin-fixtures';
import { clearConfigCache } from '../src/core/content-types/content-config';

// Plugin protocol 9.12: a page or tag may be named by uuid wherever an id is
// expected, and answers give the uuid next to the id.

const worker = (exports as unknown as { default: Fetcher }).default;
const PLUGIN_ID = 'events';
const SECRET = 'uuid-plugin-secret';
const UNKNOWN = '00000000-0000-4000-8000-000000000000';
// Starts with digits: parseInt() would read it as page 7.
const DIGITS = '7abcdefa-0000-4000-8000-000000000007';

const MANIFEST = {
  id: PLUGIN_ID, name: 'Events', version: '1.0.0', uuids: true,
  hooks: ['delete'], capabilities: ['publish:trigger'], editViews: ['event'],
  contentTypes: { blueprint: { event: ['@start', 'name'], guest: ['@status', '*mail_list', 'name'], mail_list: ['*event', 'name'] } },
  limits: [
    { key: 'per_list', label: 'Guests per list', page_type: 'guest', scope: 'per_pointer', pointer_key: 'mail_list', default: 3 },
    { key: 'per_event', label: 'Lists per event', page_type: 'mail_list', scope: 'per_parent', default: 2 },
  ],
};
let views: any[] = [];

type Ref = { id: number; uuid: string; page_id: number | null; parent_uuid: string | null };

function api(method: string, path: string, body?: unknown): Promise<Response> {
  return authorizedPluginFetch(worker, new Request(`http://localhost/__cms${path}`, {
    method, headers: { 'x-plugin-secret': SECRET, 'x-plugin-id': PLUGIN_ID, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}
const json = async (response: Promise<Response>): Promise<any> => (await response).json();

async function admin(path: string, init: RequestInit = {}): Promise<Response> {
  const cookie = 'access_token=' + await signJWT({ sub: '19000', name: 'Admin', email: 'admin@example.invalid',
    role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET);
  return authorizedPluginFetch(worker, new Request(`https://cms.example.com/admin${path}`, {
    redirect: 'manual', ...init, headers: { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin', ...init.headers },
  }));
}

async function create(page_type: string, input: Record<string, unknown> = {}): Promise<Ref> {
  const response = await api('POST', '/pages', { page_type, name: page_type, ...input });
  const body = await response.json() as any;
  expect(body).toHaveProperty('page');
  return body.page;
}
const guest = (list: string | number, status = 'new') => create('guest', { lect: { status, _pointers: { mail_list: String(list) } } });
const uuids = (body: any) => body.pages.map((page: Ref) => page.uuid).sort();

beforeEach(async () => {
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
  views = [];
  for (const table of ['plugins', 'plugin_page_type_approvals', 'page_tags', 'page_versions', 'pages', 'trash_pages', 'tags', 'taxonomies', 'record_holds', 'page_sensitivity_floors']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.PUBLISHED_DB.prepare('DELETE FROM pages').run();
  await env.DB.prepare("DELETE FROM settings WHERE key LIKE 'plugin.limits.%'").run();
  await env.DB.prepare("INSERT INTO taxonomies (name, slug) VALUES ('Topic', 'topic')").run();
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  await env.DB.prepare(`INSERT INTO plugins (label, url, enabled, secret, config) VALUES ('Events', ?, 1, ?, '{"cmsTrustedUi":true}')`).bind(url, SECRET).run();
  __injectPluginFetcher(url, { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname;
    if (path === '/__plugin/manifest') return Response.json(MANIFEST);
    if (path === '/__plugin/edit') { views.push(JSON.parse(String(init?.body))); return new Response('nf', { status: 404 }); }
    return new Response('ok');
  } } as unknown as Fetcher);
});

it('lists the module', async () => {
  expect((await json(api('GET', '/protocol'))).modules).toContain('uuids');
});

describe('reading', () => {
  it('reads one page by uuid, by id and by an id as text', async () => {
    const event = await create('event');
    const list = await create('mail_list', { page_id: event.uuid });
    expect(list).toMatchObject({ page_id: event.id, parent_uuid: event.uuid });
    for (const ref of [list.uuid, list.id]) {
      expect((await json(api('GET', `/pages/${ref}`))).page).toMatchObject({ id: list.id, uuid: list.uuid, parent_uuid: event.uuid, tags: [], tag_uuids: [] });
    }
    expect((await api('GET', `/pages/${UNKNOWN}`)).status).toBe(404);
    expect((await api('GET', '/pages/nope')).status).toBe(400);
  });

  it('lists by parent, ids and pointers in both forms', async () => {
    const event = await create('event');
    const list = await create('mail_list', { page_id: event.id });
    const other = await create('mail_list');
    const byId = await guest(list.id), byUuid = await guest(list.uuid);
    await guest(other.uuid);

    expect(uuids(await json(api('GET', `/pages?page_type=mail_list&page_id=${event.uuid}`)))).toEqual([list.uuid]);
    expect((await json(api('GET', `/pages?page_type=mail_list&page_id=${UNKNOWN}`))).pages).toEqual([]);
    expect(uuids(await json(api('GET', `/pages?page_type=mail_list&ids=${list.uuid},${other.id},${UNKNOWN}`)))).toEqual([list.uuid, other.uuid].sort());
    const both = [byId.uuid, byUuid.uuid].sort();
    for (const value of [list.id, list.uuid]) {
      const body = await json(api('GET', `/pages?page_type=guest&pointer_key=mail_list&pointer_value=${value}`));
      expect(uuids(body)).toEqual(both);
      expect(body.total).toBe(2);
    }
    const many = [list.uuid, ...Array.from({ length: 499 }, (_, index) => 9_000_000 + index)].join(',');
    expect(uuids(await json(api('GET', `/pages?page_type=guest&pointer_key=mail_list&pointer_values=${many}`)))).toEqual(both);
    expect((await json(api('GET', `/pages?page_type=mail_list&page_id=${event.id}&fields=uuid,parent_uuid`))).pages).toEqual([{ uuid: list.uuid, parent_uuid: event.uuid }]);
    const batch = await json(api('POST', '/pages/list-batch', { queries: [{ key: 'lists', page_type: 'mail_list', limit: 10, sort: 'name', order: 'asc', ids: [list.uuid, other.id] }] }));
    expect(uuids(batch.pages_by_type.lists)).toEqual([list.uuid, other.uuid].sort());
  });

  it('gives and takes the uuids of tags', async () => {
    const [news] = (await json(api('POST', '/tags/ensure', { tags: [{ taxonomy: 'topic', name: 'News' }] }))).tags;
    expect(news.uuid).toMatch(/^[0-9a-f-]{36}$/);
    await env.DB.prepare("INSERT INTO tags (name, slug, taxonomy_slug, parent_tag) VALUES ('Local', 'local', 'topic', ?)").bind(news.id).run();
    const meta = (await json(api('GET', '/content-meta?tags=topic'))).tags;
    const local = meta.find((tag: any) => tag.name === 'Local');
    expect(meta.find((tag: any) => tag.name === 'News').uuid).toBe(news.uuid);

    const event = await create('event', { tags: [news.uuid, local.id] });
    const read = (await json(api('GET', `/pages/${event.uuid}`))).page;
    expect(read.tags.map((id: number) => id === news.id ? news.uuid : local.uuid)).toEqual(read.tag_uuids);
    expect(read.tags).toHaveLength(2);
    const plain = await create('event');
    for (const tags of [[news.uuid], [news.id], `${news.uuid}`]) {
      const found = await json(api('POST', '/pages/search', { page_type: 'event', criteria: [{ tags }], include_tags: true }));
      expect(uuids(found)).toEqual([event.uuid]);
      expect(found.pages[0].tags.map((tag: any) => tag.uuid).sort()).toEqual([news.uuid, local.uuid].sort());
    }
    expect((await json(api('POST', '/pages/search', { page_type: 'event', criteria: [{ tags: [UNKNOWN] }] }))).pages).toEqual([]);
    const grouped = await json(api('POST', '/pages/list-batch', { queries: [{ key: 'events', page_type: 'event', limit: 10, sort: 'name', order: 'asc', group_by: { tag_taxonomy: 'topic' } }] }));
    expect(grouped.pages_by_type.events.groups.map((group: any) => [group.tag.uuid, group.tag.parent_uuid]).sort())
      .toEqual([[news.uuid, null], [local.uuid, news.uuid]].sort());

    expect((await json(api('PATCH', `/pages/${plain.uuid}`, { tags: [local.uuid] }))).page.uuid).toBe(plain.uuid);
    expect((await json(api('GET', `/pages/${plain.id}`))).page.tag_uuids).toEqual([local.uuid]);
  });
});

describe('creating', () => {
  it('takes a chosen uuid and links pages of one batch by it', async () => {
    const [event, list, guestUuid] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const body = await json(api('POST', '/pages/batch', { pages: [
      { page_type: 'guest', uuid: guestUuid, page_id: list, lect: { _pointers: { mail_list: list } } },
      { page_type: 'mail_list', uuid: list, page_id: event },
      { page_type: 'event', uuid: event, id: 7_700_001 },
      { page_type: 'guest', page_id: UNKNOWN },
    ] }));
    expect(body.errors).toEqual([{ index: 3, error: 'parent_not_found' }]);
    expect(body.created.map((page: Ref) => [page.uuid, page.parent_uuid])).toEqual([[guestUuid, list], [list, event], [event, null]]);
    expect(body.created[1].page_id).toBe(7_700_001);
  });

  it('refuses a uuid that is malformed or taken', async () => {
    const event = await create('event');
    for (const uuid of ['nope', event.uuid.toUpperCase().replace(/^./, 'A'), 12]) {
      const response = await api('POST', '/pages', { page_type: 'event', uuid });
      expect([response.status, await response.json()]).toMatchObject([400, { error: 'invalid_uuid' }]);
    }
    const taken = async (uuid: string) => {
      const response = await api('POST', '/pages', { page_type: 'event', uuid });
      return [response.status, (await response.json() as any).error];
    };
    expect(await taken(event.uuid)).toEqual([409, 'uuid_conflict']);
    expect(await json(api('DELETE', `/pages/${event.uuid}`))).toEqual({ withdrawal: 'complete', ok: true, id: event.id, uuid: event.uuid });
    expect(await env.DB.prepare('SELECT 1 AS found FROM trash_pages WHERE uuid = ?').bind(event.uuid).first()).toEqual({ found: 1 });
    expect(await taken(event.uuid)).toEqual([409, 'uuid_conflict']);
    const twice = crypto.randomUUID();
    expect((await json(api('POST', '/pages/batch', { pages: [{ page_type: 'event', uuid: twice }, { page_type: 'event', uuid: twice }] }))).errors)
      .toEqual([{ index: 1, error: 'uuid_conflict' }]);
  });
});

describe('changing', () => {
  it('updates and moves pages by uuid', async () => {
    const event = await create('event'), list = await create('mail_list');
    expect((await json(api('PUT', `/pages/${list.uuid}`, { page_id: event.uuid }))).page).toMatchObject({ page_id: event.id, parent_uuid: event.uuid });
    expect((await json(api('PUT', `/pages/${list.uuid}`, { page_id: null }))).page).toMatchObject({ page_id: null, parent_uuid: null });
    const batch = await json(api('PATCH', '/pages/batch', { pages: [
      { id: list.uuid, lect: { name: { en: 'Renamed' } } }, { id: list.id, lect: {} }, { id: UNKNOWN, lect: {} },
    ] }));
    expect(batch.updated.map((page: Ref) => page.uuid)).toEqual([list.uuid]);
    expect(batch.errors).toEqual([{ index: 1, error: 'duplicate_id' }, { index: 2, error: 'not_found' }]);
  });

  it('copies and deletes a linked list whose pointers hold either form', async () => {
    await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('plugin.limits.events', '{"per_list":null}')`).run();
    const event = await create('event'), list = await create('mail_list', { page_id: event.uuid }), target = await create('mail_list');
    await guest(list.id); await guest(list.uuid);
    for (const source_pointer_value of [String(list.id), list.uuid]) {
      expect(await json(api('POST', '/pages/duplicate', { source_page_type: 'guest', source_pointer_key: 'mail_list', source_pointer_value, target_page_id: target.uuid, lect: { _pointers: { mail_list: target.uuid } } })))
        .toMatchObject({ count: 2, done: true });
    }
    expect((await json(api('GET', `/pages?page_type=guest&page_id=${target.id}`))).total).toBe(4);
    expect(await json(api('DELETE', '/pages/children', { page_type: 'guest', pointer_key: 'mail_list', pointer_value: String(list.id) }))).toEqual({ withdrawal: 'complete', trashed: 2, done: true });
    expect(await json(api('DELETE', '/pages/children', { page_type: 'mail_list', parent_page_id: event.uuid }))).toEqual({ withdrawal: 'complete', trashed: 1, done: true });
    expect(await json(api('DELETE', '/pages/batch', { ids: [target.uuid, event.id] }))).toEqual({ withdrawal: 'complete', ok: true, trashed: 2 });
    expect((await api('DELETE', '/pages/batch', { ids: ['nope'] })).status).toBe(400);
  });

  it('publishes by uuid', async () => {
    const event = await create('event');
    expect(await json(api('POST', '/pages/publish', { ids: [event.uuid, UNKNOWN, event.id] }))).toEqual({
      published: [event.id], published_uuids: [event.uuid], count: 1,
      errors: [{ index: 1, uuid: UNKNOWN, error: 'not_found' }, { index: 2, id: event.id, error: 'duplicate_id' }],
    });
  });

  it('holds and audits by uuid', async () => {
    const event = await create('event');
    const hold = { keep_until: '2040-01-01', reason: 'Tax' };
    expect((await json(api('POST', '/holds', { holds: [{ page_id: event.uuid, ...hold }, { page_id: UNKNOWN, ...hold }] }))).holds).toEqual([
      { page_id: event.id, page_uuid: event.uuid, status: 'placed', keep_until: '2040-01-01' }, { page_uuid: UNKNOWN, status: 'not_found' },
    ]);
    expect((await api('POST', '/holds', { holds: [{ page_id: event.uuid, ...hold }, { page_id: event.id, ...hold }] })).status).toBe(400);
    expect(await json(api('POST', '/audit/events', { events: [{ action: 'viewed', page_id: event.uuid }, { action: 'viewed', page_id: UNKNOWN }] })))
      .toEqual({ recorded: 1, errors: [{ index: 1, error: 'not_found' }] });
    for (const ref of [event.uuid, event.id]) {
      expect((await json(api('GET', `/audit/events?page_id=${ref}`))).events.map((entry: any) => entry.action)).toEqual(['viewed']);
    }
  });
});

describe('limits', () => {
  it('counts pointers in both forms against one limit', async () => {
    const list = await create('mail_list');
    await guest(list.id); await guest(list.uuid);
    for (const ref of [list.id, list.uuid]) {
      const { limits } = await json(api('GET', `/limits?pointer_value=${ref}`));
      expect(limits.find((limit: any) => limit.key === 'per_list').usage).toBe(2);
    }
    // One entry in each form: neither group alone would pass the limit of 3.
    const mixed = [list.id, list.uuid].map((ref) => ({ page_type: 'guest', lect: { _pointers: { mail_list: String(ref) } } }));
    const refused = await api('POST', '/pages/batch', { pages: mixed });
    expect([refused.status, await refused.json()]).toMatchObject([409, { error: 'limit_exceeded', violation: { current: 2, attempted: 2, limit: 3 } }]);
    await guest(list.uuid);
    expect((await api('POST', '/pages', { page_type: 'guest', lect: { _pointers: { mail_list: String(list.id) } } })).status).toBe(409);
    const form = new URLSearchParams({ page_type: 'guest', name: 'Fourth', slug: 'fourth', weight: '5', '*mail_list': list.uuid });
    expect((await admin('/pages', { method: 'POST', body: form })).status).not.toBe(302);
  });

  it('counts a list that is created in the same batch', async () => {
    const [id, uuid] = [7_700_010, crypto.randomUUID()];
    const guests = [id, uuid, id, uuid].map((ref) => ({ page_type: 'guest', lect: { _pointers: { mail_list: String(ref) } } }));
    expect((await api('POST', '/pages/batch', { pages: [{ page_type: 'mail_list', id, uuid }, ...guests] })).status).toBe(409);
  });

  it('counts children of a parent named by uuid', async () => {
    const event = await create('event');
    await create('mail_list', { page_id: event.uuid }); await create('mail_list', { page_id: event.id });
    expect((await json(api('GET', `/limits?page_id=${event.uuid}`))).limits.find((limit: any) => limit.key === 'per_event').usage).toBe(2);
    expect((await api('POST', '/pages', { page_type: 'mail_list', page_id: event.uuid })).status).toBe(409);
  });
});

describe('host pages', () => {
  it('opens and acts on pages by uuid, and never reads a uuid as a number', async () => {
    await create('event', { id: 7 });
    const event = await create('event', { uuid: DIGITS });
    expect((await admin(`/pages/${event.uuid}/edit`)).status).toBe(200);
    expect(views.at(-1).page).toMatchObject({ id: event.id, uuid: event.uuid });
    expect((await admin(`/pages/${UNKNOWN}/edit`)).status).toBe(404);
    expect((await admin(`/pages/${event.uuid}/publish`, { method: 'POST' })).status).toBe(302);
    const live = async () => (await env.PUBLISHED_DB.prepare('SELECT uuid FROM pages').all()).results;
    expect(await live()).toEqual([{ uuid: DIGITS }]);
    expect((await admin(`/pages/${event.uuid}/unpublish`, { method: 'POST' })).status).toBe(302);
    expect(await live()).toEqual([]);
    const weights = await admin('/pages/batch-weight', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updates: [{ id: event.uuid, weight: 9 }, { id: 7, weight: 8 }] }) });
    expect(await weights.json()).toEqual({ success: true });
    expect((await env.DB.prepare('SELECT id, weight FROM pages ORDER BY weight').all()).results).toEqual([{ id: 7, weight: 8 }, { id: event.id, weight: 9 }]);
    expect((await admin(`/api/presence/${event.uuid}`)).status).toBe(200);
    expect((await admin(`/api/presence/${UNKNOWN}`)).status).toBe(404);
    expect((await admin(`/pages/${event.uuid}/delete`, { method: 'POST' })).status).toBe(302);
    expect((await env.DB.prepare('SELECT id FROM pages').all()).results).toEqual([{ id: 7 }]);
  });

  it('shows and saves a pointer, parent and tag named by uuid', async () => {
    const [tag] = (await json(api('POST', '/tags/ensure', { tags: [{ taxonomy: 'topic', name: 'News' }] }))).tags;
    const event = await create('event', { uuid: DIGITS, name: 'Launch' });
    const list = await create('mail_list', { lect: { _pointers: { event: event.uuid } } });
    expect(await (await admin(`/pages/${list.uuid}/edit`)).text()).toContain(event.uuid);
    expect(await (await admin(`/api/pages/event?id=${event.uuid}`)).json()).toMatchObject([{ id: event.id, name: 'Launch' }]);
    expect(await (await admin(`/api/pages/event?id=${UNKNOWN}`)).json()).toEqual([]);
    const form = new URLSearchParams({ name: 'List', slug: 'list', page_type: 'mail_list', weight: '5', page_id: event.uuid, tag_ids: tag.uuid, '*event': event.uuid });
    expect((await admin(`/pages/${list.uuid}`, { method: 'POST', body: form })).status).toBe(302);
    const saved = (await json(api('GET', `/pages/${list.uuid}`))).page;
    expect(saved).toMatchObject({ page_id: event.id, parent_uuid: event.uuid, tag_uuids: [tag.uuid], lect: { _pointers: { event: event.uuid } } });
    const found = await (await admin(`/advanced-search/mail_list?tags1=${tag.uuid}`)).text();
    expect(found).toContain(`/admin/pages/${list.id}/`);
  });
});
