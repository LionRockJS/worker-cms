import { env } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';
import { hashPin, pinProblem, retryDelaySeconds, hashRecoveryCode } from '../src/features/profiles/pin';
import { hashToken } from '../src/core/auth/sessions/jwt';
import { createAuthSession } from '../src/core/auth/sessions/sessions';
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

async function fetchWorker(path: string, init: RequestInit = {}, bindings = testEnv): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('Sec-Fetch-Site') && !headers.has('Origin')) headers.set('Sec-Fetch-Site', 'same-origin');
  ip += 1;
  headers.set('CF-Connecting-IP', `10.9.${Math.floor(ip / 250)}.${(ip % 250) + 1}`);
  return worker.fetch(new IncomingRequest(new URL(path, 'http://localhost'), { redirect: 'manual', ...init, headers }), bindings, createExecutionContext());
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
    expect(await hashPin(testEnv, 1, '4321')).toEqual(a);
    expect((await hashRecoveryCode(testEnv, 1, '4321')).hash).not.toBe(a.hash);
    expect((await hashPin(testEnv, 2, '4321')).hash).not.toBe(a.hash);
    const otherKey = { ...testEnv, PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } }) };
    expect((await hashPin(otherKey, 1, '4321')).hash).not.toBe(a.hash);
  });
});

async function providerSignIn() {
  const start = await fetchWorker('/auth/start?provider=eventuai');
  const state = new URL(start.headers.get('Location') ?? '').searchParams.get('state') ?? '';
  const stateCookie = /oauth_state=([^;]+)/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = input.toString();
    if (url === 'https://id.eventuai.com/oauth/token') return Response.json({ access_token: 'provider-token' });
    if (url === 'https://id.eventuai.com/oauth/userinfo') return Response.json({ sub: 'family-subject', email: 'family@example.invalid', preferred_username: 'Family' });
    return new Response('Unexpected fetch', { status: 500 });
  }));
  return fetchWorker(`/auth/callback?code=abc&state=${encodeURIComponent(state)}`, { headers: { Cookie: `oauth_state=${stateCookie}` } });
}

describe('member chooser', () => {
  it('sends a family provider sign-in to the chooser without opening any session', async () => {
    const callback = await providerSignIn();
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

  it('keeps the challenge available when session creation fails after PIN verification', async () => {
    const cookie = await challenge();
    expect((await unlock(cookie, 8102, '1234')).status).toBe(401);
    expect((await pinState(8102))?.failed_attempts).toBe(1);

    await env.DB.prepare(`CREATE TRIGGER fail_session BEFORE INSERT ON sessions WHEN NEW.user_id = 8102
      BEGIN SELECT RAISE(ABORT, 'session refused'); END`).run();
    try {
      expect((await unlock(cookie, 8102, PINS[8102])).headers.get('Location')).toBe('/auth/login?error=profile_challenge_expired');
      expect(await sessionsFor(8102)).toEqual([]);
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_session').run();
    }
    expect((await unlock(cookie, 8102, PINS[8102])).headers.get('Location')).toBe('/admin');
    expect((await pinState(8102))?.failed_attempts).toBe(0);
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

function adminPayload(html: string) {
  const match = html.match(/<script id="cms-render-payload"[^>]*>(.*?)<\/script>/s);
  if (!match) throw new Error('Missing admin layout');
  return JSON.parse(match[1]);
}

function adminLayoutData(html: string) {
  return adminPayload(html).layoutData as {
    body: string;
    sidebarSettingsNav: { href: string; isActive: boolean }[];
  };
}

function displayedRecoveryCodes(html: string): string[] {
  const { body } = adminLayoutData(html);
  return Array.from(body.matchAll(/<li\b[^>]*>\s*([0-9A-Z]{5}-[0-9A-Z]{5})\s*<\/li>/g), match => match[1]);
}

it('ignores code-shaped strings outside recovery code list items', () => {
  const layoutData = { body: '<ul id="ABCDE-12345"><li class="code">12345-ABCDE</li></ul>' };
  const html = `<script id="cms-render-payload">${JSON.stringify({ layoutData })}</script>`;
  expect(displayedRecoveryCodes(html)).toEqual(['12345-ABCDE']);
});

function subAccountLinks(html: string) {
  const items = adminLayoutData(html).sidebarSettingsNav;
  return items.filter(item => item.href.startsWith('/admin/sub-accounts'));
}

describe('sub-account management', () => {
  const individual = '/admin/sub-accounts/individual';
  const confirmSwitch = { pin: PINS[8101], exclusive: 'yes' };

  it('restores individual OAuth sign-in for the sole owner and revokes shared credentials on every device', async () => {
    await env.DB.prepare('DELETE FROM users WHERE id IN (8102, 8103)').run();
    const manager = await signIn(8101);
    await signIn(8101);
    const pending = await challenge();
    const panel = await fetchWorker('/admin/sub-accounts', { headers: { Cookie: manager } });
    expect(await panel.text()).toContain('/admin/sub-accounts/individual');
    expect(await (await post('/admin/sub-accounts/recovery-codes', manager)).text()).toContain('Recovery codes');
    expect(location(await post(individual, manager, { pin: PINS[8101] }))).toContain('Confirm');
    expect(location(await post(individual, manager, { ...confirmSwitch, pin: '000000' }))).toContain('PIN is not right');
    expect((await pinState(8101))?.failed_attempts).toBe(1);
    expect(await sessionsFor(8101)).toHaveLength(2);

    const result = await post(individual, manager, confirmSwitch);
    expect(result.status).toBe(303);
    expect(location(result)).toBe('/auth/login');
    expect(result.headers.get('Set-Cookie')).toContain('access_token=;');
    expect(await sessionsFor(8101)).toEqual([]);
    expect(await pinState(8101)).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM profile_recovery_codes WHERE user_id = 8101').first()).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM login_challenges WHERE login_account_id = 8001').first()).toBeNull();
    expect((await unlock(pending, 8101, PINS[8101])).headers.get('Location')).toContain('profile_challenge_expired');
    expect(await env.DB.prepare('SELECT role, can_manage_profiles, login_account_id FROM users WHERE id = 8101').first())
      .toEqual({ role: 'family', can_manage_profiles: 0, login_account_id: 8001 });
    expect(await env.DB.prepare("SELECT target_id FROM audit_events WHERE action = 'profile.deactivate'").first('target_id')).toBe('8001');
    const direct = await providerSignIn();
    expect(location(direct)).toBe('/admin');
    expect(direct.headers.get('Set-Cookie')).toContain('access_token=');
    expect(await sessionsFor(8101)).toHaveLength(1);
  });

  it('keeps other members including disabled members and denies non-managers', async () => {
    const manager = await signIn(8101);
    const member = await signIn(8102);
    expect((await post(individual, member, confirmSwitch)).status).toBe(403);
    expect(location(await post(individual, manager, confirmSwitch))).toContain('other members');
    await env.DB.prepare('UPDATE users SET disabled_at = CURRENT_TIMESTAMP WHERE id IN (8102, 8103)').run();
    expect(location(await post(individual, manager, confirmSwitch))).toContain('other members');
    const panel = await fetchWorker('/admin/sub-accounts', { headers: { Cookie: manager } });
    expect(await panel.text()).not.toContain('/admin/sub-accounts/individual');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE login_account_id = 8001').first('n')).toBe(3);
    expect(await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8001').first('login_mode')).toBe('profiles');
  });

  it('allows a viewer who owns the login to switch but refuses a manager without a provider', async () => {
    const signedIn = await unlock(await challenge(8002), 8201, PINS[8201]);
    const manager = `access_token=${/access_token=([^;]+)/.exec(signedIn.headers.get('Set-Cookie') ?? '')?.[1]}`;
    const form = { pin: PINS[8201], exclusive: 'yes' };
    await env.DB.prepare('UPDATE users SET oauth_id = NULL WHERE id = 8201').run();
    expect((await post(individual, manager, form)).status).toBe(403);
    await env.DB.prepare("UPDATE users SET oauth_id = 'eventuai:other-subject' WHERE id = 8201").run();
    expect(location(await post(individual, manager, form))).toBe('/auth/login');
    expect(await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8002').first('login_mode')).toBe('individual');
  });

  it('rolls back the switch if the audit write fails', async () => {
    await env.DB.prepare('DELETE FROM users WHERE id IN (8102, 8103)').run();
    const manager = await signIn(8101);
    const pending = await challenge();
    await env.DB.prepare(`CREATE TRIGGER reject_switch BEFORE INSERT ON audit_events WHEN NEW.action = 'profile.deactivate'
      BEGIN SELECT RAISE(IGNORE); END`).run();
    try {
      const refused = await post(individual, manager, confirmSwitch);
      expect(refused.status).toBeGreaterThanOrEqual(400);
    } finally {
      await env.DB.prepare('DROP TRIGGER reject_switch').run();
    }
    expect(await sessionsFor(8101)).toHaveLength(1);
    expect((await unlock(pending, 8101, PINS[8101])).headers.get('Location')).toBe('/admin');
    expect((await fetchWorker('/admin/sub-accounts', { headers: { Cookie: manager } })).status).toBe(200);
  });

  it('shows managers only the member management link and hides both links from ordinary members', async () => {
    const manager = await signIn(8101);
    const member = await signIn(8102);
    const settings = await fetchWorker('/admin/sub-accounts', { headers: { Cookie: manager } });
    expect(subAccountLinks(await settings.text())).toMatchObject([{ href: '/admin/sub-accounts', isActive: true }]);
    const profile = await fetchWorker('/admin/profile', { headers: { Cookie: member } });
    expect(subAccountLinks(await profile.text())).toEqual([]);
  });

  it('redirects old bookmarks and forms to the canonical sub-account URLs', async () => {
    const manager = await signIn(8101);
    const old = await fetchWorker('/admin/family?flash=ok&flash_sig=test', { headers: { Cookie: manager } });
    expect(old.status).toBe(302);
    expect(old.headers.get('Location')).toBe('/admin/sub-accounts?flash=ok&flash_sig=test');
    for (const path of ['/admin/family/accounts', '/admin/sub-accounts/accounts']) {
      const setup = await fetchWorker(path, { headers: { Cookie: manager } });
      expect(setup.headers.get('Location')).toBe('/admin/sub-accounts/setup');
      const enrol = await post(path + '/enroll', manager, { user_id: '8101' });
      expect(enrol.status).toBe(307);
      expect(enrol.headers.get('Location')).toBe('/admin/sub-accounts/setup/enroll');
      expect((await post(enrol.headers.get('Location')!, manager, { user_id: '8101' })).status).toBe(403);
    }
  });
  it('needs the manager PIN entered in this same session within five minutes', async () => {
    const tablet = await signIn(8101);
    expect(await (await fetchWorker('/admin/sub-accounts', { headers: { Cookie: tablet } })).text()).toContain('/sections/sub-accounts.liquid');

    await env.DB.prepare("UPDATE sessions SET pin_verified_at = datetime('now', '-6 minutes') WHERE user_id = 8101").run();
    expect(await (await fetchWorker('/admin/sub-accounts', { headers: { Cookie: tablet } })).text()).toContain('Enter your manager PIN');
    const refused = await post('/admin/sub-accounts/members', tablet, { name: 'Kai', role: 'family', pin: '2468', confirm: '2468' });
    expect(location(refused)).toContain('Enter your PIN to continue');

    // A PIN entered on another device makes only that session fresh.
    const phone = await signIn(8101);
    expect(await (await fetchWorker('/admin/sub-accounts', { headers: { Cookie: phone } })).text()).toContain('/sections/sub-accounts.liquid');
    expect(await (await fetchWorker('/admin/sub-accounts', { headers: { Cookie: tablet } })).text()).toContain('Enter your manager PIN');

    const verified = await post('/admin/sub-accounts/verify', tablet, { pin: PINS[8101] });
    expect(verified.headers.get('Location')).toBe('/admin/sub-accounts');
    expect(await (await fetchWorker('/admin/sub-accounts', { headers: { Cookie: tablet } })).text()).toContain('/sections/sub-accounts.liquid');
  });

  it('is only for managers', async () => {
    const child = await signIn(8102);
    expect((await fetchWorker('/admin/sub-accounts', { headers: { Cookie: child } })).status).toBe(403);
    expect((await post('/admin/sub-accounts/members/8103/disable', child)).status).toBe(403);
  });

  it('adds a member with a family role, and refuses staff roles and short PINs', async () => {
    const alex = await signIn(8101);
    expect(location(await post('/admin/sub-accounts/members', alex, { name: 'Kai', role: 'editor', pin: '2468', confirm: '2468' }))).toContain('not available');
    expect(location(await post('/admin/sub-accounts/members', alex, { name: 'Kai', role: 'family', pin: '24', confirm: '24' }))).toContain('too short');
    expect(location(await post('/admin/sub-accounts/members', alex, { name: 'Kai', role: 'family', pin: '2468', confirm: '2468' }))).toContain('Kai was added');
    const kai = await env.DB.prepare("SELECT id, oauth_id, email, login_account_id FROM users WHERE name = 'Kai'").first<{ id: number; oauth_id: string | null; email: string; login_account_id: number }>();
    expect(kai).toMatchObject({ oauth_id: null, email: 'family@example.invalid', login_account_id: 8001 });
    await signIn(kai!.id, '2468');
  });

  it("resets a child's PIN and signs out only that child", async () => {
    const alex = await signIn(8101);
    await signIn(8102);
    await signIn(8103);
    const reset = await post('/admin/sub-accounts/members/8102/pin', alex, { pin: '9753', confirm: '9753' });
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
    expect(location(await post('/admin/sub-accounts/members/8102/disable', alex))).toContain('disabled');
    expect(await sessionsFor(8102)).toEqual([]);
    expect((await unlock(await challenge(), 8102, PINS[8102])).status).toBe(401);

    expect(location(await post('/admin/sub-accounts/members/8103/manager', alex, { action: 'promote', pin: '123456', confirm: '123456' }))).toContain('run like 123456');
    expect(location(await post('/admin/sub-accounts/members/8103/manager', alex, { action: 'promote', pin: '730185', confirm: '730185' }))).toContain('now a manager');
    const jo = await signIn(8103, '730185');
    expect(location(await post('/admin/sub-accounts/members/8101/manager', jo, { action: 'demote' }))).toContain('no longer a manager');
    // Jo is now the only manager and cannot remove that role from themself.
    expect(location(await post('/admin/sub-accounts/members/8103/manager', jo, { action: 'demote' }))).toContain('Choose another manager');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE login_account_id = 8001 AND can_manage_profiles = 1').first<{ n: number }>())?.n).toBe(1);
  });

  it("shows and clears a child's delay without changing their PIN", async () => {
    const alex = await signIn(8101);
    await env.DB.prepare("UPDATE profile_pins SET failed_attempts = 7, next_attempt_at = datetime('now', '+10 minutes') WHERE user_id = 8102").run();
    expect(await (await fetchWorker('/admin/sub-accounts', { headers: { Cookie: alex } })).text()).toContain('7 wrong PIN(s)');
    expect(location(await post('/admin/sub-accounts/members/8102/clear-delay', alex))).toContain('can try their PIN again');
    await signIn(8102);
  });

  it('resets a manager PIN once per recovery code, revoking their sessions, and new codes replace the old', async () => {
    const alex = await signIn(8101);
    const first = displayedRecoveryCodes(await (await post('/admin/sub-accounts/recovery-codes', alex)).text());
    expect(first).toHaveLength(10);
    const second = displayedRecoveryCodes(await (await post('/admin/sub-accounts/recovery-codes', alex)).text());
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
    expect(location(await post('/admin/sub-accounts/setup/8401/activate', admin))).toContain('shared with a role or everyone');
    expect((await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8401').first<{ login_mode: string }>())?.login_mode).toBe('individual');
    await env.DB.prepare("DELETE FROM page_access_policies WHERE page_uuid = 'fa000000-0000-4000-8000-000000008401'").run();
  });

  it('requires a site administrator to enrol or activate a privileged manager', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO roles (name, label, builtin) VALUES ('delegate', 'Delegate', 0)"),
      env.DB.prepare("INSERT INTO role_permissions (role, permission) VALUES ('delegate', 'users:manage')"),
      env.DB.prepare("INSERT INTO login_accounts (id, email) VALUES (8402, 'staff@example.invalid')"),
      env.DB.prepare(`INSERT INTO users (id, oauth_id, email, name, role, login_account_id)
        VALUES (8402, 'eventuai:staff', 'staff@example.invalid', 'Staff', 'editor', 8402)`),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const delegate = `access_token=${await signJWT({ sub: '8900', email: 'delegate@example.invalid', name: 'Delegate', role: 'delegate', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;
    expect(location(await post('/admin/sub-accounts/setup/enroll', delegate, { user_id: '8402' }))).toContain('Only a site administrator');
    expect(await env.DB.prepare('SELECT can_manage_profiles FROM users WHERE id = 8402').first()).toEqual({ can_manage_profiles: 0 });
    await env.DB.prepare("UPDATE users SET can_manage_profiles = 1 WHERE id = 8402").run();
    await env.DB.prepare("INSERT INTO profile_pins (user_id, pin_hash, key_version) VALUES (8402, ?, 1)").bind('0'.repeat(64)).run();
    expect(location(await post('/admin/sub-accounts/setup/8402/activate', delegate))).toContain('Only a site administrator');
    expect(await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8402').first()).toEqual({ login_mode: 'individual' });
  });

  it('keeps individual sign-in available when the manager PIN key is unavailable', async () => {
    await env.DB.prepare("UPDATE login_accounts SET login_mode = 'individual' WHERE id = 8002").run();
    await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = 8201").run();
    const now = Math.floor(Date.now() / 1000);
    const admin = `access_token=${await signJWT({ sub: '8201', email: 'other@example.invalid', name: 'Other', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;
    const headers = { Cookie: admin };
    const missing = { ...testEnv, PII_KEYRING: undefined };
    expect(await (await fetchWorker('/admin/sub-accounts/setup', { headers }, missing)).text()).toContain('PII_KEYRING');
    const activate = '/admin/sub-accounts/setup/8002/activate';
    expect(location(await fetchWorker(activate, { method: 'POST', headers }, missing))).toContain('PII_KEYRING');
    await env.DB.prepare('UPDATE profile_pins SET key_version = 2 WHERE user_id = 8201').run();
    expect(location(await post(activate, admin))).toContain('matching key version');
    expect(await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8002').first('login_mode')).toBe('individual');
  });

  it('lets administrator 1 manage sub-accounts without sharing the admin role or handing over their PIN', async () => {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO login_accounts (id, email) VALUES (10, 'admin@example.invalid')").run();
    await env.DB.prepare(`INSERT INTO users (id, oauth_id, email, name, role, login_account_id)
      VALUES (1, 'eventuai:admin', 'admin@example.invalid', 'Admin', 'admin', 10)`).run();
    const admin = `access_token=${await signJWT({ sub: '1', email: 'admin@example.invalid', name: 'Admin', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;
    const setup = await fetchWorker('/admin/sub-accounts/setup', { headers: { Cookie: admin } });
    const html = await setup.text();
    expect(subAccountLinks(html)).toMatchObject([{ href: '/admin/sub-accounts/setup', isActive: true }]);
    expect(html).toContain('/admin/sub-accounts/setup/enroll');
    expect(html).not.toMatch(/family accounts|verify the parent/i);
    expect(location(await post('/admin/sub-accounts/setup/enroll', admin, { user_id: '1' }))).toContain('/admin/sub-accounts');
    const enrolled = await fetchWorker('/admin/sub-accounts/setup', { headers: { Cookie: admin } });
    expect(subAccountLinks(await enrolled.text())).toMatchObject([
      { href: '/admin/sub-accounts', isActive: false },
      { href: '/admin/sub-accounts/setup', isActive: true },
    ]);
    expect(await env.DB.prepare('SELECT role, can_manage_profiles FROM users WHERE id = 1').first())
      .toEqual({ role: 'admin', can_manage_profiles: 1 });
    const pin = '507193';
    expect(await (await post('/admin/sub-accounts/pin', admin, { pin, confirm: pin })).text()).toContain('Recovery codes');
    const add = (role: string) => post('/admin/sub-accounts/members', admin, { name: 'Kai', role, pin: '2468', confirm: '2468' });
    expect(location(await add('admin'))).toContain('not available');
    expect(location(await add('viewer'))).toContain('Kai was added');
    const kai = await env.DB.prepare("SELECT id, role FROM users WHERE login_account_id = 10 AND id <> 1").first<{ id: number; role: string }>();
    expect(kai?.role).toBe('viewer');
    expect(location(await post('/admin/sub-accounts/setup/10/activate', admin))).toBe('/auth/login');
    // An OAuth callback that saw individual mode before activation cannot
    // finish by issuing a direct administrator session after activation.
    await expect(createAuthSession(testEnv, { id: 1, email: 'admin@example.invalid', name: 'Admin', role: 'admin' },
      undefined, { provider: 'eventuai', providerUserId: 'admin', oauthId: 'eventuai:admin' })).rejects.toThrow();
    expect(await sessionsFor(1)).toEqual([]);
    const signedIn = await unlock(await challenge(10), 1, pin);
    const manager = `access_token=${/access_token=([^;]+)/.exec(signedIn.headers.get('Set-Cookie') ?? '')?.[1]}`;
    expect((await fetchWorker('/admin/sub-accounts/setup', { headers: { Cookie: manager } })).status).toBe(200);
    const promote = await post(`/admin/sub-accounts/members/${kai!.id}/manager`, manager, { action: 'promote', pin: '730185', confirm: '730185' });
    expect(location(promote)).toContain('now a manager');
    const second = await unlock(await challenge(10), kai!.id, '730185');
    const teammate = `access_token=${/access_token=([^;]+)/.exec(second.headers.get('Set-Cookie') ?? '')?.[1]}`;
    const panel = await fetchWorker('/admin/sub-accounts', { headers: { Cookie: teammate } });
    expect(panel.status).toBe(200);
    expect(adminPayload(await panel.text()).bodyView.data.members).toContainEqual(expect.objectContaining({ role: 'admin', base: null }));
    for (const action of ['pin', 'disable', 'enable', 'manager', 'clear-delay', 'role']) {
      expect((await post('/admin/sub-accounts/members/1/' + action, teammate, {
        action: 'demote', pin: '640271', confirm: '640271', role: 'viewer',
      })).status).toBe(403);
    }
    const legacyReset = await post('/admin/family/members/1/pin', teammate, { pin: '640271', confirm: '640271' });
    expect(legacyReset.status).toBe(307);
    expect(legacyReset.headers.get('Location')).toBe('/admin/sub-accounts/members/1/pin');
    expect((await unlock(await challenge(10), 1, pin)).headers.get('Location')).toBe('/admin');
  });

  it('protects custom staff permissions even when combined with a member role', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO roles (name, label, builtin) VALUES ('publisher', 'Publisher', 0)"),
      env.DB.prepare("INSERT INTO role_permissions (role, permission) VALUES ('publisher', 'content:publish')"),
      env.DB.prepare("UPDATE users SET role = 'viewer,publisher', can_manage_profiles = 1 WHERE id = 8102"),
    ]);
    const alex = await signIn(8101);
    expect((await post('/admin/sub-accounts/members/8102/pin', alex, { pin: '640271', confirm: '640271' })).status).toBe(403);
    expect(location(await post('/admin/sub-accounts/members/8103/role', alex, { role: 'viewer,publisher' }))).toContain('not available');
  });

  it.each(['family', 'viewer', 'editor', 'moderator', 'staff'])('lets a site administrator enrol a %s manager, who sets a PIN before the switch to profiles revokes earlier sessions', async (role) => {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO roles (name, label, builtin) VALUES ('staff', 'Staff', 0)"),
      env.DB.prepare("INSERT OR IGNORE INTO role_permissions (role, permission) VALUES ('staff', 'content:write')"),
      env.DB.prepare("INSERT INTO login_accounts (id, email) VALUES (8301, 'manager@example.invalid')"),
      env.DB.prepare(`INSERT INTO users (id, oauth_id, email, name, role, login_account_id) VALUES
        (8301, 'eventuai:manager', 'manager@example.invalid', 'Manager', ?, 8301)`).bind(role),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const admin = `access_token=${await signJWT({ sub: '8900', email: 'admin@example.invalid', name: 'Admin', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;
    const manager = `access_token=${await signJWT({ sub: '8301', email: 'manager@example.invalid', name: 'Manager', role, type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET)}`;

    expect((await fetchWorker('/admin/sub-accounts/setup/enroll', {
      method: 'POST', headers: { Cookie: manager, Accept: 'application/json' }, body: new URLSearchParams({ user_id: '8301' }),
    })).status).toBe(403);
    expect((await post('/admin/sub-accounts/pin', manager, { pin: '507193', confirm: '507193' })).status).toBe(403);
    expect(location(await post('/admin/sub-accounts/setup/enroll', admin, { user_id: '8301' }))).toContain('Enrolled');
    expect(location(await post('/admin/sub-accounts/setup/8301/activate', admin))).toContain('needs an active manager with a PIN');

    expect(await (await fetchWorker('/admin/sub-accounts', { headers: { Cookie: manager } })).text()).toContain('Set up sub-accounts');
    const codes = await (await post('/admin/sub-accounts/pin', manager, { pin: '507193', confirm: '507193' })).text();
    expect(displayedRecoveryCodes(codes)).toHaveLength(10);
    expect(location(await post('/admin/sub-accounts/members', manager, { name: 'Kai', role: 'viewer', pin: '2468', confirm: '2468' }))).toContain('Kai was added');
    expect((await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8301').first<{ login_mode: string }>())?.login_mode).toBe('individual');

    expect(location(await post('/admin/sub-accounts/setup/8301/activate', admin))).toContain('Sub-accounts are active');
    expect((await env.DB.prepare('SELECT login_mode FROM login_accounts WHERE id = 8301').first<{ login_mode: string }>())?.login_mode).toBe('profiles');
    expect(await sessionsFor(8301)).toEqual([]);
    expect((await fetchWorker('/admin/sub-accounts', { headers: { Cookie: manager } })).status).not.toBe(200);
    await signIn8301();

    async function signIn8301() {
      const response = await unlock(await challenge(8301), 8301, '507193');
      expect(response.headers.get('Location')).toBe('/admin');
    }
  });
});
