import { storedIpAllowlist } from '../../security/ip-allowlist';
import { ipMatchesRoleAllowlists } from './ip-policy';
import type { Env, JWTPayload, Permission } from '../../../types';
import { buildRolePermissions, effectivePermissions, splitRoles } from './roles';
import { safeRoleAuditValue } from '../../compliance/audit/role-mutation-sql';
import { resolveDataClasses } from '../../compliance/classification/resolve';
import { classificationPolicyFailureSql } from '../../compliance/classification/guards';
import type { DataClassMap } from '../../compliance/classification/model';
import { abortIf } from '../../db/transaction-guard';
import { requestContext } from '../../http/request-context';

/** Prepared from one D1 snapshot; the admission guard must be the first
 * statement in the same batch as the access-management mutation/evidence. */
export interface AccessAuthorization {
  capability: 'users:manage' | 'roles:manage' | 'menu:manage' | 'content:write' | 'content:publish' | 'tag:write' | 'taxonomy:write' | 'content:delete' | 'trash:restore' | 'trash:purge' | 'pagetype:write' | 'blocktype:write' | 'plugin:manage' | 'plugin:access' | 'credits:share' | 'records:hold' | 'authenticated';
  allowed: boolean;
  admin: boolean;
  permissions: Set<Permission>;
  roleMap: Map<string, Set<Permission>>;
  /** The classification policy this authority's guard was built from. */
  policy: DataClassMap;
  /** Recheck the captured subject against a planned post-write generation. */
  guard(policyVersion?: number): D1PreparedStatement;
}

export async function captureAccessAuthorization(env: Env, actor: JWTPayload,
  permission: Exclude<AccessAuthorization['capability'], 'authenticated'>, additionalPermission?: Permission): Promise<AccessAuthorization> {
  return captureAuthorization(env, actor, permission, true, additionalPermission);
}

/** Session-bound self-service authority; callers must restrict source ownership
 * themselves. This never supplies an administrative capability. */
export function captureSelfAuthorization(env: Env, actor: JWTPayload): Promise<AccessAuthorization> {
  return captureAuthorization(env, actor, 'authenticated', true);
}

/** Trusted claimed-job callers must execute BOTH returned guards in the same
 * business batch. A persisted job delegates work; an old JWT is not its lease. */
export async function captureContentJobAuthorization(env: Env, actor: JWTPayload, delegationGuard: D1PreparedStatement, capability: 'content:write' | 'content:delete' | 'content:publish' | 'plugin:access' = 'content:write') {
  return { authorization: await captureAuthorization(env, actor, capability, false), delegationGuard };
}

async function captureAuthorization(env: Env, actor: JWTPayload, permission: AccessAuthorization['capability'], sessionRequired: boolean, additionalPermission?: Permission): Promise<AccessAuthorization> {
  actor = { ...actor };
  if (!/^\d+$/.test(actor.sub) || (sessionRequired && !/^\d+$/.test(actor.sid ?? '')) || !safeRoleAuditValue(actor.role)) throw new Error('Access authorization unavailable');
  const [users, roles, grants] = await env.DB.batch([
    env.DB.prepare('SELECT role, ip_unrestricted FROM users WHERE disabled_at IS NULL AND id = ?').bind(actor.sub),
    env.DB.prepare('SELECT name, builtin, ip_allowlist FROM roles ORDER BY name'),
    env.DB.prepare('SELECT role, permission FROM role_permissions ORDER BY role, permission'),
  ]);
  const user = users.results[0] as { role: string; ip_unrestricted: number } | undefined;
  if (!user || user.role !== actor.role) throw new Error('Access actor changed');
  const managed = roles.results as Array<{ name: string; builtin: number; ip_allowlist: string }>;
  const permissions = grants.results as Array<{ role: string; permission: string }>;
  const policy = await resolveDataClasses(env, true);
  const policyFailure = classificationPolicyFailureSql(policy);
  const roleMap = buildRolePermissions(managed, permissions);
  const context = requestContext.getStore();
  if (context) context.rolePermissions = roleMap;
  const effective = effectivePermissions(roleMap, user.role);
  const actorRoles = splitRoles(user.role);
  const admin = actorRoles.includes('admin');
  const ipAllowed = !sessionRequired || user.ip_unrestricted === 1 || ipMatchesRoleAllowlists(context?.auditRequest?.sourceIp ?? null, managed
    .filter(role => actorRoles.includes(role.name))
    .map(role => storedIpAllowlist(role.ip_allowlist)));
  return {
    capability: permission,
    allowed: ipAllowed && (admin || ((permission === 'authenticated' || effective.has(permission)) &&
      (!additionalPermission || effective.has(additionalPermission)))),
    admin, permissions: effective, roleMap, policy,
    guard: (version = policy.version) => abortIf(env, `(${version === policy.version ? policyFailure : classificationPolicyFailureSql({ ...policy, version })}) OR NOT EXISTS (SELECT 1 FROM users u
        WHERE u.disabled_at IS NULL AND u.id = ? AND u.role IS ? AND u.ip_unrestricted IS ? ${sessionRequired ? `AND EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.id = ?
          AND ? > CAST(strftime('%s', 'now') AS INTEGER) AND s.expires_at > CURRENT_TIMESTAMP AND s.created_at > datetime('now', '-30 days'))` : ''})
      OR (SELECT COUNT(*) FROM roles) <> ?
      OR EXISTS (SELECT name, builtin, ip_allowlist FROM roles EXCEPT
        SELECT json_extract(value, '$.name'), json_extract(value, '$.builtin'), json_extract(value, '$.ip_allowlist') FROM json_each(?))
      OR (SELECT COUNT(*) FROM role_permissions) <> ?
      OR EXISTS (SELECT role, permission FROM role_permissions EXCEPT
        SELECT json_extract(value, '$.role'), json_extract(value, '$.permission') FROM json_each(?))`,
    [actor.sub, actor.role, user.ip_unrestricted, ...(sessionRequired ? [actor.sid!, actor.exp] : []), managed.length, JSON.stringify(managed), permissions.length, JSON.stringify(permissions)]),
  };
}

export function assertAccessAuthorization(authorization: AccessAuthorization | undefined, capability: Exclude<AccessAuthorization['capability'],'authenticated'> = 'roles:manage'): asserts authorization is AccessAuthorization {
  if (!authorization?.allowed || authorization.capability !== capability || !authorization.guard) throw new Error('Access mutation authorization is required');
}

/** Direct stores enforce the same ceiling as HTTP object-policy checks. */
export function assertDelegatedRolePermissions(authorization: AccessAuthorization, name: string, requested: readonly string[] = []): void {
  if (authorization.admin) return;
  const target = authorization.roleMap.get(name) ?? new Set<Permission>();
  if ([...target, ...requested].some(permission => !authorization.permissions.has(permission as Permission))) {
    throw new Error('Role mutation exceeds delegated authority');
  }
}
