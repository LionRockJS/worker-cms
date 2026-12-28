import { classAtLevel, classLevel, isClassLevel, type ContainerKind, type DataClass } from '../../compliance/classification/model';
import { json, snapshotRows, snapshotStatement, type Row } from '../../db/bounded-mutation';
import type { AppContext } from '../../http/context';

interface RelatedRowProjection {
  kind: 'content' | 'association';
  linkFields: string[];
  tagFields: string[];
}

/** Link, taxonomy and floor reads share one protected batch. The editor also
 *  reads the version IDs and only needs tag membership from the link rows. */
export async function readRelatedRows(
  c: AppContext,
  policyGuard: () => D1PreparedStatement,
  pageId: number | null,
  uuid: string | null,
  tagIds: number[],
  projection: RelatedRowProjection,
) {
  const db = c.env.DB;
  const { linkFields, tagFields } = projection;
  const tagWhere = 'id IN (SELECT value FROM json_each(?)) OR id IN (SELECT tag_id FROM page_tags WHERE page_id=?)';
  const [, linkResult, tagResult, floorResult, versionResult] = await db.batch([
    policyGuard(),
    snapshotStatement(c, 'page_tags', linkFields, 'page_id=?', [pageId]),
    snapshotStatement(c, 'tags', tagFields, tagWhere, [json(tagIds), pageId]),
    db.prepare('SELECT level FROM page_sensitivity_floors WHERE uuid=?').bind(uuid),
    ...(projection.kind === 'content' ? [db.prepare('SELECT id FROM page_versions WHERE page_id=? ORDER BY id LIMIT 5001').bind(pageId)] : []),
  ]);
  const versionIds = (versionResult?.results as Array<{ id: number }> | undefined)?.map(row => row.id) ?? [];
  if (versionIds.length > 5000) throw new Error('Content manifest requires review');
  const floor = (floorResult.results[0] as { level: number } | undefined)?.level ?? null;
  if (floor !== null && !isClassLevel(floor)) throw new Error('Invalid page sensitivity floor');
  return {
    links: snapshotRows<Row>(linkFields, linkResult.results[0] as { snapshot: string }),
    tags: snapshotRows<Row>(tagFields, tagResult.results[0] as { snapshot: string }),
    floor, versionIds,
  };
}

export function pageContainers(pageType: string, tags: Row[]): Array<[ContainerKind, string]> {
  return [['page_type', pageType], ...tags.map(tag => ['taxonomy', String(tag.taxonomy_slug ?? 'default')] as [ContainerKind, string])];
}

export function pageRead(action: string, page: { id: number; uuid: string; page_type?: string | null }) {
  const id = String(page.id);
  return { action, kind: 'page_type' as const, key: page.page_type ?? 'default', targetType: 'page',
    ids: [id], count: 1, uuidById: page.uuid ? { [id]: page.uuid } : {} };
}

export function sensitivityLevel(dataClass: DataClass | 'none'): number {
  return classLevel(dataClass);
}

export function retainedFloorClasses(floor: number | null): DataClass[] {
  const dataClass = classAtLevel(floor);
  return dataClass ? [dataClass] : [];
}
