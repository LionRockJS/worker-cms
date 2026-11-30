import type { Env } from '../../../types';
import { requestContext } from '../../http/request-context';
import { classFor, failsClosed, retentionClassFor, type DataClass, type DataClassMap } from '../classification/model';
import { resolveDataClasses } from '../classification/resolve';
import { inventoried } from '../regulated/profile';
import { pageSensitivityFloors, typeSensitivityFloors } from '../classification/sensitivity-floors';
import type { AuditActor, AuditRow, PendingRead } from './types';

/** Bound each evidence row, preserving larger identifier sets in linked parts. */
const TARGET_ID_CAP = 100;

/**
 * A stable, non-reversible token for a set of search criteria. The terms
 * themselves are never stored — in a CMS holding regulated data a search string
 * is frequently the identifier being searched for.
 */
export async function queryFingerprint(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function rowFor(read: PendingRead, dataClass: 'pii' | 'phi'): AuditRow {
  const single = read.ids.length === 1 && read.count === 1;
  return {
    action: read.action,
    eventClass: read.eventClass ?? 'read',
    dataClass,
    retentionClass: retentionClassFor(dataClass),
    outcome: 'success',
    targetType: read.targetType,
    targetId: single ? read.ids[0] : null,
    targetIds: single ? null : read.ids.slice(0, TARGET_ID_CAP),
    targetCount: read.count,
    containerKey: read.key,
    queryFingerprint: read.queryFingerprint ?? null,
    detail: read.detail ?? null,
  };
}

/** Build the same classified evidence for HTTP and background work. */
export async function prepareReadAudits(env: Env, pending: PendingRead[], fallbackActor: AuditActor, fresh = false, policy?: DataClassMap) {
  const classes = policy ?? await resolveDataClasses(env, fresh);
  if (!classes.ok) throw new Error('Classification unavailable');
  // A tag association can itself be PHI even when the page type is public.
  // Expand before the output ID cap so later results are not silently missed.
  const reads: PendingRead[] = [];
  type FloorSource = Parameters<typeof pageSensitivityFloors>[2];
  const sourceFor = (read: PendingRead): FloorSource => read.kind !== 'page_type' ? undefined : read.targetType === 'page' ? (read.action.startsWith('page.trash') ? 'trash_pages' : 'pages')
    : read.targetType === 'page_version' ? 'page_versions' : ['published_page', 'live_page'].includes(read.targetType) ? 'uuid' : undefined;
  const sourceIds = new Map<Exclude<FloorSource, undefined>, Set<string>>();
  for (const read of pending) {
    const source = sourceFor(read);
    if (source && !read.ids.every(id => read.uuidById?.[id])) sourceIds.set(source, new Set([...(sourceIds.get(source) ?? []), ...read.ids]));
    if (read.uuidById) sourceIds.set('uuid', new Set([...(sourceIds.get('uuid') ?? []), ...Object.values(read.uuidById)]));
  }
  const bySource = new Map<FloorSource, Map<string, DataClass>>();
  for (const [source, ids] of sourceIds) bySource.set(source, await pageSensitivityFloors(env, [...ids], source));
  const queries = pending.filter(read => read.kind === 'page_type' && read.targetType === 'query');
  const typeFloors = await typeSensitivityFloors(env, queries.filter(read => !read.action.startsWith('page.trash')).map(read => read.key));
  const trashFloors = await typeSensitivityFloors(env, queries.filter(read => read.action.startsWith('page.trash')).map(read => read.key), true);
  for (const read of pending) {
    if (read.kind === 'page_type' && read.targetType === 'query') {
      const floor = (read.action.startsWith('page.trash') ? trashFloors : typeFloors).get(read.key);
      reads.push({ ...read, minimumClass: floor === 'phi' || read.minimumClass === 'phi' ? 'phi' : floor ?? read.minimumClass });
      continue;
    }
    const source = sourceFor(read);
    if (!source || !read.ids.length) { reads.push(read); continue; }
    const floors = bySource.get(source) ?? new Map<string, DataClass>();
    const hasUuidFloor = Object.values(read.uuidById ?? {}).some(uuid => bySource.get('uuid')?.has(uuid));
    if (!floors.size && !hasUuidFloor) { reads.push(read); continue; }
    if (read.count !== read.ids.length) throw new Error('Floored read identifier manifest incomplete');
    const partitions = new Map<DataClass | undefined, string[]>();
    for (const id of read.ids) {
      const uuidFloor = read.uuidById?.[id] ? bySource.get('uuid')?.get(read.uuidById[id]) : undefined;
      const floor = floors.get(id) === 'phi' || uuidFloor === 'phi' ? 'phi' : floors.get(id) ?? uuidFloor;
      const minimum = floor === 'phi' || read.minimumClass === 'phi' ? 'phi' : floor ?? read.minimumClass;
      const ids = partitions.get(minimum) ?? []; ids.push(id); partitions.set(minimum, ids);
    }
    for (const [minimumClass, ids] of partitions) reads.push({ ...read, ids, count: ids.length, minimumClass });
  }
  if (env.REGULATED_MODE === 'true' || [...classes.exact.keys()].some(key => key.startsWith('taxonomy:'))) {
    for (const read of pending) {
      if (read.kind !== 'page_type' || !['page', 'published_page'].includes(read.targetType) || !read.ids.length) continue;
      const published = read.targetType === 'published_page';
      const db = published ? env.PUBLISHED_DB : env.DB;
      if (!db) throw new Error('Page classification source unavailable');
      const links = await db.prepare(`SELECT DISTINCT ${published ? 'p.uuid' : 'pt.page_id'} AS page_id, t.taxonomy_slug, t.id AS tag_id
        FROM ${read.action.startsWith('page.trash') ? 'trash_page_tags' : 'page_tags'} pt LEFT JOIN tags t ON t.id = pt.tag_id
        ${published ? 'JOIN pages p ON p.id = pt.page_id' : ''}
        WHERE ${published ? 'p.uuid' : 'pt.page_id'} IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(read.ids))
        .all<{ page_id: number | string; taxonomy_slug: string | null; tag_id: number | null }>();
      const groups = new Map<string, Set<string>>();
      for (const link of links.results) {
        if (link.tag_id === null) throw new Error('Page taxonomy source unavailable');
        const key = link.taxonomy_slug ?? 'default';
        if (!inventoried(env, 'taxonomy', key)) throw new Error('Taxonomy not inventoried');
        if (!classFor(classes, 'taxonomy', key)) continue;
        const ids = groups.get(key) ?? new Set<string>();
        ids.add(String(link.page_id));
        groups.set(key, ids);
      }
      for (const [key, ids] of groups) reads.push({ ...read, kind: 'taxonomy', key, ids: [...ids], count: ids.size });
    }
  }
  // Keep attribution per event: a request can contain more than one actor.
  const groups = new Map<string, { actor: AuditActor; rows: AuditRow[]; strict: boolean }>();
  for (const read of reads) {
    if (!inventoried(env, read.kind, read.key)) throw new Error('Container not inventoried');
    const policyClass = classFor(classes, read.kind, read.key);
    const dataClass = policyClass === 'phi' || read.minimumClass === 'phi' ? 'phi' : policyClass ?? read.minimumClass;
    if (!dataClass) continue;
    if (read.eventClass === 'export' && read.targetType !== 'query' && read.count !== read.ids.length) {
      throw new Error('Export identifier manifest incomplete');
    }
    const actor = read.actor ?? requestContext.getStore()?.readActor ?? fallbackActor;
    const key = JSON.stringify(actor);
    let group = groups.get(key);
    if (!group) {
      group = { actor, rows: [], strict: false };
      groups.set(key, group);
    }
    if (read.ids.length > TARGET_ID_CAP) {
      // Keep every classified identifier without an unbounded audit row.
      // Each chunk contributes its own count, so monitoring totals stay correct.
      const manifestId = crypto.randomUUID();
      const parts = Math.ceil(read.ids.length / TARGET_ID_CAP);
      for (let offset = 0; offset < read.ids.length; offset += TARGET_ID_CAP) {
        const ids = read.ids.slice(offset, offset + TARGET_ID_CAP);
        const extra = offset + TARGET_ID_CAP >= read.ids.length ? Math.max(0, read.count - read.ids.length) : 0;
        group.rows.push(rowFor({ ...read, ids, count: ids.length + extra, detail: { ...read.detail,
          manifest_id: manifestId, manifest_part: offset / TARGET_ID_CAP + 1, manifest_parts: parts,
          manifest_id_count: read.ids.length, manifest_target_count: read.count, manifest_complete: read.ids.length === read.count,
        } }, dataClass));
      }
    } else group.rows.push(rowFor(read, dataClass));
    group.strict ||= failsClosed(dataClass);
  }
  return [...groups.values()];
}
