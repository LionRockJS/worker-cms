import { env } from 'cloudflare:workers';
import { beforeEach, expect, it } from 'vitest';
import type { Env } from '../src/types';
import { reconcileJobSignal, reconcileJobSignals, sendJobSignal } from '../src/features/jobs/signals';
import { operationRecord } from '../src/core/compliance/operations/external-operations';

// W4b R4: a job's first queue signal is an external operation.
const actor = { userId: '6001', via: null };
const sent: unknown[] = [];
const queue = (fail = false) => ({ send: async (message: unknown) => { if (fail) throw new Error('queue unavailable'); sent.push(message); } }) as unknown as Queue<unknown>;
const withQueue = (fail = false) => ({ ...env, ADMIN_JOBS_QUEUE: queue(fail) }) as unknown as Env;

async function job(id: string, overrides: { attempts?: number; status?: string; created?: string; body?: string } = {}) {
  const at = overrides.created ?? '2026-12-01T00:00:00.000Z';
  await env.DB.prepare(`INSERT INTO admin_jobs (id, type, status, plugin_id, method, path, content_type, body, user_json, attempts, created_at, updated_at)
    VALUES (?, 'plugin_admin_action', ?, 'archive', 'POST', '/__plugin/admin/export', 'application/json', ?, ?, ?, ?, ?)`)
    .bind(id, overrides.status ?? 'queued', overrides.body ?? '{"all":true}', JSON.stringify({ sub: '6001', role: 'admin' }),
      overrides.attempts ?? 0, at, at).run();
}
const lostSignal = async (id: string) => {
  await expect(sendJobSignal(env as unknown as Env, queue(true), id, actor)).rejects.toThrow('queue unavailable');
  return (await operationRecord(env as unknown as Env, `queue:${id}`))!;
};

beforeEach(async () => {
  sent.length = 0;
  await env.DB.prepare('DELETE FROM external_operations').run();
  await env.DB.prepare('DELETE FROM admin_jobs').run();
});

it('records a delivered first signal as done and a failed one as uncertain', async () => {
  await job('job-a');
  await sendJobSignal(env as unknown as Env, queue(), 'job-a', actor);
  expect(await operationRecord(env as unknown as Env, 'queue:job-a')).toMatchObject({ kind: 'queue.send', state: 'done', targets: ['job-a'] });
  expect(sent).toEqual([{ kind: 'cms_admin_job', jobId: 'job-a' }]);

  await job('job-b');
  expect((await lostSignal('job-b')).state).toBe('uncertain');
});

it('resends a lost first signal to a job no runner has claimed', async () => {
  await job('job-c');
  const operation = await lostSignal('job-c');
  expect(await reconcileJobSignal(withQueue(), operation)).toBe('reapplied');
  expect(sent).toEqual([{ kind: 'cms_admin_job', jobId: 'job-c' }]);
  expect(await operationRecord(env as unknown as Env, 'queue:job-c')).toMatchObject({ state: 'resolved', attempts: 2 });
});

it('confirms a signal whose job was claimed anyway, and abandons one whose job is gone', async () => {
  await job('job-d');
  const claimed = await lostSignal('job-d');
  await env.DB.prepare("UPDATE admin_jobs SET status = 'running', attempts = 1 WHERE id = 'job-d'").run();
  await job('job-e');
  const gone = await lostSignal('job-e');
  await env.DB.prepare("DELETE FROM admin_jobs WHERE id = 'job-e'").run();

  expect(await reconcileJobSignals(withQueue())).toEqual({ confirmed: 1, abandoned: 1 });
  expect(sent).toEqual([]);
  expect((await operationRecord(env as unknown as Env, claimed.id))?.state).toBe('resolved');
  expect((await operationRecord(env as unknown as Env, gone.id))?.state).toBe('resolved');
});

it('leaves a lost signal to an operator when the user submitted the same job again', async () => {
  await job('job-f', { created: '2026-12-01T00:00:00.000Z' });
  const operation = await lostSignal('job-f');
  await job('job-g', { created: '2026-12-01T00:00:05.000Z' });
  expect(await reconcileJobSignal(withQueue(), operation)).toBe('resubmitted');
  expect(sent).toEqual([]);
  expect((await operationRecord(env as unknown as Env, operation.id))?.state).toBe('uncertain');

  // A different payload is not a resubmission.
  await env.DB.prepare("UPDATE admin_jobs SET body = '{\"all\":false}' WHERE id = 'job-g'").run();
  expect(await reconcileJobSignal(withQueue(), operation)).toBe('reapplied');
});

it('stops resending after the attempt cap', async () => {
  await job('job-h');
  await lostSignal('job-h');
  await env.DB.prepare("UPDATE external_operations SET attempts = 8 WHERE id = 'queue:job-h'").run();
  expect(await reconcileJobSignal(withQueue(), (await operationRecord(env as unknown as Env, 'queue:job-h'))!)).toBe('capped');
  expect(sent).toEqual([]);
});
