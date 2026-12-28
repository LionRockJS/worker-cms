import type { AuditActor, AuditRequest, DataClass } from '../../../types';

export type { AuditActor, AuditRequest, PendingRead } from '../../../types';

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
  dataClass: DataClass | 'none';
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
