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
  recipient: string = targetId,
  removal = false,
): Promise<number> {
  const allocate = db.prepare(
    `INSERT INTO publish_page_revisions (target_id, page_uuid, revision, last_operation_id)
     VALUES (?1, ?2, COALESCE((SELECT revision FROM publish_page_revisions WHERE target_id=?4 AND page_uuid=?2),0)+1, ?3)
     ON CONFLICT(target_id, page_uuid) DO UPDATE SET
       revision = CASE WHEN last_operation_id = excluded.last_operation_id THEN revision ELSE revision + 1 END,
       last_operation_id = excluded.last_operation_id
     RETURNING revision`,
  ).bind(recipient, pageUuid, operationId, targetId);
  const pending = removal
    ? db.prepare(`INSERT OR REPLACE INTO publish_withdrawals
        (recipient, target_id, page_uuid, operation_id, revision, retry_at)
        SELECT ?, ?, page_uuid, last_operation_id, revision, unixepoch()+60
        FROM publish_page_revisions WHERE target_id=? AND page_uuid=?`).bind(recipient, targetId, recipient, pageUuid)
    : db.prepare('DELETE FROM publish_withdrawals WHERE recipient=? AND page_uuid=?').bind(recipient, pageUuid);
  const statements = [allocate, pending];
  if (!removal) statements.push(db.prepare(`INSERT OR IGNORE INTO publish_recipients
    (page_uuid,recipient,target_id) VALUES (?,?,?)`).bind(pageUuid, recipient, targetId));
  const [result] = await db.batch(statements);
  const row = result.results[0] as { revision: number } | undefined;
  if (!row) throw new Error('Failed to allocate page revision');
  return row.revision;
}

// A stale response can arrive after a new publication. Only the operation
// that still owns this revision may raise the floor or issue a new removal.
export async function recoverRevision(
  db: Env['DB'], recipient: string, uuid: string, operation: string,
  revision: number, latest: number, removal: boolean,
) {
  const next = Math.max(revision, latest) + (removal ? 1 : 0);
  if (!Number.isSafeInteger(next)) throw new Error('Revision exhausted');
  const id = crypto.randomUUID();
  const update = db.prepare(`UPDATE publish_page_revisions SET revision=?, last_operation_id=?
    WHERE target_id=? AND page_uuid=? AND last_operation_id=? AND revision=?`)
    .bind(next, id, recipient, uuid, operation, revision);
  const statements = [update];
  if (removal) statements.push(db.prepare(`UPDATE publish_withdrawals SET operation_id=?, revision=?, retry_at=unixepoch()+60
    WHERE recipient=? AND page_uuid=? AND operation_id=? AND revision=? AND EXISTS
      (SELECT 1 FROM publish_page_revisions WHERE target_id=? AND page_uuid=? AND last_operation_id=?)`)
    .bind(id, next, recipient, uuid, operation, revision, recipient, uuid, id));
  const results = await db.batch(statements);
  return results.every(result => result.meta.changes === 1) ? { id, revision: next } : null;
}

export async function confirmWithdrawal(db: Env['DB'], recipient: string, uuid: string, id: string, revision: number) {
  await db.batch([
    db.prepare(`DELETE FROM publish_recipients WHERE recipient=? AND page_uuid=? AND EXISTS
      (SELECT 1 FROM publish_withdrawals WHERE recipient=? AND page_uuid=? AND operation_id=? AND revision=?)`)
      .bind(recipient, uuid, recipient, uuid, id, revision),
    db.prepare(`DELETE FROM publish_withdrawals WHERE recipient=? AND page_uuid=? AND operation_id=? AND revision=?`)
      .bind(recipient, uuid, id, revision),
  ]);
}

// Fold the reservation into the audited trash transaction. Two statements
// per recipient, irrespective of the number of pages in the trash slice.
export function reserveTrashRemovals(db: Env['DB'], target: string, recipient: string, uuids: string[], operation?: string) {
  const requests = JSON.stringify(uuids.map(uuid => [uuid, operation ?? crypto.randomUUID()]));
  return [
    db.prepare(`INSERT INTO publish_page_revisions (target_id, page_uuid, revision, last_operation_id)
      SELECT ?, json_extract(value,'$[0]'),
        COALESCE((SELECT revision FROM publish_page_revisions WHERE target_id=? AND page_uuid=json_extract(value,'$[0]')),0)+1,
        json_extract(value,'$[1]') FROM json_each(?) WHERE true
      ON CONFLICT(target_id, page_uuid) DO UPDATE SET
        revision=revision+1, last_operation_id=excluded.last_operation_id`).bind(recipient, target, requests),
    db.prepare(`INSERT OR REPLACE INTO publish_withdrawals
      (recipient, target_id, page_uuid, operation_id, revision, retry_at)
      SELECT ?, ?, page_uuid, last_operation_id, revision, unixepoch()+60
      FROM publish_page_revisions WHERE target_id=? AND page_uuid IN (SELECT value FROM json_each(?))`)
      .bind(recipient, target, recipient, JSON.stringify(uuids)),
  ];
}

export const forgetRecipients = (db: Env['DB'], recipients: string[], uuids: string[]) => db.prepare(`DELETE FROM publish_recipients
  WHERE recipient IN (SELECT value FROM json_each(?)) AND page_uuid IN (SELECT value FROM json_each(?))`)
  .bind(JSON.stringify(recipients), JSON.stringify(uuids));
