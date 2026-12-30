import type { Env } from '../../types';
import type { PublishAdapter, PublishContext, PublishSnapshot } from '../../contracts/publish';
import { abortIf } from '../../core/db/transaction-guard';
import { reserveTrashRemovals } from './revisions';

interface Pending {
  page_uuid: string;
  operation_id: string;
  revision: number;
}

// Built-in stores do not speak the plugin revision protocol. Serialize their
// page writers, including R2's shared index. A crashed worker leaves its
// pending removals for the next sweep after the lease expires.
export function orderedStore(env: Env, store: PublishAdapter): PublishAdapter {
  const db = env.DB;
  const id = store.id;
  function lease() {
    const owner = crypto.randomUUID();
    return {
      acquire: db.prepare(`INSERT INTO publish_store_leases(destination, owner, expires)
        VALUES (?, ?, unixepoch()+900) ON CONFLICT(destination) DO UPDATE SET
        owner=excluded.owner, expires=excluded.expires WHERE expires<=unixepoch()`).bind(id, owner),
      release: db.prepare('DELETE FROM publish_store_leases WHERE destination=? AND owner=?').bind(id, owner),
    };
  }

  async function publish(snapshots: PublishSnapshot[], context?: PublishContext) {
    if (!snapshots.length) return;
    const ids = JSON.stringify(snapshots.map(s => s.page.uuid));
    const lock = lease();
    // A publish planned before trash must not cancel that newer removal.
    await db.batch([
      lock.acquire,
      abortIf(env, `changes()<>1 OR EXISTS (SELECT 1 FROM publish_withdrawals w WHERE recipient=?
        AND page_uuid IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM pages WHERE uuid=w.page_uuid))`, [id, ids]),
      db.prepare(`INSERT OR IGNORE INTO publish_recipients (page_uuid,recipient,target_id)
        SELECT value,?,? FROM json_each(?)`).bind(id, id, ids),
      db.prepare('DELETE FROM publish_withdrawals WHERE recipient=? AND page_uuid IN (SELECT value FROM json_each(?))')
        .bind(id, ids),
    ]);
    try {
      await store.publishMany!(snapshots, context);
    } finally {
      await lock.release.run();
    }
  }

  async function remove(uuids: string[], context?: PublishContext) {
    if (!uuids.length) return;
    const retry = context?.withdrawalRevision !== undefined;
    const reserved = context?.reservedWithdrawals;
    const operation = context?.operationId ?? crypto.randomUUID();
    const lock = lease();
    const [claim, ...results] = await db.batch([
      lock.acquire,
      ...(!retry && !reserved ? reserveTrashRemovals(db, id, id, uuids, operation) : []),
      db.prepare(`SELECT page_uuid, operation_id, revision FROM publish_withdrawals
        WHERE recipient=? AND page_uuid IN (SELECT value FROM json_each(?))`).bind(id, JSON.stringify(uuids)),
    ]);
    // The removal stays queued even when a previous writer is still active.
    if (!claim.meta.changes) throw new Error('Publication store busy');
    const finish = [lock.release];
    try {
      const current = (results.at(-1)!.results as unknown as Pending[]).filter(row =>
        (reserved ? reserved.get(row.page_uuid) : operation) === row.operation_id
        && (!retry || row.revision === context?.withdrawalRevision));
      if (!current.length) return;
      const ids = current.map(row => row.page_uuid);
      await store.unpublishMany!(ids, context);
      // D1 verifies the deletion inside its own transaction. R2 objects and
      // the index can survive independently, so inspect both after writing.
      if (id === 'r2' && (await store.operationMarkers!('page', ids)).size) throw new Error('Withdrawal unconfirmed');
      finish.unshift(db.prepare(`DELETE FROM publish_recipients WHERE recipient=? AND page_uuid IN
        (SELECT page_uuid FROM publish_withdrawals WHERE recipient=?
         AND (page_uuid, operation_id, revision) IN
         (SELECT json_extract(value,'$.page_uuid'), json_extract(value,'$.operation_id'),
           json_extract(value,'$.revision') FROM json_each(?)))`).bind(id, id, JSON.stringify(current)),
        db.prepare(`DELETE FROM publish_withdrawals WHERE recipient=?
        AND (page_uuid, operation_id, revision) IN
        (SELECT json_extract(value,'$.page_uuid'), json_extract(value,'$.operation_id'),
          json_extract(value,'$.revision') FROM json_each(?))`).bind(id, JSON.stringify(current)));
    } finally {
      await db.batch(finish);
    }
  }

  return {
    ...store,
    publish: (snapshot, context) => publish([snapshot], context),
    publishMany: publish,
    unpublish: (uuid, context) => remove([uuid], context),
    unpublishMany: remove,
  };
}
