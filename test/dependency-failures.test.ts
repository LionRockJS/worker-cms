import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, expect, it } from 'vitest';
import type { Env } from '../src/types';
import app from '../src/index';
import { signJWT } from './auth-fixtures';
import { publishPageToTargets } from '../src/features/publish';

// G6 (A.8.14): when a dependency fails, the CMS refuses or degrades safely,
// leaves no half-written state, and keeps what it needs to recover.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const uuid = 'dependency-failure-7000';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM external_operations').run();
  await env.DB.prepare('DELETE FROM pages WHERE id = 7000').run();
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages WHERE uuid = ?').bind(uuid).run();
});

it('keeps the draft and records an uncertain operation when the published database is down', async () => {
  await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (7000, ?, 'Draft', 'draft', 'story', '{}')").bind(uuid).run();
  // Reads still answer; the write batch fails, as when the database drops mid-publish.
  const published = env.PUBLISHED_DB!;
  const outage = { ...env, PUBLISHED_DB: { prepare: published.prepare.bind(published), batch: () => Promise.reject(new Error('PUBLISHED_DB unavailable')) } } as unknown as Env;

  const outcome = await publishPageToTargets(outage, 7000, { userId: null, roles: null, sessionSid: null, via: 'system:publish' });
  expect(outcome?.failures).toEqual(['d1']);
  expect(await env.DB.prepare('SELECT name FROM pages WHERE id = 7000').first()).toEqual({ name: 'Draft' });
  expect(await env.PUBLISHED_DB!.prepare('SELECT 1 FROM pages WHERE uuid = ?').bind(uuid).first()).toBeNull();
  expect(await env.DB.prepare("SELECT state FROM external_operations WHERE kind = 'publish.page'").first()).toEqual({ state: 'uncertain' });
});

it('registers no media file when storage is down', async () => {
  const directory = `outage-${crypto.randomUUID()}`;
  const body = new FormData();
  body.append('dir', directory);
  body.append('file', new File([PNG], 'outage.png', { type: 'image/png' }));
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT({ sub: '1', email: 'admin@example.com', name: 'Admin User', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET);
  const bucket = new Proxy(env.MEDIA_BUCKET!, { get: (target, key) => key === 'put' ? () => Promise.reject(new Error('R2 unavailable')) : Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key) });

  const response = await app.fetch(new Request('http://localhost/admin/upload', {
    method: 'POST', body, headers: { Cookie: `access_token=${token}`, 'Sec-Fetch-Site': 'same-origin' },
  }), { ...env, MEDIA_BUCKET: bucket } as unknown as Env, createExecutionContext());
  expect(response.status).toBeGreaterThanOrEqual(500);
  expect(await env.DB.prepare('SELECT key FROM media_files WHERE key LIKE ?').bind(`${directory}/%`).first()).toBeNull();
});

it('finishes the scheduled tick when one maintenance step fails', async () => {
  const worker = app as unknown as { scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> };
  await env.DB.prepare('ALTER TABLE external_operations RENAME TO external_operations_hidden').run();
  try {
    const ctx = createExecutionContext();
    await expect(worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env as unknown as Env, ctx))
      .resolves.toBeUndefined();
    await waitOnExecutionContext(ctx);
  } finally {
    await env.DB.prepare('ALTER TABLE external_operations_hidden RENAME TO external_operations').run();
  }
});
