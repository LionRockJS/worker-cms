import { signRequest } from '../../core/security/plugin-signing';

// Attach signing material to the local header object only. It is never
// a header value, even when a fetcher is replaced or a request is logged.
const keys = new WeakMap<Headers, string>();

export function pluginHeaders(secret: string, tenant: string, headers = new Headers()) {
  if (!secret) throw new Error('Missing plugin signing secret');
  keys.set(headers, secret);
  if (tenant) headers.set('x-cms-tenant', tenant);
  return headers;
}

// Sign only after the transport has resolved the registered base path.
export async function signedInit(url: string, init?: RequestInit) {
  const secret = init?.headers instanceof Headers && keys.get(init.headers);
  if (!secret) {
    const headers = new Headers(init?.headers);
    if (headers.has('x-plugin-secret') || headers.has('x-cms-tenant') || headers.has('x-cms-user')) {
      throw new Error('Unsigned plugin credentials');
    }
    return init;
  }
  const request = await signRequest(new Request(url, init), secret, 'host-to-plugin');
  return { ...init, headers: request.headers, body: typeof init?.body === 'string' ? init.body : request.body };
}
