import { hasReadablePage, pageAllowed, pagePolicy } from './access/page-access';
import { adminReturnTo } from './sessions/return-to';
import { accountIpAllowed, connectingIp } from '../security/ip-access';
// ============================================================
// Auth middleware – validates dual JWT on every protected route.
//
// Strategy:
//  1. Read `access_token` httpOnly cookie → verify HS256 JWT
//  2. If expired, attempt silent refresh via `refresh_token` cookie:
//     a. Verify refresh JWT signature & expiry
//     b. Look up the hashed jti in the sessions table (revocation check)
//     c. Issue new access + refresh tokens, rotate the session row
//  3. Store the decoded access-token payload in c.var.user
//  4. If no valid token can be obtained → redirect to /auth/login
// ============================================================

import { createMiddleware } from 'hono/factory';
import { recordAuthDenial } from '../compliance/audit/denials';
import { routePath } from 'hono/route';
import type { AppContext } from '../http/context';
import { verifyJWT } from './sessions/jwt';
import { effectivePermissions, resolveRolePermissions, splitRoles } from './access/roles';
import { readSyncGrant } from './access/sync-grant';
import type { Permission } from '../../types';
import {
  accessCookieName,
  clearAuthCookie,
  readAuthCookie,
  refreshCookieName,
  setAuthCookie,
} from './sessions/cookies';
import type { Env, Variables, JWTPayload } from '../../types';
import {
  ACCESS_TOKEN_TTL,
  REFRESH_TOKEN_TTL,
  maintainSessionHygiene,
  rotateAuthSession,
  sessionIdleTtl,
  validateAccessSession,
} from './sessions/sessions';

export function wantsJsonResponse(request: Request): boolean {
  const url = new URL(request.url);
  return url.pathname === '/admin/upload'
    || url.pathname.startsWith('/admin/api/')
    || !!request.headers.get('Accept')?.includes('application/json');
}

export function jsonError(body: { success: false; error: string }, status: number, cmsError: string): Response {
  return Response.json(body, {
    status,
    headers: { 'X-CMS-Error': cmsError },
  });
}

export const authMiddleware = createMiddleware<{
  Bindings: Env;
  Variables: Variables;
}>(async (c, next) => {
  const secret = c.env.JWT_SECRET;

  // Helper: read access token and verify
  const readAccess = async (): Promise<JWTPayload | null> => {
    const token = readAuthCookie(c, accessCookieName);
    if (!token) return null;
    const payload = await verifyJWT(token, secret);
    if (!payload || payload.type !== 'access') return null;
    return validateAccessSession(c.env.DB, payload, sessionIdleTtl(c.env));
  };

  // Helper: perform refresh flow
  const tryRefresh = async (): Promise<JWTPayload | null> => {
    const refreshToken = readAuthCookie(c, refreshCookieName);
    if (!refreshToken) return null;

    const rotated = await rotateAuthSession(c.env, refreshToken, sessionIdleTtl(c.env), c);
    if (!rotated.ok) return null;

    // Opportunistic hygiene: purge expired sessions without blocking the response.
    c.executionCtx.waitUntil(maintainSessionHygiene(c.env, Number(rotated.accessPayload.sub)));

    // Set cookies
    setAuthCookie(c, accessCookieName, rotated.accessToken, ACCESS_TOKEN_TTL);
    if (rotated.refreshToken) {
      setAuthCookie(c, refreshCookieName, rotated.refreshToken, REFRESH_TOKEN_TTL);
    }

    return rotated.accessPayload;
  };

  let user = await readAccess();
  if (!user) {
    user = await tryRefresh();
  }

  if (!user) {
    clearAuthCookie(c, accessCookieName);
    clearAuthCookie(c, refreshCookieName);
    const supplied = readAuthCookie(c, accessCookieName) || readAuthCookie(c, refreshCookieName);
    await recordAuthDenial(c, 'auth.access', { reason: supplied ? 'invalid_credentials' : 'missing_credentials' });
    if (wantsJsonResponse(c.req.raw)) {
      return jsonError({ success: false, error: 'Authentication required' }, 401, 'authentication-required');
    }
    const url = new URL(c.req.url);
    return c.redirect(c.req.method === 'GET'
      ? '/auth/login?returnTo=' + encodeURIComponent(adminReturnTo(url.pathname + url.search))
      : '/auth/login');
  }

  c.set('user', user);
  if (!await accountIpAllowed(c.env, user.sub, connectingIp(c.req.raw.headers))) {
    await logDenial(c, { reason: 'ip_not_allowed' });
    return c.json({ success: false, error: 'Access from this IP address is not allowed' }, 403, { 'Cache-Control': 'no-store' });
  }
  return next();
});

/** A permission-less signed-in user may reach only their landing page and
 *  self-service profile. Everything else still needs at least one granted
 *  capability, followed by the route's own least-privilege check. */
function isViewerSafeAdminRoute(path: string): boolean {
  return path === '/admin'
    || path === '/admin/'
    || path === '/admin/profile'
    || path.startsWith('/admin/profile/')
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
