import type { AppContext } from '../../core/http/context';
import type { Env, Permission } from '../../types';
import type { LoginMode } from '../../core/auth/accounts/login-account';
import { abortIf } from '../../core/db/transaction-guard';
import { splitRoles } from '../../core/auth/access/roles';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import { classFor, strongestClass } from '../../core/compliance/classification/model';
import { mutationAuditEvidence } from '../../core/compliance/audit/receipts';
import type { AuditEntry } from '../../core/compliance/audit/types';
import { FRESH_VERIFICATION_SECONDS, hashPin, hashRecoveryCode, newRecoveryCodes } from './pin';

/** Staff roles can be retained on enrolment but never delegated by a manager. */
const STAFF_ROLES = new Set(['admin', 'editor', 'moderator', 'staff']);
/** The pilot's member permissions (docs/sub-account-plan.md); PROFILE_MEMBER_PERMISSIONS overrides. */
const DEFAULT_MEMBER_PERMISSIONS = 'plugin:access,mindmap:view,mindmap:write';

export function memberPermissionLimit(env: Env): Set<string> {
  return new Set((env.PROFILE_MEMBER_PERMISSIONS ?? DEFAULT_MEMBER_PERMISSIONS).split(',').map((value) => value.trim()).filter(Boolean));
}

type RoleMap = Map<string, Set<Permission>>;

export function knownRoles(role: string, map: RoleMap): boolean {
  const roles = splitRoles(role);
  return roles.length > 0 && roles.every((name) => map.has(name));
}

/** Every grant in the union must fit the member limit. This also defines
 * which accounts another manager can control, including PIN resets. */
export function assignableRoles(env: Env, map: RoleMap): string[] {
  const limit = memberPermissionLimit(env);
  return [...map].filter(([name, permissions]) => !STAFF_ROLES.has(name)
    && [...permissions].every((permission) => limit.has(permission))).map(([name]) => name).sort();
}

export function memberRoleAllowed(role: string, assignable: string[]): boolean {
  const roles = splitRoles(role);
  return roles.length > 0 && roles.every((name) => assignable.includes(name));
}

/** A database whose users table predates login accounts still has users.email
 * unique and users.oauth_id required; it needs the fresh-database cutover first. */
export async function familySchemaReady(env: Env): Promise<boolean> {
  const oauth = await env.DB.prepare("SELECT \"notnull\" AS required FROM pragma_table_info('users') WHERE name = 'oauth_id'").first<{ required: number }>();
  if (!oauth || oauth.required) return false;
  const uniqueEmail = await env.DB.prepare(`SELECT 1 FROM pragma_index_list('users') l
    WHERE l."unique" = 1 AND (SELECT group_concat(name) FROM pragma_index_info(l.name)) = 'email'`).first();
  return !uniqueEmail;
}

export interface Manager { id: number; accountId: number; mode: LoginMode; oauthId: string | null; hasPin: boolean; fresh: boolean; sid: number }

const FRESH = `s.pin_verified_at > datetime('now', '-${FRESH_VERIFICATION_SECONDS} seconds')`;

/** The signed-in user as a manager of their shared login, with this session's freshness. */
export async function currentManager(c: AppContext): Promise<Manager | null> {
  const user = c.get('user');
  const sid = Number(user.sid);
  if (!Number.isSafeInteger(sid)) return null;
  const row = await c.env.DB.prepare(`SELECT u.id, u.login_account_id AS accountId, a.login_mode AS mode, u.oauth_id AS oauthId,
      EXISTS (SELECT 1 FROM profile_pins p WHERE p.user_id = u.id) AS hasPin, COALESCE(${FRESH}, 0) AS fresh
    FROM users u JOIN login_accounts a ON a.id = u.login_account_id JOIN sessions s ON s.id = ? AND s.user_id = u.id
    WHERE u.id = ? AND u.can_manage_profiles = 1 AND u.disabled_at IS NULL AND a.disabled_at IS NULL`)
    .bind(sid, Number(user.sub)).first<{ id: number; accountId: number; mode: LoginMode; oauthId: string | null; hasPin: number; fresh: number }>();
  return row ? { ...row, hasPin: Boolean(row.hasPin), fresh: Boolean(row.fresh), sid } : null;
}

/** Inside the batch: the actor is still an enabled manager of the account,
 * in this session, and (unless setting a first PIN) freshly verified. */
export function managerGuard(env: Env, manager: Manager, requireFresh = true) {
  return abortIf(env, `NOT EXISTS (SELECT 1 FROM users u JOIN login_accounts a ON a.id = u.login_account_id
    JOIN sessions s ON s.id = ? AND s.user_id = u.id
    WHERE u.id = ? AND a.id = ? AND u.can_manage_profiles = 1 AND u.disabled_at IS NULL AND a.disabled_at IS NULL
      AND (? = 0 OR ${FRESH}))`, [manager.sid, manager.id, manager.accountId, requireFresh ? 1 : 0]);
}

export interface Member { id: number; name: string; role: string; disabled: number; can_manage_profiles: number;
  has_pin: number; failed_attempts: number; wait_seconds: number; alerted: number }

export async function listMembers(env: Env, accountId: number): Promise<Member[]> {
  const { results } = await env.DB.prepare(`SELECT u.id, u.name, u.role, u.disabled_at IS NOT NULL AS disabled, u.can_manage_profiles,
      p.user_id IS NOT NULL AS has_pin, COALESCE(p.failed_attempts, 0) AS failed_attempts, p.alerted_at IS NOT NULL AS alerted,
      MAX(0, COALESCE(CAST(strftime('%s', p.next_attempt_at) AS INTEGER) - CAST(strftime('%s', 'now') AS INTEGER), 0)) AS wait_seconds
    FROM users u LEFT JOIN profile_pins p ON p.user_id = u.id
    WHERE u.login_account_id = ? ORDER BY u.can_manage_profiles DESC, u.name, u.id`).bind(accountId).all<Member>();
  return results;
}

export async function memberOf(env: Env, accountId: number, userId: number): Promise<Member | null> {
  return (await listMembers(env, accountId)).find((member) => member.id === userId) ?? null;
}

/** Another enabled manager with a PIN remains if `userId` stops managing. */
export function otherManagerGuard(env: Env, accountId: number, userId: number) {
  return abortIf(env, `NOT EXISTS (SELECT 1 FROM users u JOIN profile_pins p ON p.user_id = u.id
    WHERE u.login_account_id = ? AND u.id <> ? AND u.can_manage_profiles = 1 AND u.disabled_at IS NULL)`, [accountId, userId]);
}

/** Delete exactly the sessions selected now, for one user or a whole account. */
export async function sessionRevocation(env: Env, scope: 'user' | 'account', id: number) {
  const where = scope === 'user' ? 'user_id = ?' : 'user_id IN (SELECT id FROM users WHERE login_account_id = ?)';
  const ids = (await env.DB.prepare(`SELECT id FROM sessions WHERE ${where} ORDER BY id`).bind(id).all<{ id: number }>()).results.map((row) => row.id);
  return {
    ids,
    statements: [
      abortIf(env, `(SELECT COUNT(*) FROM sessions WHERE ${where}) <> ?
        OR EXISTS (SELECT 1 FROM sessions WHERE ${where} AND id NOT IN (SELECT value FROM json_each(?)))`, [id, ids.length, id, JSON.stringify(ids)]),
      env.DB.prepare(`DELETE FROM sessions WHERE ${where}`).bind(id),
    ],
  };
}

/** Upsert a member's PIN with fresh retry state. */
export async function setPinStatement(env: Env, userId: number, pin: string) {
  const { hash, keyVersion } = await hashPin(env, userId, pin);
  return env.DB.prepare(`INSERT INTO profile_pins (user_id, pin_hash, key_version) VALUES (?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET pin_hash = excluded.pin_hash, key_version = excluded.key_version,
      failed_attempts = 0, next_attempt_at = NULL, alerted_at = NULL, updated_at = CURRENT_TIMESTAMP`).bind(userId, hash, keyVersion);
}

/** Replace a manager's recovery codes; the plain codes are shown once. */
export async function recoveryCodeStatements(env: Env, userId: number) {
  const codes = newRecoveryCodes();
  const statements = [env.DB.prepare('DELETE FROM profile_recovery_codes WHERE user_id = ?').bind(userId)];
  for (const code of codes) {
    const { hash, keyVersion } = await hashRecoveryCode(env, userId, code);
    statements.push(env.DB.prepare('INSERT INTO profile_recovery_codes (user_id, code_hash, key_version) VALUES (?, ?, ?)').bind(userId, hash, keyVersion));
  }
  return { codes, statements };
}

/** Audit evidence for a sub-account action by the signed-in user. */
export async function familyEvidence(c: AppContext, entry: AuditEntry) {
  const policy = await resolveDataClasses(c.env, true);
  if (!policy.ok) throw new Error('Sub-account classification unavailable');
  const dataClass = strongestClass(['users', 'login_accounts', 'profile_pins', 'profile_recovery_codes', 'sessions']
    .map((table) => classFor(policy, 'table', table)));
  return mutationAuditEvidence(c, entry, dataClass, { policy });
}
