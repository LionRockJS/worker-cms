// The sweep that stores `link: { label }` of older pages as `link__label`,
// in the draft and its published copy together (core/pages/flat-key-sweep.ts).
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { runFlatKeySweep } from '../src/core/pages/flat-key-sweep';
import { annotateDraftPages } from '../src/features/publish/status';
import type { Env, Page } from '../src/types';

const base = { ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined } as unknown as Env;
const convert = { ...base, FLAT_KEY_SWEEP: 'true' } as Env;
const uuid = (n: number) => `ffff0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OLD = '2026-01-01 00:00:00';
const nested = JSON.stringify({
  _type: 'default', name: { mis: 'Page' }, link: { mis: '', label: { mis: 'More' }, url: { mis: '/more' } },
  _blocks: [{ _type: 'default', _name: '', _weight: 0, link: { label: { mis: 'Block' }, url: { mis: '/block' } } }], other: { url: '/kept' },
});
const flat = JSON.stringify({
  _type: 'default', name: { mis: 'Page' }, link: { mis: '' },
  _blocks: [{ _type: 'default', _name: '', _weight: 0, link__label: { mis: 'Block' }, link__url: { mis: '/block' } }], other: { url: '/kept' },
  link__label: { mis: 'More' }, link__url: { mis: '/more' },
});

async function addPage(id: number, lect: string, options: { live?: string; type?: string; version?: string } = {}) {
  const type = options.type ?? 'default';
  const insert = (db: Env['DB'], stored: string) => db.prepare(`INSERT INTO pages (id, uuid, name, slug, page_type, lect, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, uuid(id), `Page ${id}`, `page-${id}`, type, stored, OLD, OLD).run();
  await insert(env.DB, lect);
  await env.DB.prepare("INSERT INTO page_versions (id, page_id, lect, action, created_at, updated_at) VALUES (?, ?, ?, 'update', ?, ?)")
    .bind(id * 10, id, options.version ?? lect, OLD, OLD).run();
  if (options.live) await insert(env.PUBLISHED_DB!, options.live);
}
const read = async (db: Env['DB'], id: number) => (await db.prepare('SELECT lect, updated_at FROM pages WHERE id = ?').bind(id).first<{ lect: string; updated_at: string }>())!;
const audited = async (action: string) => (await env.DB.prepare('SELECT detail FROM audit_events WHERE action = ?').bind(action).all<{ detail: string }>()).results.map(({ detail }) => JSON.parse(detail));
async function run(target: Env): Promise<string[]> {
  const lines = [];
  for (let tick = 0; tick < 6; tick++) lines.push(await runFlatKeySweep(target));
  return lines.filter((line) => line !== null);
}
async function clean() {
  for (const table of ['audit_events', 'page_versions', 'pages', 'settings', 'data_classes', 'page_sensitivity_floors']) await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages').run();
  clearConfigCache();
}
beforeEach(clean);
afterEach(clean);

it('only counts until the deployment allows it', async () => {
  await addPage(1, nested, { live: nested });
  await addPage(2, flat, { live: nested });
  await addPage(3, flat, { live: flat });
  expect(await run(base)).toEqual(['flat keys: 1 page(s) and 2 published copies would change. Set FLAT_KEY_SWEEP = "true" to change them']);
  expect((await read(env.DB, 1)).lect).toBe(nested);
  expect((await read(env.PUBLISHED_DB!, 1)).lect).toBe(nested);
  expect(await audited('page.flat-key-sweep')).toEqual([]);
});

// The time is put back by a second statement, so a new second in between can show.
it('changes the draft, its newest version and its published copy together', { retry: 2 }, async () => {
  await clean();
  await addPage(1, nested, { live: nested });
  await env.DB.prepare("INSERT INTO page_versions (id, page_id, lect, action, created_at) VALUES (999, 1, ?, 'create', '2025-01-01 00:00:00')").bind(nested).run();
  await addPage(2, nested, { version: '{"other":1}' });
  await run(base);
  expect(await run(convert)).toEqual(['flat keys: changed 2 page(s) and 1 published copies', 'flat keys: done, changed 2 page(s) and 1 published copies']);

  for (const db of [env.DB, env.PUBLISHED_DB!]) expect(await read(db, 1)).toEqual({ lect: flat, updated_at: OLD });
  const versions = (await env.DB.prepare('SELECT id, lect, updated_at FROM page_versions ORDER BY id').all()).results;
  expect(versions[0]).toEqual({ id: 10, lect: flat, updated_at: OLD });
  expect(versions[1].lect).toBe('{"other":1}');
  expect(versions[2].lect).toBe(nested);
  const pages = (await env.DB.prepare('SELECT * FROM pages WHERE id = 1').all<Page>()).results;
  expect(await annotateDraftPages(convert, pages)).toMatchObject([{ isPublished: true, hasLiveLectDrift: false }]);
  expect(await audited('page.flat-key-sweep')).toMatchObject([{ ids: [1, 2], page_uuids: [uuid(1), uuid(2)] }]);
  // Done: nothing is read again.
  await env.DB.prepare('DELETE FROM audit_events').run();
  expect(await run(convert)).toEqual([]);
  expect(await audited('page.flat-key-sweep-read')).toEqual([]);
});

it('goes through more pages than one step takes', async () => {
  for (let id = 1; id <= 23; id++) await addPage(id, nested, { live: nested });
  expect((await run(convert)).at(-1)).toBe('flat keys: done, changed 23 page(s) and 23 published copies');
  const left = await env.PUBLISHED_DB!.prepare("SELECT COUNT(*) AS n FROM pages WHERE lect NOT LIKE '%link__label%' ESCAPE '|'").first<{ n: number }>();
  expect(left?.n).toBe(0);
  for (const id of [1, 10, 11, 23]) expect((await read(env.DB, id)).lect).toBe(flat);
});

it('leaves a page type alone that nothing declares, such as that of a plugin that is down, and looks again when it is back', async () => {
  await addPage(1, nested, { type: 'story' });
  expect(await run(convert)).toEqual(['flat keys: done, changed 0 page(s) and 0 published copies']);
  expect((await read(env.DB, 1)).lect).toBe(nested);
  await env.DB.prepare("INSERT INTO page_types (slug, name, blueprint) VALUES ('story', 'Story', '[\"name\",\"link:link\"]')").run();
  clearConfigCache();
  try {
    expect((await run(convert)).at(-1)).toBe('flat keys: done, changed 1 page(s) and 0 published copies');
  } finally { await env.DB.prepare("DELETE FROM page_types WHERE slug = 'story'").run(); }
});
