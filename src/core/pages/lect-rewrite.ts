// The audited write of a background sweep that changes only the form of stored
// drafts. Nobody edited these pages, so no version is added and `updated_at`
// stays. The newest version is changed with its page, so that it keeps
// mirroring the page. Older versions and trash stay as they are.

import type { Env } from '../../types';
import type { AuditActor } from '../compliance/audit/types';
import { classificationPolicyGuard } from '../compliance/classification/guards';
import { classFor, strongestClass, type DataClassMap } from '../compliance/classification/model';
import { pageSensitivityFloors } from '../compliance/classification/sensitivity-floors';
import { beginSystemAuditedMutation } from '../compliance/evidence/audited-mutation/runner';

export interface DraftRow {
  id: number;
  uuid: string;
  page_type: string;
  lect: string;
  updated_at: string;
  /** The newest version, when it mirrors the page. */
  version_id: number | null;
  version_updated_at: string | null;
}

/** The columns and tables of a DraftRow. The page is `p`. */
export const DRAFT_ROW_SQL = `SELECT p.id, p.uuid, COALESCE(p.page_type, 'default') AS page_type, p.lect, p.updated_at,
    v.id AS version_id, v.updated_at AS version_updated_at
  FROM pages p LEFT JOIN page_versions v ON v.lect IS p.lect
    AND v.id = (SELECT id FROM page_versions WHERE page_id = p.id ORDER BY created_at DESC, rowid DESC LIMIT 1)`;

export async function rewriteDraftLects(env: Env, changes: Array<{ row: DraftRow; lect: string | null }>, options: {
  action: string; actor: AuditActor; policy: DataClassMap;
}): Promise<void> {
  const { action, actor, policy } = options;
  const rows = changes.map(({ row }) => row);
  const floors = await pageSensitivityFloors(env, rows.map((row) => row.uuid), 'uuid');
  const dataClass = strongestClass([
    ...rows.map((row) => classFor(policy, 'page_type', row.page_type)), ...floors.values(), classFor(policy, 'table', 'pages'),
  ]);
  const versions = changes.filter(({ row }) => row.version_id !== null);
  // A page that was saved since it was read stops the batch, and the slice is tried again.
  const update = (table: string, id: number, { row, lect }: typeof changes[number]) =>
    ({ sql: `UPDATE ${table} SET lect = ? WHERE id = ? AND lect IS ?`, args: [lect, id, row.lect] });
  // Nobody edited these pages, so the time that the triggers set is put back.
  const restore = (table: string, times: Array<[number | null, string | null]>) => ({
    sql: `UPDATE ${table} SET updated_at = (SELECT json_extract(value, '$[1]') FROM json_each(?1) WHERE json_extract(value, '$[0]') = ${table}.id)
      WHERE id IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`,
    args: [JSON.stringify(times)], changes: times.length,
  });
  const mutation = await beginSystemAuditedMutation(env, { snapshot: {}, classify: [] }, {
    actor, policy, check: () => [classificationPolicyGuard(env, policy)],
  });
  await mutation.commit(() => ({
    groups: [{
      writes: [
        ...changes.map((change) => update('pages', change.row.id, change)),
        ...versions.map((change) => update('page_versions', change.row.version_id!, change)),
        restore('pages', rows.map((row) => [row.id, row.updated_at])),
        ...(versions.length ? [restore('page_versions', versions.map(({ row }) => [row.version_id, row.version_updated_at]))] : []),
      ],
      evidence: { dataClass, entry: {
        action, entityType: 'pages', entityId: crypto.randomUUID(),
        detail: { ids: rows.map((row) => row.id), page_uuids: rows.map((row) => row.uuid) },
      } },
    }],
    expect: [],
  }));
}
