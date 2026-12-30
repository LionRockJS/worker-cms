import { authorizedPluginFetch } from './authorized-plugin-fetch';
import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { publishPagesToTargets, publishPageToTargets, publishTagsToTargets, removeTagFromTargets, unpublishPageFromTargets } from '../src/features/publish';
import { __injectPluginFetcher, __clearInjectedFetchers, clearManifestCache } from '../src/features/plugins/registry';
import { approvePageTypeAccess } from '../src/features/plugins/page-types';
import { signJWT, formAuth } from './auth-fixtures';
import type { Env, Page } from '../src/types';

// A plugin becomes a publish target by saying so in its own manifest. That must
// not be enough to be sent content, or to make a draft public.

const worker = (exports as unknown as { default: Fetcher }).default;
const PLUGIN = 'mirror';
const SECRET = 'mirror-secret';
const URL_ = 'https://mirror.local';
const LECT = { body: 'Hello', email: 'jane.example@example.com', people: [{ work_phone: '29998888', title: 'Director' }] };
let sent: Array<{ path: string; body: any }>;
let rowId: number;
let manifest: Record<string, unknown>;

const targetEnv = (extra: Record<string, unknown> = {}) => ({ ...env, ...extra } as unknown as Env);
const paths = () => sent.map((call) => call.path.replace('/__plugin/publish/', ''));

async function admin(path: string, form?: Record<string, string>): Promise<Response> {
  const cookie = `access_token=${await signJWT({ sub: '7301', name: 'Admin', email: 'admin@example.invalid', role: 'admin',
    type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
  return authorizedPluginFetch(worker, new Request(`http://localhost/admin/plugins-manage/${rowId}/${path}`, {
    method: form ? 'POST' : 'GET', redirect: 'manual',
    headers: { ...await formAuth(cookie), 'Sec-Fetch-Site': 'same-origin', ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  }));
}
const approve = async (capability: string) => expect((await admin('capabilities/approve', { capability })).status, capability).toBe(302);
const trigger = () => authorizedPluginFetch(worker, new Request('http://localhost/__cms/pages/publish', {
  method: 'POST', headers: { 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET, 'content-type': 'application/json' }, body: JSON.stringify({ ids: [7311] }),
}));

beforeEach(async () => {
  clearManifestCache(); __clearInjectedFetchers(); sent = [];
  await env.DB.batch(['plugins', 'page_tags', 'tags', 'pages', 'data_classes'].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  await env.PUBLISHED_DB.batch(['pages', 'tags'].map((table) => env.PUBLISHED_DB.prepare(`DELETE FROM ${table}`)));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tags (id, name, slug, lect) VALUES (7320, 'News', 'news', ?)").bind(JSON.stringify({ contact_email: 'desk@example.com' })),
    ...[[7311, 'story'], [7312, 'person']].map(([id, type]) => env.DB.prepare(
      'INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(id, `page-${id}`, `Page ${id}`, `page-${id}`, type, JSON.stringify(LECT))),
    env.DB.prepare('INSERT INTO page_tags (page_id, tag_id, weight) VALUES (7311, 7320, 1)'),
  ]);
  manifest = { id: PLUGIN, name: 'Mirror', version: '1', trustLevel: 'server-only', publishTarget: true, pageRevisions: true, staleRevisionErrors: true,
    capabilities: ['publish:trigger'], contentTypes: { writeTypes: ['story'] } };
  rowId = (await env.DB.prepare("INSERT INTO plugins (label, url, enabled, secret) VALUES ('Mirror', ?, 1, ?) RETURNING id").bind(URL_, SECRET).first<{ id: number }>())!.id;
  await env.DB.prepare('INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (?, ?)').bind(rowId, PLUGIN).run();
  await approvePageTypeAccess(env.DB, PLUGIN, 'story', 'write', 'test');
  __injectPluginFetcher(URL_, { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname;
    if (path === '/__plugin/manifest') return Response.json(manifest);
    sent.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response('ok');
  } } as Fetcher);
});
afterEach(() => { clearManifestCache(); __clearInjectedFetchers(); });

it('sends nothing to a self-declared target until it is approved, but still sends removals', async () => {
  const outcome = await publishPageToTargets(targetEnv(), 7311);
  expect(outcome).toMatchObject({ targets: ['d1'], failures: [] });
  const pages = (await env.DB.prepare('SELECT * FROM pages').all<Page>()).results;
  expect((await publishPagesToTargets(targetEnv(), pages)).targets).toEqual(['d1']);
  expect((await publishTagsToTargets(targetEnv())).targets).toEqual(['d1']);
  expect(sent).toEqual([]);

  await unpublishPageFromTargets(targetEnv(), 'page-7311');
  await removeTagFromTargets(targetEnv(), 7320);
  expect(paths()).toEqual(['remove', 'remove-tag']);
});

it('sends only the approved page types, with contact details masked unless approved', async () => {
  await approve('publish:receive:story');
  const pages = (await env.DB.prepare('SELECT * FROM pages ORDER BY id').all<Page>()).results;
  const outcome = await publishPagesToTargets(targetEnv(), pages);
  expect(outcome.targets).toEqual(['d1', `plugin:${PLUGIN}`]);
  expect(outcome.published).toHaveLength(2);
  expect(sent.map((call) => call.body.page.page_type)).toEqual(['story']);
  expect(JSON.parse(sent[0].body.page.lect)).toEqual({ body: 'Hello', email: '***', people: [{ work_phone: '***', title: 'Director' }] });
  expect(JSON.stringify(sent)).not.toMatch(/example\.com|29998888/);
  // Other destinations keep the full content.
  expect((await env.PUBLISHED_DB.prepare("SELECT lect FROM pages WHERE uuid = 'page-7311'").first<{ lect: string }>())?.lect).toContain(LECT.email);

  sent = [];
  await publishTagsToTargets(targetEnv());
  expect(paths()).toEqual(['tags']);
  expect(JSON.stringify(sent)).not.toContain('desk@');

  sent = [];
  await approve('publish:contacts');
  await publishPageToTargets(targetEnv(), 7311);
  expect(sent[0].body.page.lect).toContain(LECT.email);

  sent = [];
  expect((await admin('capabilities/revoke', { capability: 'publish:receive:story' })).status).toBe(302);
  await publishPageToTargets(targetEnv(), 7311);
  expect(sent).toEqual([]);
});

it('does not report a page as published when no approved target takes its type', async () => {
  await approve('publish:receive:story');
  const pages = (await env.DB.prepare('SELECT * FROM pages ORDER BY id').all<Page>()).results;
  const outcome = await publishPagesToTargets(targetEnv({ PUBLISH_TARGETS: 'none' }), pages);
  expect(outcome.published.map((page) => page.id)).toEqual([7311]);
  expect((await publishPageToTargets(targetEnv({ PUBLISH_TARGETS: 'none' }), 7312))?.targets).toEqual([]);
});

it('lets a plugin publish drafts only after approval, and only while it asks to', async () => {
  const refused = await trigger();
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ error: 'forbidden_capability', capability: 'publish:trigger' });
  expect(await env.PUBLISHED_DB.prepare('SELECT uuid FROM pages').first()).toBeNull();

  await approve('publish:trigger');
  expect(await (await trigger()).json()).toMatchObject({ published: [7311] });

  manifest = { ...manifest, capabilities: [] };
  clearManifestCache();
  expect((await trigger()).status).toBe(403);
});

it('offers each grant on the page types screen, and refuses ones the plugin cannot hold', async () => {
  const screen = await (await admin('page-types')).text();
  for (const capability of ['publish:trigger', 'publish:contacts', 'publish:receive:*']) expect(screen).toContain(`"capability":"${capability}"`);
  for (const capability of ['publish:everything', 'publish:receive:', 'publish:receive:a b', 'taxonomy:create', '']) {
    expect((await admin('capabilities/approve', { capability })).status, capability).toBe(400);
  }
  await approve('publish:receive:*');
  const after = await (await admin('page-types')).text();
  expect(after).toContain('capabilities/revoke');
  expect(after).not.toContain('"capability":"publish:receive:default"');

  manifest = { ...manifest, publishTarget: false, capabilities: [] };
  clearManifestCache();
  expect((await admin('capabilities/approve', { capability: 'publish:contacts' })).status).toBe(400);
});
