import type { AppContext } from '../../core/http/context';
import type { Env } from '../../types';
import type { AuthDbUser, IssuedAuthTokens } from '../../core/auth/sessions/sessions';
import { createAuthSession } from '../../core/auth/sessions/sessions';
import { hashToken } from '../../core/auth/sessions/jwt';
import { readAuthCookie, setAuthCookie } from '../../core/auth/sessions/cookies';
import { accountIpAllowed } from '../../core/auth/access/ip-policy';
import { connectingIp } from '../../core/http/client-ip';
import { abortIf } from '../../core/db/transaction-guard';
import { serviceMutationAuditEvidence } from '../../core/compliance/audit/receipts';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import { classFor, strongestClass } from '../../core/compliance/classification/model';
import { ALERT_ATTEMPTS, FIRST_DELAY_SECONDS, FREE_ATTEMPTS, MAX_DELAY_SECONDS, hashPin, hashRecoveryCode, retryDelaySeconds, sameDigest } from './pin';

export const CHALLENGE_TTL_SECONDS = 10 * 60;

export function challengeCookieName(secure: boolean): string {
  return secure ? '__Host-profile_challenge' : 'profile_challenge';
}

/** A provider sign-in to a family account: issue a single-use chooser
 * challenge in an HttpOnly cookie and send the browser to the chooser. */
export async function startProfileChooser(c: AppContext, account: { id: number }): Promise<Response> {
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM login_challenges WHERE expires_at <= CURRENT_TIMESTAMP OR consumed_at IS NOT NULL'),
    c.env.DB.prepare(`INSERT INTO login_challenges (token_hash, login_account_id, expires_at)
      VALUES (?, ?, datetime('now', '+${CHALLENGE_TTL_SECONDS} seconds'))`).bind(await hashToken(token), account.id),
  ]);
  setAuthCookie(c, challengeCookieName, token, CHALLENGE_TTL_SECONDS);
  return c.redirect('/auth/profiles');
}

export interface Challenge { id: number; login_account_id: number }

/** The unconsumed, unexpired challenge in this browser, for an enabled family. */
export async function currentChallenge(c: AppContext): Promise<Challenge | null> {
  const token = readAuthCookie(c, challengeCookieName);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  return c.env.DB.prepare(`SELECT ch.id, ch.login_account_id FROM login_challenges ch
    JOIN login_accounts a ON a.id = ch.login_account_id
    WHERE ch.token_hash = ? AND ch.consumed_at IS NULL AND ch.expires_at > CURRENT_TIMESTAMP
      AND a.login_mode = 'profiles' AND a.disabled_at IS NULL`).bind(await hashToken(token)).first<Challenge>();
}

export interface FamilyMember { id: number; name: string; avatar_url: string | null; can_manage_profiles: number; wait_seconds: number }

/** Enabled members with a PIN, managers first. */
export async function familyMembers(env: Env, accountId: number): Promise<FamilyMember[]> {
  const { results } = await env.DB.prepare(`SELECT u.id, u.name, u.avatar_url, u.can_manage_profiles,
      MAX(0, COALESCE(CAST(strftime('%s', p.next_attempt_at) AS INTEGER) - CAST(strftime('%s', 'now') AS INTEGER), 0)) AS wait_seconds
    FROM users u JOIN profile_pins p ON p.user_id = u.id
    WHERE u.login_account_id = ? AND u.disabled_at IS NULL
    ORDER BY u.can_manage_profiles DESC, u.name, u.id`).bind(accountId).all<FamilyMember>();
  return results;
}

export type UnlockFailure = 'member_unavailable' | 'pin_delayed' | 'pin_incorrect' | 'challenge_invalid' | 'ip_not_allowed';
export type UnlockResult = { ok: true; issued: IssuedAuthTokens } | { ok: false; reason: UnlockFailure; waitSeconds: number };

/** The member is still an enabled member of the challenge's enabled family. */
function memberGuard(env: Env, memberId: number, accountId: number) {
  return abortIf(env, `NOT EXISTS (SELECT 1 FROM users u JOIN login_accounts a ON a.id = u.login_account_id
    WHERE u.id = ? AND a.id = ? AND u.disabled_at IS NULL AND a.disabled_at IS NULL AND a.login_mode = 'profiles')`, [memberId, accountId]);
}

/**
 * Check a member's PIN against the chooser challenge. A correct PIN clears
 * the failure count in the same batch that consumes the challenge and opens
 * the session; if that batch fails the challenge stays available for a retry.
 */
export async function unlockMember(c: AppContext, challenge: Challenge, memberId: number, pin: string): Promise<UnlockResult> {
  const env = c.env;
  const member = await env.DB.prepare(`SELECT u.id, u.email, u.name, u.role FROM users u JOIN profile_pins p ON p.user_id = u.id
    WHERE u.id = ? AND u.login_account_id = ? AND u.disabled_at IS NULL`).bind(memberId, challenge.login_account_id).first<AuthDbUser>();
  if (!member) return { ok: false, reason: 'member_unavailable', waitSeconds: 0 };
  const checked = await checkPin(c, member.id, challenge.login_account_id, pin);
  if (!checked.ok) return checked;
  const claim = { pin_hash: checked.pinHash };
  if (!await accountIpAllowed(env, member.id, connectingIp(c.req.raw.headers))) return { ok: false, reason: 'ip_not_allowed', waitSeconds: 0 };
  try {
    const issued = await createAuthSession(env, member, c, undefined, { statements: [
      env.DB.prepare(`UPDATE login_challenges SET consumed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND login_account_id = ? AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP`).bind(challenge.id, challenge.login_account_id),
      abortIf(env, 'changes() <> 1'),
      memberGuard(env, member.id, challenge.login_account_id),
      // Only the PIN just checked: a reset in between keeps its new state.
      clearFailures(env, member.id, claim.pin_hash),
      abortIf(env, 'changes() <> 1'),
    ] });
    return { ok: true, issued };
  } catch {
    return { ok: false, reason: 'challenge_invalid', waitSeconds: 0 };
  }
}

export type PinCheck = { ok: true; pinHash: string } | { ok: false; reason: 'pin_delayed' | 'pin_incorrect'; waitSeconds: number };

/**
 * Compare a member's PIN. Each attempt is claimed first: counted as a failure
 * with its delay, in one statement that a running delay refuses, so parallel
 * guesses cannot outrun it. On success the caller clears the count in the
 * batch that acts on the PIN (matching `pinHash`, so a reset in between wins).
 */
export async function checkPin(c: AppContext, userId: number, accountId: number, pin: string): Promise<PinCheck> {
  const claim = await claimAttempt(c.env, userId);
  if ('waitSeconds' in claim) return { ok: false, reason: 'pin_delayed', waitSeconds: claim.waitSeconds };
  const { hash } = await hashPin(c.env, userId, pin, claim.key_version);
  if (!/^\d{1,12}$/.test(pin) || !sameDigest(hash, claim.pin_hash)) return failedAttempt(c, userId, accountId, claim.failed_attempts, 'pin_incorrect');
  return { ok: true, pinHash: claim.pin_hash };
}

type Claim = { failed_attempts: number; pin_hash: string; key_version: number } | { waitSeconds: number };

/** Count one attempt against a member (PIN or recovery code), or report the running delay. */
export async function claimAttempt(env: Env, userId: number): Promise<Claim> {
  const exponent = `MIN(failed_attempts + 1 - ${FREE_ATTEMPTS}, 6)`;
  const claim = await env.DB.prepare(`UPDATE profile_pins SET failed_attempts = failed_attempts + 1,
      next_attempt_at = CASE WHEN failed_attempts + 1 >= ${FREE_ATTEMPTS}
        THEN datetime('now', '+' || MIN(${MAX_DELAY_SECONDS}, ${FIRST_DELAY_SECONDS} * (1 << ${exponent})) || ' seconds') END,
      updated_at = CURRENT_TIMESTAMP
    WHERE user_id = ? AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP)
    RETURNING failed_attempts, pin_hash, key_version`).bind(userId)
    .first<{ failed_attempts: number; pin_hash: string; key_version: number }>();
  if (claim) return claim;
  const wait = await env.DB.prepare(`SELECT MAX(1, CAST(strftime('%s', next_attempt_at) AS INTEGER) - CAST(strftime('%s', 'now') AS INTEGER)) AS seconds
    FROM profile_pins WHERE user_id = ?`).bind(userId).first<{ seconds: number }>();
  return { waitSeconds: wait?.seconds ?? FIRST_DELAY_SECONDS };
}

/** A wrong PIN or code: alert on the tenth, and report the delay now running. */
export async function failedAttempt<R extends string>(c: AppContext, userId: number, accountId: number, failures: number, reason: R) {
  if (failures === ALERT_ATTEMPTS) await recordAlert(c, userId, accountId);
  return { ok: false as const, reason, waitSeconds: retryDelaySeconds(failures) };
}

/** Statement clearing a member's failures after a correct PIN, unless the PIN changed since. */
export function clearFailures(env: Env, userId: number, pinHash: string): D1PreparedStatement {
  return env.DB.prepare(`UPDATE profile_pins SET failed_attempts = 0, next_attempt_at = NULL, alerted_at = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE user_id = ? AND pin_hash = ?`).bind(userId, pinHash);
}

/** The tenth consecutive wrong PIN alerts the family's managers (shown on
 * family management) with an audit event. Never a lock. */
async function recordAlert(c: AppContext, memberId: number, accountId: number): Promise<void> {
  const policy = await resolveDataClasses(c.env, true);
  if (!policy.ok) return;
  const dataClass = strongestClass(['users', 'profile_pins'].map((table) => classFor(policy, 'table', table)));
  const evidence = serviceMutationAuditEvidence(c.env, { action: 'profile.pin.alert', entityType: 'user', entityId: memberId,
    detail: { login_account_id: accountId, failed_attempts: ALERT_ATTEMPTS } },
  { userId: null, roles: null, sessionSid: null, via: 'system:profile-pin' }, dataClass, policy, c);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE profile_pins SET alerted_at = CURRENT_TIMESTAMP WHERE user_id = ? AND alerted_at IS NULL').bind(memberId),
    evidence.write, evidence.guard,
  ]).catch(() => undefined);
}

export type RecoveryResult = { ok: true } | { ok: false; reason: 'member_unavailable' | 'pin_delayed' | 'recovery_code_invalid'; waitSeconds: number };

/**
 * A manager who lost their PIN redeems one recovery code from the chooser and
 * chooses a new manager PIN. Each try counts against the manager like a PIN
 * attempt. The code is spent, the PIN replaced and the manager's old sessions
 * revoked in one batch; the chooser challenge stays usable to sign in.
 */
export async function redeemRecoveryCode(c: AppContext, challenge: Challenge, managerId: number, code: string, pin: string): Promise<RecoveryResult> {
  const env = c.env;
  const manager = await env.DB.prepare(`SELECT u.id FROM users u WHERE u.id = ? AND u.login_account_id = ? AND u.disabled_at IS NULL
    AND u.can_manage_profiles = 1`).bind(managerId, challenge.login_account_id).first<{ id: number }>();
  if (!manager) return { ok: false, reason: 'member_unavailable', waitSeconds: 0 };
  const claim = await claimAttempt(env, manager.id);
  if ('waitSeconds' in claim) return { ok: false, reason: 'pin_delayed', waitSeconds: claim.waitSeconds };
  const versions = (await env.DB.prepare('SELECT DISTINCT key_version FROM profile_recovery_codes WHERE user_id = ? AND used_at IS NULL')
    .bind(manager.id).all<{ key_version: number }>()).results;
  let codeId: number | null = null;
  for (const { key_version } of versions) {
    const { hash } = await hashRecoveryCode(env, manager.id, code, key_version);
    const row = await env.DB.prepare('SELECT id FROM profile_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL')
      .bind(manager.id, hash).first<{ id: number }>();
    if (row) { codeId = row.id; break; }
  }
  if (codeId === null) return failedAttempt(c, manager.id, challenge.login_account_id, claim.failed_attempts, 'recovery_code_invalid');
  const policy = await resolveDataClasses(env, true);
  if (!policy.ok) throw new Error('Recovery classification unavailable');
  const sessions = (await env.DB.prepare('SELECT id FROM sessions WHERE user_id = ? ORDER BY id').bind(manager.id).all<{ id: number }>()).results.map((row) => row.id);
  const dataClass = strongestClass(['users', 'profile_pins', 'profile_recovery_codes', 'sessions'].map((table) => classFor(policy, 'table', table)));
  const evidence = serviceMutationAuditEvidence(env, { action: 'profile.recovery.use', entityType: 'user', entityId: manager.id,
    detail: { login_account_id: challenge.login_account_id, ...(sessions.length ? { revoked_session_ids: sessions } : {}) } },
  { userId: null, roles: null, sessionSid: null, via: 'system:profile-recovery' }, dataClass, policy, c);
  const { hash, keyVersion } = await hashPin(env, manager.id, pin);
  await env.DB.batch([
    env.DB.prepare('UPDATE profile_recovery_codes SET used_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND used_at IS NULL').bind(codeId, manager.id),
    abortIf(env, 'changes() <> 1'),
    memberGuard(env, manager.id, challenge.login_account_id),
    env.DB.prepare(`UPDATE profile_pins SET pin_hash = ?, key_version = ?, failed_attempts = 0, next_attempt_at = NULL, alerted_at = NULL,
      updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND pin_hash = ? AND key_version = ?`)
      .bind(hash, keyVersion, manager.id, claim.pin_hash, claim.key_version),
    abortIf(env, 'changes() <> 1'),
    abortIf(env, `(SELECT COUNT(*) FROM sessions WHERE user_id = ?) <> ?
      OR EXISTS (SELECT 1 FROM sessions WHERE user_id = ? AND id NOT IN (SELECT value FROM json_each(?)))`, [manager.id, sessions.length, manager.id, JSON.stringify(sessions)]),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(manager.id),
    evidence.write, evidence.guard,
  ]);
  return { ok: true };
}
