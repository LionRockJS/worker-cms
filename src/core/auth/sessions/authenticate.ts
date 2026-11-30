import { createMiddleware } from 'hono/factory';
import type { Env, JWTPayload, Variables } from '../../../types';
import { recordAuthDenial, recordPolicyDenial } from '../../compliance/audit/denials';
import type { AppContext } from '../../http/context';
import { jsonError, wantsJsonResponse } from '../../http/error-response';
import { accountIpAllowed } from '../access/ip-policy';
import { connectingIp } from '../../http/client-ip';
import {
  accessCookieName,
  clearAuthCookie,
  readAuthCookie,
  refreshCookieName,
  setAuthCookie,
} from './cookies';
import { verifyJWT } from './jwt';
import { adminReturnTo } from './return-to';
import {
  ACCESS_TOKEN_TTL,
  REFRESH_TOKEN_TTL,
  maintainSessionHygiene,
  rotateAuthSession,
  sessionIdleTtl,
  validateAccessSession,
} from './sessions';

/** Validate the access session or rotate the refresh session before entering admin routes. */
export const authMiddleware = createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
  const user = await readAccessSession(c) ?? await refreshAccessSession(c);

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
    await recordPolicyDenial(c, 'ip_not_allowed');
    return c.json({ success: false, error: 'Access from this IP address is not allowed' }, 403, { 'Cache-Control': 'no-store' });
  }
  return next();
});

async function readAccessSession(c: AppContext): Promise<JWTPayload | null> {
  const token = readAuthCookie(c, accessCookieName);
  if (!token) return null;
  const payload = await verifyJWT(token, c.env.JWT_SECRET);
  if (!payload || payload.type !== 'access') return null;
  return validateAccessSession(c.env.DB, payload, sessionIdleTtl(c.env));
}

async function refreshAccessSession(c: AppContext): Promise<JWTPayload | null> {
  const token = readAuthCookie(c, refreshCookieName);
  if (!token) return null;

  const rotated = await rotateAuthSession(c.env, token, sessionIdleTtl(c.env), c);
  if (!rotated.ok) return null;

  c.executionCtx.waitUntil(maintainSessionHygiene(c.env, Number(rotated.accessPayload.sub)));
  setAuthCookie(c, accessCookieName, rotated.accessToken, ACCESS_TOKEN_TTL);
  if (rotated.refreshToken) {
    setAuthCookie(c, refreshCookieName, rotated.refreshToken, REFRESH_TOKEN_TTL);
  }
  return rotated.accessPayload;
}
