// Page permissions live in page_access_policies / page_edit_grants, never in
// lect: version restores and content writers must not change access. See
// docs/page-access.md.
import type { Env, JWTPayload } from '../../../types';
import { abortIf } from '../../db/transaction-guard';
import type { AppContext } from '../../http/context';
import { effectivePermissions, resolveRolePermissions, splitRoles } from './roles';

export interface PageAccessPolicy {
  owner_id: number;
  enabled: 0 | 1;
  group_role: string | null;
  mode: number;
  revision: number;
}

export interface PageAccessFilter {
  sql: string;
  args: Array<string | number>;
}

type PageAccessAction = 'read' | 'write';
type PageActor = Pick<JWTPayload, 'sub' | 'role'>;

/** The page-UUID column a filter correlates with. It is written into the SQL
 *  as-is, so only these fixed names are accepted; add one here when a query
 *  needs a new alias. */
export type PageUuidColumn =
  | 'uuid' | 'p.uuid' | 'pages.uuid' | 'trash_pages.uuid'
  | 'target.uuid' | 'target.value' | 'live.value'
  | "COALESCE(json_extract(target.value,'$.uuid'),p.uuid)";

/** Correlated SQL used both before pagination and inside mutation batches. */
export function pageAccessFilter(
  actor: PageActor,
  action: PageAccessAction,
  uuid: PageUuidColumn,
  legacyAllowed: boolean,
): PageAccessFilter {
  const roles = splitRoles(actor.role);
  if (roles.includes('admin')) return { sql: '1', args: [] };
  const digit = action === 'read' ? 4 : 6;
  return {
    sql: `COALESCE((SELECT (
      CASE WHEN acl.owner_id = CAST(? AS INTEGER) THEN acl.mode / 100
        WHEN acl.group_role IN (SELECT value FROM json_each(?)) THEN acl.mode / 10 % 10
        ELSE acl.mode % 10 END >= ${digit}
      OR EXISTS (SELECT 1 FROM page_edit_grants g WHERE g.page_uuid = acl.page_uuid AND g.user_id = CAST(? AS INTEGER))
    ) FROM page_access_policies acl WHERE acl.page_uuid = ${uuid} AND acl.enabled = 1), ${legacyAllowed ? 1 : 0})`,
    args: [actor.sub, JSON.stringify(roles), actor.sub],
  };
}

export function legacyPageFilter(uuid: PageUuidColumn): string {
  return `NOT EXISTS (SELECT 1 FROM page_access_policies acl WHERE acl.page_uuid = ${uuid} AND acl.enabled = 1)`;
}

/**
 * pageAccessFilter for a family member acting through a plugin, with pages
 * without a policy excluded by default. Only pass trusted SQL for the
 * no-policy fallback. It needs no bound values, so it can replace
 * legacyPageFilter in place: the member ID is a checked integer written into
 * the SQL, and the member's roles are read from `users` inside the query.
 */
export function memberPageFilter(memberId: number, action: PageAccessAction, uuid: PageUuidColumn, withoutPolicySql = '0'): string {
  if (!Number.isSafeInteger(memberId) || memberId < 1) throw new Error('Invalid member id');
  const digit = action === 'read' ? 4 : 6;
  return `COALESCE((SELECT (
      CASE WHEN acl.owner_id = ${memberId} THEN acl.mode / 100
        WHEN acl.group_role IS NOT NULL AND EXISTS (SELECT 1 FROM users mu WHERE mu.id = ${memberId}
          AND instr(',' || lower(replace(mu.role, ' ', '')) || ',', ',' || acl.group_role || ',') > 0) THEN acl.mode / 10 % 10
        ELSE acl.mode % 10 END >= ${digit}
      OR EXISTS (SELECT 1 FROM page_edit_grants g WHERE g.page_uuid = acl.page_uuid AND g.user_id = ${memberId})
    ) FROM page_access_policies acl WHERE acl.page_uuid = ${uuid} AND acl.enabled = 1), ${withoutPolicySql})`;
}

export async function requestPageFilter(
  c: AppContext, action: PageAccessAction, uuid: PageUuidColumn, legacyPermission = `content:${action}` as const,
): Promise<PageAccessFilter> {
  const actor = c.get('user');
  const permissions = effectivePermissions(await resolveRolePermissions(c.env), actor.role);
  return pageAccessFilter(actor, action, uuid, permissions.has(legacyPermission));
}

export async function pageAllowed(
  env: Env, actor: PageActor, pageId: number | string, action: PageAccessAction, legacyAllowed: boolean,
): Promise<boolean> {
  if (!Number.isSafeInteger(Number(pageId)) || Number(pageId) < 1) return false;
  const filter = pageAccessFilter(actor, action, 'p.uuid', legacyAllowed);
  return !!await env.DB.prepare(`SELECT 1 FROM pages p WHERE p.id = ? AND ${filter.sql}`)
    .bind(pageId, ...filter.args).first();
}

export async function requestPageAllowed(
  c: AppContext, pageId: number, action: PageAccessAction, legacyAllowed?: boolean,
): Promise<boolean> {
  const actor = c.get('user');
  const permissions = await resolveRolePermissions(c.env);
  return pageAllowed(c.env, actor, pageId, action,
    legacyAllowed ?? effectivePermissions(permissions, actor.role).has(`content:${action}`));
}

export function pageAccessGuard(env: Env, actor: PageActor, uuids: string[], legacyAllowed: boolean) {
  const filter = pageAccessFilter(actor, 'write', 'target.value', legacyAllowed);
  return abortIf(env, `EXISTS (SELECT 1 FROM json_each(?) target WHERE NOT (${filter.sql}))`,
    [JSON.stringify(uuids), ...filter.args]);
}

export function pagePolicy(env: Env, uuid: string) {
  return env.DB.prepare('SELECT owner_id, enabled, group_role, mode, revision FROM page_access_policies WHERE page_uuid = ?')
    .bind(uuid).first<PageAccessPolicy>();
}

export function canManagePageAccess(actor: PageActor, owner: number | null): boolean {
  return splitRoles(actor.role).includes('admin') || (owner !== null && String(owner) === actor.sub);
}

export async function hasReadablePage(c: AppContext): Promise<boolean> {
  const access = await requestPageFilter(c, 'read', 'p.uuid');
  return !!await c.env.DB.prepare(`SELECT 1 FROM pages p WHERE ${access.sql} LIMIT 1`)
    .bind(...access.args).first();
}
