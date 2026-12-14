import type { Env } from '../../../types';
import { coreExtensions } from '../../extensions';

/**
 * Login accounts (docs/sub-account-plan.md): who signs in. Each user belongs
 * to one. An `individual` account has exactly one user; a `profiles` account
 * is a family whose members choose their user after the provider sign-in.
 */
export type LoginMode = 'individual' | 'profiles';

/** True when the family-profiles feature is installed in this Worker. */
export function profilesAvailable(): boolean {
  return typeof coreExtensions().profileSignIn === 'function';
}

/**
 * SQL that is true when user alias `u` may hold or start a session as far as
 * its login account is concerned: the account is enabled, and a `profiles`
 * account only while the family feature is installed. A user not yet mapped
 * to an account is treated as an individual login.
 */
export function accountAllowsSessionSql(alias = 'u'): string {
  const profiles = profilesAvailable() ? '' : " OR a.login_mode = 'profiles'";
  return `NOT EXISTS (SELECT 1 FROM login_accounts a WHERE a.id = ${alias}.login_account_id
    AND (a.disabled_at IS NOT NULL${profiles}))`;
}

/** True when the user belongs to a `profiles` (family) login account. */
export async function isFamilyMember(env: Env, userId: number): Promise<boolean> {
  return !!await env.DB.prepare(`SELECT 1 FROM users u JOIN login_accounts a ON a.id = u.login_account_id
    WHERE u.id = ? AND a.login_mode = 'profiles'`).bind(userId).first();
}
