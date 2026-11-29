// ============================================================
// Audit logging.
//
// Everything recorded goes into one stream, audit_events: admin mutations,
// authentication, and permission denials. Reads and exports join them in a
// later phase. See docs/audit/access-logging-design-2026-10-29.md.
//
// Two rules the envelope exists to keep:
//   - no email, ever. The actor is an internal user id, so erasing an account
//     removes the identity without touching the trail — an email copied into
//     every row survives in exactly the rows we are obliged to retain.
//   - occurred_at is set here, not by CURRENT_TIMESTAMP, whose whole seconds
//     cannot order concurrent events. Workers also freezes the clock between
//     I/O, so events inside one request share a timestamp; `seq` is what
//     orders those.
//
// Legacy logAudit writes are fire-and-forget via waitUntil; paths that require
// durable evidence must batch their mutation and audit statement together.
// Detail payloads should stay small (slugs,
// filenames, failure reasons) — never content bodies, and never an email or
// any other identifier that erasure has to be able to reach.
// ============================================================

import { classificationPolicyFailureSql, type DataClassMap } from '../data-classes';
import type { Env, JWTPayload } from '../../../types';
import type { AppContext } from '../../http/context';
import { recordAuditOutage } from './audit-outages';
import { abortIf } from '../../db/transaction-guard';
import { requestContext } from '../../http/request-context';

/** Entity types whose changes are configuration rather than content. They get
 *  the longer `admin_config` retention: low volume, high forensic value. */
const ADMIN_ENTITY_TYPES = new Set([
  'user', 'user_oauth_identity', 'role', 'plugin', 'settings', 'locale', 'shared_credits', 'page_type', 'block_type',
  // Reading the audit log is itself an administrative act and is kept as long.
  'audit', 'plugin_state', 'plugin_sequence',
]);

/** Longest user-agent we keep; the full string is unbounded and adds nothing. */
const USER_AGENT_LIMIT = 256;

type EventClass = 'auth' | 'read' | 'mutation' | 'export' | 'admin';
type Outcome = 'success' | 'denied' | 'error';

/** One recorded mutation. */
export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string | number;
  detail?: Record<string, unknown>;
  outcome?: Outcome;
}

/** A fully resolved row, after class and retention have been decided. */
export interface AuditRow {
  /** Stable identity/time for idempotent administrative reconciliation receipts. */
  eventId?: string;
  occurredAt?: string;
  action: string;
  eventClass: EventClass;
  retentionClass: string;
  outcome: Outcome;
  /** 'none' until a classified container is involved. */
  dataClass: 'none' | 'pii' | 'phi';
  targetType: string | null;
  /** The single target, kept scalar so it is indexable. */
  targetId: string | null;
  /** Several targets, capped; targetCount stays authoritative. */
  targetIds: string[] | null;
  targetCount: number | null;
  containerKey: string | null;
  queryFingerprint: string | null;
  detail: Record<string, unknown> | null;
}

/** Who the action is attributed to. A contributor acting on its own behalf, or
 *  a sign-in that never identified anyone, has no user — hence the nulls. */
export interface AuditActor {
  userId: string | null;
  roles: string | null;
  sessionSid: string | null;
  via: string | null;
}

/** Request details every event carries. All null off a request — a queued job
 *  replays an action with no inbound headers of its own. */
export interface AuditRequest {
  requestId: string | null;
  sourceIp: string | null;
  userAgent: string | null;
}

const NO_REQUEST: AuditRequest = { requestId: null, sourceIp: null, userAgent: null };

const AUDIT_COLUMNS = [
  'event_id', 'occurred_at', 'event_class', 'data_class', 'retention_class', 'action', 'outcome',
  'actor_user_id', 'actor_roles', 'acting_via', 'session_sid', 'request_id', 'source_ip', 'user_agent',
  'target_type', 'target_id', 'target_ids', 'target_count', 'container_key', 'query_fingerprint', 'detail',
] as const;
const INSERT_COLUMNS = `INSERT INTO audit_events (${AUDIT_COLUMNS.join(', ')})`;

function auditValues(row: AuditRow, actor: AuditActor, request: AuditRequest) {
  return [
    row.eventId ?? crypto.randomUUID(),
    row.occurredAt ?? new Date().toISOString(),
    row.eventClass,
    row.dataClass,
    row.retentionClass,
    row.action,
    row.outcome,
    actor.userId,
    actor.roles,
    actor.via,
    actor.sessionSid,
    request.requestId,
    request.sourceIp,
    request.userAgent,
    row.targetType,
    row.targetId,
    row.targetIds ? JSON.stringify(row.targetIds) : null,
    row.targetCount,
    row.containerKey,
    row.queryFingerprint,
    row.detail ? JSON.stringify(row.detail) : null,
  ];
}

/** Neutral failure for authenticated services/background mutation producers. */
export class ServiceMutationUnavailableError extends Error {constructor(){super('Service mutation evidence unavailable');}}
export { requestFrom as auditRequestFrom };

// Registration resolves the generated internal ID inside the business batch.
// The provider identifier is only a query parameter, never retained in audit.
interface AuditLookup { newUserOAuthId?: string; identityOAuthId?: string; sessionRefreshHash?: string }

function auditParameters(row: AuditRow, actor: AuditActor, request: AuditRequest, lookup?: AuditLookup) {
  const values = auditValues(row, actor, request);
  const expressions = values.map(() => '?');
  if (lookup?.newUserOAuthId !== undefined) {
    for (const index of [7, 15]) {
      expressions[index] = '(SELECT CAST(id AS TEXT) FROM users WHERE oauth_id = ?)';
      values[index] = lookup.newUserOAuthId;
    }
  }
  if (lookup?.identityOAuthId !== undefined) {
    expressions[15] = '(SELECT CAST(id AS TEXT) FROM user_oauth_identities WHERE oauth_id = ?)';
    values[15] = lookup.identityOAuthId;
  }
  if (lookup?.sessionRefreshHash !== undefined) {
    for (const index of [10, 15]) {
      expressions[index] = '(SELECT CAST(id AS TEXT) FROM sessions WHERE refresh_token_hash = ?)';
      values[index] = lookup.sessionRefreshHash;
    }
  }
  return { values, expressions };
}

function statement(env: Env, row: AuditRow, actor: AuditActor, request: AuditRequest, requirePreviousChange = false,
  lookup?: AuditLookup) {
  const { expressions: placeholders, values } = auditParameters(row, actor, request, lookup);
  // A missing/stale target or an ignored mutation must roll back the entire
  // batch, not commit success evidence. Invalid JSON throws only on failure.
  if (requirePreviousChange) placeholders[5] = "CASE WHEN changes() = 1 THEN ? ELSE json('{') END";
  const sql = `${INSERT_COLUMNS} VALUES (${placeholders.join(', ')})` + (row.eventId ? ' ON CONFLICT(event_id) DO NOTHING' : '');
  return env.DB.prepare(sql).bind(...values);
}

/** Shared statement builder for health probes and reconciliation receipts. */
export function auditStatement(env: Env, row: AuditRow, actor: AuditActor) {
  return statement(env, row, actor, NO_REQUEST);
}

/** A mutation entry resolved to a row: the entity type picks the retention. */
function mutationRow(entry: AuditEntry, dataClass: AuditRow['dataClass'] = 'none'): AuditRow {
  const eventClass: EventClass = ADMIN_ENTITY_TYPES.has(entry.entityType) ? 'admin' : 'mutation';
  const hasTarget = entry.entityId !== undefined && entry.entityId !== null;
  return {
    action: entry.action,
    eventClass,
    retentionClass: eventClass === 'admin' ? 'admin_config' : dataClass === 'phi' ? 'phi_mutation' : 'content_mutation',
    outcome: entry.outcome ?? 'success',
    dataClass,
    targetType: entry.entityType,
    targetId: hasTarget ? String(entry.entityId) : null,
    targetIds: null,
    targetCount: hasTarget ? 1 : null,
    containerKey: null,
    queryFingerprint: null,
    detail: entry.detail ?? null,
  };
}

function actorFromUser(user: JWTPayload | undefined, via: string | null = null): AuditActor {
  return {
    userId: user ? String(user.sub) : null,
    roles: user?.role ?? null,
    sessionSid: user?.sid ?? null,
    via,
  };
}

function requestFrom(c: AppContext): AuditRequest {
  const headers = c.req.raw.headers;
  return {
    requestId: headers.get('cf-ray'),
    sourceIp: headers.get('cf-connecting-ip'),
    userAgent: headers.get('user-agent')?.slice(0, USER_AGENT_LIMIT) ?? null,
  };
}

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

/**
 * Prepare attributable mutation evidence for the SAME D1 batch as a protected
 * policy/business mutation. The caller must not run it separately or use this
 * for effects outside that database. This does not make retries idempotent.
 */
export interface MutationAuditEvidence {
  /** Both statements must follow the mutation, in this order, in the same batch. */
  write: D1PreparedStatement;
  guard: D1PreparedStatement;
}

type ExactMutationAuditEvidence = MutationAuditEvidence & {
  /** Re-read the exact receipt after an uncertain acknowledgement. */
  verify(): D1PreparedStatement;
};

function preparedAuditEvidence(env: Env, row: AuditRow, actor: AuditActor, request: AuditRequest,
  requirePreviousChange = false, lookup?: AuditLookup, policy?: DataClassMap): ExactMutationAuditEvidence {
  if (policy) row = { ...row, detail: { ...row.detail, classification_policy_version: policy.version } };
  const prepared = { ...row, eventId: row.eventId ?? crypto.randomUUID(), occurredAt: row.occurredAt ?? new Date().toISOString() };
  const { values: expected, expressions } = auditParameters(prepared, actor, request, lookup);
  const matches = AUDIT_COLUMNS.map((column, index) => `${column} IS ${expressions[index]}`).join(' AND ');
  // A zero-row insert, or a trigger that removes/rewrites the new row, must
  // roll back the business mutation without depending on a table constraint.
  const missing = `NOT EXISTS (SELECT 1 FROM audit_events WHERE ${matches})${policy ? ` OR (${classificationPolicyFailureSql(policy)})` : ''}`;
  return {
    write: statement(env, prepared, actor, request, requirePreviousChange, lookup),
    guard: abortIf(env, `changes() <> 1 OR ${missing}`, expected),
    verify: () => abortIf(env, missing, expected),
  };
}

/** Batch with a newly created account and its provider identity, before issuing
 * any session. The validated provider authenticates the new account; there is
 * no CMS session yet. Do not use this for existing-account identity linking. */
export function registrationAuditEvidence(c: AppContext, oauthId: string, provider: string,
  dataClass: AuditRow['dataClass'], policy?: DataClassMap, initialRole = 'viewer'): MutationAuditEvidence {
  const row = mutationRow({ action: 'user.create', entityType: 'user', detail: { provider, role_after: initialRole } }, dataClass);
  row.targetCount = 1;
  return preparedAuditEvidence(c.env, row,
    { userId: null, roles: initialRole, sessionSid: null, via: `oauth:${provider}` }, requestFrom(c), true, { newUserOAuthId: oauthId }, policy);
}

/** A verified provider authenticates an existing account. Identity linking
 * additionally carries the CMS session that authorized the link. Values in
 * detail must be field names/internal IDs, never provider subjects or profiles. */
export function oauthAccountAuditEvidence(c: AppContext, entry: AuditEntry, dataClass: AuditRow['dataClass'],
  actor: AuditActor, identityOAuthId?: string, policy?: DataClassMap): MutationAuditEvidence {
  const row = mutationRow(entry, dataClass);
  if (identityOAuthId !== undefined) row.targetCount = 1;
  return preparedAuditEvidence(c.env, row, actor, requestFrom(c), true, { identityOAuthId }, policy);
}

/** Prepare off-request mutation evidence; caller must batch it with the write. */
export function auditEvidence(env: Env, row: AuditRow, actor: AuditActor): MutationAuditEvidence {
  return preparedAuditEvidence(env, row, actor, NO_REQUEST);
}

function withConfigImport(row: AuditRow, context: AppContext | undefined): AuditRow {
  const item = context?.get('configImport');
  return item ? { ...row, detail: { ...row.detail, config_import: item } } : row;
}

/** Prepare request-attributed evidence and its guard for the same D1 batch. */
export function mutationAuditEvidence(c: AppContext, entry: AuditEntry, dataClass: AuditRow['dataClass'],
  options: { requirePreviousChange?: boolean; policy?: DataClassMap } = {}): MutationAuditEvidence {
  const row = withConfigImport(mutationRow(entry, dataClass), c);
  return preparedAuditEvidence(c.env, row, actorFromUser(c.get('user')), requestFrom(c), options.requirePreviousChange, undefined, options.policy);
}

/** A credential-authenticated service is its own actor. An asserted user is
 * detail, never a fabricated CMS session or authenticated user principal. */
export function serviceMutationAuditEvidence(env: Env, entry: AuditEntry, actor: AuditActor,
  dataClass: AuditRow['dataClass'], policy: DataClassMap, context?: AppContext): ExactMutationAuditEvidence {
  return preparedAuditEvidence(env,mutationRow(entry, dataClass),actor,
    context?requestFrom(context):requestContext.getStore()?.auditRequest??NO_REQUEST,false,undefined,policy);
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
  const request = requestFrom(context), projected = projection(row.eventId);
  function parameters(part: typeof projected.write) {
    const { values, expressions } = auditParameters(row, actor, request);
    expressions[20] = `json_patch(?, (${part.sql}))`;
    return { expressions, values: [...values, ...part.bindings] };
  }
  function verify(part: typeof projected.write, changed: boolean) {
    const { expressions, values } = parameters(part);
    const matches = AUDIT_COLUMNS.map((column, index) => `${column} IS ${expressions[index]}`).join(' AND ');
    // A missing projection/result must never match a receipt rewritten to NULL.
    return abortIf(env, `${changed ? 'changes()<>1 OR ' : ''}NOT EXISTS (SELECT 1 FROM audit_events WHERE ${matches} AND detail IS NOT NULL) OR (${classificationPolicyFailureSql(policy)})`, values);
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
  return preparedAuditEvidence(env, row, actorFromUser(user, options.via ?? null), options.context ? requestFrom(options.context) : NO_REQUEST,
    false, undefined, policy);
}

export interface AuditEnvelope { row: AuditRow; actor: AuditActor; request: AuditRequest }

/** Refusals have no business mutation/target. Actor identity must come from an
 * already authenticated context, never rejected credentials or provider input. */
export function authDenialEnvelope(c: AppContext, action: string, dataClass: AuditRow['dataClass'], detail: Record<string, unknown>, actor: AuditActor): AuditEnvelope {
  return { row: { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), action, eventClass: 'auth', retentionClass: 'auth',
    outcome: 'denied', dataClass, targetType: null, targetId: null, targetCount: null, targetIds: null,
    containerKey: null, queryFingerprint: null, detail }, actor, request: requestFrom(c) };
}

/** Session evidence contains internal IDs and bounded lifecycle metadata,
 * never JWTs, token IDs/hashes or user profile values. */
export function sessionAuditEnvelope(c: AppContext | undefined, action: string, userId: number, roles: string | null,
  sessionId: number | null, dataClass: AuditRow['dataClass'], detail: Record<string, unknown>, via: string | null = null): AuditEnvelope {
  return { row: { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), action, eventClass: 'auth', retentionClass: 'auth',
    outcome: 'success', dataClass, targetType: 'session', targetId: sessionId === null ? null : String(sessionId), targetCount: 1,
    targetIds: null, containerKey: null, queryFingerprint: null, detail },
    actor: { userId: String(userId), roles, sessionSid: sessionId === null ? null : String(sessionId), via },
    request: c ? requestFrom(c) : NO_REQUEST };
}

export function sessionAuditEvidence(env: Env, envelope: AuditEnvelope, options: { requirePreviousChange?: boolean; refreshHash?: string; policy?: DataClassMap } = {}): MutationAuditEvidence {
  return preparedAuditEvidence(env, envelope.row, envelope.actor, envelope.request, options.requirePreviousChange,
    { sessionRefreshHash: options.refreshHash }, options.policy);
}

/** Outbox evidence uses the same envelope as the primary audit stream. */
export function mutationAuditEnvelope(c: AppContext, entry: AuditEntry, dataClass: AuditRow['dataClass'], actor: AuditActor): AuditEnvelope {
  return { row: { ...mutationRow(entry, dataClass), eventId: crypto.randomUUID(), occurredAt: new Date().toISOString() },
    actor, request: requestFrom(c) };
}

/** Retry delivery only when the primary stream contains this exact envelope.
 * A conflicting event ID must never cause an outbox receipt to be discarded. */
export function auditDeliveryEvidence(env: Env, envelope: AuditEnvelope): MutationAuditEvidence {
  const { row, actor, request } = envelope;
  if (!row.eventId || !row.occurredAt) throw new Error('Stable audit delivery identity required');
  const matches = AUDIT_COLUMNS.map(column => `${column} IS ?`).join(' AND ');
  return { write: statement(env, row, actor, request),
    guard: abortIf(env, `NOT EXISTS (SELECT 1 FROM audit_events WHERE ${matches})`, auditValues(row, actor, request)) };
}

/** Per-row SQL replacing envelope values in an INSERT ... SELECT. */
export interface AuditRowExpressions {
  targetId?: string;
  targetCount?: string;
  detail?: { sql: string; bindings: Array<string | number | null> };
}

/** One mutation envelope per selected row; append the FROM/WHERE clause to `sql`. */
export interface MutationAuditSelect {
  sql: string;
  bindings: Array<string | number | null>;
  actor: AuditActor;
  request: AuditRequest;
}

// UUIDv4 generated per selected row inside D1.
const ROW_UUID_SQL = "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', (abs(random()) % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))";

/**
 * Build the ordinary signed-in mutation envelope as an INSERT ... SELECT, so a
 * feature can record one event per row it is about to change from the same
 * D1 transaction. Actor, request, and retention match mutationAuditEvidence();
 * only the event id and the `perRow` columns are evaluated per selected row.
 */
export function mutationAuditSelect(c: AppContext, entry: AuditEntry, dataClass: AuditRow['dataClass'],
  occurredAt: string, perRow: AuditRowExpressions): MutationAuditSelect {
  const row = { ...mutationRow(entry, dataClass), occurredAt };
  const actor = actorFromUser(c.get('user'));
  const request = requestFrom(c);
  const values = auditValues(row, actor, request);
  const overrides = new Map<number, string | undefined>([
    [AUDIT_COLUMNS.indexOf('target_id'), perRow.targetId],
    [AUDIT_COLUMNS.indexOf('target_count'), perRow.targetCount],
  ]);
  const expressions: string[] = [];
  const bindings: Array<string | number | null> = [];
  values.forEach((value, index) => {
    const override = overrides.get(index);
    if (index === 0) expressions.push(ROW_UUID_SQL);
    else if (override !== undefined) expressions.push(override);
    else if (index === AUDIT_COLUMNS.indexOf('detail') && perRow.detail) {
      expressions.push(perRow.detail.sql);
      bindings.push(...perRow.detail.bindings);
    } else {
      expressions.push('?');
      bindings.push(value);
    }
  });
  return { sql: `${INSERT_COLUMNS} SELECT ${expressions.join(', ')}`, bindings, actor, request };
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
  afterResponse(c, statement(c.env, row, actor, requestFrom(c)).run(), [row], actor);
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
  return env.DB.batch(rows.map((row) => statement(env, row, actor, NO_REQUEST)))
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
  const request = requestFrom(c);
  const rows = entries.map(entry => mutationRow(entry));
  return c.env.DB.batch(rows.map((row) => statement(c.env, row, actor, request)))
    .then(() => undefined)
    .catch(async (error) => { await recordAuditOutage(c.env, 'audit-write', rows, actor); console.error('audit log failed', error); });
}

/** The signed-in user as an audit actor, or an actor-less one off an
 *  unauthenticated route. */
export function contextActor(c: AppContext, via: string | null = null): AuditActor {
  return actorFromUser(c.get('user') as JWTPayload | undefined, via);
}

/**
 * Writes pre-resolved rows in one batch. Used by the access-log middleware,
 * which has already decided each row's class and retention.
 *
 * `strict` is what makes ePHI fail closed: it rethrows so the caller can refuse
 * to serve a record it could not account for. Without it the write is
 * best-effort, like every other audit write.
 */
export async function writeAuditRows(
  c: AppContext,
  rows: AuditRow[],
  actor: AuditActor,
  strict = false,
): Promise<void> {
  if (!rows.length) return;
  const request = requestFrom(c);
  const statements = rows.map((row) => statement(c.env, row, actor, request));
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
      await env.DB.batch(rows.map(row => statement(env, row, actor, NO_REQUEST)));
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
