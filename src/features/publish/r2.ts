// ============================================================
// R2 publish target — materializes published content as static
// JSON objects so a bucket (optionally fronted by a custom
// domain / CDN) can serve the site with no database at all.
//
// Layout inside the bucket (under an optional key prefix):
//   pages/<uuid>.json  full page snapshot, lect parsed to JSON
//   index.json         light listing of every live page
//
// Writes are last-publish-wins; concurrent publishes can race on
// index.json, which self-heals on the next publish/unpublish.
// ============================================================

import type { LivePageSnapshot, PublishAdapter, PublishContext, PublishSnapshot } from '../../contracts/publish';
import { safeParseLect } from '../../core/pages/lect/storage';
import { ReadAuditUnavailableError } from '../../core/compliance/audit/access-log';

interface IndexEntry {
  uuid: string;
  name: string;
  slug: string;
  page_type: string | null;
  weight: number;
  published_at: string;
}

interface PublishIndex {
  generated_at: string;
  pages: IndexEntry[];
}

const JSON_HEADERS = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };

export function r2Adapter(bucket: R2Bucket, prefix = ''): PublishAdapter {
  const pageKey = (uuid: string) => `${prefix}pages/${uuid}.json`;
  const indexKey = `${prefix}index.json`;

  async function readIndex(): Promise<PublishIndex> {
    const object = await bucket.get(indexKey);
    if (!object) return { generated_at: new Date().toISOString(), pages: [] };
    try {
      return (await object.json()) as PublishIndex;
    } catch {
      return { generated_at: new Date().toISOString(), pages: [] };
    }
  }

  async function writeIndex(pages: IndexEntry[]): Promise<void> {
    const index: PublishIndex = { generated_at: new Date().toISOString(), pages };
    await bucket.put(indexKey, JSON.stringify(index), JSON_HEADERS);
  }

  async function readPage(uuid: string): Promise<Record<string, unknown> | null> {
    const object = await bucket.get(pageKey(uuid));
    if (!object) return null;
    try {
      const document: unknown = await object.json();
      if (!document || typeof document !== 'object' || Array.isArray(document)) throw new ReadAuditUnavailableError();
      return document as Record<string, unknown>;
    } catch {
      throw new ReadAuditUnavailableError();
    }
  }

  async function liveMap(uuids: string[]): Promise<Map<string, LivePageSnapshot>> {
    const entries = await Promise.all(
      uuids.map(async (uuid): Promise<[string, LivePageSnapshot] | null> => {
        const document = await readPage(uuid);
        if (!document) return null;
        const tags = document.tags;
        const taxonomySlugs = Array.isArray(tags) && tags.every(tag => tag && typeof tag === 'object'
          && (tag.taxonomy_slug === null || typeof tag.taxonomy_slug === 'string' && tag.taxonomy_slug.length > 0))
          ? [...new Set(tags.map(tag => tag.taxonomy_slug ?? 'default'))] as string[] : undefined;
        return [uuid, {
          uuid,
          ...(document.page_type === null || typeof document.page_type === 'string' ? { page_type: document.page_type } : {}),
          taxonomy_slugs: taxonomySlugs,
          lect: document.lect === undefined || document.lect === null ? null : JSON.stringify(document.lect),
          weight: typeof document.weight === 'number' ? document.weight : 0,
          start: typeof document.start === 'string' ? document.start : null,
          end: typeof document.end === 'string' ? document.end : null,
          timezone: typeof document.timezone === 'string' ? document.timezone : null,
        }];
      }),
    );
    return new Map(entries.filter((entry): entry is [string, LivePageSnapshot] => entry !== null));
  }

  /** The self-contained JSON object a reader fetches for one page. */
  function pageDocument({ page, tags, tagCatalogue, publishedAt }: PublishSnapshot): Record<string, unknown> {
    const catalogue = new Map(tagCatalogue.map(tag => [tag.id, tag]));
    return {
      uuid: page.uuid,
      name: page.name,
      slug: page.slug,
      weight: page.weight,
      start: page.start,
      end: page.end,
      timezone: page.timezone,
      page_type: page.page_type,
      parent_uuid: page.parent_uuid,
      lect: safeParseLect(page.lect),
      tags: tags.map((tag) => ({ uuid: tag.uuid, tag_id: tag.tag_id, tag_uuid: tag.tag_uuid, weight: tag.weight, slug: tag.slug, name: tag.name,
        taxonomy_slug: catalogue.get(tag.tag_id)?.taxonomy_slug })),
      published_at: publishedAt,
    };
  }

  /** That page's line in the listing every reader starts from. */
  function indexEntry({ page, publishedAt }: PublishSnapshot): IndexEntry {
    return {
      uuid: page.uuid,
      name: page.name,
      slug: page.slug,
      page_type: page.page_type,
      weight: page.weight,
      published_at: publishedAt,
    };
  }

  async function publishSlice(snapshots: PublishSnapshot[], context?: PublishContext): Promise<void> {
    if (!snapshots.length) return;
    // W4b R5: the operation id rides on each page object's metadata.
    const options = context?.operationId
      ? { ...JSON_HEADERS, customMetadata: { operationId: context.operationId } } : JSON_HEADERS;
    // The page objects are the payload — one PUT each is irreducible. The index
    // is not: read-modify-writing it per page moved the entire live listing
    // across the wire twice for every page in the slice, so a bulk publish cost
    // O(slice x site). Once for the whole slice is enough.
    await Promise.all(snapshots.map((snapshot) => bucket.put(
      pageKey(snapshot.page.uuid),
      JSON.stringify(pageDocument(snapshot)),
      options,
    )));

    const entries = snapshots.map(indexEntry);
    const replacing = new Set(entries.map((entry) => entry.uuid));
    const index = await readIndex();
    await writeIndex([...index.pages.filter((existing) => !replacing.has(existing.uuid)), ...entries]);
  }

  return {
    id: 'r2',
    approvalKey: 'r2',

    async publish(snapshot: PublishSnapshot, context?: PublishContext): Promise<void> {
      await publishSlice([snapshot], context);
    },

    publishMany: publishSlice,

    async unpublish(uuid: string): Promise<void> {
      await bucket.delete(pageKey(uuid));
      const index = await readIndex();
      await writeIndex(index.pages.filter((existing) => existing.uuid !== uuid));
    },

    async unpublishMany(uuids: string[]): Promise<void> {
      const unique = Array.from(new Set(uuids));
      if (!unique.length) return;
      // R2 delete takes up to 1000 keys per call; rewrite the index just once.
      for (let index = 0; index < unique.length; index += 1000) {
        await bucket.delete(unique.slice(index, index + 1000).map(pageKey));
      }
      const removing = new Set(unique);
      const index = await readIndex();
      await writeIndex(index.pages.filter((existing) => !removing.has(existing.uuid)));
    },

    // A page counts as fully published only when its object and its index
    // entry both exist, and as removed only when neither does: either write
    // can be lost on its own, and the half-done state must not read as done.
    async operationMarkers(kind: 'page' | 'tag', ids: string[]): Promise<Map<string, string | null>> {
      const markers = new Map<string, string | null>();
      if (kind !== 'page' || !ids.length) return markers;
      const listed = new Set((await readIndex()).pages.map((entry) => entry.uuid));
      await Promise.all(ids.map(async (uuid) => {
        const object = await bucket.head(pageKey(uuid));
        if (object && listed.has(uuid)) markers.set(uuid, object.customMetadata?.operationId ?? null);
        else if (object || listed.has(uuid)) markers.set(uuid, null);
      }));
      return markers;
    },

    // removeTag is intentionally omitted: rewriting every page object on tag
    // deletion is unbounded; stale tag links clear when a page republishes.

    async getLiveLect(uuid: string): Promise<string | null> {
      const document = await readPage(uuid);
      if (!document || document.lect === undefined || document.lect === null) return null;
      return JSON.stringify(document.lect);
    },

    liveMap,

    async listLiveByTypes(pageTypes: string[]): Promise<LivePageSnapshot[]> {
      const index = await readIndex();
      const uuids = index.pages
        .filter((entry) => pageTypes.includes(entry.page_type ?? ''))
        .map((entry) => entry.uuid);
      return Array.from((await liveMap(uuids)).values());
    },
  };
}
