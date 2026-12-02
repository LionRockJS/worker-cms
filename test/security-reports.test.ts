import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, expect, it } from 'vitest';
import app from '../src/index';
import type { Env } from '../src/types';
import { signJWT } from './auth-fixtures';
import { routeReports } from '../src/features/audit/security-reports';

// G7 (A.6.8): anyone signed in can report a security concern; it is routed to
// responders as a reference and category only, acknowledged, and closed.
const description = 'Got an email asking for my password with a link to cms-login.example.net';
let alerts: Array<{ key: string | null; body: Record<string, unknown> }> = [];
let ip = 0;
const monitor = (ok = true) => ({ fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  alerts.push({ key: request.headers.get('Idempotency-Key'), body: await request.json() });
  return new Response(null, { status: ok ? 202 : 503 });
} }) as unknown as Fetcher;
const withMonitor = (ok = true) => ({ ...env, AUDIT_MONITOR: monitor(ok), AUDIT_MONITOR_SOURCE: 'cms-test' }) as unknown as Env;

async function call(path: string, as: { sub: string; role: string }, testEnv: Env, init: { form?: Record<string, string>; json?: unknown } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT({ sub: as.sub, email: `${as.role}@example.com`, name: as.role, role: as.role, type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET);
  ip++;
  const headers: Record<string, string> = { Cookie: `access_token=${token}`, 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.5.0.${ip}` };
  let body: BodyInit | undefined;
  if (init.form) { body = new URLSearchParams(init.form).toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
  if (init.json !== undefined) { body = JSON.stringify(init.json); headers['Content-Type'] = 'application/json'; }
  const ctx = createExecutionContext();
  const response = await app.fetch(new Request(`http://localhost${path}`, { method: body ? 'POST' : 'GET', body, headers, redirect: 'manual' }), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const viewer = { sub: '8101', role: 'viewer' };
const responder = { sub: '8102', role: 'admin' };
const report = (testEnv: Env, text = description) => call('/admin/profile/security-report', viewer, testEnv, { form: { category: 'phishing', description: text } });
const reference = (response: Response) => new URL(response.headers.get('Location')!, 'http://localhost').searchParams.get('received')!;

beforeEach(async () => {
  alerts = [];
  await env.DB.prepare('DELETE FROM security_reports').run();
  await env.DB.prepare("DELETE FROM audit_events WHERE action LIKE 'security.%'").run();
  await env.DB.prepare('DELETE FROM users WHERE id IN (8101, 8102)').run();
  await env.DB.prepare("INSERT INTO users (id, oauth_id, name, email, role) VALUES (8101, 'test:8101', 'Viewer', 'viewer@example.com', 'viewer'), (8102, 'test:8102', 'Responder', 'admin@example.com', 'admin')").run();
});

it('lets a viewer report a concern and get a reference, routed without its description', async () => {
  expect((await call('/admin/profile/security-report', viewer, withMonitor())).status).toBe(200);
  const response = await report(withMonitor());
  expect(response.status).toBe(302);
  const ref = reference(response);
  expect(ref).toMatch(/^SR-[0-9A-F]{8}$/);

  expect(await env.DB.prepare('SELECT category, description, reported_by, state, routed_at IS NOT NULL AS routed FROM security_reports').first())
    .toEqual({ category: 'phishing', description, reported_by: 8101, state: 'received', routed: 1 });
  expect(alerts).toEqual([{ key: expect.stringMatching(/^workforce-report:/), body: expect.objectContaining({ kind: 'workforce-report', reference: ref, category: 'phishing', source: 'cms-test' }) }]);
  expect(JSON.stringify(alerts)).not.toContain('password');
  // The audit event records the report, not its text.
  const event = await env.DB.prepare("SELECT target_id, detail FROM audit_events WHERE action = 'security.report'").first<{ target_id: string; detail: string }>();
  expect(event?.target_id).toBe(ref);
  expect(event?.detail).not.toContain('password');
});

it('refuses an empty or oversized report', async () => {
  expect((await report(withMonitor(), '   ')).headers.get('Location')).toContain('error=invalid');
  expect((await report(withMonitor(), 'x'.repeat(1001))).headers.get('Location')).toContain('error=invalid');
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM security_reports').first()).toEqual({ n: 0 });
});

it('keeps an unrouted report and routes it once the receiver answers', async () => {
  await report(withMonitor(false));
  expect(await env.DB.prepare('SELECT routed_at, route_attempts FROM security_reports').first()).toEqual({ routed_at: null, route_attempts: 1 });
  await env.DB.prepare('UPDATE security_reports SET next_route_at = 0').run();
  expect(await routeReports(withMonitor())).toMatchObject({ routed: 1, open: 1 });
  expect(await env.DB.prepare('SELECT route_attempts, routed_at IS NOT NULL AS routed FROM security_reports').first()).toEqual({ route_attempts: 2, routed: 1 });
});

it('escalates a report nobody acknowledged within a day, once', async () => {
  await report(withMonitor());
  await env.DB.prepare("UPDATE security_reports SET reported_at = datetime('now', '-25 hours')").run();
  alerts = [];
  expect(await routeReports(withMonitor())).toMatchObject({ escalated: 1 });
  expect(alerts.map(({ body }) => body.kind)).toEqual(['workforce-report-escalation']);
  expect(await routeReports(withMonitor())).toMatchObject({ escalated: 0 });
});

it('lets a responder acknowledge with a severity and close with an outcome, each audited', async () => {
  const ref = reference(await report(withMonitor()));
  const listed = await call('/admin/audit/reports', responder, withMonitor());
  expect(await listed.json()).toMatchObject({ reports: [{ reference: ref, category: 'phishing', description, state: 'received' }] });
  expect((await call('/admin/audit/reports', viewer, withMonitor())).status).not.toBe(200);

  expect((await call(`/admin/audit/reports/${ref}/close`, responder, withMonitor(), { json: { outcome: 'no-action' } })).status).toBe(409);
  expect((await call(`/admin/audit/reports/${ref}/acknowledge`, responder, withMonitor(), { json: { severity: 'urgent' } })).status).toBe(400);
  expect((await call(`/admin/audit/reports/${ref}/acknowledge`, responder, withMonitor(), { json: { severity: 'high', assignee: 8102 } })).status).toBe(200);
  expect((await call(`/admin/audit/reports/${ref}/close`, responder, withMonitor(), { json: { outcome: 'incident-opened' } })).status).toBe(400);
  expect((await call(`/admin/audit/reports/${ref}/close`, responder, withMonitor(), { json: { outcome: 'incident-opened', caseReference: 'INC-2041' } })).status).toBe(200);

  expect(await env.DB.prepare('SELECT state, severity, assignee, acknowledged_by, outcome, case_reference, closed_by FROM security_reports').first())
    .toEqual({ state: 'closed', severity: 'high', assignee: 8102, acknowledged_by: 8102, outcome: 'incident-opened', case_reference: 'INC-2041', closed_by: 8102 });
  const actions = (await env.DB.prepare("SELECT action FROM audit_events WHERE action LIKE 'security.report%' ORDER BY seq").all<{ action: string }>()).results.map(({ action }) => action);
  expect(actions).toEqual(['security.report', 'security.report-acknowledge', 'security.report-close']);
});
