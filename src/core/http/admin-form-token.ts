// ============================================================
// Proof that an admin change was made from one of the CMS's own pages.
//
// Plugin pages are served inside the admin site. A form in their HTML is
// same-origin, so the origin check passes it and the browser adds the admin's
// session: one click on a disguised button could approve the plugin itself, or
// give its author the admin role.
//
// Changes to plugins, users, roles, settings and data classes, and erasure,
// therefore need this token. It is an HMAC bound to the user and session, and
// only pages at those routes receive it (adminFormTokenFor). No plugin HTML is shown there. The layout
// adds it to their forms on submit. API clients read it from the response
// header of the matching GET and send it back in the same header.
//
// Neither a JSON body nor a query string is proof. The layout's drag-and-drop
// helper posts JSON to an address it finds in the page, which may be plugin HTML.
// ============================================================

import { createMiddleware } from 'hono/factory';
import type { Env, JWTPayload, Variables } from '../../types';
import type { AppContext } from './context';
import { timingSafeEqualStr } from './crypto';
import { jsonError, wantsJsonResponse } from './error-response';
import { base64urlEncode } from './form-once/token';

export const ADMIN_FORM_FIELD = '_cms_form';
export const ADMIN_FORM_HEADER = 'X-CMS-Form-Token';

/** Exported for tests; requests get theirs from adminFormTokenFor or the GET header. */
export async function formToken(env: Pick<Env, 'JWT_SECRET'>, user: Pick<JWTPayload, 'sub' | 'sid'>): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(`admin-form:${env.JWT_SECRET}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64urlEncode(await crypto.subtle.sign('HMAC', key, encoder.encode(`${user.sub}|${user.sid ?? '-'}`)));
}

/** The token for the page being rendered, or undefined where none is needed. */
export async function adminFormTokenFor(c: AppContext): Promise<string | undefined> {
  return /^\/admin\/(?:plugins-manage|users|roles|settings|erasure|audit\/classes)(?:\/|$)/.test(c.req.path) ? formToken(c.env, c.get('user')) : undefined;
}

export const requireAdminFormToken = createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
  const expected = await formToken(c.env, c.get('user'));
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    await next();
    if (c.res.headers.get('content-type')?.includes('application/json')) c.header(ADMIN_FORM_HEADER, expected);
    return undefined;
  }
  // Hono keeps the parsed form, so the handler can read it again.
  const sent = c.req.header(ADMIN_FORM_HEADER) ?? (await c.req.formData().catch(() => null))?.get(ADMIN_FORM_FIELD);
  if (typeof sent === 'string' && timingSafeEqualStr(sent, expected)) return next();
  const message = 'This change must be made from its own CMS page. Go back, reload the page and try again.';
  return wantsJsonResponse(c.req.raw)
    ? jsonError({ success: false, error: message }, 403, 'form-token-required')
    : c.text(message, 403, { 'X-CMS-Error': 'form-token-required', 'Cache-Control': 'no-store' });
});
