import { env } from 'cloudflare:workers';
import { beforeEach, expect, it } from 'vitest';
import type { Env } from '../src/types';
import { ID_TOKEN_CLOCK_SKEW_SECONDS, idTokenClaims } from '../src/routes/auth';
import { reconcileJobSignal, sendJobSignal } from '../src/features/jobs/signals';
import { operationRecord, recordOperationSent, supersededTargets } from '../src/core/compliance/operations/external-operations';

// G6 (A.8.17): ordering never depends on wall-clock agreement, and external
// timestamps are accepted only within a bounded skew.
const testEnv = env as unknown as Env;
const now = () => Math.floor(Date.now() / 1000);
const token = (claims: Record<string, unknown>) =>
  `x.${btoa(JSON.stringify({ iss: 'https://appleid.apple.com', aud: 'client', exp: now() + 600, ...claims })).replace(/=+$/, '')}.y`;
const check = (claims: Record<string, unknown>) => idTokenClaims(token(claims), { issuer: 'https://appleid.apple.com', audience: 'client' });

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM external_operations').run();
  await env.DB.prepare('DELETE FROM admin_jobs').run();
});

it('accepts an identity token from a provider clock within the allowed skew, and refuses one beyond it', () => {
  expect(check({ iat: now() - 5 })).not.toBeNull();
  expect(check({ iat: now() + ID_TOKEN_CLOCK_SKEW_SECONDS - 5, nbf: now() + 10 })).not.toBeNull();
  expect(check({ iat: now() + ID_TOKEN_CLOCK_SKEW_SECONDS + 60 })).toBeNull();
  expect(check({ nbf: now() + ID_TOKEN_CLOCK_SKEW_SECONDS + 60 })).toBeNull();
  expect(check({ nbf: 'soon' })).toBeNull();
  expect(check({ exp: now() - 1 })).toBeNull();
});

async function job(id: string, created: string) {
  await env.DB.prepare(`INSERT INTO admin_jobs (id, type, status, plugin_id, method, path, content_type, body, user_json, attempts, created_at, updated_at)
    VALUES (?, 'plugin_admin_action', 'queued', 'archive', 'POST', '/x', 'application/json', '{}', '{"sub":"1"}', 0, ?, ?)`).bind(id, created, created).run();
}

it('finds a resubmitted job by insertion order even when its timestamp is equal or earlier', async () => {
  const queue = { send: async () => { throw new Error('lost'); } } as unknown as Queue<unknown>;
  const withQueue = { ...env, ADMIN_JOBS_QUEUE: { send: async () => {} } } as unknown as Env;
  await job('first', '2026-12-01T00:00:10.000Z');
  await expect(sendJobSignal(testEnv, queue, 'first', { userId: '1', via: null })).rejects.toThrow();
  // The second Worker's clock is behind: its job looks older than the first.
  await job('second', '2026-12-01T00:00:05.000Z');
  expect(await reconcileJobSignal(withQueue, (await operationRecord(testEnv, 'queue:first'))!)).toBe('resubmitted');
});

it('orders operations on the same target by insertion, not by their timestamps', async () => {
  const operation = (id: string) => ({ id, kind: 'publish.page', destination: 'd1', targets: ['page-uuid'], actor: { userId: '1', via: null }, dataClass: 'none' });
  await recordOperationSent(testEnv, operation('older'));
  await recordOperationSent(testEnv, operation('newer'));
  await env.DB.prepare("UPDATE external_operations SET created_at = '2000-01-01 00:00:00' WHERE id = 'newer'").run();
  expect(await supersededTargets(testEnv, (await operationRecord(testEnv, 'older'))!)).toEqual(new Set(['page-uuid']));
  expect(await supersededTargets(testEnv, (await operationRecord(testEnv, 'newer'))!)).toEqual(new Set());
});
