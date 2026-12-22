import { MASK } from '../../core/render/privacy';
import { timingSafeEqualStr } from '../../core/http/crypto';
export { timingSafeEqualStr };
import type { Env, JWTPayload, Permission } from '../../types';
import { effectivePermissions, resolveRolePermissions, splitRoles } from '../../core/auth/access/roles';
import { sanitizePluginHtmlResponse } from './sanitize';
import { pluginPermissions, type PluginManifest, type ResolvedPlugin } from './types';
import { approvedCapabilities, capabilityRequested, IDENTITY_EMAIL } from './capabilities';
import { isFamilyMember } from '../../core/auth/accounts/login-account';

const FORWARD_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'content-length',
  'user-agent',
  'x-requested-with',
];

/**
 * This CMS's tenant id toward multi-tenant plugin Workers: the canonical
 * origin, normalized. Sent as `x-cms-tenant` with every secret-authenticated
 * plugin call so one plugin deployment can serve several CMS hosts and pick
 * the right pairwise secret. Empty (header omitted) when CANONICAL_ORIGIN is
 * unset — single-tenant plugins accept that while exactly one tenant exists.
 */
export function pluginTenantId(env: { CANONICAL_ORIGIN?: string }): string {
  const configured = (env.CANONICAL_ORIGIN ?? '').trim();
  if (!configured) return '';
  try {
    return new URL(configured).origin;
  } catch {
    return configured.replace(/\/+$/, '');
  }
}

/** Sets the plugin auth pair (secret + tenant id) on an outbound header set. */
export function setPluginAuthHeaders(headers: Headers, pluginSecret: string, tenantId: string): void {
  headers.set('x-plugin-secret', pluginSecret);
  if (tenantId) headers.set('x-cms-tenant', tenantId);
}

/**
 * The signed-in user's permissions among those this plugin declares — what
 * `x-cms-user.permissions` carries, so the plugin can enforce its own duties
 * for roles granted them in the Roles admin. Admin holds every declared one;
 * host permissions (plugin:access, content:*, …) are never forwarded.
 */
export async function pluginUserPermissions(env: Env, manifest: PluginManifest, role: string): Promise<string[]> {
  const declared = pluginPermissions(manifest).map(({ value }) => value);
  if (splitRoles(role).includes('admin')) return declared;
  const granted = effectivePermissions(await resolveRolePermissions(env), role);
  return declared.filter((value) => granted.has(value as Permission));
}

/**
 * The signed-in user's own address, when an administrator approved
 * `identity:email` for the plugin; null keeps it masked. Sub-accounts share
 * one address, so theirs would not say which person this is and is never sent.
 */
export async function approvedUserEmail(env: Env, plugin: ResolvedPlugin, user: { sub: string | number; email: string }): Promise<string | null> {
  if (!capabilityRequested(plugin.requestedManifest ?? plugin.manifest, IDENTITY_EMAIL)) return null;
  if (!(await approvedCapabilities(env, plugin.manifest.id)).has(IDENTITY_EMAIL)) return null;
  return await isFamilyMember(env, Number(user.sub)) ? null : user.email;
}

/**
 * The `x-cms-user` header value for a plugin request on behalf of `user`.
 * `email` is the result of approvedUserEmail; the name is always masked.
 * `pii_reveal` describes the user. It grants the plugin no cleartext access.
 * `acting_token` is the
 * host-signed proof of this user that the plugin returns to /__cms as
 * x-acting-user-token (see acting-user.ts).
 */
export function pluginUserHeader(user: { sub: string | number; role: string }, permissions: string[], piiReveal: boolean, actingToken: string | null = null, email: string | null = null): string {
  return JSON.stringify({ id: user.sub, email: email || MASK, name: MASK, role: user.role, permissions, pii_reveal: piiReveal, ...(actingToken ? { acting_token: actingToken } : {}) })
    // A header carries single-byte characters only, and an address may hold others.
    .replace(/[^\x20-\x7e]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function buildPluginProxyHeaders(source: Headers, user: JWTPayload, pluginSecret: string, tenantId = '', permissions: string[] = [], piiReveal = false, actingToken: string | null = null, email: string | null = null): Headers {
  const headers = new Headers();
  for (const name of FORWARD_HEADERS) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('x-cms-user', pluginUserHeader(user, permissions, piiReveal, actingToken, email));
  setPluginAuthHeaders(headers, pluginSecret, tenantId);
  return headers;
}

export function wantsCmsChrome(response: Response): boolean {
  if (response.headers.get('x-cms-chrome') !== '1') return false;
  const contentType = response.headers.get('content-type') ?? '';
  return contentType.includes('text/html') || isPluginClientViewResponse(response);
}

export function isPluginClientViewResponse(response: Response): boolean {
  const contentType = response.headers.get('content-type') ?? '';
  return response.headers.get('x-cms-client-view') === '1'
    && contentType.includes('application/json')
    && isSafePluginViewPath(response.headers.get('x-cms-view-path') ?? '');
}

export async function readPluginClientViewData(response: Response): Promise<{
  viewPath: string;
  data: Record<string, unknown>;
} | null> {
  if (!isPluginClientViewResponse(response)) return null;
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return {
    viewPath: response.headers.get('x-cms-view-path') ?? '',
    data: data as Record<string, unknown>,
  };
}

/** Decodes the percent-encoded x-cms-title header (plugins encode it for header safety). */
export function decodePluginTitle(raw: string | null): string {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Types a browser shows or saves without running anything in them. */
const INERT_TYPE = /^(?:application\/(?:json|pdf|zip|gzip|octet-stream|msword|rtf|vnd\.[\w.+-]+)|text\/(?:plain|csv|calendar|vcard|markdown)|image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|(?:audio|video|font)\/[\w.+-]+)$/;
const SCRIPT_TYPE = /(?:java|ecma|live|j)script/;

/**
 * Serves whatever a plugin's admin route returned, on the CMS origin.
 *
 * HTML is sanitized. Inert types pass. Everything else a browser might open as
 * a document (SVG, XHTML, XML, an unknown or missing type) gets a sandbox CSP:
 * it still works as an image or a download, and nothing in it can run. A script
 * is only served from the approved-asset route, so here it is plain text.
 *
 * The header is rebuilt from the type that was checked, so a browser cannot
 * read a second type, or a charset the sanitizer did not, out of the original.
 */
export function pluginDocumentResponse(upstreamResponse: Response, documentUrl = ''): Response {
  const declared = upstreamResponse.headers.get('content-type') ?? '';
  const type = declared.split(/[;,]/)[0].trim().toLowerCase();
  const isHtml = type === 'text/html';
  const isInert = isHtml || (INERT_TYPE.test(type) && !type.endsWith('+xml'));
  const typed = new Response(upstreamResponse.body, upstreamResponse);
  if (isHtml) typed.headers.set('Content-Type', 'text/html; charset=utf-8');
  else if (SCRIPT_TYPE.test(type)) typed.headers.set('Content-Type', 'text/plain; charset=utf-8');
  else if (/^[\w.+-]+\/[\w.+-]+$/.test(type)) {
    const charset = /;\s*charset="?([\w-]+)"?\s*$/i.exec(declared)?.[1];
    typed.headers.set('Content-Type', charset ? `${type}; charset=${charset}` : type);
  } else typed.headers.set('Content-Type', 'application/octet-stream');

  const response = isHtml ? sanitizePluginHtmlResponse(typed) : typed;
  const allowFraming = upstreamResponse.headers.get('x-cms-frame') === '1';

  response.headers.delete('x-cms-frame');
  if (allowFraming) response.headers.set('X-Frame-Options', 'SAMEORIGIN');
  response.headers.delete('Set-Cookie');
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Content-Security-Policy', isInert
    ? buildPluginDocumentCsp(allowFraming, documentUrl)
    : `default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors ${allowFraming ? "'self'" : "'none'"}; sandbox`);
  return response;
}

function buildPluginDocumentCsp(allowFraming: boolean, documentUrl: string): string {
  const imageSources = ["'self'", 'data:', 'https:'];
  try {
    const hostname = new URL(documentUrl).hostname;
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      imageSources.push('http://localhost:*', 'http://127.0.0.1:*');
    }
  } catch {
    // Callers without a document URL keep the production-safe default.
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imageSources.join(' ')}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    allowFraming ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
  ].join('; ');
}

function isSafePluginViewPath(path: string): boolean {
  return path.startsWith('/')
    && !path.includes('..')
    && (path.startsWith('/templates/') || path.startsWith('/sections/'))
    && (path.endsWith('.json') || path.endsWith('.liquid'));
}

let sharedOriginWarned = false;
export function warnSharedPluginOrigin(): void {
  if (sharedOriginWarned) return;
  sharedOriginWarned = true;
  console.warn(
    'Plugin admin pages are served on the CMS origin; a compromised plugin would '
    + 'gain same-origin authority. Serve plugins from a dedicated origin to isolate them.',
  );
}
