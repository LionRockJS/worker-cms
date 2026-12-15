import type { JWTPayload } from '../../../types';
import { connectingIp } from '../../http/client-ip';
import type { AppContext } from '../../http/context';
import type { AuditActor, AuditEntry, AuditEnvelope, AuditRequest, AuditRow, EventClass } from './types';

// Attribute rows to internal identities. Keep detail bounded and omit emails
// and content bodies so an event does not retain a second copy of that data.

/** Entity types whose changes are configuration rather than content. They get
 *  the longer `admin_config` retention: low volume, high forensic value. */
const ADMIN_ENTITY_TYPES = new Set([
  'user', 'pending_users', 'user_oauth_identity', 'role', 'plugin', 'settings', 'locale', 'shared_credits', 'page_type', 'block_type',
  // Reading the audit log is itself an administrative act and is kept as long.
  'audit', 'plugin_state', 'plugin_sequence',
]);

/** Longest user-agent we keep; the full string is unbounded and adds nothing. */
const USER_AGENT_LIMIT = 256;

export const NO_REQUEST: AuditRequest = { requestId: null, sourceIp: null, userAgent: null };

/** A mutation entry resolved to a row: the entity type picks the retention. */
export function mutationRow(entry: AuditEntry, dataClass: AuditRow['dataClass'] = 'none'): AuditRow {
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

export function actorFromUser(user: JWTPayload | undefined, via: string | null = null): AuditActor {
  return {
    userId: user ? String(user.sub) : null,
    roles: user?.role ?? null,
    sessionSid: user?.sid ?? null,
    via,
  };
}

export function auditRequestFrom(c: AppContext): AuditRequest {
  const headers = c.req.raw.headers;
  return {
    requestId: headers.get('cf-ray'),
    sourceIp: connectingIp(headers),
    userAgent: headers.get('user-agent')?.slice(0, USER_AGENT_LIMIT) ?? null,
  };
}

export function withConfigImport(row: AuditRow, context: AppContext | undefined): AuditRow {
  const item = context?.get('configImport');
  return item ? { ...row, detail: { ...row.detail, config_import: item } } : row;
}

/** Refusals have no business mutation/target. Actor identity must come from an
 * already authenticated context, never rejected credentials or provider input. */
export function authDenialEnvelope(c: AppContext, action: string, dataClass: AuditRow['dataClass'], detail: Record<string, unknown>, actor: AuditActor): AuditEnvelope {
  return { row: { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), action, eventClass: 'auth', retentionClass: 'auth',
    outcome: 'denied', dataClass, targetType: null, targetId: null, targetCount: null, targetIds: null,
    containerKey: null, queryFingerprint: null, detail }, actor, request: auditRequestFrom(c) };
}

/** Session evidence contains internal IDs and bounded lifecycle metadata,
 * never JWTs, token IDs/hashes or user profile values. */
export function sessionAuditEnvelope(c: AppContext | undefined, action: string, userId: number, roles: string | null,
  sessionId: number | null, dataClass: AuditRow['dataClass'], detail: Record<string, unknown>, via: string | null = null): AuditEnvelope {
  return { row: { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), action, eventClass: 'auth', retentionClass: 'auth',
    outcome: 'success', dataClass, targetType: 'session', targetId: sessionId === null ? null : String(sessionId), targetCount: 1,
    targetIds: null, containerKey: null, queryFingerprint: null, detail },
    actor: { userId: String(userId), roles, sessionSid: sessionId === null ? null : String(sessionId), via },
    request: c ? auditRequestFrom(c) : NO_REQUEST };
}

/** Outbox evidence uses the same envelope as the primary audit stream. */
export function mutationAuditEnvelope(c: AppContext, entry: AuditEntry, dataClass: AuditRow['dataClass'], actor: AuditActor): AuditEnvelope {
  return { row: { ...mutationRow(entry, dataClass), eventId: crypto.randomUUID(), occurredAt: new Date().toISOString() },
    actor, request: auditRequestFrom(c) };
}

/** The signed-in user as an audit actor, or an actor-less one off an
 *  unauthenticated route. */
export function contextActor(c: AppContext, via: string | null = null): AuditActor {
  return actorFromUser(c.get('user') as JWTPayload | undefined, via);
}
