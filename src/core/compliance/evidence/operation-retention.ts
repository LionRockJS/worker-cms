import type { Env } from '../../../types';
import { abortIf } from '../../db/transaction-guard';
import { resolveDataClasses } from '../classification/resolve';
import { beginSystemAuditedMutation } from './audited-mutation/runner';

/** Approved on 2026-12-01 (docs/audit/decisions/2026-12-01-section-7-privacy-audit.html). */
export const OPERATION_RETENTION_DAYS = 365;

/** Rows per cron tick. Each pruned id is named in the audit event, which bounds the batch. */
const PRUNE_LIMIT = 200;

/**
 * Finished records past retention. `lease_until` is set when the operation is
 * sent, so it bounds the scan through idx_external_operations_open and a tick
 * with nothing to prune reads no finished rows; `updated_at` is when it ended.
 *
 * A record stays while an older operation at the same destination is open:
 * reconciliation reads later records to see that the older one was superseded,
 * and without them could re-apply a stale effect.
 */
const ELIGIBLE = `state IN ('done', 'resolved') AND lease_until < unixepoch(?1) AND updated_at < ?1
  AND NOT EXISTS (SELECT 1 FROM external_operations older WHERE older.state IN ('sent', 'uncertain')
    AND older.destination = external_operations.destination AND older.rowid < external_operations.rowid)`;

/** Delete finished operation records past retention, with one audit receipt. Returns how many. */
export async function pruneFinishedOperations(env: Env, at = Date.now()): Promise<number> {
  const cutoff = new Date(at - OPERATION_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  const { results } = await env.DB.prepare(`SELECT id FROM external_operations WHERE ${ELIGIBLE} ORDER BY lease_until, id LIMIT ?2`)
    .bind(cutoff, PRUNE_LIMIT).all<{ id: string }>();
  if (!results.length) return 0;
  const operations = results.map(({ id }) => id);
  const ids = JSON.stringify(operations);
  const policy = await resolveDataClasses(env, true);
  if (!policy.ok) throw new Error('Operation retention classification unavailable');
  const mutation = await beginSystemAuditedMutation(env, { snapshot: {}, classify: [['table', 'external_operations']] }, {
    actor: { userId: null, roles: null, sessionSid: null, via: 'system:operation-retention' },
    policy,
    check: () => [],
  });
  await mutation.commit((_rows, tools) => ({
    groups: [{
      writes: [{
        sql: `DELETE FROM external_operations WHERE ${ELIGIBLE} AND id IN (SELECT value FROM json_each(?2))`,
        args: [cutoff, ids],
        changes: operations.length,
      }],
      evidence: {
        dataClass: tools.dataClass(),
        entry: {
          action: 'operation.retention-prune', entityType: 'external_operation',
          detail: { cutoff, operations, count: operations.length },
        },
      },
    }],
    expect: [abortIf(env, 'EXISTS (SELECT 1 FROM external_operations WHERE id IN (SELECT value FROM json_each(?)))', [ids])],
  }));
  return operations.length;
}
