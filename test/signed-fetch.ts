import { signRequest } from '../src/core/security/plugin-signing';

// Fixture credentials name the key to use, never sent over the wire.
export async function signedFixture(request: Request) {
  const secret = request.headers.get('x-plugin-secret');
  return secret && new URL(request.url).pathname.startsWith('/__cms/')
    ? signRequest(request, secret, 'plugin-to-host') : request;
}

export async function signedFetch<A extends unknown[]>(worker: { fetch(request: Request, ...args: A): Promise<Response> },
  request: Request, ...args: A) {
  return worker.fetch(await signedFixture(request), ...args);
}
