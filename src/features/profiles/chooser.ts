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
import { ALERT_ATTEMPTS, FIRST_DELAY_SECONDS, FREE_ATTEMPTS, MAX_DELAY_SECONDS, hashPin, retryDelaySeconds, sameDigest } from './pin';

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
 * Check a member's PIN against the chooser challenge. Each attempt is claimed
 * (counted as a failure, with its delay) before the PIN is compared, so
 * parallel guesses cannot outrun the delay. A correct PIN clears the count in
 * the same batch that consumes the challenge and opens the session; if that
 * batch fails the challenge stays available for a retry.
 */
export async function unlockMember(c: AppContext, challenge: Challenge, memberId: number, pin: string): Promise<UnlockResult> {
  const env = c.env;
  const member = await env.DB.prepare(`SELECT u.id, u.email, u.name, u.role FROM users u JOIN profile_pins p ON p.user_id = u.id
    WHERE u.id = ? AND u.login_account_id = ? AND u.disabled_at IS NULL`).bind(memberId, challenge.login_account_id).first<AuthDbUser>();
  if (!member) return { ok: false, reason: 'member_unavailable', waitSeconds: 0 };
  const exponent = `MIN(failed_attempts + 1 - ${FREE_ATTEMPTS}, 6)`;
  const claim = await env.DB.prepare(`UPDATE profile_pins SET failed_attempts = failed_attempts + 1,
      next_attempt_at = CASE WHEN failed_attempts + 1 >= ${FREE_ATTEMPTS}
        THEN datetime('now', '+' || MIN(${MAX_DELAY_SECONDS}, ${FIRST_DELAY_SECONDS} * (1 << ${exponent})) || ' seconds') END,
      updated_at = CURRENT_TIMESTAMP
    WHERE user_id = ? AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP)
    RETURNING failed_attempts, pin_hash, key_version`).bind(member.id)
    .first<{ failed_attempts: number; pin_hash: string; key_version: number }>();
  if (!claim) {
    const wait = await env.DB.prepare(`SELECT MAX(1, CAST(strftime('%s', next_attempt_at) AS INTEGER) - CAST(strftime('%s', 'now') AS INTEGER)) AS seconds
      FROM profile_pins WHERE user_id = ?`).bind(member.id).first<{ seconds: number }>();
    return { ok: false, reason: 'pin_delayed', waitSeconds: wait?.seconds ?? FIRST_DELAY_SECONDS };
  }
  const { hash } = await hashPin(env, member.id, pin, claim.key_version);
  if (!/^\d{1,12}$/.test(pin) || !sameDigest(hash, claim.pin_hash)) {
    if (claim.failed_attempts === ALERT_ATTEMPTS) await recordAlert(c, member.id, challenge.login_account_id);
    return { ok: false, reason: 'pin_incorrect', waitSeconds: retryDelaySeconds(claim.failed_attempts) };
  }
  if (!await accountIpAllowed(env, member.id, connectingIp(c.req.raw.headers))) return { ok: false, reason: 'ip_not_allowed', waitSeconds: 0 };
  try {
    const issued = await createAuthSession(env, member, c, undefined, { statements: [
      env.DB.prepare(`UPDATE login_challenges SET consumed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND login_account_id = ? AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP`).bind(challenge.id, challenge.login_account_id),
      abortIf(env, 'changes() <> 1'),
      memberGuard(env, member.id, challenge.login_account_id),
      // Only the PIN just checked: a reset in between keeps its new state.
      env.DB.prepare(`UPDATE profile_pins SET failed_attempts = 0, next_attempt_at = NULL, alerted_at = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = ? AND pin_hash = ?`).bind(member.id, claim.pin_hash),
      abortIf(env, 'changes() <> 1'),
    ] });
    return { ok: true, issued };
  } catch {
    return { ok: false, reason: 'challenge_invalid', waitSeconds: 0 };
  }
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
