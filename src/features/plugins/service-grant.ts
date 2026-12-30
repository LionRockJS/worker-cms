// Security §5. Grant policy is provisioned with the deployment, separately
// from the plugin's signing key. Only a digest of the job secret is retained.
import type { AppContext } from '../../core/http/context';
import { buildRolePermissions, effectivePermissions } from '../../core/auth/access/roles';
import { guard } from '../../core/db/bounded-mutation';
import type { Permission } from '../../types';
import { abortIf } from '../../core/db/transaction-guard';
import type { PluginAuth } from './api/types';
import { pluginTenantId } from './proxy';

type Action = 'page-create' | 'page-update' | 'file-upload' | 'file-delete';
interface Grant {
  sha256: string;
  tenant: string;
  registration: string;
  plugin: string;
  job: string;
  expires: number;
  revoked?: boolean;
  actions: Action[];
  types?: string[];
  records?: string[];
  prefixes?: string[];
}

const authorized = new WeakMap<AppContext, Grant>();
const userChecks = new WeakMap<AppContext, () => D1PreparedStatement[]>();
export const serviceGrant = (c: AppContext) => authorized.get(c);
export const serviceDenied = (c: AppContext) => c.json({ error: 'forbidden_service_action' }, 403);

function actionFor(method: string, path: string): Action | undefined {
  if (path === '/__cms/files') {
    if (method === 'PUT') return 'file-upload';
    if (method === 'DELETE') return 'file-delete';
  }
  if (method === 'POST' && /^\/__cms\/pages(?:\/batch)?$/.test(path)) return 'page-create';
  if ((method === 'PUT' || method === 'PATCH') && /^\/__cms\/pages\/[^/]+$/.test(path)) return 'page-update';
  return undefined;
}

const list = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0 && item !== '*');

export async function authorizeService(c: AppContext, plugin: PluginAuth['plugin']) {
  const token = c.req.header('x-cms-service-token');
  if (token === undefined) return null;
  if (c.req.header('x-acting-user-token') !== undefined || c.req.header('x-acting-user-id') !== undefined) {
    return c.json({ error: 'acting_context_conflict' }, 400);
  }
  const invalid = () => c.json({ error: 'invalid_service_token' }, 401);
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token) || !plugin.registration) return invalid();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  let grants: unknown;
  try { grants = JSON.parse(c.env.PLUGIN_SERVICE_GRANTS ?? '[]'); } catch { return invalid(); }
  if (!Array.isArray(grants)) return invalid();
  const matches = grants.filter(item => item?.sha256 === hash);
  const grant = matches[0] as Grant | undefined;
  if (matches.length !== 1 || !grant || (grant.revoked !== undefined && grant.revoked !== false)
    || !grant.tenant || grant.tenant !== pluginTenantId(c.env) || grant.registration !== plugin.registration.uuid
    || grant.plugin !== plugin.manifest.id || typeof grant.job !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(grant.job)
    || !Number.isSafeInteger(grant.expires) || grant.expires <= Math.floor(Date.now() / 1000)) return invalid();
  const action = actionFor(c.req.method, c.req.path);
  if (!plugin.manifest.requiresSecurity?.includes('scoped-service-identity') || !action
    || !list(grant.actions) || !grant.actions.includes(action)) return serviceDenied(c);
  if (action === 'file-upload' || action === 'file-delete') {
    const key = c.req.query('key') ?? '';
    if (!list(grant.prefixes) || !grant.prefixes.some(prefix => prefix.endsWith('/') && key.startsWith(prefix))) {
      return serviceDenied(c);
    }
  } else if (!list(grant.types) || (action === 'page-update' && !list(grant.records))) {
    return serviceDenied(c);
  }
  authorized.set(c, grant);
  return null;
}

export function serviceGuards(c: AppContext) {
  const grant = serviceGrant(c);
  return grant ? [abortIf(c.env, 'unixepoch()>=?', [grant.expires])] : userChecks.get(c)?.() ?? [];
}

// During cutover, a service-enabled plugin can never fall back to pairwise
// credentials for mutations. The operator can also enforce this across tenants.
function provisioned(c: AppContext, plugin: PluginAuth['plugin']) {
  if (!c.env.PLUGIN_SERVICE_GRANTS) return false;
  try {
    const grants: unknown = JSON.parse(c.env.PLUGIN_SERVICE_GRANTS);
    return !Array.isArray(grants) || grants.some(entry => entry?.registration === plugin.registration?.uuid);
  } catch { return true; }
}

export function enforcesActorProof(c: AppContext, plugin: PluginAuth['plugin']): boolean {
  return c.env.PLUGIN_ACTING_USER_STRICT?.trim().toLowerCase() === 'true'
    || !!plugin.manifest.requiresSecurity?.includes('scoped-service-identity') || provisioned(c, plugin);
}

function requiresActor(c: AppContext, plugin: PluginAuth['plugin']) {
  if (!enforcesActorProof(c, plugin)) return false;
  const method = c.req.method;
  const path = c.req.path;
  return !!actionFor(method, path)
    || (method === 'POST' && /^\/__cms\/(pages\/(duplicate|publish|unpublish|delete-batch|delete-children)|holds|credits\/usage)$/.test(path))
    || (method === 'DELETE' && path.startsWith('/__cms/pages/'));
}

export function serviceAllowsPage(c: AppContext, page: { page_type: string | null; uuid: string }) {
  const grant = serviceGrant(c);
  return !grant || (grant.types!.includes(page.page_type ?? 'default') && grant.records!.includes(page.uuid));
}

export function serviceAllowsCreate(c: AppContext, input: unknown): boolean {
  const grant = serviceGrant(c);
  if (!grant) return true;
  if (!input || typeof input !== 'object' || !('page_type' in input) || typeof input.page_type !== 'string') return false;
  return grant.types!.includes(input.page_type) && !['start', 'end', 'timezone'].some(key => Object.hasOwn(input, key));
}

/** Resolve the live role set for a protected user mutation. Its snapshot
 * guards are included in the same D1 batch as the page mutation. */
export async function authorizeActor(c: AppContext, plugin: PluginAuth['plugin']) {
  if (!requiresActor(c, plugin)) return null;
  const actor = c.get('actingUser');
  if (!actor?.verified) return c.json({ error: 'acting_token_required' }, 401);
  const needed = new Set<Permission>();
  const path = c.req.path;
  if (path === '/__cms/files') needed.add('media:upload');
  if (path === '/__cms/holds') needed.add('records:hold');
  if (path.startsWith('/__cms/pages')) {
    if (path.endsWith('/publish') || path.endsWith('/unpublish')) needed.add('content:publish');
    else if (c.req.method === 'DELETE' || path.includes('/delete-')) needed.add('content:delete');
    else {
      needed.add('content:write');
      if (path.endsWith('/duplicate')) needed.add('content:read');
      const body = await c.req.raw.clone().json<Record<string, unknown>>().catch(() => null);
      const items = path === '/__cms/pages/batch' && Array.isArray(body?.pages) ? body.pages : [body];
      if (items.some(item => item && ['start', 'end', 'timezone'].some(key => Object.hasOwn(item, key)))) {
        needed.add('content:publish');
      }
    }
  }
  const [users, roles, grants] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT role FROM users WHERE id=? AND disabled_at IS NULL').bind(actor.id),
    c.env.DB.prepare('SELECT name FROM roles'),
    c.env.DB.prepare('SELECT role,permission FROM role_permissions'),
  ]);
  const user = users.results[0] as { role: string } | undefined;
  if (!user) return c.json({ error: 'invalid_acting_token' }, 401);
  const map = buildRolePermissions(roles.results as { name: string }[], grants.results as { role: string; permission: string }[]);
  const permissions = effectivePermissions(map, user.role);
  if ([...needed].some(permission => !permissions.has(permission))) return c.json({ error: 'forbidden_user_action' }, 403);
  userChecks.set(c, () => [
    abortIf(c.env, 'NOT EXISTS(SELECT 1 FROM users WHERE id=? AND role=? AND disabled_at IS NULL)', [actor.id, user.role]),
    guard(c, 'roles', ['name'], roles.results),
    guard(c, 'role_permissions', ['role','permission'], grants.results),
  ]);
  return null;
}
