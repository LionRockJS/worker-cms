import { wantsJsonResponse } from '../../http/error-response';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function canonicalHostResponse(request: Request, canonicalOrigin: string): Response | null {
  const url = new URL(request.url);
  if (isLocalHost(url.hostname)) return null;

  const canonical = new URL(canonicalOrigin);
  if (url.origin === canonical.origin) return null;

  if (request.method === 'GET' || request.method === 'HEAD') {
    const redirectUrl = new URL(url.pathname + url.search, canonical.origin);
    return Response.redirect(redirectUrl.toString(), 308);
  }

  return new Response('Not Found', { status: 404 });
}

export function rejectCrossOriginMutation(request: Request, allowedOrigins: string[] = []): Response | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;
  return checkCrossSite(request, allowedOrigins);
}

export function rejectCrossSiteRequest(request: Request, allowedOrigins: string[] = []): Response | null {
  return checkCrossSite(request, allowedOrigins);
}

/**
 * Fail-closed cross-site check: a request is allowed only when at least one
 * browser signal (Origin, Referer, Sec-Fetch-Site) positively identifies it
 * as same-origin. Headerless clients (curl scripts) must send an Origin
 * header matching the canonical origin.
 */
function checkCrossSite(request: Request, allowedOrigins: string[]): Response | null {
  const url = new URL(request.url);
  const validOrigins = new Set([url.origin, ...allowedOrigins]);

  const origin = request.headers.get('Origin');
  if (origin) {
    if (!validOrigins.has(origin)) {
      return forbiddenResponse(request, 'Origin is not allowed');
    }
    return null;
  }

  if (isAllowedReferer(request.headers.get('Referer'), validOrigins)) {
    return null;
  }

  // Only a browser-asserted same-origin fetch passes on Sec-Fetch-Site alone.
  // 'same-site' (a sibling subdomain that could be attacker-controlled) and
  // 'none' (a top-level navigation, which should never be a state-changing
  // request) are not trusted here.
  const secFetchSite = request.headers.get('Sec-Fetch-Site');
  if (secFetchSite === 'same-origin') {
    return null;
  }

  return forbiddenResponse(request, 'Cross-site request rejected');
}

function forbiddenResponse(request: Request, error: string): Response {
  const headers = { 'X-CMS-Error': error.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') };
  if (wantsJsonResponse(request)) {
    return Response.json({ success: false, error }, { status: 403, headers });
  }
  return new Response('Forbidden', { status: 403, headers });
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function isAllowedReferer(referer: string | null, validOrigins: Set<string>): boolean {
  if (!referer) return false;
  try {
    return validOrigins.has(new URL(referer).origin);
  } catch {
    return false;
  }
}
