import type { Env, JWTPayload } from '../../../types';
import type { AppContext } from '../../http/context';
import { abortIf } from '../../db/transaction-guard';
import { requestContext } from '../../http/request-context';
import { classificationPolicyFailureSql } from '../classification/guards';
import type { DataClassMap } from '../classification/model';
import { actorFromUser, auditRequestFrom, mutationRow, NO_REQUEST, withConfigImport } from './envelope';
import {
  AUDIT_COLUMNS,
  INSERT_COLUMNS,
  auditParameters,
  auditValues,
  insertAuditStatement,
  type AuditLookup,
} from './statements';
import type { AuditActor, AuditEntry, AuditEnvelope, AuditRequest, AuditRow, ExactMutationAuditEvidence, MutationAuditEvidence } from './types';

/** Neutral failure for authenticated services/background mutation producers. */
export class ServiceMutationUnavailableError extends Error {constructor(){super('Service mutation evidence unavailable');}}

// Match every column, including NULLs. A missing projected result must
// never match a receipt whose detail was rewritten to NULL.
function missingReceipt(expressions?: string[], policy?: DataClassMap, projected = false): string {
  const matches = AUDIT_COLUMNS.map((column, index) => `${column} IS ${expressions ? expressions[index] : '?'}`).join(' AND ');
  const missing = `NOT EXISTS (SELECT 1 FROM audit_events WHERE ${matches}${projected ? ' AND detail IS NOT NULL' : ''})`;
  return policy ? `${missing} OR (${classificationPolicyFailureSql(policy)})` : missing;
}

function preparedAuditEvidence(env: Env, row: AuditRow, actor: AuditActor, request: AuditRequest,
  requirePreviousChange = false, lookup?: AuditLookup, policy?: DataClassMap): ExactMutationAuditEvidence {
  if (policy) row = { ...row, detail: { ...row.detail, classification_policy_version: policy.version } };
  const prepared = { ...row, eventId: row.eventId ?? crypto.randomUUID(), occurredAt: row.occurredAt ?? new Date().toISOString() };
  const { values: expected, expressions } = auditParameters(prepared, actor, request, lookup);
  // A zero-row insert, or a trigger that removes/rewrites the new row, must
  // roll back the business mutation without depending on a table constraint.
  const missing = missingReceipt(expressions, policy);
  return {
    write: insertAuditStatement(env, prepared, actor, request, requirePreviousChange, lookup),
    guard: abortIf(env, `changes() <> 1 OR ${missing}`, expected),
    verify: () => abortIf(env, missing, expected),
  };
}

/** Batch with a newly created account and its provider identity, before issuing
 * any session. The validated provider authenticates the new account; there is
 * no CMS session yet. Do not use this for existing-account identity linking. */
export function registrationAuditEvidence(c: AppContext, oauthId: string, provider: string,
  dataClass: AuditRow['dataClass'], policy?: DataClassMap, initialRole = 'viewer', pendingId?: number): MutationAuditEvidence {
  const row = mutationRow({ action: 'user.create', entityType: 'user', detail: { provider, role_after: initialRole, ...(pendingId ? { pending_id: pendingId } : {}) } }, dataClass);
  row.targetCount = 1;
  return preparedAuditEvidence(c.env, row,
    { userId: null, roles: initialRole, sessionSid: null, via: `oauth:${provider}` }, auditRequestFrom(c), true, { newUserOAuthId: oauthId }, policy);
}

/** A verified provider authenticates an existing account. Identity linking
 * additionally carries the CMS session that authorized the link. Values in
 * detail must be field names/internal IDs, never provider subjects or profiles. */
export function oauthAccountAuditEvidence(c: AppContext, entry: AuditEntry, dataClass: AuditRow['dataClass'],
  actor: AuditActor, identityOAuthId?: string, policy?: DataClassMap): MutationAuditEvidence {
  const row = mutationRow(entry, dataClass);
  if (identityOAuthId !== undefined) row.targetCount = 1;
  return preparedAuditEvidence(c.env, row, actor, auditRequestFrom(c), true, { identityOAuthId }, policy);
}

/** Prepare off-request mutation evidence; caller must batch it with the write. */
export function auditEvidence(env: Env, row: AuditRow, actor: AuditActor): MutationAuditEvidence {
  return preparedAuditEvidence(env, row, actor, NO_REQUEST);
}

/** Prepare request-attributed evidence and its guard for the same D1 batch. */
export function mutationAuditEvidence(c: AppContext, entry: AuditEntry, dataClass: AuditRow['dataClass'],
  options: { requirePreviousChange?: boolean; policy?: DataClassMap } = {}): MutationAuditEvidence {
  const row = withConfigImport(mutationRow(entry, dataClass), c);
  return preparedAuditEvidence(c.env, row, actorFromUser(c.get('user')), auditRequestFrom(c), options.requirePreviousChange, undefined, options.policy);
}

/** A credential-authenticated service is its own actor. An asserted user is
 * detail, never a fabricated CMS session or authenticated user principal. */
export function serviceMutationAuditEvidence(env: Env, entry: AuditEntry, actor: AuditActor,
  dataClass: AuditRow['dataClass'], policy: DataClassMap, context?: AppContext): ExactMutationAuditEvidence {
  return preparedAuditEvidence(env,mutationRow(entry, dataClass),actor,
    context?auditRequestFrom(context):requestContext.getStore()?.auditRequest??NO_REQUEST,false,undefined,policy);
}

/** Trusted SQL projections for a transaction-time plan. Values remain bound;
 * feature SQL stays in its owner. Batch write/guard BEFORE the business write,
 * then finalGuard AFTER it. Both guards verify the complete audit envelope.
 * This permits serialized counters without a stale Worker-side CAS snapshot. */
export function servicePlannedMutationAuditEvidence(env: Env, entry: AuditEntry, actor: AuditActor,
  dataClass: AuditRow['dataClass'], policy: DataClassMap, context: AppContext,
  projection: (eventId: string) => {
    write: { sql: string; bindings: (string | number | null)[] };
    before: { sql: string; bindings: (string | number | null)[] };
    after: { sql: string; bindings: (string | number | null)[] };
  }): MutationAuditEvidence & { finalGuard: D1PreparedStatement; eventId: string } {
  const row = { ...mutationRow(entry, dataClass), eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
    detail: { ...entry.detail, classification_policy_version: policy.version } };
  const request = auditRequestFrom(context), projected = projection(row.eventId);
  function parameters(part: typeof projected.write) {
    const { values, expressions } = auditParameters(row, actor, request);
    expressions[AUDIT_COLUMNS.indexOf('detail')] = `json_patch(?, (${part.sql}))`;
    return { expressions, values: [...values, ...part.bindings] };
  }
  function verify(part: typeof projected.write, changed: boolean) {
    const { expressions, values } = parameters(part);
    return abortIf(env, `${changed ? 'changes()<>1 OR ' : ''}${missingReceipt(expressions, policy, true)}`, values);
  }
  const { expressions, values } = parameters(projected.write);
  return { eventId: row.eventId, write: env.DB.prepare(`${INSERT_COLUMNS} VALUES (${expressions.join(', ')})`).bind(...values),
    guard: verify(projected.before, true), finalGuard: verify(projected.after, false) };
}

/** Classified local mutations shared by HTTP and trusted job execution.
 * Complete batch manifests belong in detail; the indexed target list is capped. */
export function attributedMutationAuditEvidence(env: Env, user: JWTPayload, entry: AuditEntry, dataClass: AuditRow['dataClass'],
  policy: DataClassMap, options: { context?: AppContext; targetIds?: string[]; via?: string } = {}): ExactMutationAuditEvidence {
  const row = withConfigImport(mutationRow(entry, dataClass), options.context);
  if (options.targetIds) { row.targetIds = options.targetIds.slice(0, 200); row.targetCount = options.targetIds.length; }
  return preparedAuditEvidence(env, row, actorFromUser(user, options.via ?? null), options.context ? auditRequestFrom(options.context) : NO_REQUEST,
    false, undefined, policy);
}

export function sessionAuditEvidence(env: Env, envelope: AuditEnvelope, options: { requirePreviousChange?: boolean; refreshHash?: string; policy?: DataClassMap } = {}): MutationAuditEvidence {
  return preparedAuditEvidence(env, envelope.row, envelope.actor, envelope.request, options.requirePreviousChange,
    { sessionRefreshHash: options.refreshHash }, options.policy);
}

/** Retry delivery only when the primary stream contains this exact envelope.
 * A conflicting event ID must never cause an outbox receipt to be discarded. */
export function auditDeliveryEvidence(env: Env, envelope: AuditEnvelope): MutationAuditEvidence {
  const { row, actor, request } = envelope;
  if (!row.eventId || !row.occurredAt) throw new Error('Stable audit delivery identity required');
  return { write: insertAuditStatement(env, row, actor, request),
    guard: abortIf(env, missingReceipt(), auditValues(row, actor, request)) };
}
