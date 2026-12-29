// The sweep that replaces the page ids in stored draft pointers by uuids once
// every plugin that uses the page type accepts them (docs/plugin-protocol.md, 9.12).
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runFeatureScheduledWork } from '../src/features/services';
import { approvePageTypeAccess } from '../src/features/plugins/page-types';
import { runPointerSweep } from '../src/features/plugins/pointer-sweep';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';

const testEnv = { ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined } as unknown as Env;
const uuid = (n: number) => `dddd0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DAY = 24 * 60 * 60 * 1000;
const OLD = '2026-01-01 00:00:00';

async function addPage(id: number, lect: object, type = 'guest') {
  const stored = JSON.stringify(lect);
  await env.DB.prepare(`INSERT INTO pages (id, uuid, name, slug, page_type, lect, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, uuid(id), `Page ${id}`, `page-${id}`, type, stored, OLD, OLD).run();
  await env.DB.prepare("INSERT INTO page_versions (id, page_id, lect, action, created_at, updated_at) VALUES (?, ?, ?, 'update', ?, ?)")
    .bind(id * 10, id, stored, OLD, OLD).run();
}
const stored = async (id: number) => (await env.DB.prepare('SELECT lect, updated_at FROM pages WHERE id = ?').bind(id).first<{ lect: string; updated_at: string }>())!;
const pointers = async (id: number) => JSON.parse((await stored(id)).lect)._pointers;
const events = async (action: string) => (await env.DB.prepare('SELECT detail FROM audit_events WHERE action = ?').bind(action).all<{ detail: string }>()).results;

interface TestPlugin { id: string; uuids?: boolean; online?: boolean; types: string[] }
async function addPlugin(plugin: TestPlugin) {
  const url = `https://${plugin.id}.invalid/plugin`;
  const { id } = (await env.DB.prepare("INSERT INTO plugins (label, url, enabled, secret) VALUES (?, ?, 1, 'secret') RETURNING id").bind(plugin.id, url).first<{ id: number }>())!;
  await env.DB.prepare('INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (?, ?)').bind(id, plugin.id).run();
  __injectPluginFetcher(url, { fetch: async () => plugin.online === false ? new Response('down', { status: 503 })
    : Response.json({ id: plugin.id, name: plugin.id, version: '1', trustLevel: 'trusted-ui', ...(plugin.uuids !== undefined && { uuids: plugin.uuids }) }) } as unknown as Fetcher);
  for (const type of plugin.types) await approvePageTypeAccess(env.DB, plugin.id, type, 'read', 'test');
  return id;
}
async function clean() {
  for (const table of ['plugin_page_type_approvals', 'plugin_identity_approvals', 'plugins', 'audit_events', 'page_versions', 'page_tags', 'pages', 'settings', 'data_classes', 'page_sensitivity_floors']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  clearManifestCache(); __clearInjectedFetchers();
}
beforeEach(clean);
afterEach(clean);

describe('converting a page', () => {
  // The time is put back by a second statement, so a new second in between can show.
  it('replaces ids in pointers at every depth, in the page and its newest version only', { retry: 2 }, async () => {
    await clean();
    await addPage(71, { _type: 'event' }, 'event');
    await addPage(72, {
      _type: 'guest', note: '71', _pointers: { event: '71', list: 71, gone: '999', host: uuid(71), none: '' },
      rows: [{ _weight: 0, _pointers: { event: '71' } }], _blocks: [{ _type: 'text', _weight: 0, _pointers: { event: '71' } }],
    });
    await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('page_type', 'guest', 'pii')").run();
    const history = JSON.stringify({ _pointers: { event: '71' } });
    await env.DB.prepare("INSERT INTO page_versions (id, page_id, lect, action, created_at) VALUES (999, 72, ?, 'create', '2025-01-01 00:00:00')").bind(history).run();

    expect(await runPointerSweep(testEnv)).toBe('draft pointers: 1 page(s) now hold uuids');
    const page = await stored(72);
    expect(page.lect).toBe(JSON.stringify({
      _type: 'guest', note: '71', _pointers: { event: uuid(71), list: uuid(71), gone: '999', host: uuid(71), none: '' },
      rows: [{ _weight: 0, _pointers: { event: uuid(71) } }], _blocks: [{ _type: 'text', _weight: 0, _pointers: { event: uuid(71) } }],
    }));
    expect(page.updated_at).toBe(OLD);
    const versions = await env.DB.prepare('SELECT lect, updated_at FROM page_versions WHERE page_id = 72 ORDER BY created_at DESC').all<{ lect: string; updated_at: string }>();
    expect(versions.results[0]).toEqual({ lect: page.lect, updated_at: OLD });
    expect(versions.results[1].lect).toBe(history);

    expect((await events('page.pointer-sweep')).map(({ detail }) => JSON.parse(detail))).toMatchObject([{ ids: [72], page_uuids: [uuid(72)] }]);
    // Only the page with an id was read.
    expect((await env.DB.prepare("SELECT target_id, target_count FROM audit_events WHERE action = 'page.pointer-sweep-read'").all()).results)
      .toEqual([{ target_id: '72', target_count: 1 }]);
  });

  it('leaves a newest version alone that differs from its page', async () => {
    await addPage(71, {}, 'event');
    await addPage(72, { _pointers: { event: '71' } });
    await env.DB.prepare(`UPDATE page_versions SET lect = '{"_pointers":{"event":"71"},"x":"y"}' WHERE id = 720`).run();
    await runPointerSweep(testEnv);
    expect(await pointers(72)).toEqual({ event: uuid(71) });
    expect((await env.DB.prepare('SELECT lect FROM page_versions WHERE id = 720').first<{ lect: string }>())!.lect).toContain('"71"');
  });
});

describe('which types are converted', () => {
  beforeEach(async () => {
    await addPage(71, {}, 'event');
    await addPage(72, { _pointers: { event: '71' } });
    await addPage(73, { _pointers: { event: '71' } }, 'story');
  });

  it.each<[string, Partial<TestPlugin>]>([
    ['does not accept uuids', {}], ['says so', { uuids: false }], ['does not answer', { uuids: true, online: false }],
  ])('leaves a type alone while a plugin that reads it %s', async (_name, plugin) => {
    await addPlugin({ id: 'ready', uuids: true, types: ['guest', 'story'] });
    await addPlugin({ id: 'late', types: ['guest'], ...plugin });
    await runPointerSweep(testEnv);
    expect(await pointers(72)).toEqual({ event: '71' });
    expect(await pointers(73)).toEqual({ event: uuid(71) });
    expect(await runPointerSweep(testEnv)).toBe('draft pointers: guest wait for uuids: true from late');
  });

  it('leaves a type alone for a disabled plugin', async () => {
    const id = await addPlugin({ id: 'off', uuids: true, types: ['guest'] });
    await env.DB.prepare('UPDATE plugins SET enabled = 0 WHERE id = ?').bind(id).run();
    clearManifestCache();
    await runPointerSweep(testEnv);
    expect(await pointers(72)).toEqual({ event: '71' });
  });

  it('leaves every type alone for a plugin that may use all of them', async () => {
    await addPlugin({ id: 'all', types: ['*'] });
    expect(await runPointerSweep(testEnv)).toBe('draft pointers: all page types wait for uuids: true from all');
    expect(await pointers(73)).toEqual({ event: '71' });
  });

  it('converts it a day later, once the plugin accepts uuids', async () => {
    const plugin: TestPlugin = { id: 'late', types: ['guest'] };
    await addPlugin(plugin);
    const start = Date.now();
    await runPointerSweep(testEnv, start);
    await runPointerSweep(testEnv, start);
    plugin.uuids = true;
    clearManifestCache();
    expect(await runPointerSweep(testEnv, start + DAY - 1)).toBeNull();
    expect(await pointers(72)).toEqual({ event: '71' });
    expect(await runPointerSweep(testEnv, start + DAY)).toBe('draft pointers: 1 page(s) now hold uuids');
    expect(await pointers(72)).toEqual({ event: uuid(71) });
  });
});

it('goes on where the last slice ended', async () => {
  await addPage(1, {}, 'event');
  for (let id = 100; id < 125; id++) await addPage(id, { _pointers: { event: '1' } });
  const lines: Array<string | null> = [];
  for (let tick = 0; tick < 5; tick++) lines.push(await runPointerSweep(testEnv));
  expect(lines).toEqual([10, 10, 5].map((count) => `draft pointers: ${count} page(s) now hold uuids`).concat([null, null] as never[]));
  expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE lect LIKE '%"event":"1"%'`).first())).toEqual({ n: 0 });
});

it('runs from the timer, and a failure is only logged', async () => {
  await addPage(71, {}, 'event');
  await addPage(72, { _pointers: { event: '71' } });
  expect(await runFeatureScheduledWork(testEnv)).toContain('draft pointers: 1 page(s) now hold uuids');

  await env.DB.prepare("UPDATE settings SET value = 'broken' WHERE key = 'pointer_sweep'").run();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await runFeatureScheduledWork(testEnv);
  expect(error).toHaveBeenCalledWith('pointer sweep failed', expect.anything());
  error.mockRestore();
});
