// What the admin reports, and announces, when a page was not published or withdrawn.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, expect, it } from 'vitest';
import worker from '../src/index';
import { createAuthSession, type IssuedAuthTokens } from '../src/core/auth/sessions/sessions';
import { clearRolePermissionsCache } from '../src/core/auth/access/roles';
import { applyBulkPageAction, bulkActionFlash } from '../src/core/pages/bulk-action';
import { ingestSubmissions } from '../src/features/publish/submission-ingest';
import type { Env } from '../src/types';

const admin = { id: 9931, email: 'messages-admin@example.invalid', name: 'Messages admin', role: 'admin' };
const noTargets = { PUBLISH_TARGETS: ',' } as Partial<Env>;
let session: IssuedAuthTokens;

async function flash(path: string, overrides: Partial<Env> = {}): Promise<string> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://cms.example.com/admin${path}`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams().toString(),
    headers: { Cookie: `__Host-access_token=${session.accessToken}`, 'Sec-Fetch-Site': 'same-origin', Origin: 'https://cms.example.com',
      'CF-Connecting-IP': '10.98.0.1', 'Content-Type': 'application/x-www-form-urlencoded' },
  }), { ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined, ...overrides }, ctx);
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(302);
  return new URL(response.headers.get('Location')!, 'https://x').searchParams.get('flash') ?? '';
}
const announced = async (event: string) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE action = ?')
  .bind(`page.${event}`).first<{ n: number }>())!.n;

beforeEach(async () => {
  clearRolePermissionsCache();
  for (const table of ['pages', 'audit_events', 'sessions', 'external_operations']) await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.prepare("DELETE FROM settings WHERE key = 'submissions.ingest.cursor'").run();
  await env.PUBLISHED_DB.prepare('DELETE FROM pages').run();
  await env.DB.prepare('INSERT INTO users (id, oauth_id, email, name, role) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET role = excluded.role')
    .bind(admin.id, `fixture:${admin.id}`, admin.email, admin.name, admin.role).run();
  session = await createAuthSession(env, admin);
  await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9932, 'messages-page', 'Page', 'messages-page', 'article', '{}')").run();
});

it('says a page without a target was not published, and announces nothing', async () => {
  expect(await flash('/pages/9932/publish', noTargets)).toBe('Not published: no publish target takes this page type');
  expect(await announced('publish')).toBe(0);

  expect(await flash('/pages/9932/publish')).toBe('Page published successfully');
  expect(await announced('publish')).toBe(1);
});

it('counts pages without a target as skipped in a bulk publish', async () => {
  const user = { sub: String(admin.id), email: admin.email, name: admin.name, role: admin.role } as Parameters<typeof applyBulkPageAction>[1];
  const outcome = await applyBulkPageAction({ ...env, ...noTargets } as Env, user, 'publish', [9932]);
  expect(outcome).toMatchObject({ updated: 0, refused: 1 });
  expect(bulkActionFlash('publish', outcome.updated, outcome.refused)).toContain('No pages updated; 1 page was skipped');
  expect(await announced('publish')).toBe(0);
});

it('says a submission was not withdrawn, and announces nothing', async () => {
  await env.PUBLISHED_DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (-9933, 'messages-submission', 'Guest', 'guest', 'rsvp', '{}')").run();
  await ingestSubmissions(env);
  const { id } = (await env.DB.prepare("SELECT id FROM pages WHERE uuid = 'messages-submission'").first<{ id: number }>())!;
  expect(await flash(`/pages/${id}/unpublish`)).toContain('Submission pages cannot be unpublished');
  expect(await announced('unpublish')).toBe(0);
  expect(await env.PUBLISHED_DB.prepare("SELECT 1 FROM pages WHERE uuid = 'messages-submission'").first()).not.toBeNull();
});
