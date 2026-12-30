import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { submissionTypes } from '../src/features/publish/submission-types';
import { formAuth, signJWT } from './auth-fixtures';
import { clearManifestCache, __injectPluginFetcher, __clearInjectedFetchers } from './plugin-fixtures';

const UUID = 'facade02-0000-4000-8000-00000000000';
const testEnv = env as unknown as Record<string, unknown>;
let savedSecret: unknown;

async function plugin(submissionTypes: unknown, blueprint: Record<string, string[]>) {
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  await env.DB.prepare('INSERT INTO plugins (label, url, enabled) VALUES (?, ?, 1)').bind('Forms', url).run();
  __injectPluginFetcher(url, {
    fetch: async () => Response.json({ id: 'forms', name: 'Forms', version: '1.0.0', contentTypes: { blueprint, submissionTypes } }),
  } as unknown as Fetcher);
}
const saved = async () => (await env.DB.prepare("SELECT value FROM settings WHERE key = 'submissions.types'").first<{ value: string }>())?.value;
const live = (id: number, suffix: number, type: string) => env.PUBLISHED_DB.prepare(
  "INSERT INTO pages (id, uuid, name, slug, weight, page_type, lect) VALUES (?, ?, 'P', ?, 5, ?, '{}')").bind(id, UUID + suffix, `types-${suffix}`, type).run();
const draft = (id: number, suffix: number, type: string) => env.DB.prepare(
  "INSERT INTO pages (id, uuid, name, slug, weight, page_type, lect) VALUES (?, ?, 'P', ?, 5, ?, '{}')").bind(id, UUID + suffix, `types-${suffix}`, type).run();

const worker = (exports as unknown as { default: Fetcher }).default;
let requestNo = 0;
async function admin(path: string, init: RequestInit = {}) {
  const token = await signJWT({ sub: '1', name: 'Admin', email: 'admin@example.com', role: 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET);
  return worker.fetch(new Request(`http://localhost/admin${path}`, { redirect: 'manual', ...init,
    headers: { ...await formAuth(`access_token=${token}`), 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.96.0.${++requestNo}`, ...init.headers as Record<string, string> } }));
}
async function change(operation: 'add' | 'remove', type: string) {
  const response = await admin(`/settings/submission-types/${operation}`, { method: 'POST', body: new URLSearchParams({ page_type: type }) });
  expect(response.status).toBe(303);
  return new URL(response.headers.get('Location')!, 'http://localhost').searchParams.get('submission-types');
}

async function cleanup() {
  __clearInjectedFetchers();
  clearManifestCache();
  await env.DB.prepare('DELETE FROM plugins').run();
  await env.DB.prepare("DELETE FROM settings WHERE key = 'submissions.types'").run();
  await env.DB.prepare("DELETE FROM pages WHERE uuid LIKE 'facade02-%'").run();
  await env.PUBLISHED_DB.prepare("DELETE FROM pages WHERE uuid LIKE 'facade02-%'").run();
}
beforeEach(async () => { savedSecret = testEnv.PLUGIN_SECRET; testEnv.PLUGIN_SECRET = 'test-plugin-secret-value'; await cleanup(); });
afterEach(async () => { testEnv.PLUGIN_SECRET = savedSecret; vi.restoreAllMocks(); await cleanup(); });

it('has no submission types until something names one', async () => {
  expect([...await submissionTypes(env)]).toEqual([]);
  expect(await saved()).toBeUndefined();
});

it('adds the types a plugin declares and owns, and keeps them when it is gone', async () => {
  await plugin(['form_answer', 'someone_elses'], { form_answer: ['name'] });
  expect([...await submissionTypes(env)]).toEqual(['form_answer']);
  expect(await saved()).toBe('["form_answer"]');
  expect(await env.DB.prepare("SELECT detail FROM audit_events WHERE action = 'submission.types-declared' ORDER BY seq DESC LIMIT 1").first())
    .toEqual({ detail: expect.stringContaining('"added":["form_answer"]') });

  __clearInjectedFetchers();
  clearManifestCache();
  await env.DB.prepare('DELETE FROM plugins').run();
  expect([...await submissionTypes(env)]).toEqual(['form_answer']);
});

it('refuses a type that has pages published by this CMS', async () => {
  await live(990001, 1, 'form_answer');
  await draft(990001, 1, 'form_answer');
  await plugin(['form_answer'], { form_answer: ['name'] });
  expect([...await submissionTypes(env)]).toEqual([]);
  expect(await (await admin('/settings/system')).text()).toContain('"refusedSubmissionTypes":["form_answer"]');
  expect(await change('add', 'form_answer')).toBe('published');
});

it('does not count rows that a site wrote as published pages', async () => {
  await live(-990001, 1, 'form_answer');
  await live(990002, 2, 'form_answer');
  await plugin(['form_answer'], { form_answer: ['name'] });
  expect([...await submissionTypes(env)]).toEqual(['form_answer']);
});

it('lets an administrator add and remove a type', async () => {
  await live(990002, 2, 'lost_answer');
  const before = await (await admin('/settings/system')).text();
  expect(before).toContain('"submissionTypes":[]');
  expect(before).toContain('"unknownPublishedTypes":["lost_answer"]');

  expect(await change('add', 'Not a type')).toBe('invalid');
  expect(await change('add', 'lost_answer')).toBe('saved');
  expect(await saved()).toBe('["lost_answer"]');
  const after = await (await admin('/settings/system?submission-types=saved')).text();
  expect(after).toContain('"submissionTypes":[{"type":"lost_answer","declared":false}]');
  expect(after).toContain('"unknownPublishedTypes":[]');
  expect(after).toContain('"submissionNoticeError":false');

  expect(await change('remove', 'lost_answer')).toBe('saved');
  expect(await saved()).toBe('[]');
});

it('does not remove a type that a plugin declares', async () => {
  await plugin(['form_answer'], { form_answer: ['name'] });
  expect([...await submissionTypes(env)]).toEqual(['form_answer']);
  expect(await change('remove', 'form_answer')).toBe('declared');
  expect(await saved()).toBe('["form_answer"]');
});

it('refuses a change without the form token', async () => {
  const response = await admin('/settings/submission-types/add', { method: 'POST', body: new URLSearchParams({ page_type: 'x' }), headers: { 'X-CMS-Form-Token': '' } });
  expect(response.status).toBe(403);
  expect(await saved()).toBeUndefined();
});

it('keeps the type of a page out of and inside the submission types', async () => {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('submissions.types', '[\"form_answer\"]')").run();
  await draft(990001, 1, 'article');
  await draft(990002, 2, 'form_answer');
  const save = (id: number, type: string) => admin(`/pages/${id}`, { method: 'POST', body: new URLSearchParams({ name: 'P', slug: `types-${id}`, page_type: type, weight: '5' }) });
  expect((await save(990001, 'form_answer')).status).toBe(409);
  expect((await save(990002, 'article')).status).toBe(409);
  expect((await save(990002, 'form_answer')).status).toBe(302);
});
