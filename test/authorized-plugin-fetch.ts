import { env } from 'cloudflare:workers';
import { signActingToken } from '../src/features/plugins/acting-user';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { signedFetch } from './signed-fetch';

// For suites testing the operation after authorization. Negative proof tests
// use signedFetch directly, which never adds an actor.
export async function authorizedPluginFetch<A extends unknown[]>(
  worker: { fetch(request: Request, ...args: A): Promise<Response> }, request: Request, ...args: A
) {
  const path = new URL(request.url).pathname;
  const pluginId = request.headers.get('x-plugin-id');
  if (pluginId && !['GET','HEAD'].includes(request.method)
    && /^\/__cms\/(pages(?:\/|$)|files$|holds$)/.test(path)
    && !/^\/__cms\/pages\/(search|lookup|list-batch)$/.test(path)
    && !request.headers.has('x-acting-user-token') && !request.headers.has('x-cms-service-token')) {
    const userId = Number(request.headers.get('x-acting-user-id') ?? 908877);
    request.headers.set('x-acting-user-token', await operatorProof(pluginId, userId));
  }
  return signedFetch(worker, request, ...args);
}

export async function operatorProof(pluginId: string, userId = 908877) {
  await env.DB.prepare("INSERT OR IGNORE INTO users(id,oauth_id,name,email,role) VALUES (?,?,'Test operator',?,'admin')")
    .bind(userId, 'fixture:'+userId, 'fixture'+userId+'@example.invalid').run();
  const token = await signActingToken(env, { userId, pluginId, tenantId: pluginTenantId(env) });
  if (!token) throw new Error('Missing test acting proof');
  return token;
}
