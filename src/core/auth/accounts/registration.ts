import type { AppContext } from '../../http/context';
import type { AuthDbUser } from '../sessions/sessions';
import { registrationAuditEvidence } from '../../compliance/audit/receipts';
import { classFor, strongestClass } from '../../compliance/classification/model';
import { resolveDataClasses } from '../../compliance/classification/resolve';
import { abortIf } from '../../db/transaction-guard';
import { initialUserRoles } from './initial-user-roles';
import { USER_ROLES } from '../../../types';
import { OPEN_GRANT, SELECTOR, pendingGrant, type ProvisioningIdentity } from './pending-users';

interface RegistrationIdentity extends ProvisioningIdentity {
  oauthId: string;
  name: string;
  avatarUrl: string;
}

/** Account, initial role, provider identity and creation evidence commit
 * together. Call only after OAuth verification and registration admission.
 * A transport failure may be post-commit; never automatically replay it. */
export async function registerOAuthUser(c: AppContext, identity: RegistrationIdentity): Promise<AuthDbUser> {
  const { grant, selector } = await pendingGrant(c.env, identity);
  const role = grant?.roles ?? initialUserRoles(c.env.INITIAL_USER_ROLES,
    identity.provider === 'github' ? { ...identity, emailVerified: false } : identity);
  if (grant) identity = { ...identity, email: grant.email, name: grant.name || identity.name };
  const policy = await resolveDataClasses(c.env, true);
  if (!policy.ok) throw new Error('Registration classification unavailable');
  const classes = ['pending_users', 'users', 'login_accounts', 'user_oauth_identities', 'roles', 'role_permissions']
    .map(table => classFor(policy, 'table', table));
  const dataClass = strongestClass(classes);
  const audit = registrationAuditEvidence(c, identity.oauthId, identity.provider, dataClass, policy, role, grant?.id);
  const db = c.env.DB;
  // Validate custom grants inside the creation transaction, including after
  // triggers run, so a missing/deleted role cannot leave a dormant grant.
  const roleGuard = () => abortIf(c.env, `EXISTS (SELECT 1 FROM json_each(?) selected
    WHERE selected.value NOT IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM roles WHERE name = selected.value))`,
  [JSON.stringify(role.split(',')), JSON.stringify(USER_ROLES)]);
  const results = await db.batch([
    roleGuard(),
    abortIf(c.env, `EXISTS (SELECT 1 FROM pending_users WHERE ${OPEN_GRANT} AND ${SELECTOR} AND id <> ?)`,
      [...selector, grant?.id ?? -1]),
    ...(grant ? [abortIf(c.env, `EXISTS (SELECT 1 FROM users WHERE email = ? COLLATE NOCASE)
      OR EXISTS (SELECT 1 FROM login_accounts WHERE email = ? COLLATE NOCASE
        AND (login_mode <> 'individual' OR disabled_at IS NOT NULL))`, [identity.email, identity.email])] : []),
    // Never adopt an orphan identity or overwrite an account on callback retry.
    abortIf(c.env, `EXISTS (SELECT 1 FROM user_oauth_identities WHERE oauth_id = ?
      OR (provider = ? AND provider_user_id = ?))`, [identity.oauthId, identity.provider, identity.providerUserId]),
    // Every new user signs in through its own individual login account. An
    // account left without users (its user was removed) is reused; one that
    // still has a user, or is a family or disabled account, is never adopted.
    db.prepare('INSERT INTO login_accounts (email) VALUES (?) ON CONFLICT(email) DO NOTHING').bind(identity.email),
    abortIf(c.env, `NOT EXISTS (SELECT 1 FROM login_accounts a WHERE a.email = ? AND a.login_mode = 'individual'
      AND a.disabled_at IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.login_account_id = a.id))`, [identity.email]),
    db.prepare(`INSERT INTO users (oauth_id, email, name, avatar_url, role, login_account_id)
      VALUES (?, ?, ?, ?, ?, (SELECT id FROM login_accounts WHERE email = ?))`)
      .bind(identity.oauthId, identity.email, identity.name, identity.avatarUrl, role, identity.email),
    abortIf(c.env, 'changes() <> 1'),
    db.prepare(`INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, oauth_id)
      SELECT id, ?, ?, ? FROM users WHERE oauth_id = ? AND role = ?`)
      .bind(identity.provider, identity.providerUserId, identity.oauthId, identity.oauthId, role),
    audit.write,
    audit.guard,
    ...(grant ? [
      db.prepare(`UPDATE pending_users SET claimed_at = CURRENT_TIMESTAMP,
        claimed_user_id = (SELECT id FROM users WHERE oauth_id = ?)
        WHERE id = ? AND ${OPEN_GRANT} AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
          AND email = ? AND provider = ? AND provider_user_id = ? AND tenant_id = ? AND roles = ? AND name = ?`)
        .bind(identity.oauthId, grant.id, grant.email, grant.provider, grant.provider_user_id, grant.tenant_id, role, grant.name),
      abortIf(c.env, `changes() <> 1 OR NOT EXISTS (SELECT 1 FROM pending_users p JOIN users u ON u.id = p.claimed_user_id
        WHERE p.id = ? AND u.oauth_id = ? AND p.claimed_at IS NOT NULL AND p.revoked_at IS NULL)`, [grant.id, identity.oauthId]),
    ] : []),
    // Check the final state too: ignored inserts and later audit/identity
    // triggers must not leave misleading successful creation evidence.
    abortIf(c.env, `NOT EXISTS (SELECT 1 FROM users u JOIN user_oauth_identities i ON i.user_id = u.id
      JOIN login_accounts a ON a.id = u.login_account_id
      WHERE u.oauth_id = ? AND u.email = ? AND u.name = ? AND u.avatar_url = ? AND u.role = ?
        AND a.email = u.email AND a.login_mode = 'individual' AND a.disabled_at IS NULL
        AND i.oauth_id = ? AND i.provider = ? AND i.provider_user_id = ?)`,
    [identity.oauthId, identity.email, identity.name, identity.avatarUrl, role,
      identity.oauthId, identity.provider, identity.providerUserId]),
    roleGuard(),
    db.prepare('SELECT id, email, name, role FROM users WHERE oauth_id = ?').bind(identity.oauthId),
  ]);
  const user = results[results.length - 1].results[0] as AuthDbUser | undefined;
  if (!user) throw new Error('Registration state unavailable');
  return user;
}
