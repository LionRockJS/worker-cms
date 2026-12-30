import { numberedSlug } from '../../http/slugs';
import type { PageAccessFilter } from '../../auth/access/page-access';
import type { Page, Tag, Taxonomy } from '../../../types';
import { recordPageReads } from '../../compliance/audit/access-log';
import { num } from '../../http/forms';
import { countPageMetadata } from './count-metadata';

export interface DashboardListResult {
  results: Page[];
  pagination: {
    total: number;
    totalPages: number;
    currentPage: number;
    limit: number;
  };
}

/**
 * Returns a draft-page slug guaranteed not to collide with another draft page,
 * appending `-2`, `-3`, … to the desired slug until it is free. Pass the page's
 * own id as `excludeId` on update so it doesn't collide with itself.
 */
export async function ensureUniqueDraftSlug(
  db: D1DatabaseClient,
  slug: string,
  excludeId?: number,
): Promise<string> {
  let candidate = slug.slice(0, 200);
  let suffix = 2;
  while (
    await db
      .prepare('SELECT 1 FROM pages WHERE slug = ? AND (? IS NULL OR id != ?) LIMIT 1')
      .bind(candidate, excludeId ?? null, excludeId ?? null)
      .first()
  ) {
    candidate = numberedSlug(slug, suffix);
    suffix += 1;
  }
  return candidate;
}

/** Every draft slug equal to a base, or a base followed by `-` and more. */
export async function existingSlugSet(db: D1DatabaseClient, baseSlugs: string[]): Promise<Set<string>> {
  // Suffixes up to a safe integer can replace the last 17 characters.
  // Include shortened prefixes in the indexed range scan as well.
  const bases = [...new Set(baseSlugs.flatMap(raw => {
    const base = raw.slice(0, 200);
    const keys = [base];
    for (let n = 198; n >= 183 && n < base.length; n--) keys.push(base.slice(0, n));
    return keys;
  }))];
  const out = new Set<string>();
  for (let index = 0; index < bases.length; index += 25) {
    const chunk = bases.slice(index, index + 25);
    // D1 caps LIKE/GLOB patterns at 50 bytes, which is shorter than a valid
    // generated slug (for example a shipment EDM subject). Use an indexed
    // lexical range for the `<base>-*` suffixes instead. Slugs contain only
    // [a-z0-9-], so `.` is the exclusive upper bound immediately after `-`.
    const where = chunk.map(() => '(slug = ? OR (slug >= ? AND slug < ?))').join(' OR ');
    const params = chunk.flatMap((base) => [base, `${base}-`, `${base}.`]);
    const rows = await db.prepare(`SELECT slug FROM pages WHERE ${where}`)
      .bind(...params)
      .all<{ slug: string }>();
    for (const row of rows.results) out.add(row.slug);
  }
  return out;
}

export function allocateSlug(baseSlug: string, used: Set<string>): string {
  let candidate = baseSlug.slice(0, 200);
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = numberedSlug(baseSlug, suffix);
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Slugs for pages about to become drafts, by uuid. A page keeps its slug unless
 * a draft, or an earlier page of the same set, has it; then it gets a suffix.
 */
export async function freeDraftSlugs(
  db: D1DatabaseClient,
  pages: Array<{ uuid: string; slug: string }>,
): Promise<Map<string, string>> {
  const taken = await db.prepare(`SELECT slug FROM pages WHERE slug IN (SELECT value FROM json_each(?))
    AND uuid NOT IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(pages.map(page => page.slug)), JSON.stringify(pages.map(page => page.uuid)))
    .all<{ slug: string }>();
  const used = new Set(taken.results.map(row => row.slug));
  const slugs = new Map<string, string>();
  const clashing = pages.filter(({ uuid, slug }) => {
    if (used.has(slug)) return true;
    used.add(slug);
    slugs.set(uuid, slug);
    return false;
  });
  if (clashing.length) {
    for (const slug of await existingSlugSet(db, clashing.map(page => page.slug))) used.add(slug);
    for (const { uuid, slug } of clashing) slugs.set(uuid, allocateSlug(slug, used));
  }
  return slugs;
}

export async function parentPageOption(db: D1DatabaseClient, pageId: string | number | null | undefined): Promise<Page[]> {
  const id = num(pageId, 0);
  if (!id) return [];
  const page = await db.prepare('SELECT id, name, slug, page_type FROM pages WHERE id = ?')
    .bind(id)
    .first<Page>();
  if (page) recordPageReads('page.parent-option', [page]);
  return page ? [page] : [];
}

/**
 * Resolves a submitted parent-page id to one that actually exists, or null.
 *
 * DB.pages.page_id carries no foreign key (it mirrors PUBLISHED_DB.pages), so
 * the database no longer rejects a parent that was deleted between rendering the
 * form and submitting it, or one supplied by a hand-made POST. Storing a
 * dangling id is harmless to read but makes the page look parented in data
 * while showing no parent in the UI, so resolve it at the point of write.
 */
export async function resolveParentPageId(
  db: D1DatabaseClient,
  pageId: string | number | null | undefined,
): Promise<number | null> {
  const id = num(pageId, 0);
  if (!id) return null;
  const parent = await db.prepare('SELECT id FROM pages WHERE id = ?')
    .bind(id)
    .first<{ id: number }>();
  return parent?.id ?? null;
}

// Preflight for interactive edits. Migration 0032 also checks the final
// graph at commit, including imports and concurrent moves.
export async function wouldLoop(db: D1DatabaseClient, child: number, parent: number): Promise<boolean> {
  return !!await db.prepare(`WITH RECURSIVE ancestors(id) AS (
    SELECT ? UNION
    SELECT COALESCE(p.page_id, (SELECT id FROM pages WHERE uuid = p.parent_uuid))
    FROM pages p JOIN ancestors a ON p.id = a.id
  ) SELECT 1 FROM ancestors WHERE id = ? LIMIT 1`).bind(parent, child).first();
}

export async function editorTaxonomy(db: D1DatabaseClient): Promise<{ tags: Tag[]; taxonomies: Taxonomy[] }> {
  const [tags, taxonomies] = await Promise.all([
    db.prepare('SELECT * FROM tags ORDER BY weight ASC, name ASC').all<Tag>(),
    db.prepare('SELECT * FROM taxonomies ORDER BY name ASC').all<Taxonomy>(),
  ]);
  return {
    tags: tags.results,
    taxonomies: taxonomies.results,
  };
}

export async function savePageVersion(
  db: D1DatabaseClient,
  pageId: number,
  lect: string | null,
  action: string | null,
): Promise<number> {
  const result = await db.prepare(
    `INSERT INTO page_versions (page_id, lect, action) VALUES (?, ?, ?)`,
  )
    .bind(pageId, lect, action)
    .run();
  const row = await db.prepare('SELECT id FROM page_versions WHERE rowid = ?')
    .bind(result.meta.last_row_id)
    .first<{ id: number }>();
  return row!.id;
}

export async function listDashboardDraftPages(
  db: D1DatabaseClient,
  options: { pageType?: string; page: number; limit: number; access?: PageAccessFilter },
): Promise<DashboardListResult> {
  const whereSql = `WHERE ${options.pageType ? 'page_type = ? AND ' : ''}${options.access?.sql ?? '1'}`;
  const baseParams = [...(options.pageType ? [options.pageType] : []), ...(options.access?.args ?? [])];
  const total = await countPageMetadata(db, whereSql.replace(/^WHERE\s+/, ''), baseParams, { types: options.pageType ? [options.pageType] : undefined });
  const totalPages = Math.max(1, Math.ceil(total / options.limit));
  const currentPage = Math.min(options.page, totalPages);
  const currentOffset = (currentPage - 1) * options.limit;

  const pages = await db.prepare(
    `SELECT p.* FROM pages p ${whereSql}
     ORDER BY weight ASC, name ASC, id ASC
     LIMIT ? OFFSET ?`,
  )
    .bind(...baseParams, options.limit, currentOffset)
    .all<Page>();

  return {
    results: pages.results,
    pagination: {
      total,
      totalPages,
      currentPage,
      limit: options.limit,
    },
  };
}

export async function listDashboardDraftPageUuids(
  db: D1DatabaseClient,
  options: { pageType?: string; access?: PageAccessFilter } = {},
): Promise<string[]> {
  const whereSql = `WHERE ${options.pageType ? 'page_type = ? AND ' : ''}${options.access?.sql ?? '1'}`;
  const params = [...(options.pageType ? [options.pageType] : []), ...(options.access?.args ?? [])];
  const pages = await db.prepare(
    `SELECT uuid FROM pages p ${whereSql}
     ORDER BY weight ASC, name ASC, id ASC`,
  )
    .bind(...params)
    .all<{ uuid: string }>();
  return pages.results.map((page) => page.uuid);
}

export async function listDashboardDraftPagesByUuids(
  db: D1DatabaseClient,
  uuids: string[],
  options: { pageType?: string; access?: PageAccessFilter } = {},
): Promise<Page[]> {
  if (!uuids.length) return [];
  const placeholders = uuids.map(() => '?').join(',');
  const pageTypeSql = options.pageType ? ' AND page_type = ?' : '';
  const params = [...uuids, ...(options.pageType ? [options.pageType] : []), ...(options.access?.args ?? [])];
  const pages = await db.prepare(
    `SELECT p.* FROM pages p
     WHERE uuid IN (${placeholders})${pageTypeSql} AND ${options.access?.sql ?? '1'}`,
  )
    .bind(...params)
    .all<Page>();
  return pages.results;
}

/** Draft rows for `ids`, in the order given, skipping ids that no longer exist. */
export async function draftPagesByIds(db: D1DatabaseClient, ids: number[], access?: PageAccessFilter): Promise<Page[]> {
  const pages: Page[] = [];
  for (const chunk of chunks(ids)) {
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db.prepare(`SELECT p.* FROM pages p WHERE id IN (${placeholders}) AND ${access?.sql ?? '1'}`)
      .bind(...chunk, ...(access?.args ?? []))
      .all<Page>();
    pages.push(...rows.results);
  }
  const byId = new Map(pages.map((page) => [page.id, page]));
  return ids.map((id) => byId.get(id)).filter((page): page is Page => !!page);
}

function chunks<T>(values: T[], size = 90): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}
