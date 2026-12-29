import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { d1Adapter } from '../src/features/publish/d1';
import { r2Adapter } from '../src/features/publish/r2';
import { pluginAdapter } from '../src/features/publish/plugin-adapter';
import {
  getPublishAdapters,
  liveMapForDraftPages,
  publishFlash,
  publishPageToTargets,
  publishPagesToTargets,
  publishTagToTargets,
  publishTagsToTargets,
  unpublishPageFromTargets,
  unpublishPagesFromTargets,
} from '../src/features/publish';
import { clearManifestCache, __injectPluginFetcher, __clearInjectedFetchers } from './plugin-fixtures';
import type { PublishSnapshot, PublishedTag } from '../src/contracts/publish';
import type { Env, Page } from '../src/types';
import type { ResolvedPlugin } from '../src/features/plugins/types';

const PAGE: Page = {
  id: 9001,
  uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  created_at: '2026-01-01 00:00:00',
  updated_at: '2026-01-01 00:00:00',
  name: 'Hello',
  slug: 'hello',
  weight: 5,
  start: null,
  end: null,
  timezone: null,
  page_type: 'default',
  lect: JSON.stringify({ name: { en: 'Hello' } }),
  page_id: null,
  parent_uuid: null,
  creator: 1,
  editors: null,
};

/** The id that the published database gave to a page or tag. */
const liveId = async (table: 'pages' | 'tags', uuid: string) =>
  (await env.PUBLISHED_DB.prepare(`SELECT id FROM ${table} WHERE uuid = ?`).bind(uuid).first<{ id: number }>())?.id;

const NEWS_TAG: PublishedTag = {
  id: 42,
  uuid: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  name: 'News',
  slug: 'news',
  weight: 3,
  taxonomy_slug: 'category',
  parent_tag: null,
  parent_uuid: null,
  lect: JSON.stringify({ name: { en: 'News' } }),
};

function snapshotFor(page: Page): PublishSnapshot {
  return {
    page,
    tags: [{ uuid: 'tag-link-uuid', tag_id: 42, tag_uuid: NEWS_TAG.uuid, weight: 1, slug: 'news', name: 'News' }],
    tagCatalogue: [NEWS_TAG],
    publishedAt: '2026-06-12T00:00:00.000Z',
  };
}

async function cleanup(): Promise<void> {
  __clearInjectedFetchers();
  await env.DB.prepare('DELETE FROM plugins').run();
  await env.DB.prepare('DELETE FROM page_tags WHERE page_id = ?').bind(PAGE.id).run();
  await env.DB.prepare('DELETE FROM pages WHERE id = ?').bind(PAGE.id).run();
  await env.DB.prepare('DELETE FROM tags WHERE id IN (42, 43)').run();
  await env.PUBLISHED_DB.prepare('DELETE FROM tags').run();
  const live = await env.PUBLISHED_DB.prepare('SELECT id FROM pages WHERE uuid = ?')
    .bind(PAGE.uuid)
    .first<{ id: number }>();
  if (live) {
    await env.PUBLISHED_DB.prepare('DELETE FROM page_tags WHERE page_id = ?').bind(live.id).run();
  }
  await env.PUBLISHED_DB.prepare('DELETE FROM pages WHERE uuid = ?').bind(PAGE.uuid).run();
  await env.MEDIA_BUCKET!.delete(`publish-test/pages/${PAGE.uuid}.json`);
  await env.MEDIA_BUCKET!.delete('publish-test/index.json');
}

beforeEach(async () => {
  clearManifestCache();
  await cleanup();
});

afterEach(cleanup);

describe('d1 adapter', () => {
  it('publishes, reads live state, and unpublishes', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    await adapter.publish(snapshotFor(PAGE));

    const live = await env.PUBLISHED_DB.prepare('SELECT * FROM pages WHERE uuid = ?')
      .bind(PAGE.uuid)
      .first<Page>();
    expect(live?.id).not.toBe(PAGE.id);
    expect(live?.name).toBe('Hello');
    expect(live).toMatchObject({ creator: null, editors: null });
    expect(live?.lect).toBe(PAGE.lect);

    const liveTags = await env.PUBLISHED_DB.prepare(
      'SELECT page_id, tag_id FROM page_tags WHERE page_id = (SELECT id FROM pages WHERE uuid = ?)',
    )
      .bind(PAGE.uuid)
      .all<{ page_id: number; tag_id: number }>();
    expect(liveTags.results).toEqual([{ page_id: live!.id, tag_id: await liveId('tags', NEWS_TAG.uuid) }]);

    expect(await adapter.getLiveLect!(PAGE.uuid)).toBe(PAGE.lect);
    const map = await adapter.liveMap!([PAGE.uuid]);
    expect(map.get(PAGE.uuid)?.weight).toBe(5);
    const byType = await adapter.listLiveByTypes!(['default']);
    expect(byType.some((row) => row.uuid === PAGE.uuid)).toBe(true);

    await adapter.removeTag!(42, undefined, NEWS_TAG.uuid);
    const afterRemove = await env.PUBLISHED_DB.prepare('SELECT COUNT(*) AS n FROM page_tags')
      .first<{ n: number }>();
    expect(afterRemove?.n).toBe(0);

    await adapter.unpublish(PAGE.uuid);
    expect(await adapter.getLiveLect!(PAGE.uuid)).toBeNull();
  });

  it('writes the catalogue rows a published page needs', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    await adapter.publish(snapshotFor(PAGE));

    // Join the way a public reader would rather than reading the tag row directly.
    const resolved = await env.PUBLISHED_DB.prepare(
      `SELECT t.uuid, t.name, t.slug FROM page_tags pt
       JOIN tags t ON t.id = pt.tag_id
       JOIN pages p ON p.id = pt.page_id
       WHERE p.uuid = ?`,
    )
      .bind(PAGE.uuid)
      .all<{ uuid: string; name: string; slug: string }>();
    expect(resolved.results).toEqual([
      { uuid: NEWS_TAG.uuid, name: 'News', slug: 'news' },
    ]);
  });

  it('corrects a tag renamed since the last publish', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    await adapter.publish(snapshotFor(PAGE));

    await adapter.publish({
      ...snapshotFor(PAGE),
      tagCatalogue: [{ ...NEWS_TAG, name: 'Newsroom' }],
    });

    expect((await env.PUBLISHED_DB.prepare('SELECT uuid, name FROM tags').all()).results)
      .toEqual([{ uuid: NEWS_TAG.uuid, name: 'Newsroom' }]);
  });

  it('publishes an untagged page without touching the catalogue', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    await adapter.publish({ ...snapshotFor(PAGE), tags: [], tagCatalogue: [] });

    expect(await env.PUBLISHED_DB.prepare('SELECT name FROM pages WHERE uuid = ?')
      .bind(PAGE.uuid)
      .first<{ name: string }>()).toEqual({ name: 'Hello' });
    expect(await env.PUBLISHED_DB.prepare('SELECT COUNT(*) AS n FROM tags')
      .first<{ n: number }>()).toEqual({ n: 0 });
  });

  it('mirrors the tag catalogue so a published link resolves to a name', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    await adapter.publishTags!([NEWS_TAG]);

    const joined = await env.PUBLISHED_DB.prepare(
      `SELECT t.name, t.slug, t.taxonomy_slug, t.weight, t.lect FROM tags t WHERE t.uuid = ?`,
    )
      .bind(NEWS_TAG.uuid)
      .first<{ name: string; slug: string; taxonomy_slug: string; weight: number; lect: string }>();
    expect(joined).toEqual({
      name: 'News', slug: 'news', taxonomy_slug: 'category', weight: 3, lect: '{"name":{"en":"News"}}',
    });

    // A rename reaches readers without republishing the pages carrying the tag.
    await adapter.publishTags!([{ ...NEWS_TAG, name: 'Newsroom', slug: 'newsroom' }]);
    const renamed = await env.PUBLISHED_DB.prepare('SELECT name, slug FROM tags')
      .all<{ name: string; slug: string }>();
    expect(renamed.results).toEqual([{ name: 'Newsroom', slug: 'newsroom' }]);
  });

  it('stops when another tag has the slug, names both and deletes nothing', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    const other = { ...NEWS_TAG, uuid: 'dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee', name: 'Actualités' };
    await adapter.publishTags!([other]);
    const before = (await env.PUBLISHED_DB.prepare('SELECT * FROM tags').all()).results;

    await expect(adapter.publish(snapshotFor(PAGE)))
      .rejects.toThrow(`the tag "News" (${NEWS_TAG.uuid}) has the slug "news", which the published tag "Actualités" (${other.uuid}) already uses`);
    await expect(adapter.publishTags!([{ ...NEWS_TAG, slug: 'free' }, { ...NEWS_TAG, uuid: 'third-tag', slug: 'news' }])).rejects.toThrow('third-tag');
    expect((await env.PUBLISHED_DB.prepare('SELECT * FROM tags').all()).results).toEqual(before);
    expect(await liveId('pages', PAGE.uuid)).toBeUndefined();
  });

  it('lets two tags of one publication swap their slugs', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    const sports = { ...NEWS_TAG, id: 43, uuid: 'child-tag-uuid', name: 'Sports', slug: 'sports' };
    await adapter.publishTags!([NEWS_TAG, sports]);
    await adapter.publishTags!([{ ...NEWS_TAG, slug: 'sports' }, { ...sports, slug: 'news' }]);
    expect((await env.PUBLISHED_DB.prepare('SELECT name, slug FROM tags ORDER BY name').all()).results)
      .toEqual([{ name: 'News', slug: 'sports' }, { name: 'Sports', slug: 'news' }]);
  });

  it('removeTag drops the catalogue row, its links, and any child pointer', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    const child = { ...NEWS_TAG, id: 43, uuid: 'child-tag-uuid', slug: 'sports', parent_tag: 42, parent_uuid: NEWS_TAG.uuid };
    const remaining = async () => [
      (await env.PUBLISHED_DB.prepare('SELECT COUNT(*) AS n FROM page_tags').first<{ n: number }>())!.n,
      (await env.PUBLISHED_DB.prepare('SELECT uuid, parent_tag, parent_uuid FROM tags').all()).results,
    ];
    for (const legacy of [false, true]) {
      await adapter.publish(snapshotFor(PAGE));
      await adapter.publishTags!([child]);
      // A removal stored by an older release knows only the id in this database.
      if (legacy) await adapter.removeTag!(await liveId('tags', NEWS_TAG.uuid) as number);
      else await adapter.removeTag!(42, undefined, NEWS_TAG.uuid);
      expect(await remaining()).toEqual([0, [{ uuid: child.uuid, parent_tag: null, parent_uuid: null }]]);
    }
  });

  it('links a parent tag by the ids of this database, whichever arrives first', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    const child = { ...NEWS_TAG, id: 43, uuid: 'child-tag-uuid', slug: 'sports', parent_tag: 42, parent_uuid: NEWS_TAG.uuid };
    const parent = () => env.PUBLISHED_DB.prepare('SELECT parent_tag, parent_uuid FROM tags WHERE uuid = ?').bind(child.uuid).first();
    await adapter.publishTags!([child]);
    expect(await parent()).toEqual({ parent_tag: null, parent_uuid: NEWS_TAG.uuid });
    await adapter.publishTags!([NEWS_TAG]);
    expect(await parent()).toEqual({ parent_tag: await liveId('tags', NEWS_TAG.uuid), parent_uuid: NEWS_TAG.uuid });
  });

  it('unpublishMany removes several live pages and their tags in one pass', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    const second: Page = { ...PAGE, id: PAGE.id + 5, uuid: 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee', slug: 'hello-2' };
    const secondSnapshot: PublishSnapshot = {
      page: second,
      tags: [{ uuid: 'tag-link-uuid-2', tag_id: 42, tag_uuid: NEWS_TAG.uuid, weight: 1, slug: 'news', name: 'News' }],
      tagCatalogue: [NEWS_TAG],
      publishedAt: '2026-06-12T00:00:00.000Z',
    };
    try {
      await adapter.publish(snapshotFor(PAGE));
      await adapter.publish(secondSnapshot);

      await adapter.unpublishMany!([PAGE.uuid, second.uuid]);

      expect(await env.PUBLISHED_DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE uuid IN (?, ?)')
        .bind(PAGE.uuid, second.uuid)
        .first<{ n: number }>()).toEqual({ n: 0 });
      expect(await env.PUBLISHED_DB.prepare('SELECT COUNT(*) AS n FROM page_tags WHERE page_id IN (?, ?)')
        .bind(PAGE.id, second.id)
        .first<{ n: number }>()).toEqual({ n: 0 });
    } finally {
      await env.PUBLISHED_DB.prepare('DELETE FROM page_tags WHERE page_id = ?').bind(second.id).run();
      await env.PUBLISHED_DB.prepare('DELETE FROM pages WHERE uuid = ?').bind(second.uuid).run();
    }
  });

  it('unpublishPagesFromTargets skips submission mirrors and reports refusedCount', async () => {
    const adapter = d1Adapter(env.PUBLISHED_DB);
    await adapter.publish(snapshotFor(PAGE));

    const outcome = await unpublishPagesFromTargets(env as unknown as Env, [
      { uuid: PAGE.uuid, submission_origin: 0 },
      { uuid: 'no-such-submission-uuid', submission_origin: 1 },
    ]);

    expect(outcome.refusedCount).toBe(1);
    expect(outcome.failures).toEqual([]);
    expect(await env.PUBLISHED_DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE uuid = ?')
      .bind(PAGE.uuid)
      .first<{ n: number }>()).toEqual({ n: 0 });
  });

  it('keeps the id of a live row and replaces its links', async () => {
    const keptId = PAGE.id + 1;
    await env.PUBLISHED_DB.prepare(
      `INSERT INTO pages (id, uuid, name, slug, weight, page_type, lect, creator, editors)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(keptId, PAGE.uuid, 'Old', 'old', 9, PAGE.page_type, '{}', 1, '1,2')
      .run();
    await env.PUBLISHED_DB.prepare('INSERT INTO page_tags (uuid, page_id, tag_id, weight) VALUES (?, ?, ?, ?)')
      .bind('legacy-tag-link', keptId, 99, 1)
      .run();

    const adapter = d1Adapter(env.PUBLISHED_DB);
    await adapter.publish(snapshotFor(PAGE));

    expect(await env.PUBLISHED_DB.prepare('SELECT id, name, creator, editors FROM pages WHERE uuid = ?')
      .bind(PAGE.uuid)
      .first()).toEqual({ id: keptId, name: PAGE.name, creator: null, editors: null });
    expect((await env.PUBLISHED_DB.prepare('SELECT uuid, page_id, tag_id FROM page_tags').all()).results)
      .toEqual([{ uuid: 'tag-link-uuid', page_id: keptId, tag_id: await liveId('tags', NEWS_TAG.uuid) }]);
  });
});

describe('r2 adapter', () => {
  it('writes static JSON snapshots and maintains the index', async () => {
    const adapter = r2Adapter(env.MEDIA_BUCKET!, 'publish-test/');
    await adapter.publish(snapshotFor(PAGE));

    const object = await env.MEDIA_BUCKET!.get(`publish-test/pages/${PAGE.uuid}.json`);
    expect(object).not.toBeNull();
    const document = (await object!.json()) as Record<string, unknown>;
    expect(document.slug).toBe('hello');
    expect(document.lect).toEqual({ name: { en: 'Hello' } });
    expect(document.tags).toEqual([{ uuid: 'tag-link-uuid', tag_uuid: NEWS_TAG.uuid, weight: 1, slug: 'news', name: 'News', taxonomy_slug: 'category' }]);

    const index = await env.MEDIA_BUCKET!.get('publish-test/index.json');
    const parsedIndex = (await index!.json()) as { pages: Array<{ uuid: string; page_type: string | null }> };
    expect(parsedIndex.pages.map((entry) => entry.uuid)).toEqual([PAGE.uuid]);

    expect(await adapter.getLiveLect!(PAGE.uuid)).toBe(JSON.stringify({ name: { en: 'Hello' } }));
    const byType = await adapter.listLiveByTypes!(['default']);
    expect(byType.map((row) => row.uuid)).toEqual([PAGE.uuid]);

    await adapter.unpublish(PAGE.uuid);
    expect(await env.MEDIA_BUCKET!.get(`publish-test/pages/${PAGE.uuid}.json`)).toBeNull();
    const emptiedIndex = await env.MEDIA_BUCKET!.get('publish-test/index.json');
    expect(((await emptiedIndex!.json()) as { pages: unknown[] }).pages).toEqual([]);
  });
});

describe('plugin adapter', () => {
  function makePublishPlugin(status = 200) {
    const calls: Array<{ path: string; body: Record<string, unknown>; secret: string | null }> = [];
    const fetcher = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url).pathname;
        if (path === '/__plugin/manifest') {
          return Response.json({ id: 'ipfs', name: 'IPFS', version: '1.0.0', publishTarget: true, pageRevisions: true, staleRevisionErrors: true });
        }
        calls.push({
          path,
          body: init?.body ? JSON.parse(String(init.body)) : {},
          secret: new Headers(init?.headers).get('x-plugin-secret'),
        });
        return new Response(status === 200 ? 'ok' : 'fail', { status });
      },
    } as unknown as Fetcher;
    const plugin: ResolvedPlugin = {
      binding: 'PLUGIN_IPFS',
      fetcher,
      manifest: { id: 'ipfs', name: 'IPFS', version: '1.0.0', publishTarget: true, pageRevisions: true, staleRevisionErrors: true },
    };
    return { plugin, calls, fetcher };
  }

  it('sends publish and unpublish payloads through the configured transport', async () => {
    const { plugin, calls } = makePublishPlugin();
    const adapter = pluginAdapter({
      id: plugin.manifest.id,
      accepts: () => true,
      hidesContacts: false,
      send: (path, body) => plugin.fetcher.fetch(`https://plugin.local/__plugin${path}`, {
        method: 'POST',
        headers: { 'x-plugin-secret': 's3cret' },
        body: JSON.stringify(body),
      }),
    });

    await adapter.publish(snapshotFor(PAGE));
    await adapter.unpublish(PAGE.uuid);

    expect(calls.map((call) => call.path)).toEqual(['/__plugin/publish/page', '/__plugin/publish/remove']);
    expect(calls[0].secret).toBe('s3cret');
    expect((calls[0].body.page as { uuid: string }).uuid).toBe(PAGE.uuid);
    expect(calls[1].body).toEqual({ uuid: PAGE.uuid });
  });

  it('throws on non-2xx responses so the registry records a failure', async () => {
    const { plugin } = makePublishPlugin(500);
    const adapter = pluginAdapter({
      id: plugin.manifest.id,
      accepts: () => true,
      hidesContacts: false,
      send: (path, body) => plugin.fetcher.fetch(`https://plugin.local/__plugin${path}`, {
        method: 'POST',
        headers: { 'x-plugin-secret': 's3cret' },
        body: JSON.stringify(body),
      }),
    });
    await expect(adapter.publish(snapshotFor(PAGE))).rejects.toThrow('returned 500');
  });
});

describe('publish registry', () => {
  function registryEnv(extra: Record<string, unknown> = {}): Env {
    return { ...env, ...extra } as unknown as Env;
  }

  // Registers a plugin in the D1 registry and routes its URL to an in-process
  // fetcher (the URL-transport equivalent of the old service binding).
  async function registerPlugin(fetcher: Fetcher, url = 'https://plugin-ipfs.local'): Promise<void> {
    await env.DB.prepare('INSERT INTO plugins (label, url, enabled) VALUES (?, ?, 1)').bind('IPFS', url).run();
    __injectPluginFetcher(url, fetcher);
  }

  async function seedDraft(): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO pages (id, uuid, name, slug, weight, page_type, lect, creator)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(PAGE.id, PAGE.uuid, PAGE.name, PAGE.slug, PAGE.weight, PAGE.page_type, PAGE.lect, PAGE.creator)
      .run();
    await env.DB.prepare("INSERT INTO tags (id, name, slug) VALUES (42, 'News', 'news')").run();
    await env.DB.prepare('INSERT INTO page_tags (page_id, tag_id, weight) VALUES (?, 42, 1)')
      .bind(PAGE.id)
      .run();
  }

  it('defaults to the d1 target', async () => {
    const adapters = await getPublishAdapters(registryEnv());
    expect(adapters.map((adapter) => adapter.id)).toEqual(['d1']);
  });

  it('resolves built-in targets from PUBLISH_TARGETS and plugins from manifests', async () => {
    const fetcher = {
      fetch: async () => Response.json({ id: 'ipfs', name: 'IPFS', version: '1.0.0', publishTarget: true, pageRevisions: true, staleRevisionErrors: true }),
    } as unknown as Fetcher;
    await registerPlugin(fetcher);
    const adapters = await getPublishAdapters(registryEnv({
      PUBLISH_TARGETS: 'd1,r2',
      PUBLISH_BUCKET: env.MEDIA_BUCKET,
      PLUGIN_SECRET: 's3cret',
    }));
    expect(adapters.map((adapter) => adapter.id)).toEqual(['d1', 'r2', 'plugin:ipfs']);
  });

  it('publishes a draft to every target and reports partial failures', async () => {
    await seedDraft();
    const failing = {
      fetch: async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (new URL(url).pathname === '/__plugin/manifest') {
          return Response.json({ id: 'ipfs', name: 'IPFS', version: '1.0.0', publishTarget: true, pageRevisions: true, staleRevisionErrors: true });
        }
        return new Response('boom', { status: 500 });
      },
    } as unknown as Fetcher;

    await registerPlugin(failing);
    const testEnv = registryEnv({
      PLUGIN_SECRET: 's3cret',
    });

    const outcome = await publishPageToTargets(testEnv, PAGE.id);
    expect(outcome).not.toBeNull();
    expect(outcome!.targets).toEqual(['d1', 'plugin:ipfs']);
    expect(outcome!.failures).toEqual(['plugin:ipfs']);

    // The d1 target still landed, including denormalized tag links.
    const live = await env.PUBLISHED_DB.prepare('SELECT name FROM pages WHERE uuid = ?')
      .bind(PAGE.uuid)
      .first<{ name: string }>();
    expect(live?.name).toBe('Hello');

    const map = await liveMapForDraftPages(testEnv, [PAGE]);
    expect(map.get(PAGE.uuid)?.lect).toBe(PAGE.lect);

    const unpublishOutcome = await unpublishPageFromTargets(testEnv, PAGE.uuid);
    expect(unpublishOutcome.failures).toEqual(['plugin:ipfs']);
    expect(await env.PUBLISHED_DB.prepare('SELECT id FROM pages WHERE uuid = ?').bind(PAGE.uuid).first()).toBeNull();
  });

  it('returns null when the draft page does not exist', async () => {
    expect(await publishPageToTargets(registryEnv(), 999999)).toBeNull();
  });

  it('publishing a page carries its tags into the catalogue', async () => {
    await seedDraft();
    await env.DB.prepare("UPDATE tags SET taxonomy_slug = 'category', weight = 2, lect = ? WHERE id = 42")
      .bind(JSON.stringify({ name: { en: 'News' } }))
      .run();

    const outcome = await publishPageToTargets(registryEnv(), PAGE.id);
    expect(outcome!.failures).toEqual([]);

    const draft = await env.DB.prepare('SELECT uuid, name, slug, weight, taxonomy_slug, parent_uuid, lect FROM tags WHERE id = 42')
      .first<Record<string, unknown>>();
    const published = await env.PUBLISHED_DB.prepare('SELECT uuid, name, slug, weight, taxonomy_slug, parent_uuid, lect FROM tags')
      .first<Record<string, unknown>>();
    expect(published).toEqual(draft);

    const joined = await env.PUBLISHED_DB.prepare(
      `SELECT t.slug FROM page_tags pt JOIN tags t ON t.id = pt.tag_id JOIN pages p ON p.id = pt.page_id WHERE p.uuid = ?`,
    )
      .bind(PAGE.uuid)
      .all<{ slug: string }>();
    expect(joined.results).toEqual([{ slug: 'news' }]);
  });

  it('publishes a page whose tag was deleted mid-flight without the link', async () => {
    await seedDraft();
    // The link outlives the tag row here (LEFT JOIN miss); publishing must not
    // invent a catalogue entry for it, and must not fail either.
    await env.DB.prepare('DELETE FROM tags WHERE id = 42').run();

    const outcome = await publishPageToTargets(registryEnv(), PAGE.id);
    expect(outcome!.failures).toEqual([]);
    expect(await liveId('pages', PAGE.uuid)).toBeDefined();
    expect(await env.PUBLISHED_DB.prepare('SELECT (SELECT COUNT(*) FROM tags) AS tags, (SELECT COUNT(*) FROM page_tags) AS links').first())
      .toEqual({ tags: 0, links: 0 });
  });

  it('needs the tag in the published database when the tags table is too old for the catalogue query', async () => {
    await seedDraft();
    // Stands in for a tags table predating weight / taxonomy_slug / parent_tag /
    // lect: the enriched read fails, the read of the links alone still works.
    const legacyDb = {
      prepare: (sql: string) => {
        if (sql.includes('t.taxonomy_slug')) throw new Error('no such column: t.taxonomy_slug');
        return env.DB.prepare(sql);
      },
      batch: (statements: unknown[]) => env.DB.batch(statements as never),
    };

    // A link to a tag that is not there leads nowhere, so the page waits.
    expect((await publishPageToTargets(registryEnv({ DB: legacyDb }), PAGE.id))!.failures).toEqual(['d1']);
    expect(await liveId('pages', PAGE.uuid)).toBeUndefined();

    expect((await publishTagsToTargets(registryEnv())).failures).toEqual([]);
    expect((await publishPageToTargets(registryEnv({ DB: legacyDb }), PAGE.id))!.failures).toEqual([]);
    expect(await env.PUBLISHED_DB.prepare('SELECT COUNT(*) AS n FROM page_tags').first()).toEqual({ n: 1 });
  });

  it('tells the user which two tags have the same slug', async () => {
    await seedDraft();
    await d1Adapter(env.PUBLISHED_DB).publishTags!([{ ...NEWS_TAG, name: 'Actualités' }]);
    const outcome = await publishPageToTargets(registryEnv(), PAGE.id);
    expect(outcome!.failures).toEqual(['d1']);
    expect(publishFlash(outcome!)).toMatch(/^Page not published: the tag "News" \(.+\) has the slug "news", which the published tag "Actualités" \(.+\) already uses$/);
    const draft = (await env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(PAGE.id).first<Page>())!;
    expect((await publishPagesToTargets(registryEnv(), [draft])).conflict).toContain('Actualités');
    expect(await liveId('pages', PAGE.uuid)).toBeUndefined();
  });

  it('pushes one tag to the catalogue and resyncs the whole table on demand', async () => {
    await seedDraft();
    await env.DB.prepare("INSERT INTO tags (id, name, slug, taxonomy_slug) VALUES (43, 'Sports', 'sports', 'category')").run();
    const catalogued = async () => (await env.PUBLISHED_DB.prepare('SELECT name, taxonomy_slug FROM tags ORDER BY name').all()).results;

    const single = await publishTagToTargets(registryEnv(), 42);
    expect(single.targets).toEqual(['d1']);
    expect(single.failures).toEqual([]);
    expect(await catalogued()).toEqual([{ name: 'News', taxonomy_slug: null }]);

    const all = await publishTagsToTargets(registryEnv());
    expect(all.count).toBe(2);
    expect(await catalogued()).toEqual([
      { name: 'News', taxonomy_slug: null },
      { name: 'Sports', taxonomy_slug: 'category' },
    ]);
  });

  it('sends no tag traffic when no target keeps a catalogue', async () => {
    await seedDraft();
    const outcome = await publishTagToTargets(
      registryEnv({ PUBLISH_TARGETS: 'r2', PUBLISH_BUCKET: env.MEDIA_BUCKET }),
      42,
    );
    expect(outcome.targets).toEqual([]);
    expect(await env.PUBLISHED_DB.prepare('SELECT id FROM tags WHERE id = 42').first()).toBeNull();
  });

  // ── Publish-time lect projection (contentTypes.publishLect) ───────────────
  describe('lect projection', () => {
    const GUEST_LECT = {
      _type: 'guest',
      _pointers: { mail_list: '8', event: '7' },
      name: { en: 'Ada' },
      email: 'ada@example.com',
      status: 'confirmed',
      plus_guests: '1',
      response: [{ status: 'confirmed', date: '2026-06-01' }],
      // Private operational fields that must never reach the published DB:
      phone: '+44 555 0100',
      wechat: 'ada-wc',
      remarks: 'VIP handling',
      checkin: [{ status: 'checked-in' }],
      qrcode: 'QR123',
    };

    function projectingPlugin(): Fetcher {
      return {
        fetch: async () => Response.json({
          id: 'events-test',
          name: 'Events Test',
          version: '1.0.0',
          contentTypes: {
            blueprint: { guest: ['@email', 'name'], event: ['@checkin_lite_passcode', 'name'] },
            publishLect: {
              guest: { keep: ['name', 'email', 'status', 'plus_guests', 'response'] },
              event: { drop: ['checkin_lite_passcode'] },
              // Not owned by this plugin — must be ignored.
              article: { keep: ['name'] },
            },
          },
        }),
      } as unknown as Fetcher;
    }

    async function seedTypedDraft(pageType: string, lect: Record<string, unknown>): Promise<void> {
      await env.DB.prepare(
        `INSERT INTO pages (id, uuid, name, slug, weight, page_type, lect, creator)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(PAGE.id, PAGE.uuid, PAGE.name, PAGE.slug, PAGE.weight, pageType, JSON.stringify(lect), PAGE.creator)
        .run();
    }

    it('keeps only allow-listed guest fields (plus structural keys) in the live copy', async () => {
      await registerPlugin(projectingPlugin());
      await seedTypedDraft('guest', GUEST_LECT);
      const testEnv = registryEnv({ PLUGIN_SECRET: 's3cret' });

      const outcome = await publishPageToTargets(testEnv, PAGE.id);
      expect(outcome?.failures).toEqual([]);

      const live = await env.PUBLISHED_DB.prepare('SELECT lect FROM pages WHERE uuid = ?')
        .bind(PAGE.uuid)
        .first<{ lect: string }>();
      const liveLect = JSON.parse(live!.lect) as Record<string, unknown>;
      expect(liveLect).toMatchObject({
        _type: 'guest',
        _pointers: { mail_list: '8', event: '7' },
        name: { en: 'Ada' },
        email: 'ada@example.com',
        status: 'confirmed',
        plus_guests: '1',
        response: [{ status: 'confirmed', date: '2026-06-01' }],
      });
      for (const key of ['phone', 'wechat', 'remarks', 'checkin', 'qrcode']) {
        expect(liveLect, `${key} must not be published`).not.toHaveProperty(key);
      }
      // The draft copy is untouched — projection happens only at publish.
      const draft = await env.DB.prepare('SELECT lect FROM pages WHERE id = ?')
        .bind(PAGE.id)
        .first<{ lect: string }>();
      expect(JSON.parse(draft!.lect)).toHaveProperty('phone');
    });

    it('drop-mode strips secrets from event pages; unowned rules are ignored', async () => {
      await registerPlugin(projectingPlugin());
      const { publishLectRules, projectLect } = await import('../src/features/publish/projection');
      const rules = await publishLectRules(registryEnv({ PLUGIN_SECRET: 's3cret' }));
      expect(rules.guest).toBeTruthy();
      expect(rules.event).toEqual({ drop: ['checkin_lite_passcode'] });
      expect(rules.article).toBeUndefined(); // blueprint ownership required

      const eventLect = JSON.stringify({ _type: 'event', name: { en: 'Launch' }, checkin_lite_passcode: '1234' });
      const projected = JSON.parse(projectLect(eventLect, rules.event)!) as Record<string, unknown>;
      expect(projected).toMatchObject({ _type: 'event', name: { en: 'Launch' } });
      expect(projected).not.toHaveProperty('checkin_lite_passcode');

      // No rule → byte-identical passthrough (drift comparisons rely on this).
      expect(projectLect(eventLect, undefined)).toBe(eventLect);
    });

    it('keeps the dashboard drift badge clean for projected types', async () => {
      await registerPlugin(projectingPlugin());
      await seedTypedDraft('guest', GUEST_LECT);
      const testEnv = registryEnv({ PLUGIN_SECRET: 's3cret' });
      await publishPageToTargets(testEnv, PAGE.id);

      const { draftLectProjector } = await import('../src/features/publish/projection');
      const { withLiveStatus } = await import('../src/features/publish/status');
      const draft = await env.DB.prepare('SELECT * FROM pages WHERE id = ?')
        .bind(PAGE.id)
        .first<Page>();
      const liveMap = await liveMapForDraftPages(testEnv, [draft!]);
      const projectDraft = await draftLectProjector(testEnv);

      // Unprojected comparison would report permanent drift…
      const [naive] = withLiveStatus([draft!], liveMap);
      expect(naive.hasLiveLectDrift).toBe(true);
      // …the projected comparison must not.
      const [projected] = withLiveStatus([draft!], liveMap, projectDraft);
      expect(projected.isPublished).toBe(true);
      expect(projected.hasLiveLectDrift).toBe(false);
    });
  });
});
