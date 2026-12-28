// The published database gives its own ids (docs/cms-publish-protocol.md, 8), so
// two CMSs whose drafts have the same ids can publish into it.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1Adapter } from '../src/features/publish/d1';
import { publishPagesToTargets, publishPageToTargets } from '../src/features/publish';
import { annotateDraftPages, editorPublicationState } from '../src/features/publish/status';
import { ingestSubmissions } from '../src/features/publish/submission-ingest';
import type { PublishSnapshot, PublishedTag } from '../src/contracts/publish';
import type { Env, Page, PageVersion } from '../src/types';

const testEnv = env as unknown as Env;
const uuid = (n: number) => `eeee0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const EVENT = uuid(1);
const GUEST = uuid(2);
const adapter = () => d1Adapter(env.PUBLISHED_DB);

const page = (id: number, name: string, pageUuid: string, parent: string | null = null): Page => ({
  id, uuid: pageUuid, name, slug: name.toLowerCase(), weight: 5, start: null, end: null, timezone: null, page_type: 'story',
  created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00', lect: '{}',
  page_id: parent ? 999 : null, parent_uuid: parent, creator: 1, editors: '1',
});
const tag = (id: number, name: string, slug: string, tagUuid: string): PublishedTag =>
  ({ id, uuid: tagUuid, name, slug, weight: 5, taxonomy_slug: null, parent_tag: null, parent_uuid: null, lect: null });
const snapshot = (row: Page, tags: PublishedTag[] = []): PublishSnapshot => ({
  page: row, tagCatalogue: tags, publishedAt: '2026-01-01T00:00:00.000Z',
  tags: tags.map((entry) => ({ uuid: crypto.randomUUID(), tag_id: entry.id, tag_uuid: entry.uuid, weight: 1, slug: entry.slug, name: entry.name })),
});
type LiveRow = { id: number; name: string; page_id: number | null; parent_uuid: string | null };
const live = async (pageUuid: string) => (await env.PUBLISHED_DB.prepare('SELECT id, name, page_id, parent_uuid FROM pages WHERE uuid = ?')
  .bind(pageUuid).first<LiveRow>())!;

beforeEach(async () => {
  for (const table of ['page_tags', 'page_versions', 'pages', 'tags']) await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.prepare("DELETE FROM settings WHERE key LIKE 'submissions.%'").run();
  for (const table of ['page_tags', 'pages', 'tags']) await env.PUBLISHED_DB.prepare(`DELETE FROM ${table}`).run();
});

describe('two CMSs in one database', () => {
  it('keeps two pages and two tags apart that have the same id in their CMS', async () => {
    await adapter().publish(snapshot(page(7, 'One', uuid(11)), [tag(4, 'Red', 'red', uuid(21))]));
    await adapter().publish(snapshot(page(7, 'Two', uuid(12)), [tag(4, 'Blue', 'blue', uuid(22))]));
    await adapter().publish(snapshot(page(7, 'One', uuid(11)), [tag(4, 'Red', 'red', uuid(21))]));

    const links = await env.PUBLISHED_DB.prepare(`SELECT p.name AS page, t.name AS tag FROM page_tags pt
      JOIN pages p ON p.id = pt.page_id JOIN tags t ON t.id = pt.tag_id ORDER BY p.name`).all();
    expect(links.results).toEqual([{ page: 'One', tag: 'Red' }, { page: 'Two', tag: 'Blue' }]);
    expect((await live(uuid(11))).id).not.toBe((await live(uuid(12))).id);
  });

  it('refuses the same tag slug and leaves the other CMS as it was', async () => {
    await adapter().publish(snapshot(page(7, 'One', uuid(11)), [tag(4, 'Red', 'red', uuid(21))]));
    await expect(adapter().publishMany!([snapshot(page(8, 'Other', uuid(13))), snapshot(page(7, 'Two', uuid(12)), [tag(9, 'Rouge', 'red', uuid(22))])]))
      .rejects.toThrow(/"Rouge".*"Red"/);
    expect((await env.PUBLISHED_DB.prepare('SELECT name FROM pages').all()).results).toEqual([{ name: 'One' }]);
    expect((await env.PUBLISHED_DB.prepare('SELECT name FROM tags').all()).results).toEqual([{ name: 'Red' }]);
  });

  it('gives a slice of pages different ids', async () => {
    const pages = Array.from({ length: 100 }, (_, index) => snapshot(page(1, `Page${index}`, uuid(100 + index))));
    await adapter().publishMany!(pages);
    expect(await env.PUBLISHED_DB.prepare('SELECT COUNT(DISTINCT id) AS n FROM pages').first()).toEqual({ n: 100 });
  });

  it('links a child that arrives before its parent, also one that a site wrote', async () => {
    await adapter().publish(snapshot(page(8, 'Child', GUEST, EVENT)));
    await env.PUBLISHED_DB.prepare("INSERT INTO pages (uuid, name, slug, page_type, parent_uuid) VALUES (?, 'Answer', 'answer', 'answer', ?)").bind(uuid(3), EVENT).run();
    expect(await live(GUEST)).toMatchObject({ page_id: null, parent_uuid: EVENT });

    await adapter().publish(snapshot(page(7, 'Event', EVENT)));
    const { id } = await live(EVENT);
    expect((await live(GUEST)).page_id).toBe(id);
    expect((await live(uuid(3))).page_id).toBe(id);
  });

  it('links a child in the same slice as its parent, whichever is first', async () => {
    await adapter().publishMany!([snapshot(page(8, 'Child', GUEST, EVENT)), snapshot(page(7, 'Event', EVENT)), snapshot(page(9, 'Child2', uuid(4), EVENT))]);
    const { id } = await live(EVENT);
    expect([(await live(GUEST)).page_id, (await live(uuid(4))).page_id]).toEqual([id, id]);
  });

  it.each(['unpublish', 'unpublishMany'] as const)('%s clears the parent of its children and a new publication links them again', async (method) => {
    await adapter().publishMany!([snapshot(page(7, 'Event', EVENT)), snapshot(page(8, 'Child', GUEST, EVENT))]);
    const before = await live(EVENT);
    // A site of an older release writes only the id of the parent.
    await env.PUBLISHED_DB.prepare("INSERT INTO pages (uuid, name, slug, page_type, page_id) VALUES (?, 'Answer', 'answer', 'answer', ?)").bind(uuid(3), before.id).run();

    if (method === 'unpublish') await adapter().unpublish(EVENT);
    else await adapter().unpublishMany!([EVENT]);
    for (const child of [GUEST, uuid(3)]) expect(await live(child)).toMatchObject({ page_id: null, parent_uuid: EVENT });

    // A page published in between must not get the old id.
    await adapter().publish(snapshot(page(10, 'Stranger', uuid(5))));
    await adapter().publish(snapshot(page(7, 'Event', EVENT)));
    const after = await live(EVENT);
    expect([after.id, (await live(uuid(5))).id]).not.toContain(before.id);
    for (const child of [GUEST, uuid(3)]) expect((await live(child)).page_id).toBe(after.id);
  });
});

describe('ids of the drafts', () => {
  const seed = async (id: number, pageUuid: string, lect: unknown, parent: number | null = null) => {
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect, page_id) VALUES (?, ?, ?, ?, 'story', ?, ?)")
      .bind(id, pageUuid, `Page ${id}`, `page-${id}`, JSON.stringify(lect), parent).run();
    return draft(id);
  };
  const draft = async (id: number) => (await env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first<Page>())!;
  const drift = async (row: Page) => (await annotateDraftPages(testEnv, [row]))[0].hasLiveLectDrift;
  const history = (row: Page) => Promise.resolve({ results: [{ id: 1, lect: row.lect } as PageVersion] });

  it('become uuids in published pointers, at every depth, and an unknown one stays', async () => {
    await seed(71, EVENT, {});
    const row = await seed(72, GUEST, {
      _type: 'story', _pointers: { event: '71', venue: '999', host: EVENT, none: '' }, note: '71',
      sessions: [{ _weight: 0, _pointers: { event: '71' } }],
      _blocks: [{ _type: 'text', _weight: 0, _pointers: { event: '71' } }],
    }, 71);
    await publishPageToTargets(testEnv, 71);
    expect((await publishPageToTargets(testEnv, 72))?.failures).toEqual([]);

    const stored = (await env.PUBLISHED_DB.prepare('SELECT lect, page_id FROM pages WHERE uuid = ?').bind(GUEST).first<{ lect: string; page_id: number }>())!;
    expect(JSON.parse(stored.lect)).toMatchObject({
      _pointers: { event: EVENT, venue: '999', host: EVENT, none: '' }, note: '71',
      sessions: [{ _pointers: { event: EVENT } }], _blocks: [{ _pointers: { event: EVENT } }],
    });
    expect(stored.page_id).toBe((await live(EVENT)).id);
    expect((await live(EVENT)).id).not.toBe(71);
    // The draft is not changed.
    expect((await draft(72)).lect).toBe(row.lect);
  });

  it('do not make a published page look modified, whichever form either side holds', async () => {
    await seed(71, EVENT, {});
    const row = await seed(72, GUEST, { title: { en: 'A' }, _pointers: { event: '71' } });
    await publishPagesToTargets(testEnv, [row]);
    expect(await drift(row)).toBe(false);
    expect(await editorPublicationState(testEnv, row, history(row))).toMatchObject({ isLiveSynced: true, liveVersionId: 1 });

    // Published before this release: the copy still holds the id.
    await env.PUBLISHED_DB.prepare('UPDATE pages SET lect = ? WHERE uuid = ?').bind(row.lect, GUEST).run();
    const saved = { ...row, lect: JSON.stringify({ title: { en: 'A' }, _pointers: { event: EVENT } }) };
    expect(await drift(saved)).toBe(false);
    expect(await editorPublicationState(testEnv, saved, history(saved))).toMatchObject({ isLiveSynced: true, liveVersionId: 1 });

    const changed = { ...row, lect: JSON.stringify({ title: { en: 'A' }, _pointers: { event: GUEST } }) };
    expect(await drift(changed)).toBe(true);
    expect((await editorPublicationState(testEnv, changed, history(changed))).isLiveSynced).toBe(false);
  });

  it('are not looked for in a submission: its parent is found by uuid', async () => {
    // Draft 71 is another page than published 71.
    await seed(71, uuid(6), {});
    await seed(72, EVENT, {});
    await env.PUBLISHED_DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type) VALUES (71, ?, 'Event', 'event', 'story')").bind(EVENT).run();
    await env.PUBLISHED_DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, page_id) VALUES (-5, ?, 'Answer', 'answer', 'answer', 71)").bind(uuid(3)).run();
    await env.PUBLISHED_DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, page_id) VALUES (-6, ?, 'Lost', 'lost', 'answer', 72)").bind(uuid(4)).run();
    expect((await ingestSubmissions(testEnv)).created).toBe(2);
    const parents = await env.DB.prepare("SELECT name, page_id, parent_uuid FROM pages WHERE page_type = 'answer' ORDER BY name").all();
    expect(parents.results).toEqual([{ name: 'Answer', page_id: 72, parent_uuid: EVENT }, { name: 'Lost', page_id: null, parent_uuid: null }]);
  });
});
