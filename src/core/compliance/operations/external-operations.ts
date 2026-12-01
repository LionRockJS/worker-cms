import type { Env } from '../../../types';

/**
 * W4b R5 operation records (docs/audit/plans/w4b-r5-operation-contract-2026-12-01.md).
 *
 * One `external_operations` row per effect outside the private D1 transaction.
 * The id is the delivery id already carried by the audit intent and outcome
 * rows. The row records metadata only: what was sent where, for whom, and how
 * it ended. A send left in `sent` past its lease was interrupted (the Worker
 * exited, or the outcome update failed) and the sweep marks it `uncertain`.
 */
export interface ExternalOperation {
  id: string;
  kind: string;
  destination: string;
  /** Page UUIDs or tag ids, never content. */
  targets: string[];
  actor: { userId: string | null; via: string | null };
  dataClass: string;
}

export type OperationOutcome = 'done' | 'uncertain' | 'withheld';

/** Long enough for a slow destination call; short enough to surface a lost send within a few cron ticks. */
export const OPERATION_LEASE_SECONDS = 300;

const now = () => Math.floor(Date.now() / 1000);

/**
 * Record that the operation is about to be sent. A repeat for the same id (a
 * reconciliation re-apply) counts another attempt; a resolved operation is
 * never reopened. Throws when the row cannot be written, so the caller does
 * not send an effect it cannot account for.
 */
export async function recordOperationSent(env: Env, operation: ExternalOperation, at = now()): Promise<void> {
  const row = await env.DB.prepare(
    `INSERT INTO external_operations (id, kind, destination, targets, actor, data_class, state, attempts, lease_until)
     VALUES (?, ?, ?, ?, ?, ?, 'sent', 1, ?)
     ON CONFLICT(id) DO UPDATE SET state = 'sent', attempts = attempts + 1, lease_until = excluded.lease_until,
       updated_at = CURRENT_TIMESTAMP
     WHERE external_operations.state <> 'resolved'
     RETURNING id`,
  ).bind(operation.id, operation.kind, operation.destination, JSON.stringify(operation.targets),
    JSON.stringify(operation.actor), operation.dataClass, at + OPERATION_LEASE_SECONDS).first<{ id: string }>();
  if (row?.id !== operation.id) throw new Error('External operation record unavailable');
}

/** Record how a sent operation ended, or that it was withheld before sending. */
export async function recordOperationOutcome(env: Env, operation: ExternalOperation, outcome: OperationOutcome, at = now()): Promise<void> {
  const row = await env.DB.prepare(
    `INSERT INTO external_operations (id, kind, destination, targets, actor, data_class, state, attempts, lease_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = CURRENT_TIMESTAMP
     WHERE external_operations.state <> 'resolved'
     RETURNING id`,
  ).bind(operation.id, operation.kind, operation.destination, JSON.stringify(operation.targets),
    JSON.stringify(operation.actor), operation.dataClass, outcome, at).first<{ id: string }>();
  if (row?.id !== operation.id) throw new Error('External operation record unavailable');
}

/** Mark sends whose lease expired without an outcome as uncertain. Returns how many. */
export async function markInterruptedOperations(env: Env, at = now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `UPDATE external_operations SET state = 'uncertain', updated_at = CURRENT_TIMESTAMP
     WHERE state = 'sent' AND lease_until < ? RETURNING id`,
  ).bind(at).all<{ id: string }>();
  return results.length;
}

/** Open operations by state, for monitoring and the later operator queue. */
export async function externalOperationHealth(env: Env): Promise<{ sent: number; uncertain: number }> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(state = 'sent'), 0) AS sent, COALESCE(SUM(state = 'uncertain'), 0) AS uncertain
     FROM external_operations WHERE state IN ('sent', 'uncertain')`,
  ).first<{ sent: number; uncertain: number }>();
  return { sent: row?.sent ?? 0, uncertain: row?.uncertain ?? 0 };
}
