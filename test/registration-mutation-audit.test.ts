import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';

const triggers = ['w4b_registration_fail', 'w4b_registration_side_effect'];
let requestNumber = 0;
const profile = { sub: 'w4b-new-user', email: 'private-person@example.invalid', name: 'Private Person',
  picture: 'https://example.invalid/private-avatar', roles: ['admin'] };

beforeEach(async () => {
  for (const trigger of triggers) await env.DB.prepare(`DROP TRIGGER IF EXISTS ${trigger}`).run();
  for (const table of ['pending_users', 'sessions', 'user_oauth_identities', 'users', 'audit_events', 'data_classes']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.prepare("DELETE FROM roles WHERE name = 'initial-reviewer'").run();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const trigger of triggers) await env.DB.prepare(`DROP TRIGGER IF EXISTS ${trigger}`).run();
});

async function call(path: string, cookie = '', overrides: Partial<Env> = {}) {
  requestNumber++;
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://cms.example.com${path}`, {
    headers: { Cookie: cookie, 'CF-Ray': 'w4b-registration', 'CF-Connecting-IP': `10.81.0.${requestNumber}`, 'User-Agent': 'Synthetic registration test' },
  }), { ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined, ...overrides }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
async function login(overrides: Partial<Env> = {}, provider = 'eventuai', userinfo: Record<string, unknown> = profile) {
  const start = await call(`/auth/start?provider=${provider}`, '', overrides);
  const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
  const cookie = start.headers.get('Set-Cookie')!.match(/(?:__Host-)?oauth_state=([^;]+)/)![1];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (['https://id.eventuai.com/oauth/token', 'https://oauth2.googleapis.com/token',
      'https://github.com/login/oauth/access_token', 'https://login.microsoftonline.com/common/oauth2/v2.0/token'].includes(String(input))) {
      return Response.json({ access_token: 'synthetic-provider-token' });
    }
    if (['https://id.eventuai.com/oauth/userinfo', 'https://www.googleapis.com/oauth2/v3/userinfo',
      'https://api.github.com/user', 'https://graph.microsoft.com/oidc/userinfo'].includes(String(input))) return Response.json(userinfo);
    if (String(input) === 'https://api.github.com/user/emails?per_page=100') {
      return Response.json([{ primary: true, verified: true, email: profile.email }]);
    }
    throw new Error('Unexpected external call');
  }));
  try {
    return await call(`/auth/callback?code=synthetic-code&state=${encodeURIComponent(state)}`, `oauth_state=${cookie}`, overrides);
  } finally { vi.unstubAllGlobals(); }
}
async function creationEvents() {
  return (await env.DB.prepare("SELECT * FROM audit_events WHERE action = 'user.create'").all<Record<string, unknown>>()).results;
}
async function expectNoAccount(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  expect(response.headers.get('Set-Cookie') ?? '').not.toMatch(/(?:access_token|refresh_token)=/);
  for (const table of ['users', 'user_oauth_identities', 'sessions']) {
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).toEqual({ n: 0 });
  }
  expect(await creationEvents()).toEqual([]);
}

it.each(['none', 'pii', 'phi'] as const)('commits account, viewer role, identity and attributable %s evidence before issuing a session', async (dataClass) => {
  if (dataClass !== 'none') await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('table', 'user_oauth_identities', ?)").bind(dataClass).run();
  const response = await login();
  expect(response.status).toBe(302); expect(response.headers.get('Location')).toBe('/admin');
  const user = await env.DB.prepare('SELECT id, role FROM users').first<{ id: number; role: string }>();
  expect(user!.role).toBe('viewer');
  expect(await env.DB.prepare('SELECT user_id, provider FROM user_oauth_identities').first()).toEqual({ user_id: user!.id, provider: 'eventuai' });
  const events = await creationEvents(); expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ target_id: String(user!.id), target_type: 'user', target_count: 1,
    actor_user_id: String(user!.id), actor_roles: 'viewer', acting_via: 'oauth:eventuai', session_sid: null,
    event_class: 'admin', data_class: dataClass, retention_class: 'admin_config', outcome: 'success',
    request_id: 'w4b-registration', source_ip: `10.81.0.${requestNumber}`, user_agent: 'Synthetic registration test' });
  expect(JSON.parse(String(events[0].detail))).toEqual({ classification_policy_version: expect.any(Number), provider: 'eventuai', role_after: 'viewer' });
  for (const value of [...Object.values(profile).filter(value => typeof value === 'string'), 'synthetic-provider-token', 'synthetic-code']) {
    expect(JSON.stringify(events)).not.toContain(value);
  }
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first()).toEqual({ n: 1 });
});

function initialConfig(selector: Record<string, unknown> = { providerUserId: profile.sub }, roles = ['admin'], provider = 'eventuai') {
  return { INITIAL_USER_ROLES: JSON.stringify([{ provider, ...selector, roles }]) };
}

it('commits configured initial roles with matching creation and login evidence', async () => {
  expect((await login(initialConfig(undefined, ['editor', 'moderator']))).status).toBe(302);
  expect(await env.DB.prepare('SELECT role FROM users').first()).toEqual({ role: 'editor,moderator' });
  const events = await creationEvents();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ actor_roles: 'editor,moderator' });
  expect(JSON.parse(String(events[0].detail))).toMatchObject({ role_after: 'editor,moderator' });
  expect(await env.DB.prepare("SELECT actor_roles FROM audit_events WHERE action = 'auth.login'").first())
    .toEqual({ actor_roles: 'editor,moderator' });
  expect(JSON.stringify(events)).not.toContain(profile.email);
  expect(JSON.stringify(events)).not.toContain(profile.sub);
});

it('preserves demotion on later sign-ins even when configuration changes or is invalid', async () => {
  expect((await login(initialConfig())).status).toBe(302);
  await env.DB.prepare("UPDATE users SET role = 'viewer'").run();
  for (const overrides of [initialConfig(), initialConfig(undefined, ['editor']), { INITIAL_USER_ROLES: 'invalid' }, {}]) {
    expect((await login(overrides)).status).toBe(302);
    expect(await env.DB.prepare('SELECT role FROM users').first()).toEqual({ role: 'viewer' });
  }
  expect(await creationEvents()).toHaveLength(1);
});

it('does not promote an existing viewer when added to the allowlist', async () => {
  expect((await login()).status).toBe(302);
  expect((await login(initialConfig())).status).toBe(302);
  expect(await env.DB.prepare('SELECT role FROM users').first()).toEqual({ role: 'viewer' });
});

it.each([true, false, undefined, 'true', 'false'])('requires a verified Google email claim (%s)', async (verified) => {
  expect((await login(initialConfig({ email: ' PRIVATE-PERSON@example.invalid ' }, ['editor'], 'google'),
    'google', { ...profile, email_verified: verified })).status).toBe(302);
  expect(await env.DB.prepare('SELECT role FROM users').first()).toEqual({ role: verified === true ? 'editor' : 'viewer' });
});

it.each(['eventuai', 'microsoft', 'github'])('does not trust an unverified %s email for role grants', async (provider) => {
  expect((await login(initialConfig({ email: profile.email }, ['admin'], provider), provider,
    { ...profile, id: 123, login: 'synthetic' })).status).toBe(302);
  expect(await env.DB.prepare('SELECT role FROM users').first()).toEqual({ role: 'viewer' });
});

it.each(['github', 'microsoft'])('supports stable %s user IDs', async (provider) => {
  expect((await login(initialConfig({ providerUserId: provider === 'github' ? '123' : profile.sub }, ['editor'], provider),
    provider, { ...profile, id: 123, login: 'synthetic' })).status).toBe(302);
  expect(await env.DB.prepare('SELECT role FROM users').first()).toEqual({ role: 'editor' });
});

it('validates custom initial roles within the registration transaction', async () => {
  const config = initialConfig(undefined, ['initial-reviewer']);
  await expectNoAccount(await login(config));
  await env.DB.prepare("INSERT INTO roles (name, label, builtin) VALUES ('initial-reviewer', 'Reviewer', 0)").run();
  expect((await login(config)).status).toBe(302);
  expect(await env.DB.prepare('SELECT role FROM users').first()).toEqual({ role: 'initial-reviewer' });
});

it('rolls back if a custom initial role disappears during creation', async () => {
  await env.DB.prepare("INSERT INTO roles (name, label, builtin) VALUES ('initial-reviewer', 'Reviewer', 0)").run();
  await env.DB.prepare("CREATE TRIGGER w4b_registration_fail AFTER INSERT ON users BEGIN DELETE FROM roles WHERE name = 'initial-reviewer'; END").run();
  await expectNoAccount(await login(initialConfig(undefined, ['initial-reviewer'])));
});

it('rolls back configured roles if creation evidence is missing or roles are rewritten', async () => {
  for (const sql of [
    "BEFORE INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN SELECT RAISE(IGNORE); END",
    "AFTER INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN UPDATE users SET role = 'viewer'; END",
  ]) {
    await env.DB.prepare(`CREATE TRIGGER w4b_registration_fail ${sql}`).run();
    await expectNoAccount(await login(initialConfig()));
    await env.DB.prepare('DROP TRIGGER w4b_registration_fail').run();
  }
});

it.each(['{', '{}', '[{"provider":"eventuai","providerUserId":"w4b-new-user","roles":["admin,editor"]}]'])
  ('rejects malformed initial role configuration before creating an account (%s)', async (INITIAL_USER_ROLES) => {
    await expectNoAccount(await login({ INITIAL_USER_ROLES }));
  });

it.each(['users', 'roles', 'role_permissions'])('inherits the %s source classification', async (table) => {
  await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('table', ?, 'phi')").bind(table).run();
  expect((await login()).status).toBe(302);
  expect((await creationEvents())[0].data_class).toBe('phi');
});

it.each([
  ['audit-abort', "BEFORE INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END"],
  ['audit-ignore', "BEFORE INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN SELECT RAISE(IGNORE); END"],
  ['audit-delete', "AFTER INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN DELETE FROM audit_events WHERE seq = NEW.seq; END"],
  ['audit-rewrite', "AFTER INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN UPDATE audit_events SET actor_user_id = 'other' WHERE seq = NEW.seq; END"],
  ['user-ignore', 'BEFORE INSERT ON users BEGIN SELECT RAISE(IGNORE); END'],
  ['identity-abort', "BEFORE INSERT ON user_oauth_identities BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END"],
  ['identity-ignore', 'BEFORE INSERT ON user_oauth_identities BEGIN SELECT RAISE(IGNORE); END'],
  ['identity-delete', 'AFTER INSERT ON user_oauth_identities BEGIN DELETE FROM user_oauth_identities WHERE id = NEW.id; END'],
  ['role-rewrite', "AFTER INSERT ON user_oauth_identities BEGIN UPDATE users SET role = 'admin' WHERE id = NEW.user_id; END"],
  ['identity-delete-after-audit', "AFTER INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN DELETE FROM user_oauth_identities; END"],
  ['profile-rewrite-after-audit', "AFTER INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN UPDATE users SET name = 'unexpected'; END"],
])('rolls back registration and issues no session on %s', async (_name, sql) => {
  await env.DB.prepare(`CREATE TRIGGER w4b_registration_fail ${sql}`).run();
  await expectNoAccount(await login());
});

it('refuses registration if classification is invalid', async () => {
  await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('table', 'users', 'invalid')").run();
  await expectNoAccount(await login());
});

it('does not create another account or creation event when an existing user signs in', async () => {
  expect((await login()).status).toBe(302);
  await env.DB.prepare("UPDATE users SET role = 'editor', name = 'CMS name'").run();
  expect((await login()).status).toBe(302);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first()).toEqual({ n: 1 });
  expect(await env.DB.prepare('SELECT role, name FROM users').first()).toEqual({ role: 'editor', name: 'CMS name' });
  expect(await creationEvents()).toHaveLength(1);
});

it('retains registration allowlist refusal without creating an account or event', async () => {
  const response = await login({ ...initialConfig(), ALLOWED_EMAIL_DOMAINS: 'approved.invalid' });
  expect(response.headers.get('Location')).toBe('/auth/login?error=email_not_allowed');
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first()).toEqual({ n: 0 });
  expect(await creationEvents()).toEqual([]);
});

it('refuses to adopt an existing identity under a different OAuth key', async () => {
  await env.DB.prepare("INSERT INTO users (id, oauth_id, email, role) VALUES (8800, 'legacy:owner', 'owner@example.invalid', 'editor')").run();
  await env.DB.prepare("INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, oauth_id) VALUES (8800, 'eventuai', 'w4b-new-user', 'legacy:identity')").run();
  const response = await login();
  expect(response.status).toBe(503);
  expect(await env.DB.prepare('SELECT id, role FROM users').all()).toMatchObject({ results: [{ id: 8800, role: 'editor' }] });
  expect(await env.DB.prepare('SELECT user_id FROM user_oauth_identities').all()).toMatchObject({ results: [{ user_id: 8800 }] });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first()).toEqual({ n: 0 });
  expect(await creationEvents()).toEqual([]);
});

it('reports post-commit uncertainty without replay or session issuance; a later sign-in reuses the account', async () => {
  let batches = 0;
  const uncertainDb = {
    withSession: () => uncertainDb,
    prepare: env.DB.prepare.bind(env.DB),
    batch: async (statements: D1PreparedStatement[]) => {
      batches++;
      await env.DB.batch(statements);
      throw new Error('Synthetic connection loss after commit');
    },
  } as Env['DB'];
  const response = await login({ DB: uncertainDb });
  expect(response.status).toBe(503); expect(batches).toBe(1);
  expect(response.headers.get('Set-Cookie') ?? '').not.toMatch(/(?:access_token|refresh_token)=/);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first()).toEqual({ n: 1 });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM user_oauth_identities').first()).toEqual({ n: 1 });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first()).toEqual({ n: 0 });
  expect(await creationEvents()).toHaveLength(1);
  expect((await login()).headers.get('Location')).toBe('/admin');
  expect(await creationEvents()).toHaveLength(1);
});

it('sends only a coarse incomplete health incident when registration evidence fails', async () => {
  const old = await env.AUDIT_OUTAGE_BUCKET!.list({ prefix: 'audit-outages/' });
  for (const object of old.objects) await env.AUDIT_OUTAGE_BUCKET!.delete(object.key);
  await env.DB.prepare("CREATE TRIGGER w4b_registration_fail BEFORE INSERT ON audit_events WHEN NEW.action = 'user.create' BEGIN SELECT RAISE(IGNORE); END").run();
  const alerts: Record<string, unknown>[] = [];
  await expectNoAccount(await login({ AUDIT_OUTAGE_MONITORING: 'true', AUDIT_MONITOR_SOURCE: 'registration-test',
    AUDIT_MONITOR: { fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
      alerts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(null, { status: 200 });
    } } as Fetcher,
  }));
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({ reason: 'health', captureComplete: false, eventCount: 0 });
  const incidents = await env.AUDIT_OUTAGE_BUCKET!.list({ prefix: 'audit-outages/incidents/' });
  expect(incidents.objects).toHaveLength(1);
  const incident = await (await env.AUDIT_OUTAGE_BUCKET!.get(incidents.objects[0].key))!.json();
  expect(incident).toMatchObject({ reason: 'health', captureComplete: false, eventCount: 0, records: [] });
  for (const value of Object.values(profile).filter(value => typeof value === 'string')) {
    expect(JSON.stringify({ incident, alerts })).not.toContain(value);
  }
});

async function reserve(provider = 'google', subject = '') {
  await env.DB.prepare(`INSERT INTO pending_users(batch_id, email, name, roles, provider, provider_user_id)
    VALUES ('batch', ?, 'Imported', 'editor,moderator', ?, ?)`).bind(profile.email, provider, subject).run();
}

it('claims a verified address once and preserves subsequent role changes', async () => {
  await reserve();
  const google = { ...profile, email: profile.email.toUpperCase(), email_verified: true };
  expect((await login({}, 'google', google)).headers.get('Location')).toBe('/admin');
  const grant = await env.DB.prepare('SELECT id, claimed_user_id, claimed_at FROM pending_users').first();
  expect(grant?.claimed_at).toBeTruthy();
  expect(await env.DB.prepare('SELECT id, name, role FROM users').first())
    .toEqual({ id: grant?.claimed_user_id, name: 'Imported', role: 'editor,moderator' });
  expect(JSON.parse(String((await creationEvents())[0].detail)).pending_id).toBe(grant?.id);
  await env.DB.prepare("UPDATE users SET role = 'viewer'").run();
  await login({}, 'google', google);
  expect(await env.DB.prepare('SELECT role FROM users').first('role')).toBe('viewer');
});

it('rejects unverified, wrong provider, wrong pinned subject and expired claims', async () => {
  await reserve();
  for (const provider of ['google', 'eventuai']) {
    expect((await login({}, provider)).headers.get('Location')).toContain('identity_not_linked');
  }
  await env.DB.prepare("UPDATE pending_users SET provider_user_id = 'different'").run();
  const verified = { ...profile, email_verified: true };
  expect((await login({}, 'google', verified)).headers.get('Location')).toContain('identity_not_linked');
  await env.DB.prepare("UPDATE pending_users SET provider_user_id = '', expires_at = '2020-01-01'").run();
  expect((await login({}, 'google', verified)).headers.get('Location')).toContain('identity_not_linked');
  expect(await env.DB.prepare('SELECT id FROM users').first()).toBeNull();
});

it('rolls back account creation when the pending claim fails', async () => {
  await reserve('google', profile.sub);
  await env.DB.prepare('CREATE TRIGGER w4b_registration_fail BEFORE UPDATE ON pending_users BEGIN SELECT RAISE(IGNORE); END').run();
  await expectNoAccount(await login({}, 'google'));
  expect(await env.DB.prepare('SELECT claimed_at FROM pending_users').first('claimed_at')).toBeNull();
});

it('uses the verified private GitHub primary address and keeps it on subsequent sign-ins', async () => {
  await reserve('any');
  const github = { id: 123, login: 'synthetic', email: null };
  for (let i = 0; i < 2; i++) {
    expect((await login({}, 'github', github)).headers.get('Location')).toBe('/admin');
    expect(await env.DB.prepare('SELECT email, role FROM users').first()).toEqual({ email: profile.email, role: 'editor,moderator' });
  }
});
async function signedIdToken(payload: Record<string, unknown>, key: CryptoKey, kid: string): Promise<string> {
  const encode = (value: Record<string, unknown>) => btoa(JSON.stringify(value))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const signingInput = `${encode({ alg: 'RS256', typ: 'JWT', kid })}.${encode(payload)}`;
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput)));
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  const encodedSignature = btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${signingInput}.${encodedSignature}`;
}

it.each(['pinned', 'object-only', 'fallback', 'disabled', 'wrong-id', 'wrong-tenant', 'wrong-sub', 'mismatched-issuer', 'single-tenant'])('checks Microsoft pending grant (%s)', async mode => {
  const tenant = crypto.randomUUID();
  const oid = crypto.randomUUID();
  const overrides = { MICROSOFT_TENANT: mode === 'single-tenant' ? tenant : 'common', MICROSOFT_PENDING_EMAIL: mode === 'disabled' ? 'false' : 'true' };
  await env.DB.prepare(`INSERT INTO pending_users(batch_id,email,roles,provider,tenant_id,provider_user_id)
    VALUES ('batch',?,'editor','microsoft',?,?)`).bind(profile.email, mode === 'object-only' ? '' : tenant,
    ['pinned', 'object-only'].includes(mode) ? oid : mode === 'wrong-id' ? crypto.randomUUID() : '').run();
  const start = await call('/auth/start?provider=microsoft', '', overrides);
  const params = new URL(start.headers.get('Location')!).searchParams;
  const state = params.get('state')!;
  expect(params.get('nonce')).toBe(state);
  const cookie = start.headers.get('Set-Cookie')!.match(/(?:__Host-)?oauth_state=([^;]+)/)![1];
  const keys = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const signingTenant = mode === 'wrong-tenant' ? crypto.randomUUID() : tenant;
  const base = 'https://login.microsoftonline.com/' + signingTenant;
  const authority = 'https://login.microsoftonline.com/' + overrides.MICROSOFT_TENANT;
  expect(start.headers.get('Location')).toContain(authority + '/oauth2/v2.0/authorize');
  const token = await signedIdToken({ iss: base + '/v2.0', aud: env.MICROSOFT_CLIENT_ID,
    tid: mode === 'mismatched-issuer' ? crypto.randomUUID() : signingTenant, oid, nonce: state,
    exp: Math.floor(Date.now() / 1000) + 300, sub: mode === 'wrong-sub' ? 'other' : profile.sub }, keys.privateKey, 'key');
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === authority + '/oauth2/v2.0/token') return Response.json({ id_token: token, access_token: 'synthetic' });
    if (String(input) === base + '/discovery/v2.0/keys' || (mode === 'mismatched-issuer' && String(input).endsWith('/discovery/v2.0/keys'))) return Response.json({ keys: [{ ...jwk, kid: 'key' }] });
    if (String(input) === 'https://graph.microsoft.com/oidc/userinfo') return Response.json(profile);
    throw new Error('Unexpected fetch');
  }));
  const result = await call('/auth/callback?code=synthetic&state=' + encodeURIComponent(state), 'oauth_state=' + cookie, overrides);
  const allowed = ['pinned', 'object-only', 'fallback', 'single-tenant'].includes(mode);
  expect(result.headers.get('Location') === '/admin').toBe(allowed);
  expect(await env.DB.prepare('SELECT role FROM users').first('role')).toBe(allowed ? 'editor' : null);
});
