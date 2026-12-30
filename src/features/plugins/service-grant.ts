// Security §5. Grant policy is provisioned with the deployment, separately
// from the plugin's signing key. Only a digest of the job secret is retained.
import type { AppContext } from '../../core/http/context';
import { buildRolePermissions, effectivePermissions } from '../../core/auth/access/roles';
import { guard } from '../../core/db/bounded-mutation';
import type { Permission } from '../../types';
import { abortIf } from '../../core/db/transaction-guard';
import type { PluginAuth } from './api/types';
import { pluginTenantId } from './proxy';
import { recordMetadataReads } from '../../core/compliance/audit/access-log';
import { storedServiceGrant } from './service-jobs';
import { approvedCapabilities, capabilityRequested, PERMIT_APPROVED_READS, PERMIT_OWN_PAGES } from './capabilities';
import { pluginPermissions } from './types';

type Action = 'page-read' | 'page-create' | 'page-update' | 'page-delete' | 'page-publish'
  | 'place-hold' | 'file-upload' | 'file-delete' | 'usage-report';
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
  /** Types whose every record the job may touch, in place of listing `records`. */
  wholeTypes?: string[];
  prefixes?: string[];
  /** Recurring credit keys the job may report. */
  credits?: string[];
  /** Types whose ordinary personal data a `page-read` may return, and to whom it goes. */
  reveal?: string[];
  destination?: string;
  /** Row id of a grant allowed on the Edit Plugin screen. */
  stored?: number;
}

const authorized = new WeakMap<AppContext, { grant: Grant; action: Action }>();
const userChecks = new WeakMap<AppContext, () => D1PreparedStatement[]>();
// What `permit:own-pages` may stand in for. Publication, tags and holds never.
const PERMITTED = new Set<Permission>(['content:read', 'content:write', 'content:delete', 'media:upload']);
const permits = new WeakMap<AppContext, { own: Set<string>; approvedReads: boolean }>();
/** Grants in the deployment secret, for display. Authorization reads the secret itself. */
export function configuredGrants(env: AppContext['env']): Grant[] {
  try {
    const grants: unknown = JSON.parse(env.PLUGIN_SERVICE_GRANTS ?? '[]');
    return Array.isArray(grants) ? grants.filter(item => item && typeof item === 'object') : [];
  } catch { return []; }
}
export const serviceGrant = (c: AppContext) => authorized.get(c)?.grant;
export const serviceDenied = (c: AppContext) => c.json({ error: 'forbidden_service_action' }, 403);

/** The action of Security §5 a route performs, for the routes that need proof. */
function actionFor(method: string, path: string): Action | undefined {
  const route = path.replace(/^\/__cms/, '');
  if (route === '/files') return method === 'PUT' ? 'file-upload' : method === 'DELETE' ? 'file-delete' : undefined;
  if (method === 'POST') {
    if (/^\/pages(?:\/(?:batch|duplicate))?$/.test(route)) return 'page-create';
    if (/^\/pages\/delete-(?:batch|children)$/.test(route)) return 'page-delete';
    if (/^\/pages\/(?:publish|unpublish)$/.test(route)) return 'page-publish';
    if (route === '/holds') return 'place-hold';
    if (route === '/credits/usage') return 'usage-report';
  }
  if ((method === 'PUT' || method === 'PATCH') && /^\/pages\/[^/]+$/.test(route)) return 'page-update';
  if (method === 'DELETE' && /^\/pages\/[^/]+$/.test(route)) return 'page-delete';
  return undefined;
}

/** Page reads need no proof. With it, the caller's own authority applies too. */
function readsPages(method: string, path: string): boolean {
  return (method === 'GET' && /^\/__cms\/pages(?:\/[^/]+)?$/.test(path))
    || (method === 'POST' && /^\/__cms\/pages\/(?:list-batch|search)$/.test(path));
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
  if (!matches.length) {
    const saved = await storedServiceGrant(c.env, plugin.registration.id, hash);
    if (saved && saved.url === plugin.binding) {
      recordMetadataReads('plugin.service-grant-read', 'plugin_service_grants', [saved.id]);
      matches.push({ ...JSON.parse(saved.policy), sha256: hash, tenant: saved.tenant, registration: plugin.registration.uuid,
        plugin: saved.plugin_id, job: saved.job, expires: saved.expires, stored: saved.id });
    }
  }
  const grant = matches[0] as Grant | undefined;
  if (matches.length !== 1 || !grant || (grant.revoked !== undefined && grant.revoked !== false)
    || !grant.tenant || grant.tenant !== pluginTenantId(c.env) || grant.registration !== plugin.registration.uuid
    || grant.plugin !== plugin.manifest.id || typeof grant.job !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(grant.job)
    || !Number.isSafeInteger(grant.expires) || grant.expires <= Math.floor(Date.now() / 1000)) return invalid();
  const action = readsPages(c.req.method, c.req.path) ? 'page-read' : actionFor(c.req.method, c.req.path);
  if (!plugin.manifest.requiresSecurity?.includes('scoped-service-identity') || !action
    || !list(grant.actions) || !grant.actions.includes(action)) return serviceDenied(c);
  if (action === 'file-upload' || action === 'file-delete') {
    const key = c.req.query('key') ?? '';
    if (!list(grant.prefixes) || !grant.prefixes.some(prefix => prefix.endsWith('/') && key.startsWith(prefix))) {
      return serviceDenied(c);
    }
  } else if (action === 'usage-report') {
    const body = await c.req.raw.clone().json<{ key?: unknown }>().catch(() => null);
    if (!list(grant.credits) || typeof body?.key !== 'string' || !grant.credits.includes(body.key.trim())) return serviceDenied(c);
  } else if (!list(grant.types) || (action !== 'page-create' && !list(grant.records) && !list(grant.wholeTypes))) {
    return serviceDenied(c);
  }
  authorized.set(c, { grant, action });
  return null;
}

export function serviceGuards(c: AppContext) {
  const grant = serviceGrant(c);
  if (grant?.stored) return [abortIf(c.env, 'NOT EXISTS(SELECT 1 FROM plugin_service_grants WHERE id=? AND expires>unixepoch())', [grant.stored])];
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

/** Declaring either control turns enforcement on for that registration, even
 * while the deployment still accepts unproven calls from the others. */
export function enforcesActorProof(c: AppContext, plugin: PluginAuth['plugin']): boolean {
  return c.env.PLUGIN_ACTING_USER_STRICT?.trim().toLowerCase() !== 'false'
    || ['acting-user-required', 'scoped-service-identity'].some(name => plugin.manifest.requiresSecurity?.includes(name))
    || provisioned(c, plugin);
}

// One line per plugin and action in each isolate: enough to find what strict
// enforcement would refuse, without logging a user, record or request.
const reported = new Set<string>();
function reportUnproven(plugin: string, action: Action) {
  const key = `${plugin}:${action}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.warn(`Plugin ${plugin} did ${action} without user or service proof. Strict enforcement would refuse it.`);
}

export function serviceAllowsPage(c: AppContext, page: { page_type?: unknown; uuid?: unknown }) {
  const grant = serviceGrant(c);
  if (!grant) return true;
  const type = String(page.page_type ?? 'default');
  return grant.types!.includes(type)
    && ((list(grant.wholeTypes) && grant.wholeTypes.includes(type)) || (list(grant.records) && grant.records.includes(String(page.uuid))));
}

/** Security §5: a job changes a publication window only with `page-publish`. */
export function serviceAllowsWindow(c: AppContext, input: object): boolean {
  const grant = serviceGrant(c);
  return !grant || grant.actions.includes('page-publish') || !['start', 'end', 'timezone'].some(key => Object.hasOwn(input, key));
}

export function serviceAllowsCreate(c: AppContext, input: unknown): boolean {
  const grant = serviceGrant(c);
  if (!grant) return true;
  if (!input || typeof input !== 'object') return false;
  const type = 'page_type' in input ? input.page_type : 'source_page_type' in input ? input.source_page_type : undefined;
  return typeof type === 'string' && grant.types!.includes(type.trim()) && serviceAllowsWindow(c, input);
}

/** Plugin §8.8: a job sees ordinary personal data only on a read, for the types
 * its grant discloses to a named destination, and only on its own records.
 * `asRead` asks what a read by this job would show, whatever it is doing now. */
export function serviceReveals(c: AppContext, pageType: string, asRead = false): boolean {
  const { grant, action } = authorized.get(c) ?? {};
  return (asRead ? !!grant?.actions.includes('page-read') : action === 'page-read') && !!grant?.destination?.trim() && list(grant.reveal) && grant.reveal.includes(pageType);
}

/** The plugin's types this request may touch. A user let in by the plugin's own
 * permission reaches only the types the plugin owns, and with
 * `permit:approved-reads` reads those approved for it by name. */
export function userTypes(c: AppContext, access: 'read' | 'write', types: Set<string>): Set<string> {
  const permit = permits.get(c);
  if (!permit) return types;
  return new Set([...types].filter(type => permit.own.has(type) || (access === 'read' && permit.approvedReads && type !== '*')));
}

/** Resolve the live role set for a protected user mutation. Its snapshot
 * guards are included in the same D1 batch as the page mutation. */
export async function authorizeActor(c: AppContext, plugin: PluginAuth['plugin']) {
  const path = c.req.path;
  const action = actionFor(c.req.method, path);
  const actor = c.get('actingUser');
  if (!enforcesActorProof(c, plugin)) {
    if (action && !actor?.verified) reportUnproven(plugin.manifest.id, action);
    return null;
  }
  if (!actor?.verified) return action ? c.json({ error: 'acting_token_required' }, 401) : null;
  const needed = new Set<Permission>();
  // A family member reaches only the pages their page access names
  // (pluginPageFilter), so that access stands in for the role (Core §11.4).
  if (readsPages(c.req.method, path) && !actor.member) needed.add('content:read');
  if (path === '/__cms/tags/ensure') needed.add('tag:write');
  if (path === '/__cms/taxonomies/ensure') needed.add('taxonomy:write');
  if (action === 'file-upload' || action === 'file-delete') needed.add('media:upload');
  if (path === '/__cms/holds') needed.add('records:hold');
  if (action === 'page-publish') needed.add('content:publish');
  if (action === 'page-delete') needed.add('content:delete');
  if (action === 'page-create' || action === 'page-update') {
    if (action === 'page-create' || !actor.member) needed.add('content:write');
    if (path.endsWith('/duplicate')) needed.add('content:read');
    const body = await c.req.raw.clone().json<Record<string, unknown>>().catch(() => null);
    const items = path === '/__cms/pages/batch' && Array.isArray(body?.pages) ? body.pages : [body];
    if (items.some(item => item && ['start', 'end', 'timezone'].some(key => Object.hasOwn(item, key)))) {
      needed.add('content:publish');
    }
  }
  if (!needed.size && !action) return null;
  const [users, roles, grants] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT role FROM users WHERE id=? AND disabled_at IS NULL').bind(actor.id),
    c.env.DB.prepare('SELECT name FROM roles'),
    c.env.DB.prepare('SELECT role,permission FROM role_permissions'),
  ]);
  const user = users.results[0] as { role: string } | undefined;
  if (!user) return c.json({ error: 'invalid_acting_token' }, 401);
  const map = buildRolePermissions(roles.results as { name: string }[], grants.results as { role: string; permission: string }[]);
  const permissions = effectivePermissions(map, user.role);
  const missing = [...needed].filter(permission => !permissions.has(permission));
  if (missing.length) {
    const manifest = plugin.requestedManifest ?? plugin.manifest;
    const approved = await approvedCapabilities(c.env, plugin.manifest.id);
    const permitted = (capability: string) => capabilityRequested(manifest, capability) && approved.has(capability);
    // The same two keys that open the plugin's admin pages (admin-proxy.ts).
    const enters = permissions.has('plugin:access')
      && pluginPermissions(manifest).some(({ value }) => permissions.has(value as Permission));
    if (!enters || !permitted(PERMIT_OWN_PAGES) || missing.some(permission => !PERMITTED.has(permission))) {
      return c.json({ error: 'forbidden_user_action' }, 403);
    }
    permits.set(c, {
      own: new Set(Object.keys(plugin.manifest.contentTypes?.blueprint ?? {})),
      approvedReads: permitted(PERMIT_APPROVED_READS),
    });
  }
  userChecks.set(c, () => [
    abortIf(c.env, 'NOT EXISTS(SELECT 1 FROM users WHERE id=? AND role=? AND disabled_at IS NULL)', [actor.id, user.role]),
    guard(c, 'roles', ['name'], roles.results),
    guard(c, 'role_permissions', ['role','permission'], grants.results),
    ...(missing.length ? [abortIf(c.env, 'NOT EXISTS(SELECT 1 FROM plugin_capability_approvals WHERE plugin_id=? AND capability=?)', [plugin.manifest.id, PERMIT_OWN_PAGES])] : []),
  ]);
  return null;
}
