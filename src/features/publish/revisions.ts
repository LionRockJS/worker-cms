// Per-(target, page_uuid) monotonic delivery revision counters (Plugin §12).
// Retries with the same operationId reuse the stored revision; new operations
// increment it. Never reset on trash or restore.

import type { Env } from '../../types';

export interface PageRevisionRow {
  revision: number;
  last_operation_id: string;
}

export async function currentPageRevision(
  db: Env['DB'],
  targetId: string,
  pageUuid: string,
): Promise<PageRevisionRow | null> {
  return db.prepare(
    'SELECT revision, last_operation_id FROM publish_page_revisions WHERE target_id = ? AND page_uuid = ?',
  ).bind(targetId, pageUuid).first<PageRevisionRow>();
}

export async function allocatePageRevision(
  db: Env['DB'],
  targetId: string,
  pageUuid: string,
  operationId: string,
): Promise<number> {
  const row = await db.prepare(
    `INSERT INTO publish_page_revisions (target_id, page_uuid, revision, last_operation_id)
     VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(target_id, page_uuid) DO UPDATE SET
       revision = CASE WHEN last_operation_id = excluded.last_operation_id THEN revision ELSE revision + 1 END,
       last_operation_id = excluded.last_operation_id
     RETURNING revision`,
  ).bind(targetId, pageUuid, operationId).first<{ revision: number }>();
  if (!row) throw new Error('Failed to allocate page revision');
  return row.revision;
}

export async function advancePageRevisionFloor(
  db: Env['DB'],
  targetId: string,
  pageUuid: string,
  latest: number,
  operationId: string,
): Promise<void> {
  if (!Number.isSafeInteger(latest) || latest < 1) return;
  await db.prepare(
    `INSERT INTO publish_page_revisions (target_id, page_uuid, revision, last_operation_id)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(target_id, page_uuid) DO UPDATE SET
       revision = MAX(revision, excluded.revision),
       last_operation_id = CASE WHEN excluded.revision > revision THEN excluded.last_operation_id ELSE last_operation_id END`,
  ).bind(targetId, pageUuid, latest, operationId).run();
}
