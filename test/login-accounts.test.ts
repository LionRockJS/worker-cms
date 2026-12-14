import { env } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import { beforeEach, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { Env, Variables } from '../src/types';
import { registerOAuthUser } from '../src/core/auth/accounts/registration';
import { updateOAuthProfile } from '../src/core/auth/accounts/oauth-account';

// Stage 1 of docs/sub-account-plan.md: every user belongs to a login account.
// Existing users are backfilled one individual account each, new users get
// one at registration, and an individual account carries its user's email.

const testEnv = env as unknown as Env & { TEST_MIGRATIONS: { name: string; queries: string[] }[] };
const identity = { provider: 'github', providerUserId: 'acct-subject', oauthId: 'github:acct-subject', email: 'acct@example.invalid', name: 'Account Owner', avatarUrl: '' };

async function run<T>(action: (c: Parameters<typeof registerOAuthUser>[0]) => Promise<T>): Promise<T> {
  let result: T | undefined;
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.post('/run', async (c) => { result = await action(c); return c.text('done'); });
  const response = await app.fetch(new Request('https://cms.example.com/run', { method: 'POST' }), { ...env, REGULATED_MODE: undefined }, createExecutionContext());
  if (response.status !== 200) throw new Error(`action failed: ${response.status}`);
  return result as T;
}

async function account(userId: number) {
  return env.DB.prepare(`SELECT a.id, a.email, a.login_mode, u.can_manage_profiles FROM users u
    JOIN login_accounts a ON a.id = u.login_account_id WHERE u.id = ?`).bind(userId)
    .first<{ id: number; email: string; login_mode: string; can_manage_profiles: number }>();
}

beforeEach(async () => {
  for (const table of ['audit_mutation_outbox', 'audit_events', 'sessions', 'user_oauth_identities', 'users', 'login_accounts']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

it('backfills one individual account per existing user, reusing the user id, and reruns as a no-op', async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, oauth_id, email, name, role) VALUES (5101, 'github:old-1', 'old1@example.invalid', 'Old One', 'viewer')"),
    env.DB.prepare("INSERT INTO users (id, oauth_id, email, name, role, disabled_at) VALUES (5102, 'github:old-2', 'old2@example.invalid', 'Old Two', 'editor', '2026-01-01 00:00:00')"),
  ]);
  const migration = testEnv.TEST_MIGRATIONS.find((entry) => entry.name === '0019_login_accounts.sql')!;
  const backfill = migration.queries.filter((query) => /INSERT INTO login_accounts|UPDATE users SET login_account_id/.test(query));
  expect(backfill).toHaveLength(2);
  for (let pass = 0; pass < 2; pass += 1) {
    for (const query of backfill) await env.DB.prepare(query).run();
  }
  expect(await account(5101)).toMatchObject({ id: 5101, email: 'old1@example.invalid', login_mode: 'individual', can_manage_profiles: 0 });
  expect(await account(5102)).toMatchObject({ id: 5102, email: 'old2@example.invalid', login_mode: 'individual' });
  expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM login_accounts').first<{ n: number }>())?.n).toBe(2);
});

it('gives a newly registered user its own individual account', async () => {
  const user = await run((c) => registerOAuthUser(c, identity));
  expect(await account(user.id)).toMatchObject({ email: identity.email, login_mode: 'individual', can_manage_profiles: 0 });
});

it('reuses an account left without users, but never one that still has a user', async () => {
  await env.DB.prepare("INSERT INTO login_accounts (id, email) VALUES (6001, ?)").bind(identity.email).run();
  const user = await run((c) => registerOAuthUser(c, identity));
  expect((await account(user.id))?.id).toBe(6001);

  await env.DB.prepare("INSERT INTO login_accounts (id, email) VALUES (6002, 'taken@example.invalid')").run();
  await env.DB.prepare("INSERT INTO users (id, oauth_id, email, name, role, login_account_id) VALUES (6102, 'github:taken', 'taken-user@example.invalid', 'Taken', 'viewer', 6002)").run();
  await expect(run((c) => registerOAuthUser(c, { ...identity, providerUserId: 'other', oauthId: 'github:other', email: 'taken@example.invalid' }))).rejects.toThrow();
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE oauth_id = 'github:other'").first<{ n: number }>())?.n).toBe(0);
});

it('keeps an individual account email in step when the provider email changes', async () => {
  const user = await run((c) => registerOAuthUser(c, identity));
  await run((c) => updateOAuthProfile(c, user.id, { ...identity, email: 'renamed@example.invalid' }));
  expect(await account(user.id)).toMatchObject({ email: 'renamed@example.invalid' });
  expect((await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(user.id).first<{ email: string }>())?.email).toBe('renamed@example.invalid');
});
