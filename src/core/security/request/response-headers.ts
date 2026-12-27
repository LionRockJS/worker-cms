// Permissions-Policy is applied only when the response hasn't already set its
// own (see withSecurityHeaders) so a route can opt into a capability — e.g. the
// check-in kiosk enables the camera on its scan page. The rest are unconditional.
export const DEFAULT_PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=()';

const SECURITY_HEADERS: Record<string, string> = {
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
};

interface CspOptions { allowWasm?: boolean; adminDocument?: boolean }

export function buildContentSecurityPolicy(nonce: string, opts: CspOptions = {}): string {
  const scriptSrcParts = [
    nonce ? `'self' 'nonce-${nonce}'` : "'self'",
    // zxing's WebAssembly module needs wasm compilation, which script-src gates.
    opts.allowWasm ? "'wasm-unsafe-eval'" : '',
    'https://static.cloudflareinsights.com',
  ].filter(Boolean);
  const scriptSrc = scriptSrcParts.join(' ');
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    nonce ? `style-src 'self' 'nonce-${nonce}'` : "style-src 'self'",
    // Uploaded avatars and unsaved local files use data and blob URLs.
    opts.adminDocument ? "img-src 'self' data: blob:" : "img-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function withSecurityHeaders(response: Response, cspNonce = '', opts: CspOptions = {}): Response {
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    secured.headers.set(name, value);
  }
  // A route may set its own (stricter) CSP, e.g. the media sandbox; don't clobber it.
  if (!secured.headers.has('Content-Security-Policy')) {
    secured.headers.set('Content-Security-Policy', buildContentSecurityPolicy(cspNonce, opts));
  }
  // Likewise a route may opt into a capability (e.g. the kiosk scan page enables
  // the camera); only apply the locked-down default when none was set.
  if (!secured.headers.has('Permissions-Policy')) {
    secured.headers.set('Permissions-Policy', DEFAULT_PERMISSIONS_POLICY);
  }
  // Default to DENY, but let a route opt into same-origin framing (e.g. the plugin
  // admin proxy lets a plugin's preview be shown in a same-origin <iframe>).
  if (!secured.headers.has('X-Frame-Options')) {
    secured.headers.set('X-Frame-Options', 'DENY');
  }
  return secured;
}

export function withRouteHeaders(response: Response, request: Request): Response {
  const secured = new Response(response.body, response);
  const pathname = new URL(request.url).pathname;
  const ui = /^\/(admin|auth|login)(?:\/|$)/.test(pathname);
  const privateApi = /^\/__cms(?:\/|$)/.test(pathname);
  if (!ui && !privateApi) return secured;

  const headers = secured.headers;
  if (!headers.has('Cross-Origin-Resource-Policy')) {
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  }
  if (ui && /^text\/html(?:;|$)/i.test(headers.get('Content-Type') ?? '')) {
    // Keep OAuth popups working and observe embed violations before blocking plugin content.
    if (!headers.has('Cross-Origin-Opener-Policy')) {
      headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    }
    if (!headers.has('Cross-Origin-Embedder-Policy') && !headers.has('Cross-Origin-Embedder-Policy-Report-Only')) {
      headers.set('Cross-Origin-Embedder-Policy-Report-Only', 'require-corp');
    }
  }
  if (!headers.has('Cache-Control')) {
    secured.headers.set('Cache-Control', 'no-store');
    secured.headers.set('Pragma', 'no-cache');
  }
  return secured;
}
