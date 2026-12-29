// Host-signed acting-user tokens.
//
// A plugin calling /__cms names the user it acts for. The bare
// x-acting-user-id header is the plugin's assertion: any registered plugin
// could name any user, and that user then pays for page creates and metered
// charges. The CMS therefore signs the user it forwards to a plugin (the
// `acting_token` field of x-cms-user). A plugin returns it as
// x-acting-user-token, and authenticatePlugin turns a valid token into the
// verified acting user for the rest of the request.
//
// The token binds the tenant, the plugin, the user and, for an interactive
// request, the session; it lasts ACTING_TOKEN_TTL_SECONDS. Only the host holds
// the key (derived from JWT_SECRET), so a plugin cannot mint one for someone
// else. A presented token that fails verification, or a header naming a
// different user, rejects the request. Without a token the legacy header still
// counts for attribution, recorded as unverified, until
// PLUGIN_ACTING_USER_STRICT is "true". It never makes that user pay.
//
// A member of a family (`profiles`) login account is only ever named by a
// token: a bare header naming one is refused. Such a call sees and writes only
// the pages the member's own page access allows (pluginPageFilter), except
// for shared Enterprise Form definitions managed by a verified site admin.

import { abortIf } from '../../core/db/transaction-guard';
import type { AppContext } from '../../core/http/context';
import type { Env } from '../../types';
import { timingSafeEqualStr } from '../../core/http/crypto';
import { pluginTenantId } from './proxy';
import { accountAllowsSessionSql, isFamilyMember } from '../../core/auth/accounts/login-account';
import { legacyPageFilter, memberPageFilter } from '../../core/auth/access/page-access';

export const ACTING_TOKEN_TTL_SECONDS = 15 * 60;
const VERSION = 'v1';
const SID = /^\d{1,20}$/; // sessions.id, as JWTPayload.sid carries it

export interface ActingUser {
  id: number;
  verified: boolean;
  /** The token names a signed-in session, which was live when it was checked. */
  session?: boolean;
  /** A member of a family login account (only ever set when verified). */
  member?: boolean;
}

interface TokenClaims {
  tenantId: string;
  pluginId: string;
  userId: number;
  sid: string | null;
}

async function signature(secret: string, claims: TokenClaims, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`plugin-acting-user:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const input = [VERSION, claims.tenantId, claims.pluginId, claims.userId, claims.sid ?? '-', exp].join('|');
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');
}

function positiveId(value: unknown): number | null {
  const id = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Signs `userId` for one plugin. Pass the session id for an interactive request. */
export async function signActingToken(
  env: Pick<Env, 'JWT_SECRET'>,
  claims: { tenantId: string; pluginId: string; userId: string | number; sid?: string | null },
  now = Date.now(),
): Promise<string | null> {
  const userId = positiveId(claims.userId);
  const sid = claims.sid && SID.test(claims.sid) ? claims.sid : null;
  if (userId === null || !env.JWT_SECRET) return null;
  const exp = Math.floor(now / 1000) + ACTING_TOKEN_TTL_SECONDS;
  const bound = { tenantId: claims.tenantId, pluginId: claims.pluginId, userId, sid };
  return `${VERSION}.${userId}.${sid ?? '-'}.${exp}.${await signature(env.JWT_SECRET, bound, exp)}`;
}

/**
 * The user a valid token names, or null. Checks the signature, expiry and
 * plugin/tenant binding, then that the user is still enabled and, when the
 * token carries a session, that the session still exists for that user.
 */
export async function verifyActingToken(
  env: Env,
  token: string,
  binding: { tenantId: string; pluginId: string },
  now = Date.now(),
): Promise<number | null> {
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== VERSION) return null;
  const [, rawUser, rawSid, rawExp, mac] = parts;
  const userId = positiveId(rawUser);
  const exp = Number(rawExp);
  const sid = rawSid === '-' ? null : rawSid;
  if (userId === null || !/^\d{1,12}$/.test(rawExp) || (sid !== null && !SID.test(sid))) return null;
  if (exp <= Math.floor(now / 1000) || !env.JWT_SECRET) return null;
  const expected = await signature(env.JWT_SECRET, { ...binding, userId, sid }, exp);
  if (!timingSafeEqualStr(mac, expected)) return null;
  const live = await env.DB.prepare(liveActorSql()).bind(userId, sid, sid).first<{ ok: number }>();
  return live ? userId : null;
}

function liveActorSql() {
  return `SELECT 1 AS ok FROM users u WHERE u.id = ? AND u.disabled_at IS NULL AND ${accountAllowsSessionSql('u')}
    AND (? IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = ? AND s.user_id = u.id
      AND s.expires_at > CURRENT_TIMESTAMP AND s.created_at > datetime('now', '-30 days')))`;
}

// Recheck the same authenticated identity in the transaction that writes
// the record. A session can expire or be revoked after request validation.
export function actingTokenGuards(c: AppContext) {
  const actor = c.get('actingUser');
  if (!actor?.verified) return [];
  const [, , sid, exp] = c.req.header('x-acting-user-token')!.split('.');
  const session = sid === '-' ? null : sid;
  return [abortIf(c.env, `? <= unixepoch() OR NOT EXISTS (${liveActorSql()})`,
    [Number(exp), actor.id, session, session])];
}

function strict(env: Env): boolean {
  return (env.PLUGIN_ACTING_USER_STRICT ?? '').trim().toLowerCase() === 'true';
}

function assertedUserId(c: AppContext): number | null {
  const raw = (c.req.header('x-acting-user-id') ?? '').trim();
  return raw ? positiveId(raw) : null;
}

/**
 * Resolves the acting user for an authenticated plugin request and stores it
 * on the context. Returns a Response when a presented token is invalid or the
 * legacy header contradicts it.
 */
export async function resolveActingUser(c: AppContext, pluginId: string, tenantId: string): Promise<Response | null> {
  if (c.req.raw.headers.has('x-cms-service-token')) {
    if (c.req.raw.headers.has('x-acting-user-token') || c.req.raw.headers.has('x-acting-user-id')) {
      return c.json({ error: 'acting_context_conflict' }, 400);
    }
    // This host has no service grant issuer. Never downgrade to plugin-only access.
    return c.json({ error: 'invalid_service_token' }, 401);
  }
  const token = (c.req.header('x-acting-user-token') ?? '').trim();
  if (token) {
    const id = await verifyActingToken(c.env, token, { tenantId, pluginId });
    if (id === null) return c.json({ error: 'invalid_acting_token' }, 401);
    const asserted = c.req.header('x-acting-user-id');
    if (asserted !== undefined && assertedUserId(c) !== id) return c.json({ error: 'acting_user_conflict' }, 400);
    c.set('actingUser', { id, verified: true, session: token.split('.')[2] !== '-', member: await isFamilyMember(c.env, id) });
    return null;
  }
  const asserted = strict(c.env) ? null : assertedUserId(c);
  if (asserted !== null && await isFamilyMember(c.env, asserted)) return c.json({ error: 'acting_token_required' }, 401);
  c.set('actingUser', asserted === null ? null : { id: asserted, verified: false });
  return null;
}

// Only the authenticated Enterprise Form plugin may use this exception.
// Recheck the role inside the query so a demotion takes effect even for a live token.
export function sharedDefinitionAdminSql(c: AppContext): string | null {
  const actor = c.get('actingUser');
  if (!actor?.verified || !actor.member || c.req.header('x-plugin-id')?.trim() !== 'enterprise-form') return null;
  if (!Number.isSafeInteger(actor.id) || actor.id < 1) throw new Error('Invalid member id');
  return `EXISTS (SELECT 1 FROM users u, json_each('[' || replace(json_quote(u.role), ',', '","') || ']') role
    WHERE u.id = ${actor.id} AND u.disabled_at IS NULL AND lower(trim(role.value)) = 'admin')`;
}

export const SHARED_DEFINITION_TYPE = 'eform_definition';

export function pluginPageFilter(c: AppContext, uuid: 'uuid' | 'p.uuid' | 'pages.uuid', action: 'read' | 'write'): string {
  const acting = c.get('actingUser');
  if (!acting?.member) return legacyPageFilter(uuid);
  const admin = sharedDefinitionAdminSql(c);
  if (!admin) return memberPageFilter(acting.id, action, uuid);
  const type = uuid.replace(/uuid$/, 'page_type');
  return memberPageFilter(acting.id, action, uuid, `(${type} = '${SHARED_DEFINITION_TYPE}' AND ${admin})`);
}

/** The family member a plugin call acts for, if any. */
export function actingFamilyMember(c: AppContext): number | null {
  const acting = c.get('actingUser');
  return acting?.member ? acting.id : null;
}

/** The acting user resolved for this request: a verified token user, or the
 * legacy asserted header unless strict mode is on. */
export function currentActingUser(c: AppContext): ActingUser | null {
  const resolved = c.get('actingUser');
  if (resolved !== undefined) return resolved;
  if (strict(c.env)) return null;
  const asserted = assertedUserId(c);
  return asserted === null ? null : { id: asserted, verified: false };
}

/** The acting token for a request the CMS sends to `pluginId` on behalf of
 * `user`. Background jobs pass no session: the enqueuing session may be gone
 * by the time the job runs, and the token is minted at dispatch. */
export function pluginActingToken(
  env: Env,
  pluginId: string,
  user: { sub: string | number; sid?: string },
  options: { background?: boolean } = {},
): Promise<string | null> {
  return signActingToken(env, {
    tenantId: pluginTenantId(env),
    pluginId,
    userId: user.sub,
    sid: options.background ? null : user.sid ?? null,
  });
}
