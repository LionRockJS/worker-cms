import { pageAccessGuard, pageAllowed } from '../../auth/access/page-access';
import { classFor, strongestClass, type DataClass } from '../../compliance/classification/model';
import type { SnapshotSource } from '../../compliance/evidence/audited-mutation/contracts';
import { guard, json, snapshotRows, snapshotStatement, type Row } from '../../db/bounded-mutation';
import { abortIf } from '../../db/transaction-guard';
import { pageContainers, pageRead, readRelatedRows, retainedFloorClasses, sensitivityLevel } from './snapshot-policy';

const PAGE = ['id', 'uuid', 'page_type', 'updated_at'];
export const PAGE_LINK = ['id', 'uuid', 'created_at', 'updated_at', 'page_id', 'tag_id', 'weight'];
const TAG = ['id', 'uuid', 'taxonomy_slug'];

type AssociationOptions = { readAction: string; extraTagIds?: number[] };

/** One draft page as a consistent unit: its row, tag links, linked tags and
 *  sensitivity floor. It owns the page rules writers otherwise repeat: write
 *  access, the one logged page read (keyed by page type and UUID), guards that
 *  everything is unchanged, and a floor that may rise but never fall. */
export interface PageAggregate {
  page: Row;
  links: Row[];
  tags: Row[];
  /** A fresh ID for a new link, unique across time and concurrent writers;
   *  the batch still refuses a collision through its final link checks. */
  allocateLinkId(): Promise<number>;
  /** Final-state checks. `links` is the expected final link set; `dataClass`
   *  is the change's evidence class, which caps the final floor. */
  expect(final: { links: Row[]; since: string; dataClass: DataClass | 'none' }): D1PreparedStatement[];
}

/** A missing page returns null. A denied writer cannot read its related rows. */
export function associationSnapshot(pageId: number, options: AssociationOptions): SnapshotSource<PageAggregate | null | 'denied'> {
  return {
    async load({ c, authority, policy, policyGuard }) {
      const env = c.env, user = c.get('user');
      const [, pageResult] = await env.DB.batch<{ snapshot: string }>([policyGuard(), snapshotStatement(c, 'pages', PAGE, 'id=?', [pageId])]);
      const pages = snapshotRows<Row>(PAGE, pageResult.results[0]);
      const page = pages[0];
      if (!page) return { value: null, classify: [], reads: [], guards: () => [guard(c, 'pages', PAGE, [], 'id=?', [pageId])] };
      const legacy = authority.permissions.has('content:write');
      if (!await pageAllowed(env, user, pageId, 'write', legacy)) return { value: 'denied', classify: [], reads: [], guards: () => [] };

      const { links, tags, floor: retained } = await readRelatedRows(c, policyGuard, pageId, String(page.uuid), options.extraTagIds ?? [], {
        kind: 'association', linkFields: PAGE_LINK, tagFields: TAG,
      });
      if (links.some(l => !Number.isSafeInteger(l.tag_id) || Number(l.tag_id) <= 0 || (l.weight !== null && !Number.isFinite(l.weight)))) throw new Error('Invalid association metadata');
      const floor = retained ?? 0;
      const tagWhere = 'id IN (SELECT value FROM json_each(?))';
      const tagArgs = [json([...new Set([...links.map(l => l.tag_id), ...(options.extraTagIds ?? [])])])];

      const containers = pageContainers(String(page.page_type ?? 'default'), tags);
      // A floor never falls below what the page type and its tags now imply.
      const minimum = Math.max(floor, sensitivityLevel(strongestClass(containers.map(([kind, key]) => classFor(policy, kind, key)))));
      const unchanged = () => [guard(c, 'tags', TAG, tags, tagWhere, tagArgs),
        abortIf(env, 'COALESCE((SELECT level FROM page_sensitivity_floors WHERE uuid=?),0)<>?', [page.uuid, floor])];
      return {
        value: {
          page, links, tags,
          async allocateLinkId() {
            const next = await env.DB.prepare(`SELECT MAX(COALESCE(MAX(id),0),(CAST(strftime('%s','now') AS INTEGER)-1563741060)*100000+(RANDOM() & 65535))+1 id FROM page_tags`).first<{ id: number }>();
            if (!next || !Number.isSafeInteger(next.id) || next.id <= 0) throw new Error('Unsafe association identity');
            return next.id;
          },
          expect: ({ links: finalLinks, since, dataClass }) => [
            guard(c, 'pages', PAGE.filter(f => f !== 'updated_at'), pages, 'id=?', [pageId]),
            abortIf(env, 'NOT EXISTS (SELECT 1 FROM pages WHERE id=? AND updated_at>=? AND updated_at<=CURRENT_TIMESTAMP)', [pageId, since]),
            guard(c, 'page_tags', PAGE_LINK, finalLinks, 'page_id=?', [pageId]),
            guard(c, 'tags', TAG, tags, tagWhere, tagArgs),
            abortIf(env, `COALESCE((SELECT level FROM page_sensitivity_floors WHERE uuid=?),0)<? OR
              COALESCE((SELECT level FROM page_sensitivity_floors WHERE uuid=?),0)>?`, [page.uuid, minimum, page.uuid, sensitivityLevel(dataClass)]),
          ],
        },
        classify: [...containers, ...retainedFloorClasses(floor)],
        reads: [pageRead(options.readAction, { id: pageId, uuid: String(page.uuid), page_type: String(page.page_type ?? 'default') })],
        guards: () => [pageAccessGuard(env, user, [String(page.uuid)], legacy),
          guard(c, 'pages', PAGE, pages, 'id=?', [pageId]), guard(c, 'page_tags', PAGE_LINK, links, 'page_id=?', [pageId]), ...unchanged()],
      };
    },
  };
}
