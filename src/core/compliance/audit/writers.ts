// These writers execute audit-only statements. Protected mutations instead
// prepare a receipt and include it in the business transaction.

import type { Env, JWTPayload } from '../../../types';
import type { AppContext } from '../../http/context';
import { recordAuditOutage } from './audit-outages';
import { actorFromUser, auditRequestFrom, mutationRow, NO_REQUEST } from './envelope';
import { auditEvidence } from './receipts';
import { insertAuditStatement } from './statements';
import type { AuditActor, AuditEntry, AuditRow } from './types';

/** Runs `promise` after the response, or detached where there is no
 *  ExecutionContext (unit tests). Never rejects. */
function afterResponse(c: AppContext, promise: Promise<unknown>, rows: AuditRow[], actor: AuditActor): void {
  const guarded = promise.catch(async (error) => {
    await recordAuditOutage(c.env, 'audit-write', rows, actor);
    console.error('audit log failed', error);
  });
  try {
    c.executionCtx.waitUntil(guarded);
  } catch {
    void guarded;
  }
}

/** Records one mutation by the signed-in user. */
export function logAudit(
  c: AppContext,
  action: string,
  entityType: string,
  entityId?: string | number,
  detail?: Record<string, unknown>,
): void {
  const row = mutationRow({ action, entityType, entityId, detail });
  const actor = actorFromUser(c.get('user'));
  afterResponse(c, insertAuditStatement(c.env, row, actor, auditRequestFrom(c)).run(), [row], actor);
}

/**
 * Records many mutations by one user in a single DB.batch — one round trip for
 * a whole bulk action instead of an INSERT per page. Resolves even on failure,
 * so callers can await it alongside their own work; the caller decides whether
 * to wait.
 */
export function logAuditBatch(env: Env, user: JWTPayload | undefined, entries: AuditEntry[]): Promise<void> {
  if (!entries.length) return Promise.resolve();
  const actor = actorFromUser(user);
  const rows = entries.map(entry => mutationRow(entry));
  return env.DB.batch(rows.map((row) => insertAuditStatement(env, row, actor, NO_REQUEST)))
    .then(() => undefined)
    .catch(async (error) => { await recordAuditOutage(env, 'audit-write', rows, actor); console.error('audit log failed', error); });
}

/**
 * Records mutations a contributor performed on its own behalf: no signed-in
 * user, the contributor id in acting_via. Attributing these to the user a
 * plugin acts for comes with plugin read logging.
 */
export function logAuditBatchVia(c: AppContext, via: string, entries: AuditEntry[]): Promise<void> {
  if (!entries.length) return Promise.resolve();
  const actor = actorFromUser(undefined, via);
  const request = auditRequestFrom(c);
  const rows = entries.map(entry => mutationRow(entry));
  return c.env.DB.batch(rows.map((row) => insertAuditStatement(c.env, row, actor, request)))
    .then(() => undefined)
    .catch(async (error) => { await recordAuditOutage(c.env, 'audit-write', rows, actor); console.error('audit log failed', error); });
}

/**
 * Writes pre-resolved rows in one batch. Used by the access-log middleware,
 * which has already decided each row's class and retention.
 *
 * `strict` is what makes ePHI fail closed: it rethrows so the caller can refuse
 * to serve a record it could not account for. Without it this write is
 * best-effort.
 */
export async function writeAuditRows(
  c: AppContext,
  rows: AuditRow[],
  actor: AuditActor,
  strict = false,
): Promise<void> {
  if (!rows.length) return;
  const request = auditRequestFrom(c);
  const statements = rows.map((row) => insertAuditStatement(c.env, row, actor, request));
  try {
    await c.env.DB.batch(statements);
  } catch (error) {
    await recordAuditOutage(c.env, 'audit-write', rows, actor);
    if (strict) throw error;
    console.error('audit log failed', error);
  }
}

/** Awaitable off-request writer for jobs, ingestion and pre-disclosure events. */
export async function writeBackgroundAuditRows(env: Env, rows: AuditRow[], actor: AuditActor, strict = true): Promise<void> {
  if (!rows.length) return;
  try {
    if (!strict) {
      await env.DB.batch(rows.map(row => insertAuditStatement(env, row, actor, NO_REQUEST)));
      return;
    }
    const receipts = rows.map(row => auditEvidence(env, row, actor));
    // Check each insert immediately and again after later writes in the batch.
    // This also rolls back a batch whose later write rewrites an earlier event.
    await env.DB.batch([
      ...receipts.flatMap(receipt => [receipt.write, receipt.guard]),
      ...receipts.map(receipt => receipt.guard),
    ]);
  } catch (error) {
    await recordAuditOutage(env, 'audit-write', rows, actor);
    if (strict) throw error;
    console.error('background audit log failed', error);
  }
}
