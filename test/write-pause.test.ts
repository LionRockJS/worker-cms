import { signedFetch } from './signed-fetch';
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';
import worker from '../src/index';
import { WRITE_PAUSE_RETRY_SECONDS } from '../src/core/http/write-pause';
import type { WorkerEnv } from '../src/types';

// WRITE_PAUSE stops every database writer for a cutover: requests other than
// static files, scheduled work and queued jobs.

const paused = () => ({ ...env, WRITE_PAUSE: 'true' }) as unknown as WorkerEnv;

async function fetchPaused(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await signedFetch(worker, new Request(`http://localhost${path}`, init), paused(), ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

it('answers 503 with Retry-After for admin, auth, plugin API and public requests', async () => {
  for (const [path, init] of [
    ['/admin', {}],
    ['/auth/login', {}],
    ['/auth/refresh', { method: 'POST' }],
    ['/__cms/pages', { method: 'POST', headers: { 'x-plugin-id': 'x', 'x-plugin-secret': 'y' } }],
    ['/', {}],
  ] as const) {
    const response = await fetchPaused(path, init);
    expect(response.status, path).toBe(503);
    expect(response.headers.get('Retry-After')).toBe(String(WRITE_PAUSE_RETRY_SECONDS));
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  }
});

it('still serves static files', async () => {
  expect((await fetchPaused('/assets/does-not-exist.css')).status).not.toBe(503);
});

it('is off unless WRITE_PAUSE is exactly true', async () => {
  for (const value of [undefined, '', 'false', '1']) {
    const ctx = createExecutionContext();
    const response = await signedFetch(worker, new Request('http://localhost/auth/login'), { ...env, WRITE_PAUSE: value } as unknown as WorkerEnv, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status, String(value)).not.toBe(503);
  }
});

it('retries queued jobs later instead of running or dropping them', async () => {
  const retried: Array<{ delaySeconds?: number } | undefined> = [];
  let acked = 0;
  const batch = {
    queue: 'test',
    messages: [{ body: { kind: 'anything' }, ack: () => { acked += 1; }, retry: () => undefined }],
    ackAll: () => { acked += 1; },
    retryAll: (options?: { delaySeconds?: number }) => { retried.push(options); },
  } as unknown as MessageBatch<unknown>;
  await worker.queue(batch, paused());
  expect(retried).toEqual([{ delaySeconds: WRITE_PAUSE_RETRY_SECONDS }]);
  expect(acked).toBe(0);
});

it('skips scheduled work without touching the database', async () => {
  const marker = `pause-${crypto.randomUUID()}`;
  // An expired session is what the scheduled hygiene pass would delete.
  await env.DB.prepare("INSERT OR IGNORE INTO users (id, oauth_id, email, name, role) VALUES (7301, 'test:7301', 'pause@example.com', 'Pause', 'viewer')").run();
  await env.DB.prepare(
    "INSERT INTO sessions (user_id, refresh_token_hash, expires_at) VALUES (7301, ?, datetime('now', '-1 day'))",
  ).bind(marker).run();
  const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE refresh_token_hash = ?').bind(marker).first<{ n: number }>();
  expect(before?.n).toBe(1);
  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController, paused(), createExecutionContext());
  const after = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE refresh_token_hash = ?').bind(marker).first<{ n: number }>();
  expect(after?.n).toBe(before?.n);
});
