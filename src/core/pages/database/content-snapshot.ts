import type { Page } from '../../../types';
import { pageAccessGuard, pageAllowed } from '../../auth/access/page-access';
import type { DataClass } from '../../compliance/classification/model';
import type { SnapshotSource } from '../../compliance/evidence/audited-mutation/contracts';
import { json } from '../../db/bounded-mutation';
import { abortIf } from '../../db/transaction-guard';
import { pageContainers, pageRead, readRelatedRows, retainedFloorClasses, sensitivityLevel } from './snapshot-policy';

export const DRAFT_CONTENT_FIELDS = ['name', 'slug', 'weight', 'start', 'end', 'timezone', 'page_type', 'lect', 'page_id', 'creator', 'editors'] as const;
export type DraftContent = Pick<Page, typeof DRAFT_CONTENT_FIELDS[number]>;
const CONTENT_PAGE = ['uuid', 'created_at', 'updated_at', ...DRAFT_CONTENT_FIELDS] as const;

type ContentOptions = { changesWindow?: boolean; readAction: string; extraTagIds?: unknown[] };

interface ContentPageAggregate {
  versionIds: number[];
  linkCount: number;
  targetTags: number[];
  expectHistory(remaining: number[]): D1PreparedStatement[];
  expectSave(final: {
    uuid: string;
    content: DraftContent;
    versionUuid: string;
    versionAction: string;
    dataClass: DataClass | 'none';
  }): D1PreparedStatement[];
}

/** Draft routes supply the row they planned against, so a stale working copy
 *  still fails admission even if the page changed before the source loaded. */
export function contentSnapshot(before: Page | null, options: ContentOptions): SnapshotSource<ContentPageAggregate | 'denied'> {
  return {
    async load({ c, authority, policyGuard }) {
      const env = c.env;
      const actor = c.get('user');
      const legacy = authority.permissions.has('content:write');
      if ((options.changesWindow && !authority.permissions.has('content:publish')) ||
          (before && !await pageAllowed(env, actor, before.id, 'write', legacy))) {
        return { value: 'denied', classify: [], reads: [], guards: () => [] };
      }

      const selected = options.extraTagIds && [...new Set(options.extraTagIds.map(Number).filter(Number.isFinite))];
      if ((selected?.length ?? 0) > 5000) throw new Error('Content tag manifest requires review');
      if (selected?.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Invalid content tags');
      const { links, tags, floor, versionIds } = await readRelatedRows(c, policyGuard, before?.id ?? null, before?.uuid ?? null, selected ?? [], {
        kind: 'content', linkFields: ['tag_id'], tagFields: ['id', 'taxonomy_slug'],
      });
      const oldTags = links.map(link => Number(link.tag_id));
      const targetTags = selected ?? oldTags;
      const tagIds = new Set(tags.map(tag => tag.id));
      if (targetTags.some(id => !tagIds.has(id))) throw new Error('Content tag unavailable');

      const pageUnchanged = (page: Page) => abortIf(env, `NOT EXISTS (SELECT 1 FROM pages WHERE id=? AND ${CONTENT_PAGE.map(f => `${f} IS ?`).join(' AND ')})`,
        [page.id, ...CONTENT_PAGE.map(f => page[f])]);
      const linksMatch = (uuid: string, ids: number[]) => abortIf(env, `(SELECT json_group_array(tag_id) FROM (
        SELECT tag_id FROM page_tags WHERE page_id=(SELECT id FROM pages WHERE uuid=?) ORDER BY tag_id)) IS NOT ?`,
      [uuid, json([...ids].sort((a, b) => a - b))]);
      const floorUnchanged = (uuid: string) => abortIf(env, '(SELECT level FROM page_sensitivity_floors WHERE uuid=?) IS NOT ?', [uuid, floor]);
      const versionsMatch = (pageId: number, ids: number[]) => abortIf(env, `(SELECT COUNT(*) FROM page_versions WHERE page_id=?)<>?
        OR EXISTS (SELECT 1 FROM page_versions WHERE page_id=? AND id NOT IN (SELECT value FROM json_each(?)))`,
      [pageId, ids.length, pageId, json(ids)]);
      const tagsUnchanged = () => abortIf(env, `EXISTS (SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (
        SELECT 1 FROM tags WHERE id=json_extract(e.value,'$.id') AND taxonomy_slug IS json_extract(e.value,'$.taxonomy_slug')))`, [json(tags)]);
      const accessGuard = (uuid: string) => pageAccessGuard(env, actor, [uuid], legacy);
      const existingGuards = (page: Page) => [pageUnchanged(page), linksMatch(page.uuid, oldTags), floorUnchanged(page.uuid)];
      const classify = pageContainers(before?.page_type ?? 'default', tags);

      return {
        value: {
          versionIds, linkCount: links.length, targetTags,
          expectHistory: remaining => {
            if (!before) throw new Error('Content history has no page');
            return [...existingGuards(before), versionsMatch(before.id, remaining)];
          },
          expectSave: ({ uuid, content, versionUuid, versionAction, dataClass }) => [
            ...(!before && content.creator ? [abortIf(env, `NOT EXISTS (SELECT 1 FROM page_access_policies
              WHERE page_uuid=? AND owner_id=? AND enabled=1 AND mode=600 AND group_role IS NULL AND revision=1)`, [uuid, content.creator])] : []),
            ...(before ? [accessGuard(uuid)] : []),
            abortIf(env, `NOT EXISTS (SELECT 1 FROM pages WHERE uuid=? AND ${DRAFT_CONTENT_FIELDS.map(f => `${f} IS ?`).join(' AND ')})`,
              [uuid, ...DRAFT_CONTENT_FIELDS.map(f => content[f])]),
            linksMatch(uuid, targetTags),
            tagsUnchanged(),
            abortIf(env, `NOT EXISTS (SELECT 1 FROM page_versions v JOIN pages p ON p.id=v.page_id
                WHERE p.uuid=? AND v.uuid=? AND v.lect IS ? AND v.action=? AND v.id BETWEEN 1 AND 9007199254740991)
              OR (SELECT COUNT(*) FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE uuid=?))<>?
              OR EXISTS (SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (
                SELECT 1 FROM page_versions WHERE id=e.value AND page_id=(SELECT id FROM pages WHERE uuid=?)))`,
            [uuid, versionUuid, content.lect, versionAction, uuid, versionIds.length + 1, json(versionIds), uuid]),
            abortIf(env, `COALESCE((SELECT level FROM page_sensitivity_floors WHERE uuid=?),0)<?
              OR COALESCE((SELECT level FROM page_sensitivity_floors WHERE uuid=?),0)>?
              OR (? IS NOT NULL AND (SELECT id FROM pages WHERE uuid=?) IS NOT ?)`,
            [uuid, floor ?? 0, uuid, sensitivityLevel(dataClass), before?.id ?? null, uuid, before?.id ?? null]),
          ],
        },
        classify: [...classify, ...retainedFloorClasses(floor)],
        reads: before ? [pageRead(options.readAction, before)] : [],
        readMode: 'request',
        guards: () => [
          ...(before ? [accessGuard(before.uuid), ...existingGuards(before), versionsMatch(before.id, versionIds)] : []),
          tagsUnchanged(),
        ],
      };
    },
  };
}
