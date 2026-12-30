import type { Env } from '../../types';
import type { PublishAdapter } from '../../contracts/publish';
import { auditWithdrawal, sendPublicationDelivery, withdrawalReads } from './audit';
import { getPublishAdapters } from './index';

interface PendingRemoval {
  recipient: string;
  target_id: string;
  page_uuid: string;
  operation_id: string;
  revision: number;
  attempts: number;
}

// Claim a bounded set before network I/O. A crash or a lost acknowledgement
// leaves the same operation and revision available after exponential backoff.
export async function retryWithdrawals(env: Env, adapters?: PublishAdapter[]) {
  const due = await env.DB.prepare(`UPDATE publish_withdrawals
    SET attempts=attempts+1, retry_at=unixepoch()+MIN(3600, 120 << MIN(attempts,5))
    WHERE rowid IN (SELECT rowid FROM publish_withdrawals WHERE retry_at<=unixepoch()
      ORDER BY retry_at, rowid LIMIT 20) RETURNING *`).all<PendingRemoval>();
  if (!due.results.length) return 0;
  const destinations = adapters ?? await getPublishAdapters(env);
  let confirmed = 0;
  for (const row of due.results) {
    const adapter = destinations.find(a => a.id === row.target_id && (a.approvalKey ?? a.id) === row.recipient);
    try {
      if (!adapter) throw new Error('Original recipient unavailable');
      const ids = [row.page_uuid];
      const intent = await auditWithdrawal(env, adapter, 'unpublish', ids,
        () => withdrawalReads(env, 'unpublish', ids), undefined, row.operation_id);
      await sendPublicationDelivery(env, intent.delivery, () => adapter.unpublish(row.page_uuid, {
        operationId: row.operation_id, withdrawalRevision: row.revision,
      }));
      confirmed++;
    } catch {
      console.error('Pending publication withdrawal requires attention', row.target_id, row.operation_id, row.attempts);
    }
  }
  return confirmed;
}
