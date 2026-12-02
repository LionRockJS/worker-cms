// ============================================================
// W4b R4: the first queue signal of an admin job, as an external operation.
//
// A job row commits before its queue message is sent. If the send throws or
// the Worker exits, the job stays queued and unclaimed, and the continuation
// resend (services.ts) does not reach it: that one only covers jobs a runner
// has already claimed. Recording the send lets the jobs cron find it.
//
// Reconciliation resends the signal: a duplicate message is harmless, since
// the runner claims a job by compare-and-swap. The hazard the continuation
// comment names is a different one: a user whose request failed may have
// submitted the same job again. When a later job with the same type, user and
// payload exists, the signal is not resent. Once that later job has finished,
// the earlier one is closed as superseded (job failed, operation resolved) in
// one audited batch; until then both wait. "Later" is insertion order, not
// created_at, so clock skew between Workers cannot hide one.
// ============================================================

import type { Env } from '../../types';
import {
  recordOperationOutcome, recordOperationSent, resolveOperation, uncertainOperations,
  type ExternalOperation, type OperationRecord,
} from '../../core/compliance/operations/external-operations';
import { cmsAdminJobMessage, supersedeQueuedJob } from './queue';

export const JOB_QUEUE_DESTINATION = 'queue:admin-jobs';
/** Same cap as publication reconciliation and the audit outbox. */
const MAX_SIGNAL_ATTEMPTS = 8;

function signalOperation(jobId: string, actor: ExternalOperation['actor']): ExternalOperation {
  return { id: `queue:${jobId}`, kind: 'queue.send', destination: JOB_QUEUE_DESTINATION, targets: [jobId], actor, dataClass: 'none' };
}

/** Send a job's first queue signal under a recorded operation. Throws if it cannot be recorded or sent. */
export async function sendJobSignal(env: Env, queue: Queue<unknown>, jobId: string, actor: ExternalOperation['actor']): Promise<void> {
  const operation = signalOperation(jobId, actor);
  await recordOperationSent(env, operation);
  try {
    await queue.send(cmsAdminJobMessage(jobId));
  } catch (error) {
    await recordOperationOutcome(env, operation, 'uncertain').catch(() => {});
    throw error;
  }
  await recordOperationOutcome(env, operation, 'done').catch(() => {});
}

export type SignalOutcome = 'confirmed' | 'reapplied' | 'abandoned' | 'resubmitted' | 'superseded' | 'capped' | 'retry';

interface JobState { status: string; attempts: number }

/** Settle one uncertain job signal. */
export async function reconcileJobSignal(env: Env, operation: OperationRecord): Promise<SignalOutcome> {
  const jobId = operation.targets[0];
  const job = await env.DB.prepare('SELECT status, attempts FROM admin_jobs WHERE id = ?').bind(jobId).first<JobState>();
  if (!job) {
    await resolveOperation(env, operation.id, 'abandoned');
    return 'abandoned';
  }
  // A claimed or finished job received a signal (this one or a later resend).
  if (job.status !== 'queued' || job.attempts > 0) {
    const resolution = operation.attempts > 1 ? 'reapplied' : 'confirmed';
    await resolveOperation(env, operation.id, resolution);
    return resolution;
  }
  // A finished resubmission wins: the earlier copy is closed as superseded.
  // One still queued or running leaves both alone until a later tick.
  const resubmitted = await env.DB.prepare(`SELECT later.id, later.status IN ('done', 'failed') AS finished
    FROM admin_jobs later, admin_jobs job
    WHERE job.id = ? AND later.id <> job.id AND later.rowid > job.rowid AND later.type = job.type
      AND json_extract(later.user_json, '$.sub') IS json_extract(job.user_json, '$.sub')
      AND later.plugin_id IS job.plugin_id AND later.method IS job.method AND later.path IS job.path
      AND later.content_type IS job.content_type AND later.body IS job.body
    ORDER BY finished DESC, later.rowid LIMIT 1`).bind(jobId).first<{ id: string; finished: number }>();
  if (resubmitted) {
    if (resubmitted.finished && await supersedeQueuedJob(env, jobId, resubmitted.id, operation.id)) return 'superseded';
    return 'resubmitted';
  }
  if (operation.attempts >= MAX_SIGNAL_ATTEMPTS || !env.ADMIN_JOBS_QUEUE) return 'capped';
  await recordOperationSent(env, operation);
  try {
    await env.ADMIN_JOBS_QUEUE.send(cmsAdminJobMessage(jobId));
  } catch {
    await recordOperationOutcome(env, operation, 'uncertain').catch(() => {});
    return 'retry';
  }
  // The queue accepted it, and delivers at least once.
  await resolveOperation(env, operation.id, 'reapplied');
  return 'reapplied';
}

/** Cron step: settle up to `limit` uncertain job signals. */
export async function reconcileJobSignals(env: Env, limit = 20): Promise<Partial<Record<SignalOutcome, number>>> {
  const counts: Partial<Record<SignalOutcome, number>> = {};
  for (const operation of await uncertainOperations(env, limit, 'queue.send')) {
    let outcome: SignalOutcome;
    try {
      outcome = await reconcileJobSignal(env, operation);
    } catch (error) {
      console.error(`job signal ${operation.id} reconciliation failed`, error);
      outcome = 'retry';
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}
