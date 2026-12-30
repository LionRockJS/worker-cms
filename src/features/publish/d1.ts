// ============================================================
// D1 publish target — the original publish flow, packaged as an
// adapter. Upserts into the published database's pages /
// page_tags / tags and serves the admin UI's live-state reads.
// ============================================================

import type { LivePageSnapshot, PublishAdapter, PublishContext, PublishSnapshot, PublishedTag } from '../../contracts/publish';
import { abortIf } from '../../core/db/transaction-guard';
import { nextIdSql } from '../../core/db/snapshot-id';

/** Internal projections only: capture taxonomy provenance with the source row,
 * keeping audit-only metadata separate from the caller's returned columns. */
export async function readD1PageSource<T extends { uuid: string; page_type?: string | null }>(
  db: D1DatabaseClient, projection: 'identity' | 'schedule' | 'live' | 'submission' | 'full', where: string, params: unknown[], order = '',
): Promise<{ rows: T[]; provenance: Pick<LivePageSnapshot, 'uuid' | 'page_type' | 'taxonomy_slugs'>[] }> {
  const columns = {
    identity: 'p.uuid, p.page_type',
    schedule: 'p.uuid, p.page_type, p.start, p.end, p.timezone',
    live: 'p.uuid, p.page_type, p.lect, p.weight, p.start, p.end, p.timezone',
    // A site may leave parent_uuid out; page_id is an id of this same database.
    submission: `p.uuid, p.created_at, p.name, p.slug, p.weight, p.start, p.end, p.timezone, p.page_type, p.lect, p.page_id,
      COALESCE(p.parent_uuid, (SELECT parent.uuid FROM pages parent WHERE parent.id = p.page_id)) AS parent_uuid`,
    full: 'p.*',
  }[projection];
  const result = await db.prepare(`SELECT ${columns},
    (SELECT json_group_array(CASE WHEN t.id IS NULL THEN NULL ELSE COALESCE(t.taxonomy_slug, 'default') END)
     FROM page_tags pt LEFT JOIN tags t ON t.id = pt.tag_id WHERE pt.page_id = p.id) AS taxonomy_json
    FROM pages p WHERE ${where} ${order}`).bind(...params).all<T & { taxonomy_json: string }>();
  const provenance: Pick<LivePageSnapshot, 'uuid' | 'page_type' | 'taxonomy_slugs'>[] = [];
  const rows = result.results.map(({ taxonomy_json, ...row }) => {
    const keys: unknown = JSON.parse(taxonomy_json);
    provenance.push({ uuid: row.uuid, page_type: row.page_type,
      taxonomy_slugs: Array.isArray(keys) && keys.every(key => typeof key === 'string' && key.length > 0) ? [...new Set(keys as string[])] : undefined });
    // The reserved query-only column has been removed; SQL owns the projection.
    return row as unknown as T;
  });
  return { rows, provenance };
}

/** Statements per batched round-trip, under D1's 100-statement cap. */
const BATCH_CHUNK = 90;

/** Tags named in one conflict message. */
const MAX_NAMED_CONFLICTS = 3;

/** Another tag in the published database, such as one of another CMS, has the
 *  slug. Nothing was written. The message is shown to the user. */
export class TagSlugConflictError extends Error {
  constructor(conflicts: Array<{ tag: PublishedTag; holder: Pick<PublishedTag, 'uuid' | 'name'> }>) {
    const more = conflicts.length - MAX_NAMED_CONFLICTS;
    super(conflicts.slice(0, MAX_NAMED_CONFLICTS).map(({ tag, holder }) =>
      `the tag "${tag.name}" (${tag.uuid}) has the slug "${tag.slug}", which the published tag "${holder.name}" (${holder.uuid}) already uses`,
    ).join('; ') + (more > 0 ? `; and ${more} more` : ''));
  }
}

/** Wrapped page keys per page for the published copy, or null when no page
 *  type declares sealed fields (see projection.ts publishedPageKeys). */
export type PublishedKeySource = (pages: Array<{ uuid: string; page_type: string | null }>) =>
  Promise<Map<string, Array<{ version: number; wrapped_dek: string }>> | null>;

export function d1Adapter(publishedDb: D1DatabaseClient, pageKeys?: PublishedKeySource): PublishAdapter {
  async function liveRows(where: string, params: string[]): Promise<LivePageSnapshot[]> {
    const source = await readD1PageSource<LivePageSnapshot>(publishedDb, 'live', where, params);
    return source.rows.map((row, index) => ({ ...row, taxonomy_slugs: source.provenance[index].taxonomy_slugs }));
  }

  // Rows are found by uuid. An id is given by this database and stays with its
  // row, so ids are never taken from the drafts (docs/cms-publish-protocol.md 8.2).
  const tagStatement = (tag: PublishedTag, operationId: string | null): D1PreparedStatement => publishedDb.prepare(
    `INSERT INTO tags (id, uuid, name, slug, weight, taxonomy_slug, parent_tag, parent_uuid, lect, last_operation_id)
     VALUES (${nextIdSql('tags')}, ?, ?, ?, ?, ?, (SELECT id FROM tags WHERE uuid = ?), ?, ?, ?)
     ON CONFLICT(uuid) DO UPDATE SET
       name = excluded.name,
       slug = excluded.slug,
       weight = excluded.weight,
       taxonomy_slug = excluded.taxonomy_slug,
       parent_tag = excluded.parent_tag,
       parent_uuid = excluded.parent_uuid,
       lect = excluded.lect,
       last_operation_id = excluded.last_operation_id`,
  ).bind(
    tag.uuid,
    tag.name,
    tag.slug,
    tag.weight,
    tag.taxonomy_slug,
    tag.parent_uuid,
    tag.parent_uuid,
    tag.lect,
    operationId,
  );

  /** Sets the parent id on rows that named one of these as their parent before it was here. */
  const linkChildren = (table: 'pages' | 'tags', uuids: string[]): D1PreparedStatement => {
    const parentId = table === 'pages' ? 'page_id' : 'parent_tag';
    const parent = `(SELECT parent.id FROM ${table} parent WHERE parent.uuid = ${table}.parent_uuid)`;
    return publishedDb.prepare(`UPDATE ${table} SET ${parentId} = ${parent}
      WHERE parent_uuid IN (SELECT value FROM json_each(?)) AND ${parentId} IS NOT ${parent}`).bind(JSON.stringify(uuids));
  };

  /** Runs statements in batches, one round-trip per chunk. */
  const runBatched = async (statements: D1PreparedStatement[]): Promise<void> => {
    for (let index = 0; index < statements.length; index += BATCH_CHUNK) {
      await publishedDb.batch(statements.slice(index, index + BATCH_CHUNK));
    }
  };

  // The W4b R5 marker is written in the same statement as the content, so a
  // lookup that finds it knows that operation's content landed. creator and
  // editors name users of this CMS, so they are not published.
  const pageStatement = (page: PublishSnapshot['page'], operationId: string | null): D1PreparedStatement => publishedDb.prepare(
    `INSERT INTO pages (id, uuid, name, slug, weight, start, end, timezone, page_type, lect, page_id, parent_uuid, last_operation_id)
     VALUES (${nextIdSql('pages')}, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM pages WHERE uuid = ?), ?, ?)
     ON CONFLICT(uuid) DO UPDATE SET
       name = excluded.name,
       slug = excluded.slug,
       weight = excluded.weight,
       start = excluded.start,
       end = excluded.end,
       timezone = excluded.timezone,
       page_type = excluded.page_type,
       lect = excluded.lect,
       page_id = excluded.page_id,
       parent_uuid = excluded.parent_uuid,
       creator = NULL,
       editors = NULL,
       last_operation_id = excluded.last_operation_id`,
  ).bind(
    page.uuid,
    page.name,
    page.slug,
    page.weight,
    page.start,
    page.end,
    page.timezone,
    page.page_type,
    page.lect,
    page.parent_uuid,
    page.parent_uuid,
    operationId,
  );

  const keyStatements = (uuid: string, rows: Array<{ version: number; wrapped_dek: string }>): D1PreparedStatement[] => [
    publishedDb.prepare('DELETE FROM published_page_keys WHERE page_uuid = ?').bind(uuid),
    ...rows.map((row) => publishedDb.prepare('INSERT INTO published_page_keys (page_uuid, version, wrapped_dek) VALUES (?, ?, ?)')
      .bind(uuid, row.version, row.wrapped_dek)),
  ];

  /** Fails, and the page with it, when the tag is not in this database. */
  const linkStatement = (pageUuid: string, tag: PublishSnapshot['tags'][number]): D1PreparedStatement => (
    publishedDb.prepare(`INSERT INTO page_tags (id, uuid, page_id, tag_id, weight) VALUES (${nextIdSql('page_tags')}, ?,
      (SELECT id FROM pages WHERE uuid = ?), (SELECT id FROM tags WHERE uuid = ?), ?)`)
      .bind(tag.uuid, pageUuid, tag.tag_uuid, tag.weight)
  );

  /**
   * Runs groups of statements, packing as many whole groups into each batch as
   * the statement cap allows. A group never straddles two round trips unless it
   * is larger than the cap on its own, so a failure part way through a slice
   * leaves whole pages written or not written — never a page stripped of its
   * tag links and not given them back.
   */
  const runGrouped = async (groups: D1PreparedStatement[][]): Promise<void> => {
    let pending: D1PreparedStatement[] = [];
    for (const group of groups) {
      if (!group.length) continue;
      if (group.length > BATCH_CHUNK) {
        // One page with more links than a batch can hold: flush what we have,
        // then split this group alone (the per-page path split it too).
        await runBatched(pending);
        pending = [];
        await runBatched(group);
        continue;
      }
      if (pending.length + group.length > BATCH_CHUNK) {
        await runBatched(pending);
        pending = [];
      }
      pending.push(...group);
    }
    await runBatched(pending);
  };

  /**
   * Upserts tags by uuid. A slug that belongs to a tag outside this set stops
   * it before anything is written. Within the set a slug can move from one tag
   * to another, so the tag that gives it up lets go of it first.
   */
  const writeTags = async (tags: PublishedTag[], operationId: string | null): Promise<void> => {
    if (!tags.length) return;
    const bySlug = new Map(tags.map((tag) => [tag.slug, tag]));
    const uuids = tags.map((tag) => tag.uuid);
    const { results } = await publishedDb.prepare('SELECT uuid, name, slug FROM tags WHERE slug IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify([...bySlug.keys()])).all<Pick<PublishedTag, 'uuid' | 'name' | 'slug'>>();
    const taken = results.filter((row) => bySlug.get(row.slug)?.uuid !== row.uuid);
    const conflicts = taken.filter((row) => !uuids.includes(row.uuid));
    if (conflicts.length) throw new TagSlugConflictError(conflicts.map((holder) => ({ tag: bySlug.get(holder.slug)!, holder })));
    await runBatched([
      ...(taken.length ? [publishedDb.prepare('UPDATE tags SET slug = uuid WHERE uuid IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(taken.map((row) => row.uuid)))] : []),
      ...tags.map((tag) => tagStatement(tag, operationId)),
      linkChildren('tags', uuids),
    ]);
  };

  /**
   * Writes a whole slice in two phases:
   *
   *   1. the tag catalogue, deduplicated across the slice
   *   2. per page — clear its existing links, upsert the row, link the pages
   *      that waited for it as their parent, insert the links
   *
   * Catalogue first means a reader never sees a link whose tag id resolves to
   * nothing, which is the guarantee the per-page path gives. Grouping phase 2
   * by page means a slice that fails part way is a prefix of published pages,
   * not a page in a half-written state.
   */
  const writeSlice = async (snapshots: PublishSnapshot[], operationId: string | null): Promise<void> => {
    if (!snapshots.length) return;

    // Pages in one slice routinely share tags; a tag only has to be written
    // once, not once per page that links it.
    const catalogue = new Map<string, PublishedTag>();
    for (const { tagCatalogue } of snapshots) {
      for (const tag of tagCatalogue) if (!catalogue.has(tag.uuid)) catalogue.set(tag.uuid, tag);
    }
    await writeTags([...catalogue.values()], operationId);

    // Keys travel with their page, so a page is never live without the keys
    // its sealed values need, nor left with keys it no longer carries values for.
    const keys = await pageKeys?.(snapshots.map(({ page }) => ({ uuid: page.uuid, page_type: page.page_type }))) ?? null;
    await runGrouped(snapshots.map(({ page, tags }) => [
      publishedDb.prepare('DELETE FROM page_tags WHERE page_id = (SELECT id FROM pages WHERE uuid = ?)').bind(page.uuid),
      pageStatement(page, operationId),
      linkChildren('pages', [page.uuid]),
      // A link whose tag is gone from the drafts leads nowhere.
      ...tags.filter((tag) => tag.tag_uuid).map((tag) => linkStatement(page.uuid, tag)),
      ...(keys ? keyStatements(page.uuid, keys.get(page.uuid) ?? []) : []),
    ]));
  };

  const withdraw = async (uuids: string[]): Promise<void> => {
    if (!uuids.length) return;
    const list = JSON.stringify(uuids);
    const named = '(SELECT value FROM json_each(?))';
    await publishedDb.batch([
      ...(await pageKeys?.([]) ? [publishedDb.prepare(`DELETE FROM published_page_keys WHERE page_uuid IN ${named}`).bind(list)] : []),
      publishedDb.prepare(`DELETE FROM page_tags WHERE page_id IN (SELECT id FROM pages WHERE uuid IN ${named})`).bind(list),
      // The children keep the uuid, so they find the page again when it comes
      // back under a new id. A site may have written only the id.
      publishedDb.prepare(`UPDATE pages SET page_id = NULL,
          parent_uuid = COALESCE(parent_uuid, (SELECT parent.uuid FROM pages parent WHERE parent.id = pages.page_id))
        WHERE page_id IS NOT NULL AND (parent_uuid IN ${named}
          OR (parent_uuid IS NULL AND page_id IN (SELECT id FROM pages WHERE uuid IN ${named})))`).bind(list, list),
      publishedDb.prepare(`DELETE FROM pages WHERE uuid IN ${named}`).bind(list),
      abortIf({ DB: publishedDb }, `EXISTS(SELECT 1 FROM pages WHERE uuid IN ${named})`, [list]),
    ]);
  };

  return {
    id: 'd1',
    approvalKey: 'd1',

    async publish(snapshot: PublishSnapshot, context?: PublishContext): Promise<void> {
      await writeSlice([snapshot], context?.operationId ?? null);
    },

    async publishMany(snapshots: PublishSnapshot[], context?: PublishContext): Promise<void> {
      await writeSlice(snapshots, context?.operationId ?? null);
    },

    async unpublish(uuid: string): Promise<void> {
      await withdraw([uuid]);
    },

    unpublishMany: withdraw,

    async publishTags(tags: PublishedTag[], context?: PublishContext): Promise<void> {
      await writeTags(tags, context?.operationId ?? null);
    },

    // Without a uuid this is a removal stored before rows had ids of their own,
    // when a published tag had the id of its draft.
    async removeTag(tagId: number | null, _context?: PublishContext, uuid?: string): Promise<void> {
      const tag = `(SELECT id FROM tags WHERE ${uuid ? 'uuid' : 'id'} = ?)`;
      const key = uuid ?? tagId;
      await publishedDb.batch([
        publishedDb.prepare(`DELETE FROM page_tags WHERE tag_id = ${tag}`).bind(key),
        // A child left pointing at the deleted parent would resolve to nothing;
        // DB.tags clears the same column under its ON DELETE SET NULL.
        publishedDb.prepare(`UPDATE tags SET parent_tag = NULL, parent_uuid = NULL WHERE parent_tag = ${tag}`).bind(key),
        publishedDb.prepare(`DELETE FROM tags WHERE id = ${tag}`).bind(key),
      ]);
    },

    // A tag can be asked for by id as well, for operations stored before that.
    async operationMarkers(kind: 'page' | 'tag', refs: string[]): Promise<Map<string, string | null>> {
      const { results } = await publishedDb.prepare(kind === 'page'
        ? 'SELECT uuid AS item, last_operation_id FROM pages WHERE uuid IN (SELECT value FROM json_each(?))'
        : `SELECT ref.value AS item, tags.last_operation_id FROM json_each(?) ref
           JOIN tags ON tags.uuid = ref.value OR CAST(tags.id AS TEXT) = ref.value`,
      ).bind(JSON.stringify(refs)).all<{ item: string; last_operation_id: string | null }>();
      return new Map(results.map((row) => [row.item, row.last_operation_id]));
    },

    async getLiveLect(uuid: string): Promise<string | null> {
      const row = await publishedDb.prepare('SELECT lect FROM pages WHERE uuid = ?')
        .bind(uuid)
        .first<{ lect: string | null }>();
      return row?.lect ?? null;
    },

    async liveMap(uuids: string[]): Promise<Map<string, LivePageSnapshot>> {
      if (!uuids.length) return new Map();
      const placeholders = uuids.map(() => '?').join(',');
      const pages = await liveRows(`p.uuid IN (${placeholders})`, uuids);
      return new Map(pages.map((page) => [page.uuid, page]));
    },

    async listLiveByTypes(pageTypes: string[]): Promise<LivePageSnapshot[]> {
      if (!pageTypes.length) return [];
      const placeholders = pageTypes.map(() => '?').join(',');
      return liveRows(`p.page_type IN (${placeholders})`, pageTypes);
    },
  };
}
