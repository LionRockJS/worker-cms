// The admin_jobs table: creating, claiming and completing a durable job.
//
// The queue message shape is core's (src/core/extensions.ts) because the
// Worker's `queue()` handler and the ADMIN_JOBS_QUEUE binding type belong to
// the entrypoint; everything about what a job *is* belongs here.

import type { Env, JWTPayload } from '../../types';
import { captureAccessAuthorization, captureSelfAuthorization, type AccessAuthorization } from '../../core/auth/access/access-authorization';
import { contextActor } from '../../core/compliance/audit/envelope';
import type { AuditActor } from '../../core/compliance/audit/types';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import { abortIf } from '../../core/db/transaction-guard';
import { beginServiceAuditedMutation, beginSystemAuditedMutation } from '../../core/compliance/evidence/audited-mutation/runner';
import type { AppContext } from '../../core/http/context';
import { assertRegulatedWritesAllowed } from '../../core/compliance/regulated/writes';
import type { AdvancedSearchCriterion, AdvancedSearchOperator } from '../../core/search/database/search';
import type { BulkPageAction } from '../../core/pages/bulk-action';
import type { CmsAdminJobMessage } from '../../core/extensions';

export const CMS_ADMIN_JOB_KIND = 'cms_admin_job' as const;

export type AdminJobType = 'plugin_admin_action' | 'advanced_search_bulk_action';
export type AdminJobStatus = 'queued' | 'running' | 'done' | 'failed';
export type AdvancedSearchBulkScope = 'selected' | 'all';

export interface PluginAdminActionInput {
  pluginId: string;
  method: string;
  path: string;
  contentType: string | null;
  body: string;
  user: JWTPayload;
}

export interface AdvancedSearchBulkActionInput {
  action: BulkPageAction;
  scope: AdvancedSearchBulkScope;
  ids: number[];
  pageTypes: string[];
  criteria: AdvancedSearchCriterion[];
  operator: AdvancedSearchOperator;
  status?: 'draft' | 'scheduled' | 'live' | 'ended';
  targetTagIds: number[];
  searchText: string;
  replacementText: string;
  returnTo: string;
  user: JWTPayload;
}

export interface AdvancedSearchBulkActionPayload extends Omit<AdvancedSearchBulkActionInput, 'user'> {
  resolvedAll?: boolean;
  cursor?: number;
  updated?: number;
  refused?: number;
  failedTargets?: string[];
}

interface AdminJobRow {
  id: string;
  type: AdminJobType;
  status: AdminJobStatus;
  plugin_id: string | null;
  method: string | null;
  path: string | null;
  content_type: string | null;
  body: string | null;
  user_json: string | null;
  attempts: number;
  result_status: number | null;
  result_location: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface AdminJobRecord {
  id: string;
  type: AdminJobType;
  status: AdminJobStatus;
  pluginId: string | null;
  method: string | null;
  path: string | null;
  contentType: string | null;
  body: string | null;
  user: JWTPayload | null;
  userJson: string | null;
  attempts: number;
  resultStatus: number | null;
  resultLocation: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export function cmsAdminJobMessage(jobId: string): CmsAdminJobMessage {
  return { kind: CMS_ADMIN_JOB_KIND, jobId };
}

export function isCmsAdminJobMessage(body: unknown): body is CmsAdminJobMessage {
  if (!body || typeof body !== 'object') return false;
  const candidate = body as { kind?: unknown; jobId?: unknown };
  return candidate.kind === CMS_ADMIN_JOB_KIND && typeof candidate.jobId === 'string' && candidate.jobId.length > 0;
}

// Include the saved request in the private compare-and-swap, but never in the receipt.
const jobFields = ['id', 'type', 'status', 'plugin_id', 'method', 'path', 'content_type', 'body', 'user_json',
  'attempts', 'result_status', 'result_location', 'error', 'created_at', 'updated_at', 'started_at', 'completed_at'] as const;
const exactJob = jobFields.map(field => `${field} IS ?`).join(' AND ');
const jobValues = (row: AdminJobRow) => jobFields.map(field => row[field]);

function jobStateGuard(env: Env, row: AdminJobRow) {
  return abortIf(env, `NOT EXISTS (SELECT 1 FROM admin_jobs WHERE ${exactJob})`, jobValues(row));
}

const jobRunnerActor: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'system:admin-job-runner' };

async function beginJobMutation(env: Env, actor = jobRunnerActor, authorization?: AccessAuthorization, context?: AppContext) {
  const policy = authorization?.policy ?? await resolveDataClasses(env, true);
  if (!policy.ok) throw new Error('Job classification unavailable');
  const authority = { actor, policy, check: () => authorization ? [authorization.guard()] : [] };
  const spec = { snapshot: {}, classify: [['table', 'admin_jobs'] as ['table', string]] };
  return context ? beginServiceAuditedMutation(context, spec, authority) : beginSystemAuditedMutation(env, spec, authority);
}

export async function createPluginAdminActionJob(env: Env, input: PluginAdminActionInput, context?: AppContext): Promise<AdminJobRecord> {
  return enqueue(env, input.user, {
    type: 'plugin_admin_action', plugin_id: input.pluginId, method: input.method, path: input.path,
    content_type: input.contentType, body: input.body,
  }, context);
}

export async function createAdvancedSearchBulkActionJob(env: Env, input: AdvancedSearchBulkActionInput, context?: AppContext): Promise<AdminJobRecord> {
  const { user, ...payload } = input;
  const capability = input.action === 'publish' || input.action === 'unpublish' ? 'content:publish'
    : input.action === 'delete' ? 'content:delete' : 'content:write';
  return enqueue(env, user, {
    type: 'advanced_search_bulk_action', plugin_id: null, method: null, path: null, content_type: null,
    body: JSON.stringify(payload),
  }, context, capability);
}

async function enqueue(env: Env, user: JWTPayload,
  payload: Pick<AdminJobRow, 'type' | 'plugin_id' | 'method' | 'path' | 'content_type' | 'body'>,
  context?: AppContext, capability?: 'content:publish' | 'content:delete' | 'content:write'): Promise<AdminJobRecord> {
  assertRegulatedWritesAllowed(env);
  const principal = context?.get('user') ?? user;
  const authority = context && (capability
    ? await captureAccessAuthorization(env, principal, capability)
    : await captureSelfAuthorization(env, principal));
  if (authority && !authority.allowed) throw new Error('Job enqueue authority unavailable');
  const now = jobTimestamp();
  const row: AdminJobRow = {
    ...payload, id: crypto.randomUUID(), status: 'queued', user_json: JSON.stringify(principal), attempts: 0,
    result_status: null, result_location: null, error: null, created_at: now, updated_at: now,
    started_at: null, completed_at: null,
  };
  const actor = context ? contextActor(context) : { userId: user.sub, roles: user.role, sessionSid: user.sid ?? null, via: null };
  const mutation = await beginJobMutation(env, actor, authority, context);
  await mutation.commit((_rows, tools) => ({
    groups: [{
      writes: [{
        sql: `INSERT INTO admin_jobs (${jobFields.join(', ')}) VALUES (${jobFields.map(() => '?').join(', ')})`,
        args: jobValues(row),
      }],
      evidence: { dataClass: tools.dataClass(), entry: {
        action: 'job.enqueue', entityType: 'admin_job', entityId: row.id, detail: { job_type: row.type, status: row.status },
      } },
    }],
    expect: [jobStateGuard(env, row)],
  }));
  return rowToRecord(row);
}

export async function claimAdminJob(env: Env, id: string): Promise<AdminJobRecord | null> {
  assertRegulatedWritesAllowed(env);
  const { DB: db } = env;
  const select = () => db.prepare('SELECT * FROM admin_jobs WHERE id = ?').bind(id).first<AdminJobRow>();
  const before = await select();
  if (before?.status !== 'queued') return null;
  if (!Number.isSafeInteger(before.attempts + 1) || before.attempts < 0) throw new Error('Invalid job attempt');

  const now = jobTimestamp();
  const claimId = crypto.randomUUID();
  const row: AdminJobRow = {
    ...before, status: 'running', attempts: before.attempts + 1, error: null,
    started_at: before.started_at ?? now, updated_at: now,
  };
  const mutation = await beginJobMutation(env);
  const expect = [jobStateGuard(env, row)];
  try {
    await mutation.commit((_rows, tools) => ({
      groups: [{
        writes: [{
          sql: `UPDATE admin_jobs SET status = 'running', attempts = ?, error = NULL, started_at = ?, updated_at = ?
            WHERE ${exactJob}`,
          args: [row.attempts, row.started_at, now, ...jobValues(before)],
        }],
        evidence: { dataClass: tools.dataClass(), entry: {
          action: 'job.claim', entityType: 'admin_job', entityId: id,
          detail: { job_type: row.type, job_attempt: row.attempts, claim_id: claimId, status: row.status },
        } },
      }],
      expect,
    }));
  } catch (error) {
    // A duplicate consumer may have won while this worker was preparing the
    // claim. Only the worker whose receipt committed can recover a lost acknowledgement.
    const current = await select();
    if (current?.status === 'running' && jobFields.every(field => current[field] === row[field])) {
      const acknowledged = await db.prepare(`SELECT 1 FROM audit_events WHERE action = 'job.claim'
        AND target_type = 'admin_job' AND target_id = ? AND json_extract(detail, '$.claim_id') = ?`).bind(id, claimId).first();
      if (acknowledged) return rowToRecord(current);
    }
    if (current?.status !== 'queued' || current.attempts > before.attempts) return null;
    throw error;
  }
  return rowToRecord(row);
}

/** A stale worker must not overwrite a newer claim or changed payload. */
export const claimedJobSql = " AND status='running' AND attempts=? AND body IS ? AND updated_at IS ? AND user_json IS ?";
export const claimedJobBindings = (claim: AdminJobRecord) => [claim.attempts, claim.body, claim.updatedAt, claim.userJson];

export class AdminJobOutcomeUnavailableError extends Error {
  constructor(cause: unknown) { super('Job outcome evidence unavailable', { cause }); }
}

type JobOutcome =
  | { status: 'done'; resultStatus: number; location: string | null }
  | { status: 'queued'; body: string }
  | { status: 'failed'; error: string };

export function completeAdminJob(env: Env, claim: AdminJobRecord, resultStatus: number, location: string | null): Promise<boolean> {
  return recordJobOutcome(env, claim, { status: 'done', resultStatus, location });
}

export function requeueAdminJob(env: Env, claim: AdminJobRecord, body: string): Promise<boolean> {
  return recordJobOutcome(env, claim, { status: 'queued', body });
}

export function failAdminJob(env: Env, claim: AdminJobRecord, error: unknown): Promise<boolean> {
  return recordJobOutcome(env, claim, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
}

async function recordJobOutcome(env: Env, claim: AdminJobRecord, outcome: JobOutcome): Promise<boolean> {
  assertRegulatedWritesAllowed(env);
  try {
    const { DB: db } = env;
    const selectClaim = () => db.prepare(`SELECT * FROM admin_jobs WHERE id = ? AND type = ?${claimedJobSql}`)
      .bind(claim.id, claim.type, ...claimedJobBindings(claim)).first<AdminJobRow>();
    const before = await selectClaim();
    if (!before || before.plugin_id !== claim.pluginId || before.method !== claim.method ||
      before.path !== claim.path || before.content_type !== claim.contentType) return false;

    const now = jobTimestamp();
    const transitionId = crypto.randomUUID();
    const row: AdminJobRow = {
      ...before, status: outcome.status, updated_at: now,
      ...(outcome.status === 'done' ? {
        result_status: outcome.resultStatus, result_location: outcome.location, error: null, completed_at: now,
      } : outcome.status === 'queued' ? { body: outcome.body, error: null } : { error: outcome.error }),
    };
    const mutation = await beginJobMutation(env);
    const expect = [jobStateGuard(env, row)];
    try {
      await mutation.commit((_rows, tools) => ({
        groups: [{
          writes: [{
            sql: `UPDATE admin_jobs SET status = ?, updated_at = ?, body = ?, result_status = ?,
              result_location = ?, error = ?, completed_at = ? WHERE ${exactJob}`,
            args: [row.status, row.updated_at, row.body, row.result_status, row.result_location, row.error, row.completed_at, ...jobValues(before)],
          }],
          evidence: { dataClass: tools.dataClass(), entry: {
            action: 'job.outcome', entityType: 'admin_job', entityId: claim.id,
            detail: { transition_id: transitionId, job_type: claim.type, job_attempt: claim.attempts, status: row.status,
              ...(outcome.status === 'done' ? { result_status: outcome.resultStatus } : {}) },
          } },
        }],
        expect,
      }));
      return true;
    } catch (error) {
      const current = await db.prepare('SELECT * FROM admin_jobs WHERE id = ?').bind(claim.id).first<AdminJobRow>();
      if (current && jobFields.every(field => current[field] === row[field])) {
        const written = await db.prepare(`SELECT 1 FROM audit_events WHERE action = 'job.outcome'
          AND target_type = 'admin_job' AND target_id = ? AND json_extract(detail, '$.transition_id') = ?`)
          .bind(claim.id, transitionId).first();
        if (written) return true;
      }
      if (!current || jobFields.some(field => current[field] !== before[field])) return false;
      throw error;
    }
  } catch (error) {
    throw new AdminJobOutcomeUnavailableError(error);
  }
}

/**
 * Close a job that never ran because its user submitted the same request again
 * and that later job has finished. The job is marked failed ("superseded by
 * …") and its uncertain first-signal operation resolved `superseded`, in one
 * audited batch. The compare-and-swap only matches a job still queued and
 * never claimed, so a job that started meanwhile is left alone.
 */
export async function supersedeQueuedJob(env: Env, jobId: string, laterJobId: string, operationId: string): Promise<boolean> {
  assertRegulatedWritesAllowed(env);
  const before = await env.DB.prepare("SELECT * FROM admin_jobs WHERE id = ? AND status = 'queued' AND attempts = 0")
    .bind(jobId).first<AdminJobRow>();
  if (!before) return false;
  const now = jobTimestamp();
  const row: AdminJobRow = { ...before, status: 'failed', error: `Superseded by job ${laterJobId}`, updated_at: now, completed_at: now };
  const mutation = await beginJobMutation(env);
  try {
    await mutation.commit((_rows, tools) => ({
      groups: [{
        writes: [
          {
            sql: `UPDATE admin_jobs SET status = ?, error = ?, updated_at = ?, completed_at = ? WHERE ${exactJob}`,
            args: [row.status, row.error, row.updated_at, row.completed_at, ...jobValues(before)],
          },
          {
            sql: `UPDATE external_operations SET state = 'resolved', resolution = 'superseded', resolved_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP WHERE id = ? AND kind = 'queue.send' AND state = 'uncertain'`,
            args: [operationId],
          },
        ],
        evidence: { dataClass: tools.dataClass(), entry: {
          action: 'job.outcome', entityType: 'admin_job', entityId: jobId,
          detail: { transition_id: crypto.randomUUID(), job_type: before.type, job_attempt: 0, status: 'failed',
            superseded_by: laterJobId, operation_id: operationId },
        } },
      }],
      expect: [jobStateGuard(env, row)],
    }));
    return true;
  } catch {
    // Lost a race with a claim or another reconciliation: nothing committed.
    return false;
  }
}

export async function getAdminJob(db: D1DatabaseClient, id: string): Promise<AdminJobRecord | null> {
  const row = await db.prepare('SELECT * FROM admin_jobs WHERE id = ?').bind(id).first<AdminJobRow>();
  return row ? rowToRecord(row) : null;
}

function rowToRecord(row: AdminJobRow): AdminJobRecord {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    pluginId: row.plugin_id,
    method: row.method,
    path: row.path,
    contentType: row.content_type,
    body: row.body,
    user: parseUser(row.user_json),
    userJson: row.user_json,
    attempts: row.attempts,
    resultStatus: row.result_status,
    resultLocation: row.result_location,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function parseUser(value: string | null): JWTPayload | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as JWTPayload;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function jobTimestamp(): string {
  return new Date().toISOString();
}
