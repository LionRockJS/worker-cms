import { createMiddleware } from 'hono/factory';
import { routePath } from 'hono/route';
import type { Env, Permission, Variables } from '../../../types';
import { recordAuthDenial } from '../../compliance/audit/denials';
import type { AppContext } from '../../http/context';
import { jsonError, wantsJsonResponse } from '../../http/error-response';
import { profilesAvailable } from '../accounts/login-account';
import { hasReadablePage, pageAllowed, pagePolicy } from './page-access';
import { effectivePermissions, resolveRolePermissions, splitRoles } from './roles';
import { readSyncGrant } from './sync-grant';

/** A permission-less signed-in user may reach only their landing page and
 *  self-service routes. Everything else still needs at least one granted
 *  capability, followed by the route's own least-privilege check. */
function isViewerSafeAdminRoute(path: string): boolean {
  return path === '/admin'
    || path === '/admin/'
    || path === '/admin/profile'
    || path.startsWith('/admin/profile/')
    // Sub-account management is a separate grant. The handlers verify the
    // manager and PIN. Site-wide enrolment still needs users:manage.
    || (profilesAvailable() && (
      /^\/admin\/(?:sub-accounts|family)(?:\/(?:pin|verify|individual|recovery-codes|members))?$/.test(path)
      || path.startsWith('/admin/sub-accounts/members/') || path.startsWith('/admin/family/members/')
    ))
    // Every admin page loads its UI translations before rendering, including
    // the viewer landing page and profile. This grants no locale-edit access.
    || /^\/admin\/i18n\/catalog\/[^/]+$/.test(path)
    // Client-rendered safe pages still need their authenticated view source.
    // This route only serves bundled JSON/Liquid assets; content and mutation
    // routes remain protected by the editor/permission guards.
    || path.startsWith('/admin/views/');
}

function isPageAccessRoute(path: string): boolean {
  return path === '/admin/pages/list'
    || /^\/admin\/pages\/\d+(?:\/(?:read|edit|access))?$/.test(path)
    || /^\/admin\/api\/(?:sync|presence)\/\d+$/.test(path)
    || /^\/admin\/api\/(?:parent-pages|pages\/[^/]+)$/.test(path)
    || /^\/admin\/api\/(?:page\/\d+\/tag|page\/remove\/page_tag|page_tag)\/\d+$/.test(path);
}

export const editorGuard = createMiddleware<{
  Bindings: Env;
  Variables: Variables;
}>(async (c, next) => {
  const user = c.get('user');
  const map = await resolveRolePermissions(c.env);
  if (effectivePermissions(map, user.role).size === 0) {
    const path = c.req.path;
    if (isViewerSafeAdminRoute(path) || /^\/admin\/pages\/\d+\/access$/.test(path)) return next();
    if (isPageAccessRoute(path) && await hasReadablePage(c)) return next();
    await logDenial(c, { reason: 'editor_required' });
    if (wantsJsonResponse(c.req.raw)) {
      return jsonError({ success: false, error: 'Editor role required' }, 403, 'editor-role-required');
    }
    return c.redirect('/auth/login?error=forbidden');
  }
  return next();
});

/** Keep the registered route pattern, never user-supplied path parameters,
 * query terms or private object keys. Persist before the refusal is returned. */
function logDenial(c: AppContext, detail: Record<string, string>): Promise<void> {
  return recordAuthDenial(c, 'permission.denied', { ...detail, path: routePath(c, -1) });
}

/**
 * Middleware factory that enforces a specific capability. Accepts both built-in
 * permissions and plugin-declared permission strings. The admin role always
 * passes — plugin permissions are not stored in the built-in permission set so
 * admin is special-cased here rather than re-deriving the full set on every call.
 * Apply per-route on top of editorGuard so each mutation requires the least
 * privilege it needs.
 */
export function requirePermission(permission: Permission | string) {
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    const user = c.get('user');
    if (splitRoles(user.role).includes('admin')) return next();
    const map = await resolveRolePermissions(c.env);
    if (!effectivePermissions(map, user.role).has(permission as Permission)) {
      await logDenial(c, { permission });
      const message = `Insufficient permissions. Required permission: ${permission}`;
      if (wantsJsonResponse(c.req.raw)) {
        return jsonError({ success: false, error: message }, 403, 'insufficient-permissions');
      }
      return c.text(`Forbidden: ${message}`, 403);
    }
    return next();
  });
}

/** Preserve the legacy listing gate when the caller has no page access. */
export const requirePageListing = createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
  const user = c.get('user');
  if (effectivePermissions(await resolveRolePermissions(c.env), user.role).has('content:read') ||
      await hasReadablePage(c)) return next();
  return requirePermission('content:read')(c, next);
});

/**
 * Guards the presence and live-sync routes of one page (`:pageId`). Passes with
 * the given permission, or with a sync grant the plugin proxy issued this
 * session for that page; a grant's expiry is left in `syncGrantExp` for the
 * sync socket.
 */
export function requirePageSync(permission: 'content:read' | 'content:write') {
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    const user = c.get('user');
    const pageId = Number(c.req.param('pageId'));
    const legacy = effectivePermissions(await resolveRolePermissions(c.env), user.role).has(permission);
    if (await pageAllowed(c.env, user, pageId, permission === 'content:write' ? 'write' : 'read', legacy)) return next();
    const page = Number.isSafeInteger(pageId) && pageId > 0
      ? await c.env.DB.prepare('SELECT uuid FROM pages WHERE id = ?').bind(pageId).first<{ uuid: string }>() : null;
    if (!page && legacy) return next();
    const grantExp = page && !(await pagePolicy(c.env, page.uuid))?.enabled && user.sid
      ? await readSyncGrant(c, c.env.JWT_SECRET, user.sid, pageId)
      : null;
    if (grantExp === null) {
      await logDenial(c, { permission });
      return jsonError({ success: false, error: `Insufficient permissions. Required permission: ${permission}` }, 403, 'insufficient-permissions');
    }
    c.set('syncGrantExp', grantExp);
    return next();
  });
}

/** Requires at least one of the supplied capabilities. This is used for read
 * surfaces that support several legitimate operator roles (for example, trash
 * may be viewed by a content reader, restorer, or purger). */
export function requireAnyPermission(...permissions: Array<Permission | string>) {
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    const user = c.get('user');
    if (splitRoles(user.role).includes('admin')) return next();
    const map = await resolveRolePermissions(c.env);
    const effective = effectivePermissions(map, user.role);
    if (!permissions.some((permission) => effective.has(permission as Permission))) {
      await logDenial(c, { permissions: permissions.join(',') });
      const message = `Insufficient permissions. Required permission (one of): ${permissions.join(', ')}`;
      if (wantsJsonResponse(c.req.raw)) {
        return jsonError({ success: false, error: message }, 403, 'insufficient-permissions');
      }
      return c.text(`Forbidden: ${message}`, 403);
    }
    return next();
  });
}
