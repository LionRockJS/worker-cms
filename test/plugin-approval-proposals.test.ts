import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { signJWT, formAuth } from './auth-fixtures';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';

// G4 (A.5.3): with independent approval required, a plugin trust grant waits
// for a second administrator.
const url = 'https://proposal-plugin.example.com';
const required = { INDEPENDENT_APPROVAL_REQUIRED: 'true' } as Partial<Env>;
let ip = 0;

async function cookie(sub: string) {
  return `access_token=${await signJWT({ sub, name: `Admin ${sub}`, email: `admin-${sub}@example.com`, role: sub === '19102' ? 'plugin-manager' : 'admin', type: 'access', exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET)}`;
}
async function call(path: string, as: string, overrides: Partial<Env> = {}, form?: Record<string, string>) {
  const ctx = createExecutionContext();
  ip++;
  const response = await worker.fetch(new Request(`https://cms.example.com/admin/plugins-manage${path}`, {
    method: form ? 'POST' : path.endsWith('/approve') || path.endsWith('/reject') ? 'POST' : 'GET',
    headers: { ...await formAuth(await cookie(as)), 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.7.0.${ip}`,
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual',
  }), { ...env, ...overrides } as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const approved = () => env.DB.prepare("SELECT prefix FROM plugin_file_prefix_approvals WHERE plugin_id = 'proposal-plugin' ORDER BY prefix").all()
  .then(({ results }) => results.map(row => row.prefix));
const proposals = () => env.DB.prepare('SELECT id, state, proposed_by, decided_by FROM plugin_approval_proposals ORDER BY rowid').all()
  .then(({ results }) => results as Array<{ id: string; state: string; proposed_by: number; decided_by: number | null }>);
const audited = (action: string) => env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE action = ?').bind(action).first<{ n: number }>().then(row => row?.n ?? 0);

beforeEach(async () => {
  for (const table of ['plugin_approval_proposals', 'plugin_file_prefix_approvals', 'plugin_identity_approvals', 'plugins', 'audit_events', 'users']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  for (const id of ['19100', '19101']) {
    await env.DB.prepare("INSERT INTO users (id, oauth_id, name, email, role) VALUES (?, ?, ?, ?, 'admin')").bind(id, `test:${id}`, `Admin ${id}`, `admin-${id}@example.com`).run();
  }
  await env.DB.prepare("INSERT INTO plugins (id, uuid, label, url, enabled, secret) VALUES (19110, 'proposal-plugin-uuid', 'Proposal', ?, 1, 'secret')").bind(url).run();
  await env.DB.prepare("INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id, approved_by) VALUES (19110, 'proposal-plugin', 'admin')").run();
  const fetch = vi.fn(async () => Response.json({ id: 'proposal-plugin', name: 'Proposal', version: '1', trustLevel: 'trusted-ui', capabilities: ['reveal:event'], filePrefixes: ['granted/'] }));
  clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); __injectPluginFetcher(url, { fetch } as unknown as Fetcher);
});
afterEach(() => { clearConfigCache(); clearManifestCache(); __clearInjectedFetchers(); });

it('applies a grant directly when independent approval is not required', async () => {
  const response = await call('/19110/files/approve', '19100', {}, { prefix: 'granted/' });
  expect(response.headers.get('Location')).toContain('flash=approved');
  expect(await approved()).toEqual(['granted/']);
  expect(await proposals()).toEqual([]);
});

it('records a grant as a proposal, refuses self-approval and applies it for a second administrator', async () => {
  const proposed = await call('/19110/files/approve', '19100', required, { prefix: 'granted/' });
  expect(proposed.headers.get('Location')).toContain('flash=proposed');
  expect(await approved()).toEqual([]);
  const [pending] = await proposals();
  expect(pending).toMatchObject({ state: 'pending', proposed_by: 19100 });
  expect(await audited('plugin.approval-propose')).toBe(1);

  const listed = await call('/proposals', '19101', required);
  expect(await listed.json()).toMatchObject({ proposals: [{ id: pending.id, action: 'plugin.file_prefix.approve', key: 'granted/', proposedBy: 19100 }] });

  const self = await call(`/proposals/${pending.id}/approve`, '19100', required);
  expect(self.status).toBe(403);
  expect(await self.json()).toEqual({ error: 'self_approval' });
  expect(await approved()).toEqual([]);
  expect(await env.DB.prepare("SELECT json_extract(detail, '$.reason') AS reason FROM audit_events WHERE action = 'permission.denied' ORDER BY seq DESC LIMIT 1").first())
    .toEqual({ reason: 'self_approval' });

  const second = await call(`/proposals/${pending.id}/approve`, '19101', required);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ result: 'approved' });
  expect(await approved()).toEqual(['granted/']);
  expect(await proposals()).toEqual([{ id: pending.id, state: 'approved', proposed_by: 19100, decided_by: 19101 }]);
  // The grant itself is attributed to the approver.
  expect(await env.DB.prepare("SELECT actor_user_id FROM audit_events WHERE action = 'plugin.file_prefix.approve'").first())
    .toEqual({ actor_user_id: '19101' });

  expect((await call(`/proposals/${pending.id}/approve`, '19101', required)).status).toBe(409);
});

it('refuses a proposal whose plugin registration changed after it was made', async () => {
  await call('/19110/files/approve', '19100', required, { prefix: 'granted/' });
  const [pending] = await proposals();
  await env.DB.prepare("UPDATE plugins SET uuid = 'replaced-plugin-uuid' WHERE id = 19110").run();

  const stale = await call(`/proposals/${pending.id}/approve`, '19101', required);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: 'proposal_stale' });
  expect(await approved()).toEqual([]);
  expect((await proposals())[0].state).toBe('stale');
});

it('lets either administrator reject a proposal, and applies revocations directly', async () => {
  await call('/19110/files/approve', '19100', required, { prefix: 'granted/' });
  const [pending] = await proposals();
  expect((await call(`/proposals/${pending.id}/reject`, '19100', required)).status).toBe(200);
  expect((await call(`/proposals/${pending.id}/approve`, '19101', required)).status).toBe(409);
  expect(await approved()).toEqual([]);

  await env.DB.prepare("INSERT INTO plugin_file_prefix_approvals (plugin_id, prefix, approved_by) VALUES ('proposal-plugin', 'granted/', 'admin')").run();
  const revoked = await call('/19110/files/revoke', '19100', required, { prefix: 'granted/' });
  expect(revoked.headers.get('Location')).toContain('flash=revoked');
  expect(await approved()).toEqual([]);
  expect((await proposals()).length).toBe(1);
});

it('H30 refuses to delegate personal data access with plugin management alone', async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO roles (name, label, builtin) VALUES ('plugin-manager', 'Plugin manager', 0)"),
    env.DB.prepare("INSERT INTO role_permissions (role, permission) VALUES ('plugin-manager', 'plugin:manage')"),
    env.DB.prepare("INSERT INTO users (id, oauth_id, name, email, role) VALUES (19102, 'test:19102', 'Admin 19102', 'admin-19102@example.com', 'plugin-manager')"),
  ]);
  const response = await call('/19110/capabilities/approve', '19102', {}, { capability: 'reveal:event' });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'grant_exceeds_authority' });
  expect(await env.DB.prepare("SELECT 1 FROM plugin_capability_approvals WHERE plugin_id = 'proposal-plugin' AND capability = 'reveal:event'").first()).toBeNull();
});
