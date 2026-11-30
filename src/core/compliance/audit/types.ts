import type { ContainerKind, DataClass } from '../classification/model';

export type EventClass = 'auth' | 'read' | 'mutation' | 'export' | 'admin';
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

export type ExactMutationAuditEvidence = MutationAuditEvidence & {
  /** Re-read the exact receipt after an uncertain acknowledgement. */
  verify(): D1PreparedStatement;
};

export interface AuditEnvelope { row: AuditRow; actor: AuditActor; request: AuditRequest }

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

/** One announced read, before classification has been applied. */
export interface PendingRead {
  /** 'page.read' | 'page.list' | 'page.search' | 'media.read' | ... */
  action: string;
  kind: ContainerKind;
  /** The container: a page type slug, an R2 key, a contributor id. */
  key: string;
  /** 'page' | 'media' | 'query' | ... */
  targetType: string;
  ids: string[];
  /** Rows returned, which may exceed ids.length once capped. */
  count: number;
  /** Hash of the criteria for a search; never the terms themselves. */
  queryFingerprint?: string;
  /** Set by a caller that knows better than the request context — a
   *  contributor API read acting for a user. */
  actor?: AuditActor;
  /** Host-owned metadata only; never bodies, query terms or credentials. */
  detail?: Record<string, unknown>;
  eventClass?: 'read' | 'export';
  /** Trusted source sensitivity (e.g. an audit row); policy can raise it, never lower it. */
  minimumClass?: DataClass;
  /** Trusted UUID provenance for deferred metadata whose draft ID may be gone. */
  uuidById?: Record<string, string>;
}
