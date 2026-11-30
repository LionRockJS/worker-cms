import type { Env } from '../../../types';
import type { AppContext } from '../../http/context';
import { actorFromUser, auditRequestFrom, mutationRow, NO_REQUEST } from './envelope';
import type { AuditActor, AuditEntry, AuditRequest, AuditRow, AuditRowExpressions, MutationAuditSelect } from './types';

export const AUDIT_COLUMNS = [
  'event_id', 'occurred_at', 'event_class', 'data_class', 'retention_class', 'action', 'outcome',
  'actor_user_id', 'actor_roles', 'acting_via', 'session_sid', 'request_id', 'source_ip', 'user_agent',
  'target_type', 'target_id', 'target_ids', 'target_count', 'container_key', 'query_fingerprint', 'detail',
] as const;
export const INSERT_COLUMNS = `INSERT INTO audit_events (${AUDIT_COLUMNS.join(', ')})`;

// Use the event timestamp when supplied. The database sequence orders events
// that share a timestamp within a request.
export function auditValues(row: AuditRow, actor: AuditActor, request: AuditRequest) {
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

// Registration resolves the generated internal ID inside the business batch.
// The provider identifier is only a query parameter, never retained in audit.
export interface AuditLookup { newUserOAuthId?: string; identityOAuthId?: string; sessionRefreshHash?: string }

export function auditParameters(row: AuditRow, actor: AuditActor, request: AuditRequest, lookup?: AuditLookup) {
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

export function insertAuditStatement(env: Env, row: AuditRow, actor: AuditActor, request: AuditRequest, requirePreviousChange = false,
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
  return insertAuditStatement(env, row, actor, NO_REQUEST);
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
  const request = auditRequestFrom(c);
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
