import { env } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';
import { hashPin, pinProblem, retryDelaySeconds } from '../src/features/profiles/pin';
import { hashToken } from '../src/core/auth/sessions/jwt';
import { signJWT } from './auth-fixtures';
import { clearRolePermissionsCache } from '../src/core/auth/access/roles';

// Family profiles, stage 2 of docs/sub-account-plan.md: the member chooser.
// Account 8001 is a family (Alex manages; Sam and Jo are children). Account
// 8002 is another family. Alex's linked provider signs the family in.

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const root = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const KEYRING = JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } });
const testEnv = { ...env, PII_KEYRING: KEYRING } as unknown as Env;
const PINS: Record<number, string> = { 8101: '507193', 8102: '4321', 8103: '8642', 8201: '1357' };
let ip = 0;

async function fetchWorker(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('Sec-Fetch-Site') && !headers.has('Origin')) headers.set('Sec-Fetch-Site', 'same-origin');
  ip += 1;
  headers.set('CF-Connecting-IP', `10.9.${Math.floor(ip / 250)}.${(ip % 250) + 1}`);
  return worker.fetch(new IncomingRequest(new URL(path, 'http://localhost'), { redirect: 'manual', ...init, headers }), testEnv, createExecutionContext());
}

async function seedFamilies() {
  clearRolePermissionsCache();
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO roles (name, label, builtin) VALUES ('family', 'Family', 0)"),
    env.DB.prepare("INSERT OR IGNORE INTO role_permissions (role, permission) VALUES ('family', 'plugin:access'), ('family', 'mindmap:view')"),
  ]);
  for (const table of ['audit_mutation_outbox', 'audit_events', 'login_challenges', 'profile_recovery_codes', 'profile_pins', 'sessions', 'user_sign_ins', 'user_oauth_identities', 'users', 'login_accounts']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO login_accounts (id, email, login_mode) VALUES (8001, 'family@example.invalid', 'profiles'), (8002, 'other@example.invalid', 'profiles')"),
    env.DB.prepare(`INSERT INTO users (id, oauth_id, email, name, role, login_account_id, can_manage_profiles) VALUES
      (8101, 'eventuai:family-subject', 'family@example.invalid', 'Alex', 'family', 8001, 1),
      (8102, NULL, 'family@example.invalid', 'Sam', 'family', 8001, 0),
      (8103, NULL, 'family@example.invalid', 'Jo', 'family', 8001, 0),
      (8201, 'eventuai:other-subject', 'other@example.invalid', 'Other', 'viewer', 8002, 1)`),
    env.DB.prepare("INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, oauth_id) VALUES (8101, 'eventuai', 'family-subject', 'eventuai:family-subject')"),
  ]);
  for (const [id, pin] of Object.entries(PINS)) {
    const { hash, keyVersion } = await hashPin(testEnv, Number(id), pin);
    await env.DB.prepare('INSERT INTO profile_pins (user_id, pin_hash, key_version) VALUES (?, ?, ?)').bind(Number(id), hash, keyVersion).run();
  }
}

/** A chooser challenge for `accountId`, as the cookie a browser would carry. */
async function challenge(accountId = 8001, expiresIn = '+600 seconds'): Promise<string> {
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  await env.DB.prepare(`INSERT INTO login_challenges (token_hash, login_account_id, expires_at) VALUES (?, ?, datetime('now', ?))`)
    .bind(await hashToken(token), accountId, expiresIn).run();
  return `profile_challenge=${token}`;
}

function unlock(cookie: string, member: number, pin: string) {
  return fetchWorker('/auth/profiles', { method: 'POST', headers: { Cookie: cookie }, body: new URLSearchParams({ member: String(member), pin }) });
}

async function sessionsFor(userId: number) {
  return (await env.DB.prepare('SELECT id, pin_verified_at FROM sessions WHERE user_id = ?').bind(userId).all<{ id: number; pin_verified_at: string | null }>()).results;
}

async function pinState(userId: number) {
  return env.DB.prepare('SELECT failed_attempts, next_attempt_at, alerted_at FROM profile_pins WHERE user_id = ?').bind(userId)
    .first<{ failed_attempts: number; next_attempt_at: string | null; alerted_at: string | null }>();
}

const allowNextAttempt = (userId: number) => env.DB.prepare("UPDATE profile_pins SET next_attempt_at = datetime('now', '-1 second') WHERE user_id = ?").bind(userId).run();

beforeEach(async () => { vi.unstubAllGlobals(); await seedFamilies(); });

describe('PIN rules', () => {
  it('needs 4+ digits for members and 6+ digits without runs or repeats for managers', () => {
    expect(pinProblem('123', false)).toBe('pin_too_short');
    expect(pinProblem('12a4', false)).toBe('pin_not_digits');
    expect(pinProblem('1234', false)).toBeNull();
    expect(pinProblem('50719', true)).toBe('pin_too_short');
    for (const pin of ['123456', '987654', '111111']) expect(pinProblem(pin, true)).toBe('pin_too_simple');
    expect(pinProblem('507193', true)).toBeNull();
    expect(pinProblem('1234567890123', false)).toBe('pin_too_long');
  });

  it('waits after five failures, doubling from 30 seconds to a 15 minute cap', () => {
    expect([4, 5, 6, 7, 8, 9, 10, 40].map(retryDelaySeconds)).toEqual([0, 30, 60, 120, 240, 480, 900, 900]);
  });

  it('stores a keyed hash that differs per member and per key', async () => {
    const a = await hashPin(testEnv, 1, '4321');
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await hashPin(testEnv, 2, '4321')).hash).not.toBe(a.hash);
    const otherKey = { ...testEnv, PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } }) };
    expect((await hashPin(otherKey, 1, '4321')).hash).not.toBe(a.hash);
  });
});

describe('member chooser', () => {
  it('sends a family provider sign-in to the chooser without opening any session', async () => {
    const start = await fetchWorker('/auth/start?provider=eventuai');
    const state = new URL(start.headers.get('Location') ?? '').searchParams.get('state') ?? '';
    const stateCookie = /oauth_state=([^;]+)/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === 'https://id.eventuai.com/oauth/token') return Response.json({ access_token: 'provider-token' });
      if (url === 'https://id.eventuai.com/oauth/userinfo') return Response.json({ sub: 'family-subject', email: 'family@example.invalid', preferred_username: 'Family' });
      return new Response('Unexpected fetch', { status: 500 });
    }));
    const callback = await fetchWorker(`/auth/callback?code=abc&state=${encodeURIComponent(state)}`, { headers: { Cookie: `oauth_state=${stateCookie}` } });
    expect(callback.headers.get('Location')).toBe('/auth/profiles');
    const cookie = /profile_challenge=[0-9a-f]{64}/.exec(callback.headers.get('Set-Cookie') ?? '')?.[0];
    expect(cookie).toBeDefined();
    expect(callback.headers.get('Set-Cookie')).not.toContain('access_token=');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>())?.n).toBe(0);

    const page = await fetchWorker('/auth/profiles', { headers: { Cookie: cookie! } });
    const html = await page.text();
    expect(page.status).toBe(200);
    for (const name of ['Alex', 'Sam', 'Jo']) expect(html).toContain(name);
    expect(html).not.toContain('Other');
  });

  it('opens a PIN-verified session for the chosen member, and the challenge works once', async () => {
    const cookie = await challenge();
    const unlocked = await unlock(cookie, 8102, PINS[8102]);
    expect(unlocked.status).toBe(302);
    expect(unlocked.headers.get('Location')).toBe('/admin');
    expect(unlocked.headers.get('Set-Cookie')).toContain('access_token=');
    const [session] = await sessionsFor(8102);
    expect(session.pin_verified_at).not.toBeNull();
    expect(await sessionsFor(8101)).toEqual([]);

    const access = /access_token=([^;]+)/.exec(unlocked.headers.get('Set-Cookie') ?? '')?.[1];
    expect((await fetchWorker('/admin', { headers: { Cookie: `access_token=${access}` } })).status).toBe(200);

    const replay = await unlock(cookie, 8103, PINS[8103]);
    expect(replay.headers.get('Location')).toBe('/auth/login?error=profile_challenge_expired');
    expect(await sessionsFor(8103)).toEqual([]);
  });

  it('opens exactly one session when two unlocks race on one challenge', async () => {
    const cookie = await challenge();
    const results = await Promise.all([unlock(cookie, 8102, PINS[8102]), unlock(cookie, 8103, PINS[8103])]);
    expect(results.filter((response) => response.headers.get('Location') === '/admin')).toHaveLength(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>())?.n).toBe(1);
  });

  it('refuses a member of another family, an expired challenge and a disabled member', async () => {
    const cookie = await challenge();
    const other = await unlock(cookie, 8201, PINS[8201]);
    expect(other.status).toBe(401);
    expect(await sessionsFor(8201)).toEqual([]);

    const expired = await unlock(await challenge(8001, '-1 second'), 8102, PINS[8102]);
    expect(expired.headers.get('Location')).toBe('/auth/login?error=profile_challenge_expired');

    await env.DB.prepare("UPDATE users SET disabled_at = '2026-12-01 00:00:00' WHERE id = 8103").run();
    expect((await unlock(cookie, 8103, PINS[8103])).status).toBe(401);
    expect(await sessionsFor(8103)).toEqual([]);
  });

  it('refuses every member once the family account is disabled', async () => {
    const cookie = await challenge();
    await env.DB.prepare("UPDATE login_accounts SET disabled_at = '2026-12-01 00:00:00' WHERE id = 8001").run();
    expect((await unlock(cookie, 8102, PINS[8102])).headers.get('Location')).toBe('/auth/login?error=profile_challenge_expired');
    expect(await sessionsFor(8102)).toEqual([]);
  });

  it('delays a member after five wrong PINs, doubling to a cap, while a sibling unlocks normally', async () => {
    const cookie = await challenge();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const wrong = await unlock(cookie, 8102, '0000');
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get('Retry-After')).toBeNull();
    }
    const fifth = await unlock(cookie, 8102, '0000');
    expect(fifth.headers.get('Retry-After')).toBe('30');
    // Even the right PIN waits while the delay runs.
    const early = await unlock(cookie, 8102, PINS[8102]);
    expect(early.status).toBe(429);
    expect(await sessionsFor(8102)).toEqual([]);
    expect((await pinState(8102))?.failed_attempts).toBe(5);

    await allowNextAttempt(8102);
    expect((await unlock(cookie, 8102, '0000')).headers.get('Retry-After')).toBe('60');
    await env.DB.prepare('UPDATE profile_pins SET failed_attempts = 30 WHERE user_id = 8102').run();
    await allowNextAttempt(8102);
    expect((await unlock(cookie, 8102, '0000')).headers.get('Retry-After')).toBe('900');

    const sibling = await unlock(cookie, 8103, PINS[8103]);
    expect(sibling.headers.get('Location')).toBe('/admin');

    await allowNextAttempt(8102);
    const later = await unlock(await challenge(), 8102, PINS[8102]);
    expect(later.headers.get('Location')).toBe('/admin');
    expect(await pinState(8102)).toMatchObject({ failed_attempts: 0, next_attempt_at: null });
  });

  it('keeps the retry delay across a new browser challenge', async () => {
    const first = await challenge();
    for (let attempt = 1; attempt <= 5; attempt += 1) await unlock(first, 8102, '0000');
    expect((await unlock(await challenge(), 8102, PINS[8102])).status).toBe(429);
  });

  it('alerts the managers on the tenth consecutive wrong PIN and records failures as denied auth events', async () => {
    const cookie = await challenge();
    await env.DB.prepare('UPDATE profile_pins SET failed_attempts = 9 WHERE user_id = 8102').run();
    await unlock(cookie, 8102, '0000');
    expect((await pinState(8102))?.alerted_at).not.toBeNull();
    const alert = await env.DB.prepare("SELECT target_id FROM audit_events WHERE action = 'profile.pin.alert'").first<{ target_id: string }>();
    expect(alert?.target_id).toBe('8102');
    const denials = await env.DB.prepare("SELECT outcome, detail FROM audit_events WHERE action = 'auth.profile'").all<{ outcome: string; detail: string }>();
    expect(denials.results.length).toBeGreaterThan(0);
    expect(denials.results[0].outcome).toBe('denied');
    expect(JSON.parse(denials.results[0].detail)).toMatchObject({ reason: 'pin_incorrect' });
  });
});

/** Sign a member in through the chooser and return their access cookie. */
async function signIn(member: number, pin = PINS[member]): Promise<string> {
  const response = await unlock(await challenge(), member, pin);
  expect(response.headers.get('Location')).toBe('/admin');
  return `access_token=${/access_token=([^;]+)/.exec(response.headers.get('Set-Cookie') ?? '')?.[1]}`;
}

function post(path: string, cookie: string, fields: Record<string, string> = {}) {
  return fetchWorker(path, { method: 'POST', headers: { Cookie: cookie }, body: new URLSearchParams(fields) });
}

const location = (response: Response) => decodeURIComponent(response.headers.get('Location') ?? '');

describe('family management', () => {
  it('needs the manager PIN entered in this same session within five minutes', async () => {
    const tablet = await signIn(8101);
    expect(await (await fetchWorker('/admin/family', { headers: { Cookie: tablet } })).text()).toContain('Add a member');

    await env.DB.prepare("UPDATE sessions SET pin_verified_at = datetime('now', '-6 minutes') WHERE user_id = 8101").run();
    expect(await (await fetchWorker('/admin/family', { headers: { Cookie: tablet } })).text()).toContain('Enter your manager PIN');
    const refused = await post('/admin/family/members', tablet, { name: 'Kai', role: 'family', pin: '2468', confirm: '2468' });
    expect(location(refused)).toContain('Enter your PIN to continue');

    // A PIN entered on another device makes only that session fresh.
    const phone = await signIn(8101);
    expect(await (await fetchWorker('/admin/family', { headers: { Cookie: phone } })).text()).toContain('Add a member');
    expect(await (await fetchWorker('/admin/family', { headers: { Cookie: tablet } })).text()).toContain('Enter your manager PIN');

    const verified = await post('/admin/family/verify', tablet, { pin: PINS[8101] });
    expect(verified.headers.get('Location')).toBe('/admin/family');
    expect(await (await fetchWorker('/admin/family', { headers: { Cookie: tablet } })).text()).toContain('Add a member');
  });

  it('is only for managers', async () => {
    const child = await signIn(8102);
    expect((await fetchWorker('/admin/family', { headers: { Cookie: child } })).status).toBe(403);
    expect((await post('/admin/family/members/8103/disable', child)).status).toBe(403);
  });

  it('adds a member with a family role, and refuses staff roles and short PINs', async () => {
    const alex = await signIn(8101);
    expect(location(await post('/admin/family/members', alex, { name: 'Kai', role: 'editor', pin: '2468', confirm: '2468' }))).toContain('not available');
    expect(location(await post('/admin/family/members', alex, { name: 'Kai', role: 'family', pin: '24', confirm: '24' }))).toContain('too short');
    expect(location(await post('/admin/family/members', alex, { name: 'Kai', role: 'family', pin: '2468', confirm: '2468' }))).toContain('Kai was added');
    const kai = await env.DB.prepare("SELECT id, oauth_id, email, login_account_id FROM users WHERE name = 'Kai'").first<{ id: number; oauth_id: string | null; email: string; login_account_id: number }>();
    expect(kai).toMatchObject({ oauth_id: null, email: 'family@example.invalid', login_account_id: 8001 });
    await signIn(kai!.id, '2468');
  });

  it("resets a child's PIN and signs out only that child", async () => {
    const alex = await signIn(8101);
    await signIn(8102);
    await signIn(8103);
    const reset = await post('/admin/family/members/8102/pin', alex, { pin: '9753', confirm: '9753' });
    expect(location(reset)).toContain('PIN was reset');
    expect(await sessionsFor(8102)).toEqual([]);
    expect(await sessionsFor(8103)).toHaveLength(1);
    expect((await sessionsFor(8101)).length).toBeGreaterThan(0);
    expect((await unlock(await challenge(), 8102, PINS[8102])).status).toBe(401);
    await signIn(8102, '9753');
    const audit = await env.DB.prepare("SELECT detail FROM audit_events WHERE action = 'profile.pin.reset'").first<{ detail: string }>();
    expect(JSON.parse(audit!.detail)).toMatchObject({ login_account_id: 8001, manager_reset: false });
  });

  it('disables a child and ends their sessions, and keeps at least one manager', async () => {
    const alex = await signIn(8101);
    await signIn(8102);
    expect(location(await post('/admin/family/members/8102/disable', alex))).toContain('disabled');
    expect(await sessionsFor(8102)).toEqual([]);
    expect((await unlock(await challenge(), 8102, PINS[8102])).status).toBe(401);

    expect(location(await post('/admin/family/members/8103/manager', alex, { action: 'promote', pin: '123456', confirm: '123456' }))).toContain('run like 123456');
    expect(location(await post('/admin/family/members/8103/manager', alex, { action: 'promote', pin: '730185', confirm: '730185' }))).toContain('now a manager');
    const jo = await signIn(8103, '730185');
    expect(location(await post('/admin/family/members/8101/manager', jo, { action: 'demote' }))).toContain('no longer a manager');
    // Jo is now the only manager and cannot remove that role from themself.
    expect(location(await post('/admin/family/members/8103/manager', jo, { action: 'demote' }))).toContain('Choose another manager');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE login_account_id = 8001 AND can_manage_profiles = 1').first<{ n: number }>())?.n).toBe(1);
  });

  it("shows and clears a child's delay without changing their PIN", async () => {
    const alex = await signIn(8101);
    await env.DB.prepare("UPDATE profile_pins SET failed_attempts = 7, next_attempt_at = datetime('now', '+10 minutes') WHERE user_id = 8102").run();
    expect(await (await fetchWorker('/admin/family', { headers: { Cookie: alex } })).text()).toContain('7 wrong PIN(s)');
    expect(location(await post('/admin/family/members/8102/clear-delay', alex))).toContain('can try their PIN again');
    await signIn(8102);
  });

  it('resets a manager PIN once per recovery code, revoking their sessions, and new codes replace the old', async () => {
    const alex = await signIn(8101);
    const first = (await (await post('/admin/family/recovery-codes', alex)).text()).match(/[0-9A-Z]{5}-[0-9A-Z]{5}/g) ?? [];
    expect(first).toHaveLength(10);
    const second = (await (await post('/admin/family/recovery-codes', alex)).text()).match(/[0-9A-Z]{5}-[0-9A-Z]{5}/g) ?? [];
    expect(second).toHaveLength(10);

    const cookie = await challenge();
    const recover = (code: string, pin = '640271') => fetchWorker('/auth/profiles/recover', { method: 'POST', headers: { Cookie: cookie },
      body: new URLSearchParams({ member: '8101', code, pin, confirm: pin }) });
    expect((await recover(first[0])).status).toBe(401);
    expect((await recover(second[0], '111111')).status).toBe(400);
    // A child's PIN cannot be used to reset a manager.
    expect((await recover(PINS[8102])).status).toBe(401);
    const used = await recover(second[0].toLowerCase().replace('-', ' '));
    expect(used.headers.get('Location')).toBe('/auth/profiles?reset=1');
    expect(await sessionsFor(8101)).toEqual([]);
    expect((await recover(second[0], '582047')).status).toBe(401);
    await signIn(8101, '640271');
  });

  it('refuses to switch a login to family profiles while one of its users owns a page shared beyond them', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO login_accounts (id, email) VALUES (8401, 'open@example.invalid')"),
      env.DB.prepare(`INSERT INTO users (id, oauth_id, email, name, role, login_account_id, can_manage_profiles)
        VALUES (8401, 'eventuai:open', 'open@example.invalid', 'Open', 'family', 8401, 1)`),
      env.DB.prepare("INSERT INTO profile_pins (user_id, pin_hash, key_version) VALUES (8401, '" + '0'.repeat(64) + "', 1)"),
      env.DB.prepare("INSERT INTO page_access_policies (page_uuid, owner_id, mode) VALUES ('fa000000-0000-4000-8000-000000008401', 8401, 644)"),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const admin = `access_token=${await signJWT({ sub: '8900', email: 'admin@example.invalid', name: 'Admin', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;
    expect(location(await post('/admin/family/accounts/8401/activate', admin))).toContain('shared with a role or everyone');
    expect((await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8401').first<{ login_mode: string }>())?.login_mode).toBe('individual');
    await env.DB.prepare("DELETE FROM page_access_policies WHERE page_uuid = 'fa000000-0000-4000-8000-000000008401'").run();
  });

  it('lets a site administrator enrol a first manager, who sets a PIN before the switch to profiles revokes earlier sessions', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO login_accounts (id, email) VALUES (8301, 'parent@example.invalid'), (8302, 'staff@example.invalid')"),
      env.DB.prepare(`INSERT INTO users (id, oauth_id, email, name, role, login_account_id) VALUES
        (8301, 'eventuai:parent', 'parent@example.invalid', 'Parent', 'family', 8301),
        (8302, 'eventuai:staff', 'staff@example.invalid', 'Staff', 'editor', 8302)`),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const admin = `access_token=${await signJWT({ sub: '8900', email: 'admin@example.invalid', name: 'Admin', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;
    const parent = `access_token=${await signJWT({ sub: '8301', email: 'parent@example.invalid', name: 'Parent', role: 'family', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;

    expect(location(await post('/admin/family/accounts/enroll', admin, { user_id: '8302' }))).toContain('more than a family member');
    expect((await post('/admin/family/accounts/enroll', parent, { user_id: '8301' })).status).toBe(403);
    expect(location(await post('/admin/family/accounts/enroll', admin, { user_id: '8301' }))).toContain('Enrolled');
    expect(location(await post('/admin/family/accounts/8301/activate', admin))).toContain('needs an active manager with a PIN');

    expect(await (await fetchWorker('/admin/family', { headers: { Cookie: parent } })).text()).toContain('Set up family profiles');
    const codes = await (await post('/admin/family/pin', parent, { pin: '507193', confirm: '507193' })).text();
    expect(codes.match(/[0-9A-Z]{5}-[0-9A-Z]{5}/g)).toHaveLength(10);
    expect((await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8301').first<{ login_mode: string }>())?.login_mode).toBe('individual');

    expect(location(await post('/admin/family/accounts/8301/activate', admin))).toContain('Switched to family profiles');
    expect((await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8301').first<{ login_mode: string }>())?.login_mode).toBe('profiles');
    expect(await sessionsFor(8301)).toEqual([]);
    expect((await fetchWorker('/admin/family', { headers: { Cookie: parent } })).status).not.toBe(200);
    await signIn8301();

    async function signIn8301() {
      const response = await unlock(await challenge(8301), 8301, '507193');
      expect(response.headers.get('Location')).toBe('/admin');
    }
  });
});
