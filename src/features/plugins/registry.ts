import { featureInstalled } from '../services';
import { signedInit } from './transport';
import { normalizeUrl } from './registration-form';
import { listPageTypeApprovals, pageTypeScopeAllows } from './page-types';
import { cmsConfig } from '../../cms-config';
// ============================================================
// Plugin registry — resolves active plugins from the `plugins` D1 table
// (URL transport) and fetches/caches their manifests.
//
// Each plugin is a standalone Worker reached over HTTPS at its registered
// base URL: the CMS calls `{url}/__plugin/...`. Plugins are added/enabled
// from the admin UI (plugin:manage) with no CMS redeploy.
// ============================================================

import type { Env } from '../../types';
import {
  manifestDeclaresUi,
  pluginPermissions,
  PROTOCOL_VERSION,
  type PluginHookEvent,
  type PluginIdentityApproval,
  type PluginManifest,
  type PluginPageTypeApproval,
  type ResolvedPlugin,
  type PluginRecord,
} from './types';
import { pluginViewSource } from './view-source';
import { listEnabledPlugins, getPlugin } from './store';
import { listIdentityApprovals } from './identity';
import { claimAutomaticPluginIdentity } from './automatic-identity-evidence';
import { regulatedWritesBlocked } from '../../core/compliance/regulated/writes';
import { validServiceJobs } from './service-jobs';
import { parseSensitiveFields } from '../../core/compliance/field-crypto/sensitive-fields';

/** Reserved prefix every plugin Worker serves its CMS-facing endpoints under. */
export const PLUGIN_PREFIX = '/__plugin';

/** Synthetic origin call sites use; the URL fetcher rewrites it to the real base. */
export const PLUGIN_ORIGIN = 'https://plugin.local';

// Manifests rarely change between deploys; cache per isolate with a short TTL.
const MANIFEST_TTL_MS = 60_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const TENANT_VAR_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
const FILE_PREFIX_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_FILE_PREFIX_BYTES = 1024;
const RESERVED_TENANT_VARS = new Set([
  'CMS_URL',
  'PLUGIN_SECRET',
  'SIGN_KEY',
  'PUBLIC_BASE_URL',
  'CMS_TENANT_ID',
  'CMS_TENANT_REF',
  'CMS_TENANT_LEGACY',
  'TENANTS',
]);
const manifestCache = new Map<string, { manifest: PluginManifest; expires: number }>();

// Authorization records are read afresh. Only remote manifest documents are
// cached; a cached manifest cannot preserve a revoked host grant or credential.
async function activePluginState(env: Env): Promise<{ records: PluginRecord[]; identities: PluginIdentityApproval[] }> {
  // Credentials, enablement and host approvals must observe revocation on every request.
  if (!env.DB) return { records: [], identities: [] };
  const [records, identities] = await Promise.all([
    listEnabledPlugins(env.DB),
    listIdentityApprovals(env.DB),
  ]);
  return { records, identities };
}

/**
 * Fetcher that rewrites synthetic `PLUGIN_ORIGIN` URLs to a plugin's real base
 * URL, so every existing call site (`fetcher.fetch(`${PLUGIN_ORIGIN}/__plugin/...`)`)
 * works unchanged whether the path came from a string, URL, or Request.
 */
export function urlFetcher(baseUrl: string): Fetcher {
  const base = baseUrl.replace(/\/+$/, '');
  // A.8.20: check the stored URL again at call time, not only at registration,
  // so a row written another way (import, direct SQL) cannot point inward.
  const refusal = normalizeUrl(base)[1];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (refusal) return Promise.reject(new Error('Plugin URL is not an allowed destination'));
    const href = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request).url;
    const { pathname, search } = new URL(href);
    // Never follow redirects server-side: the SSRF guard validates the
    // registered URL only, so a redirecting plugin could otherwise bounce the
    // request (and its secret headers) to a host that was never vetted.
    const target = `${base}${pathname}${search}`;
    return globalThis.fetch(target, { ...await signedInit(target, init), redirect: 'manual', signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
  };
  return { fetch } as unknown as Fetcher;
}

// Test seam: route specific plugin base URLs to in-process fetchers instead of
// globalThis.fetch. Empty (and zero-cost) in production.
const injectedFetchers = new Map<string, Fetcher>();
function fetcherForUrl(url: string): Fetcher {
  const base = url.replace(/\/+$/, '');
  const injected = injectedFetchers.get(base);
  if (!injected) return urlFetcher(url);
  return { async fetch(input: string, init?: RequestInit) {
    const { pathname, search } = new URL(input);
    return injected.fetch(input, await signedInit(base + pathname + search, init));
  } } as Fetcher;
}
/** @internal test-only — map a plugin URL to an in-process fetcher (null clears it). */
export function __injectPluginFetcher(url: string, fetcher: Fetcher | null): void {
  const key = url.replace(/\/+$/, '');
  if (fetcher) injectedFetchers.set(key, fetcher);
  else injectedFetchers.delete(key);
}
/** @internal test-only — clears all injected fetchers. */
export function __clearInjectedFetchers(): void {
  injectedFetchers.clear();
}

async function loadManifest(env: Env, url: string, fetcher: Fetcher, fresh = false): Promise<PluginManifest | null> {
  const cached = manifestCache.get(url);
  if (!fresh && cached && cached.expires > Date.now()) {
    return missingSecurity(env, cached.manifest).length ? null : cached.manifest;
  }
  manifestCache.delete(url);

  try {
    const response = await fetcher.fetch(`${PLUGIN_ORIGIN}${PLUGIN_PREFIX}/manifest`);
    if (!response.ok) {
      console.error(`Plugin ${url} manifest returned ${response.status}`);
      return null;
    }
    const declaredLength = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_MANIFEST_BYTES) {
      console.error(`Plugin ${url} manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
      return null;
    }
    const text = await readLimitedText(response, MAX_MANIFEST_BYTES);
    const candidate = JSON.parse(text) as unknown;
    if (!isPluginManifest(candidate)) {
      console.error(`Plugin ${url} returned an invalid manifest`);
      return null;
    }
    const manifest = candidate;
    const missing = missingSecurity(env, manifest);
    if (missing.length) {
      manifestCache.set(url, { manifest, expires: Date.now() + MANIFEST_TTL_MS });
      console.error(`Plugin ${manifest.id} security_requirements_unmet: ${missing.join(', ')}`);
      return null;
    }
    if ((manifest.protocolVersion ?? 1) > PROTOCOL_VERSION) {
      console.error(`Plugin ${url} needs plugin protocol ${manifest.protocolVersion}; this CMS supports ${PROTOCOL_VERSION}`);
      return null;
    }
    manifestCache.set(url, { manifest, expires: Date.now() + MANIFEST_TTL_MS });
    return manifest;
  } catch (error) {
    console.error(`Plugin ${url} manifest fetch failed:`, error);
    return null;
  }
}

/** Public manifest inspection for settings transfer. The caller supplies a validated base URL. */
export async function transferManifest(env: Env, url: string): Promise<PluginManifest | null> {
  return loadManifest(env, url, fetcherForUrl(url), true);
}

/** Approval inspection must not take a first-use identity claim or resolve
 * unrelated plugins. Return a fresh declaration tied to the captured row. */
export async function inspectPluginManifest(env: Env, record: PluginRecord): Promise<{ manifest: PluginManifest; fetcher: Fetcher } | null> {
  if (!record.enabled) return null;
  const fetcher = fetcherForUrl(record.url);
  const manifest = await loadManifest(env, record.url, fetcher, true);
  return manifest ? { manifest, fetcher } : null;
}

async function readLimitedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel('manifest too large');
      throw new Error(`manifest exceeds ${limit} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// Advertise only independently enforced controls. Never infer a grant from a module.
// `actorProof`: whether protected calls of the registration asking are refused
// without user or service proof. A legacy one that is still exempt is not told
// that the host checks it.
export function securityCapabilities(env: Env, actorProof: boolean): string[] {
  // Withdrawal covers every recipient on record. Whether older deliveries are on
  // record is for an operator to confirm (docs/protocol-migration.md).
  const reliable = featureInstalled('publish') && env.PUBLISH_WITHDRAWALS_RECONCILED === 'true';
  return [...(reliable ? ['reliable-withdrawal'] : []), 'tenant-isolation', ...(actorProof ? ['acting-user-required'] : []), 'sandboxed-ui', 'operation-receipts', 'scoped-service-identity',
    ...(featureInstalled('audit') ? ['audit-log'] : [])];
}

export function unmetPluginRequirements(env: Env, url: string): string[] {
  const cached = manifestCache.get(url);
  return cached && cached.expires > Date.now() ? missingSecurity(env, cached.manifest) : [];
}

function missingSecurity(env: Env, manifest: PluginManifest): string[] {
  // Requiring actor proof is what turns its enforcement on (enforcesActorProof).
  return (manifest.requiresSecurity ?? []).filter(name => !securityCapabilities(env, true).includes(name));
}

function isPluginManifest(value: unknown): value is PluginManifest {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value.id)) return false;
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200) return false;
  if (typeof value.version !== 'string' || !value.version.trim() || value.version.length > 100) return false;
  if (value.protocolVersion !== undefined
    && !(Number.isSafeInteger(value.protocolVersion) && Number(value.protocolVersion) >= 1)) return false;
  if (typeof value.trustLevel !== 'string') return false;
  const required = value.requiresSecurity;
  if (required !== undefined && (!Array.isArray(required) || new Set(required).size !== required.length
    || !required.every(name => typeof name === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(name)))) return false;
  for (const key of ['trustLevel', 'trust_level']) {
    if (value[key] !== undefined && !['server-only', 'sandboxed-ui', 'trusted-ui'].includes(String(value[key]))) return false;
  }
  if (value.i18n !== undefined && typeof value.i18n !== 'boolean') return false;
  if (value.uuids !== undefined && typeof value.uuids !== 'boolean') return false;
  if (value.pageRevisions !== undefined && typeof value.pageRevisions !== 'boolean') return false;
  if (value.staleRevisionErrors !== undefined && typeof value.staleRevisionErrors !== 'boolean') return false;
  if (value.capabilities !== undefined && (!Array.isArray(value.capabilities)
    || !value.capabilities.every(key => typeof key === 'string'))) return false;
  if (value.autoTenant !== undefined && typeof value.autoTenant !== 'boolean') return false;
  if (value.auto_tenant !== undefined && typeof value.auto_tenant !== 'boolean') return false;
  if (value.filePrefixes !== undefined) {
    if (!Array.isArray(value.filePrefixes) || value.filePrefixes.length > 32) return false;
    const prefixes = value.filePrefixes as unknown[];
    if (new Set(prefixes).size !== prefixes.length) return false;
    if (prefixes.some((prefix) => {
      if (typeof prefix !== 'string' || !prefix.endsWith('/')) return true;
      if (new TextEncoder().encode(prefix).byteLength > MAX_FILE_PREFIX_BYTES) return true;
      const segments = prefix.slice(0, -1).split('/');
      return segments.some((segment) => (
        !segment || segment === '.' || segment === '..' || !FILE_PREFIX_SEGMENT.test(segment)
      ));
    })) return false;
  }
  for (const key of ['tenantVars', 'tenant_vars']) {
    if (value[key] === undefined) continue;
    if (!Array.isArray(value[key]) || value[key].length > 64) return false;
    const vars = value[key] as unknown[];
    if (new Set(vars).size !== vars.length) return false;
    if (vars.some((name) => (
      typeof name !== 'string'
      || !TENANT_VAR_NAME.test(name)
      || RESERVED_TENANT_VARS.has(name)
    ))) return false;
  }

  if (value.serviceJobs !== undefined && (!Array.isArray(required) || !required.includes('scoped-service-identity')
    || !validServiceJobs(value.serviceJobs, name => TENANT_VAR_NAME.test(name) && !RESERVED_TENANT_VARS.has(name)
      && ![value.tenantVars, value.tenant_vars].some(vars => Array.isArray(vars) && vars.includes(name))))) return false;

  const arrayFields = [
    'hooks', 'autoPublishTypes', 'nav', 'fieldTypes', 'editViews', 'newViews',
    'readViews', 'permissions', 'assets', 'limits', 'credits',
  ];
  if (arrayFields.some((key) => value[key] !== undefined && !Array.isArray(value[key]))) return false;

  if (value.contentTypes !== undefined) {
    if (!isRecord(value.contentTypes)) return false;
    const contentTypes = value.contentTypes;
    if (isRecord(contentTypes.blueprint) && Object.keys(contentTypes.blueprint).some((key) =>
      !/^[a-z][a-z0-9_-]{0,63}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)
    )) return false;
    for (const key of ['blueprint', 'blocks', 'blockLists', 'publishLect', 'taxonomies', 'taxonomyLists']) {
      if (contentTypes[key] !== undefined && !isRecord(contentTypes[key])) return false;
    }
    for (const key of ['readTypes', 'writeTypes', 'submissionTypes']) {
      if (contentTypes[key] !== undefined && !Array.isArray(contentTypes[key])) return false;
    }
    try { parseSensitiveFields(contentTypes.sensitiveFields); } catch { return false; }
  }
  const manifest = value as unknown as PluginManifest;
  const declaredTrust = manifest.trustLevel ?? manifest.trust_level;
  if (declaredTrust === 'server-only' && manifestDeclaresUi(manifest)) return false;
  if (declaredTrust === 'sandboxed-ui' && (
    manifest.editViews?.length || manifest.newViews?.length || manifest.readViews?.length
  )) return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Why a reachable plugin was refused, for the manage screen. See getPlugins. */
export type PluginIdentityStatus = 'ok' | 'mismatch' | 'claimed';

export interface PluginIdentityState {
  /** plugins.id of the registry row. */
  rowId: number;
  url: string;
  /** Manifest id currently served by the plugin (empty when unreachable). */
  servedId: string;
  /** Manifest id this row is pinned to (empty when not pinned yet). */
  pinnedId: string;
  status: PluginIdentityStatus;
}

/**
 * Binds each reachable manifest to the registry row that owns its id, dropping
 * any plugin that fails.
 *
 * The row is identified by its URL; `manifest.id` is only ever asserted by the
 * plugin. Since every approval, plugin_state row, enrollment and limit setting
 * is keyed by the manifest id, an unbound id let a plugin adopt another
 * plugin's — or a deleted plugin's — capabilities by serving its name. The pin
 * is taken on first resolution (trust on first use) and enforced afterwards:
 *
 *   • 'mismatch' — the row is pinned to a different id than it now serves.
 *     Legitimate after a rename; indistinguishable from a takeover, so the
 *     plugin stays offline until an admin re-approves (which revokes the old
 *     identity's approvals).
 *   • 'claimed'  — another row already owns this id. The impostor is dropped;
 *     the owner keeps working.
 *
 * Dropping is deliberate: a plugin that cannot prove which identity it is must
 * not run with an identity's privileges.
 */
async function enforceIdentities(
  env: Env,
  entries: Array<{ record: PluginRecord; manifest: PluginManifest }>,
  identities: PluginIdentityApproval[],
): Promise<{ allowed: Set<number>; states: PluginIdentityState[] }> {
  const pinnedByRow = new Map(identities.map((identity) => [identity.plugin_row_id, identity.manifest_id]));
  const ownerByManifest = new Map(identities.map((identity) => [identity.manifest_id, identity.plugin_row_id]));
  const allowed = new Set<number>();
  const states: PluginIdentityState[] = [];

  // Sequential: a claim taken here decides the next entry's outcome.
  for (const { record, manifest } of entries) {
    const pinnedId = pinnedByRow.get(record.id) ?? '';
    const state = (status: PluginIdentityStatus): PluginIdentityState => (
      { rowId: record.id, url: record.url, servedId: manifest.id, pinnedId, status }
    );

    if (pinnedId) {
      if (pinnedId === manifest.id) {
        allowed.add(record.id);
        states.push(state('ok'));
      } else {
        console.error(
          `Plugin ${record.url} is pinned to manifest id "${pinnedId}" but now serves "${manifest.id}"; `
          + 'refusing to resolve it until an admin re-approves its identity.',
        );
        states.push(state('mismatch'));
      }
      continue;
    }

    const owner = ownerByManifest.get(manifest.id);
    if (owner !== undefined && owner !== record.id) {
      console.error(`Plugin ${record.url} claims manifest id "${manifest.id}", which is already pinned to another registered plugin; ignored.`);
      states.push(state('claimed'));
      continue;
    }

    if (!regulatedWritesBlocked(env) && (!env.DB || await claimAutomaticPluginIdentity(env, record, manifest))) {
      pinnedByRow.set(record.id, manifest.id);
      ownerByManifest.set(manifest.id, record.id);
      allowed.add(record.id);
      states.push(state('ok'));
      continue;
    }

    console.error(`Plugin ${record.url} could not claim manifest id "${manifest.id}"; ignored.`);
    states.push(state('claimed'));
  }

  return { allowed, states };
}

/** Every enabled row paired with its manifest, before identity enforcement. */
async function resolveManifests(env: Env): Promise<{
  entries: Array<{ record: PluginRecord; manifest: PluginManifest }>;
  identities: PluginIdentityApproval[];
}> {
  const { records, identities } = await activePluginState(env);
  const loaded = await Promise.all(
    records.map(async (record) => ({ record, manifest: await loadManifest(env, record.url, fetcherForUrl(record.url)) })),
  );
  return {
    entries: loaded.filter((entry): entry is { record: PluginRecord; manifest: PluginManifest } => entry.manifest !== null),
    identities,
  };
}

/** Resolves every active plugin (enabled row + manifest reachable + identity pinned to this row). */
export async function getPlugins(env: Env): Promise<Array<ResolvedPlugin & {
  pageTypeApprovals: PluginPageTypeApproval[];
}>> {
  const { entries, identities } = await resolveManifests(env);
  const { allowed } = await enforceIdentities(env, entries, identities);
  const resolved = await Promise.all(entries.filter(({ record }) => allowed.has(record.id)).map(async ({ record, manifest }) => {
    const current = await getPlugin(env.DB, record.id);
    if (!current?.enabled || current.url !== record.url) return null;
    record = current;
    const approvals = await listPageTypeApprovals(env.DB, manifest.id);
    const write = new Set(approvals.filter((entry) => entry.access === 'write').map((entry) => entry.page_type));
    const read = new Set([...write, ...approvals.filter((entry) => entry.access === 'read').map((entry) => entry.page_type)]);
    // Blueprint declarations are requests, not grants. Wildcard delegation
    // never grants ownership of a schema; each contributed type is approved.
    const blueprint = Object.fromEntries(Object.entries(manifest.contentTypes?.blueprint ?? {}).filter(([type]) =>
      write.has(type) && !Object.hasOwn(cmsConfig.blueprint, type),
    ));
    const owned = new Set(Object.keys(blueprint));
    let trustedUi = false;
    try { trustedUi = JSON.parse(record.config || '{}').cmsTrustedUi === true; } catch { /* isolated by default */ }
    const requestedTrust = manifest.trustLevel ?? manifest.trust_level ?? 'sandboxed-ui';
    trustedUi = trustedUi && requestedTrust === 'trusted-ui';
    const effective: PluginManifest = {
      ...manifest,
      trustLevel: requestedTrust === 'server-only' ? 'server-only' : trustedUi ? requestedTrust : 'sandboxed-ui',
      fieldTypes: trustedUi ? manifest.fieldTypes : [],
      editViews: trustedUi ? (manifest.editViews ?? []).filter((type) => pageTypeScopeAllows(write, type)) : [],
      newViews: trustedUi ? (manifest.newViews ?? []).filter((type) => pageTypeScopeAllows(write, type)) : [],
      readViews: trustedUi ? (manifest.readViews ?? []).filter((type) => pageTypeScopeAllows(read, type)) : [],
      autoPublishTypes: (manifest.autoPublishTypes ?? []).filter((type) => owned.has(type)),
      contentTypes: manifest.contentTypes ? {
        ...manifest.contentTypes,
        blueprint,
        submissionTypes: (manifest.contentTypes.submissionTypes ?? []).filter((type) => owned.has(type)),
        publishLect: Object.fromEntries(Object.entries(manifest.contentTypes.publishLect ?? {}).filter(([type]) => owned.has(type))),
        sensitiveFields: Object.fromEntries(Object.entries(manifest.contentTypes.sensitiveFields ?? {}).filter(([type]) => owned.has(type))),
      } : undefined,
    };
    return {
      registration: {id:record.id,uuid:record.uuid},
      pageTypeApprovals: approvals,
      viewSource: pluginViewSource(record.config),
      binding: record.url, fetcher: fetcherForUrl(record.url), manifest: effective,
      requestedManifest: manifest, secret: record.secret || env.PLUGIN_SECRET || '',
      apiSecret: record.secret || '', label: record.label || '',
    };
  }));
  return resolved.filter((plugin): plugin is NonNullable<typeof plugin> => plugin !== null);
}

/** Identity status per registered plugin, for the manage screens. Uses the
 *  cached manifests, so it costs no extra fetches. */
export async function pluginIdentityStates(env: Env): Promise<PluginIdentityState[]> {
  const { entries, identities } = await resolveManifests(env);
  return (await enforceIdentities(env, entries, identities)).states;
}

/** Nav items contributed by all plugins, flattened with their plugin id. */
export async function pluginNav(env: Env): Promise<Array<{ pluginId: string; label: string; href: string; roles?: string[]; permissions?: string[]; group?: 'settings'; i18n: boolean }>> {
  const plugins = await getPlugins(env);
  return plugins.flatMap((plugin) => {
    const items = plugin.manifest.nav ?? [];
    // The admin-entered plugin label (Plugins → edit → Label) overrides the
    // manifest's sidebar text — but only when the plugin contributes a single
    // nav entry: with several entries, one label cannot disambiguate them, so
    // they keep their manifest labels.
    const override = items.length === 1 ? (plugin.label ?? '').trim() : '';
    const declared = pluginPermissions(plugin.manifest).map((permission) => permission.value);
    return items.map((item) => ({
      pluginId: plugin.manifest.id,
      label: override || item.label,
      href: `/admin/plugins/${plugin.manifest.id}/${item.href.replace(/^\/+/, '')}`,
      roles: item.roles,
      // An item may narrow itself to some of the plugin's permissions; it can
      // never widen past them (an undeclared value leaves nothing to match).
      permissions: Array.isArray(item.permissions) && item.permissions.length
        ? declared.filter((permission) => item.permissions!.includes(permission))
        : declared,
      group: item.group,
      // Nav labels are only looked up in the translation catalog for plugins
      // that ship one (manifest `i18n: true`); others render their manifest
      // label directly instead of missing a key that can never resolve.
      i18n: plugin.manifest.i18n === true,
    }));
  });
}

/** Finds the plugin that renders the edit view for a given page type, if any. */
export async function pluginForEditView(env: Env, pageType: string): Promise<ResolvedPlugin | null> {
  const plugins = await getPlugins(env);
  return plugins.find((plugin) => (plugin.manifest.editViews ?? []).includes(pageType)) ?? null;
}

/** Finds the plugin that renders the create/new view for a given page type, if any. */
export async function pluginForNewView(env: Env, pageType: string): Promise<ResolvedPlugin | null> {
  const plugins = await getPlugins(env);
  return plugins.find((plugin) => (plugin.manifest.newViews ?? []).includes(pageType))
    ?? plugins.find((plugin) => (plugin.manifest.editViews ?? []).includes(pageType))
    ?? null;
}

/** Finds the plugin that renders the read-only view for a given page type, if any. */
export async function pluginForReadView(env: Env, pageType: string): Promise<ResolvedPlugin | null> {
  const plugins = await getPlugins(env);
  return plugins.find((plugin) => (plugin.manifest.readViews ?? []).includes(pageType)) ?? null;
}

/** True when the plugin that owns a page type requests save-time republishing. */
export async function pluginAutoPublishesPageType(env: Env, pageType: string): Promise<boolean> {
  const plugins = await getPlugins(env);
  return plugins.some((plugin) => (
    Object.hasOwn(plugin.manifest.contentTypes?.blueprint ?? {}, pageType)
    && (plugin.manifest.autoPublishTypes ?? []).includes(pageType)
  ));
}

/** Resolves a plugin by its manifest id (used by the admin proxy). Identity
 *  pinning makes the id unique across resolved plugins, so this cannot be
 *  shadowed by a second plugin serving the same id with a lower sort order. */
export async function pluginById(env: Env, id: string): Promise<ResolvedPlugin | null> {
  const plugins = await getPlugins(env);
  return plugins.find((plugin) => plugin.manifest.id === id) ?? null;
}

/** Plugins that subscribe to a given lifecycle event. */
export async function pluginsForHook(env: Env, event: PluginHookEvent): Promise<ResolvedPlugin[]> {
  const plugins = await getPlugins(env);
  return plugins.filter((plugin) => (plugin.manifest.hooks ?? []).includes(event));
}

/**
 * All permissions declared by active plugins, deduplicated by value.
 *
 * Values are namespaced to the declaring plugin (see pluginPermissions) and a
 * manifest id belongs to one registry row (see identity.ts), so two plugins can
 * no longer contribute the same value — which previously let whichever sorted
 * first replace the other's label in the role editor.
 */
export async function allPluginPermissions(env: Env): Promise<Array<{ value: string; label: string; group: string }>> {
  const plugins = await getPlugins(env);
  const seen = new Set<string>();
  const result: Array<{ value: string; label: string; group: string }> = [];
  for (const plugin of plugins) {
    // The role editor lists each plugin's permissions under this heading.
    const group = plugin.manifest.name || plugin.label || plugin.manifest.id;
    for (const perm of pluginPermissions(plugin.manifest)) {
      if (!seen.has(perm.value)) {
        seen.add(perm.value);
        result.push({ ...perm, group });
      }
    }
  }
  return result;
}

/** When this isolate fetched the manifest it holds for a plugin URL (ms). */
export function manifestFetchedAt(url: string): number {
  return (manifestCache.get(url)?.expires ?? 0) - MANIFEST_TTL_MS;
}

/** Clears the per-isolate manifest cache (after admin mutations / in tests). */
export function clearManifestCache(): void {
  manifestCache.clear();
}
