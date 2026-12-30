import { pluginHeaders } from '../transport';
import { userCan } from '../../../core/auth/access/permissions';
import { pluginViewSource } from '../view-source';
import { readForm } from '../registration-form';
import { mutatePluginSettings,PluginSettingsUnavailableError } from '../settings-evidence';
import { pendingProposals, proposal, registrationBase, transitionProposal } from '../approval-proposals';
import { mutatePluginApproval,PluginApprovalUnavailableError,type PluginApprovalChange } from '../approval-evidence';
import { preparePluginRegistrationMutation,PluginRegistrationUnavailableError,PluginRegistrationConflictError } from '../registration-evidence';
import { limitedBytes } from '../../../core/http/body-limit';
// ============================================================
// Plugin management — register / enable / disable / configure plugins,
// stored in the `plugins` D1 table (URL transport). Gated by plugin:manage.
//
// Distinct from src/routes/admin/plugins.ts, which proxies *into* a plugin's
// admin UI (plugin:access). This router manages the registry rows themselves.
// ============================================================

import { Hono } from 'hono';
import type { Env, Variables } from '../../../types';
import { requirePermission } from '../../../core/auth/access/guards';
import { renderPage } from '../../../core/render/chrome';
import { contextActor } from '../../../core/compliance/audit/envelope';
import { logAudit } from '../../../core/compliance/audit/writers';
import { auditUnavailable } from '../../../core/compliance/audit/access-log';
import type { AppContext } from '../../../core/http/context';
import { auditPluginManagement } from '../disclosure-audit';
import { flushReadAudit, recordContributorReads, recordMetadataReads, recordTableReads } from '../../../core/compliance/audit/access-log';
import { recordPolicyDenial } from '../../../core/compliance/audit/denials';
import { getIdentityForRow, listIdentityApprovals } from '../identity';
import { str } from '../../../core/http/forms';
import { getPlugins, clearManifestCache, pluginIdentityStates, unmetPluginRequirements } from '../registry';
import { clearConfigCache, resolveCmsConfig } from '../../../core/content-types/content-config';
import {
  listPlugins,
  getPlugin,
} from '../store';
import { computeIntegrity, inspectAssetHealth, listApprovals } from '../assets';
import { isPageTypeWildcard } from '../page-types';
import { IDENTITY, isGrantableCapability, LOOKUP, PERMIT, PUBLISH_CONTACTS, PUBLISH_RECEIVE, PUBLISH_TRIGGER, receives, REVEAL, REVEAL_ANY } from '../capabilities';
import {
  findFilePrefixConflict,
  listFilePrefixApprovals,
} from '../file-prefixes';
import { PLUGIN_ORIGIN, PLUGIN_PREFIX } from '../registry';
import { pluginTenantId } from '../proxy';
import { enrollPluginTenant, manifestAllowsAutoTenant, revokePluginTenant } from '../enroll';
import {
  countLimitUsage,
  declaredLimits,
  limitScopeTypes,
  loadLimitValues,
  type NormalizedLimitDef,
} from '../limits';
import { callFeatureService } from '../../services';
import {
  pluginsManagePage,
  pluginFormPage,
  pluginAssetsPage,
  pluginFilePrefixesPage,
  pluginCreditsPage,
  pluginLimitsPage,
  pluginPageTypesPage,
  type PluginCreditRow,
  type PluginLimitRow,
  type PluginListItem,
  type PluginPublishingRow,
} from '../templates/manage';
import { requireAdminFormToken } from '../../../core/http/admin-form-token';
import { pendingLabelChanges } from '../type-rules';
import { serviceJobViews } from '../service-jobs';
import { pluginTrustLevel, type PluginManifest, type PluginPageTypeApproval, type ResolvedPlugin } from '../types';

export const pluginsManageRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();
pluginsManageRoutes.onError((error,c)=>{if(error instanceof PluginSettingsUnavailableError)return c.json({error:'plugin_settings_change_unavailable'},503,{'Cache-Control':'no-store'});if(error instanceof PluginApprovalUnavailableError)return c.json({error:'plugin_approval_change_unavailable'},503,{'Cache-Control':'no-store'});if(error instanceof PluginRegistrationUnavailableError)return c.json({error:'plugin_registration_change_unavailable'},503,{'Cache-Control':'no-store'});throw error;});

pluginsManageRoutes.use('/plugins-manage', requirePermission('plugin:manage'), requireAdminFormToken);
pluginsManageRoutes.use('/plugins-manage/*', requirePermission('plugin:manage'), requireAdminFormToken);

// ── G4 (A.5.3): trust grants waiting for a second administrator ──────────────
const proposalHeaders = { 'Cache-Control': 'no-store' } as const;
const APPLIED: ReadonlySet<string> = new Set(['approved', 'approved-all', 'identity-approved', 'identity-ok']);

pluginsManageRoutes.get('/plugins-manage/proposals', async c => {
  const proposals = await pendingProposals(c.env);
  recordTableReads('plugin.approval-proposals-read', 'plugin_approval_proposals', proposals.map(({ id }) => id));
  const refused = await flushReadAudit(c);
  if (refused) return refused;
  return c.json({ proposals: proposals.map(({ base: _base, ...item }) => item) }, 200, proposalHeaders);
});

pluginsManageRoutes.post('/plugins-manage/proposals/:proposal/approve', async c => {
  const item = await proposal(c.env, c.req.param('proposal'));
  if (!item) return c.json({ error: 'proposal_not_found' }, 404, proposalHeaders);
  if (item.state !== 'pending') return c.json({ error: 'proposal_not_pending', state: item.state }, 409, proposalHeaders);
  if (await personalGrantDenied(c, item.action, item.key)) return c.json({ error: 'grant_exceeds_authority' }, 403, proposalHeaders);
  const approver = Number(c.get('user').sub);
  if (item.proposedBy === approver) {
    await recordPolicyDenial(c, 'self_approval');
    return c.json({ error: 'self_approval' }, 403, proposalHeaders);
  }
  if (await registrationBase(c.env, item.pluginRowId) !== item.base) {
    await transitionProposal(c, item, 'pending', 'stale', 'plugin.approval-stale');
    return c.json({ error: 'proposal_stale' }, 409, proposalHeaders);
  }
  // Claim it first, so a second approver cannot apply it twice.
  if (!await transitionProposal(c, item, 'pending', 'approving', 'plugin.approval-approve', `proposed_by <> ${approver}`)) {
    return c.json({ error: 'proposal_not_pending' }, 409, proposalHeaders);
  }
  const change = { id: item.pluginRowId, action: item.action as PluginApprovalChange['action'], key: item.key ?? undefined, access: item.access ?? undefined };
  let result: string;
  try {
    result = await mutatePluginApproval(c, change, { approvedProposal: true });
  } catch (error) {
    await transitionProposal(c, item, 'approving', 'pending', 'plugin.approval-apply-failed').catch(() => {});
    throw error;
  }
  const applied = APPLIED.has(result);
  await transitionProposal(c, item, 'approving', applied ? 'approved' : 'pending', applied ? 'plugin.approval-applied' : 'plugin.approval-apply-failed');
  return c.json({ result }, applied ? 200 : 409, proposalHeaders);
});

pluginsManageRoutes.post('/plugins-manage/proposals/:proposal/reject', async c => {
  const item = await proposal(c.env, c.req.param('proposal'));
  if (!item) return c.json({ error: 'proposal_not_found' }, 404, proposalHeaders);
  if (!await transitionProposal(c, item, 'pending', 'rejected', 'plugin.approval-reject')) {
    return c.json({ error: 'proposal_not_pending' }, 409, proposalHeaders);
  }
  return c.json({ state: 'rejected' }, 200, proposalHeaders);
});

const TENANT_CONFIG_PATH = `${PLUGIN_PREFIX}/tenants/config`;
const TENANT_VAR_FORM_PREFIX = 'tenant_var_';
const TENANT_CLEAR_FORM_PREFIX = 'tenant_clear_';

function manifestTenantVars(manifest: PluginManifest | undefined): string[] {
  return [...new Set([
    ...(manifest?.tenantVars ?? []),
    ...(manifest?.tenant_vars ?? []),
  ])];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

interface TenantConfigRead {
  available: boolean;
  /** Names that hold a value for this tenant. The values stay with the plugin. */
  configured: string[];
  retryable?: boolean;
}

/** Reads which manifest-declared tenant vars are set. Values may be credentials,
 * so one an older plugin still returns is reduced to "set" here and dropped. */
async function readPluginTenantConfig(
  c: AppContext,
  plugin: ResolvedPlugin | undefined,
  tenantId: string,
  names: string[],
): Promise<TenantConfigRead> {
  if (!plugin || !tenantId || !names.length) return { available: false, configured: [] };
  const secret = plugin.apiSecret || plugin.secret;
  if (!secret) return { available: false, configured: [] };

  await auditPluginManagement(c.env, plugin.manifest.id, 'tenant-config-read', contextActor(c));
  try {
    const response = await plugin.fetcher.fetch(`${PLUGIN_ORIGIN}${TENANT_CONFIG_PATH}`, {
      headers: pluginHeaders(secret, tenantId),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        available: false,
        configured: [],
        // An isolate can still see an empty registry, a missing tenant, or
        // the legacy tenant while a newly enrolled KV record propagates.
        retryable: [403, 404, 409, 500].includes(response.status),
      };
    }
    const body = await response.json().catch(() => null) as unknown;
    if (!isRecord(body)) return { available: false, configured: [] };
    const rawVars = body.vars;
    if (!isRecord(rawVars)) return { available: false, configured: [] };
    const configured = Array.isArray(body.configured) ? body.configured : null;
    return {
      available: true,
      configured: names.filter((name) => configured
        ? configured.includes(name)
        : typeof rawVars[name] === 'string' && rawVars[name] !== ''),
    };
  } catch {
    return { available: false, configured: [], retryable: true };
  }
}


// ── List ──────────────────────────────────────────────────────────────────────

function requestedPageTypeScopes(contentTypes: PluginManifest['contentTypes']) {
  return {
    readTypes: new Set(contentTypes?.readTypes ?? []),
    writeTypes: new Set([...(contentTypes?.writeTypes ?? []), ...Object.keys(contentTypes?.blueprint ?? {})]),
  };
}

function pageTypeApprovalIndex(approvals: PluginPageTypeApproval[]) {
  recordMetadataReads('plugin.type-approvals-read', 'plugin_page_type_approvals', approvals.map(approval => `${approval.plugin_id}:${approval.page_type}:${approval.access}`));
  return new Map(approvals.map(approval => [`${approval.page_type}:${approval.access}`, approval]));
}

/** Approved host capabilities by registration id. */
async function capabilityGrants(c: AppContext, registrationId?: number): Promise<Map<number, Set<string>>> {
  const query = `SELECT pin.plugin_row_id AS registrationId, grantRow.id, grantRow.capability FROM plugin_identity_approvals pin
    JOIN plugin_capability_approvals grantRow ON grantRow.plugin_id=pin.manifest_id`;
  const rows = await c.env.DB.prepare(query + (registrationId === undefined ? '' : ' WHERE pin.plugin_row_id=?'))
    .bind(...(registrationId === undefined ? [] : [registrationId])).all<{registrationId: number; id: number; capability: string}>();
  recordTableReads('plugin.capability-read', 'plugin_capability_approvals', rows.results.map(row => row.id));
  const grants = new Map<number, Set<string>>();
  for (const row of rows.results) grants.set(row.registrationId, (grants.get(row.registrationId) ?? new Set()).add(row.capability));
  return grants;
}

pluginsManageRoutes.get('/plugins-manage', async (c) => {
  const [rows, resolved, identities, grants] = await Promise.all([
    listPlugins(c.env.DB),
    getPlugins(c.env),
    pluginIdentityStates(c.env),
    capabilityGrants(c),
  ]);
  recordTableReads('plugin.registry-list', 'plugins', rows.map(row => row.id));
  recordMetadataReads('plugin.identity-read', 'plugin_identity_approvals', identities.filter(state => state.pinnedId).map(state => state.rowId));
  recordContributorReads('plugin.metadata-read', [...resolved.map(plugin => plugin.manifest.id), ...identities.flatMap(state => state.pinnedId ? [state.pinnedId] : [])]);
  // resolved plugins are keyed by their base URL (ResolvedPlugin.binding).
  const byUrl = new Map(resolved.map((p) => [p.binding, p]));
  // A plugin held back over its identity is reachable but deliberately not
  // resolved, so it must not read as merely "unreachable" in the list.
  const identityById = new Map(identities.map((state) => [state.rowId, state]));

  const plugins: PluginListItem[] = await Promise.all(rows.map(async (row) => {
    const plugin = byUrl.get(row.url);
    const manifest = plugin?.requestedManifest ?? plugin?.manifest;
    const identity = identityById.get(row.id);
    const status: PluginListItem['status'] = !row.enabled
      ? 'disabled'
      : manifest
        ? 'active'
        : identity && identity.status !== 'ok'
          ? 'identity'
          : 'unreachable';
    const assetHealth = plugin && manifest?.assets?.length
      ? await inspectAssetHealth(c.env.DB, manifest.id, plugin.fetcher, manifest.assets)
      : undefined;
    const { readTypes, writeTypes } = requestedPageTypeScopes(manifest?.contentTypes);
    let pageTypeStatus: PluginListItem['pageTypeStatus'];
    const requestsTaxonomies = manifest?.capabilities?.includes('taxonomy:create');
    const granted = grants.get(row.id) ?? new Set<string>();
    const requestsTrigger = manifest?.capabilities?.includes(PUBLISH_TRIGGER);
    const requestsAnyReveal = manifest?.capabilities?.includes(REVEAL_ANY);
    const typeGrants = [...typeRows(IDENTITY, manifest, granted), ...typeRows(PERMIT, manifest, granted), ...typeRows(LOOKUP, manifest, granted), ...typeRows(REVEAL, manifest, granted)];
    if (plugin && (readTypes.size || writeTypes.size || requestsTaxonomies || requestsTrigger || requestsAnyReveal || typeGrants.length || manifest?.publishTarget)) {
      const approvals = pageTypeApprovalIndex(plugin.pageTypeApprovals);
      const pending = (requestsTaxonomies && !granted.has('taxonomy:create'))
        || typeGrants.some(grant => !grant.approved)
        || (requestsAnyReveal && ![...granted].some(capability => capability.startsWith(REVEAL)))
        || (requestsTrigger && !granted.has(PUBLISH_TRIGGER)) || (manifest?.publishTarget && !receives(granted, null)) || [...readTypes].some(type => !approvals.has(`${type}:read`))
        || [...writeTypes].some(type => !approvals.has(`${type}:write`));
      pageTypeStatus = pending ? 'pending' : 'approved';
    }
    return {
      id: row.id,
      label: row.label,
      url: row.url,
      enabled: !!row.enabled,
      status,
      missingSecurity: row.enabled && !manifest ? unmetPluginRequirements(c.env, row.url) : [],
      manifestId: manifest?.id ?? identity?.servedId,
      manifestName: manifest?.name,
      version: manifest?.version,
      trustLevel: plugin ? pluginTrustLevel(plugin.manifest) : undefined,
      hasAssets: !!manifest?.assets?.length,
      hasFilePrefixes: !!manifest?.filePrefixes?.length,
      hasPageTypes: !!(pageTypeStatus || granted.size || Object.keys(manifest?.contentTypes?.taxonomies ?? {}).length),
      pageTypeStatus,
      hasLimits: !!manifest?.limits?.length,
      hasCredits: !!manifest?.credits?.length,
      assetNeedsApproval: !!assetHealth?.needsApproval,
      assetNeedsUpdate: !!assetHealth?.needsUpdate,
      assetStatusError: !!assetHealth?.fetchError,
    };
  }));

  return renderPage(c, pluginsManagePage, { plugins });
});

// ── Create ──────────────────────────────────────────────────────────────────

pluginsManageRoutes.get('/plugins-manage/new', async (c) => {
  return renderPage(c, pluginFormPage, {
    isNew: true,
    label: '',
    url: '',
    enabled: true,
    sortOrder: 0,
    config: '',
  });
});

pluginsManageRoutes.post('/plugins-manage', async (c) => {
  const { input, error, raw } = readForm(await c.req.formData(), !!c.env.PLUGIN_VIEWS_BUCKET, !!c.env.PLUGIN_LOCAL_VIEWS);
  if (!input) {
    return renderPage(c, pluginFormPage, { isNew: true, ...raw, error: error ?? undefined });
  }
  const mutation = await preparePluginRegistrationMutation(c);
  try {
    const created = await mutation.create(input);
    return c.redirect(`/admin/plugins-manage/${created.id}/edit?flash=secret-generated`);
  } catch (error) {
    if (error instanceof PluginRegistrationConflictError) return renderPage(c, pluginFormPage, { isNew: true, ...raw, error: error.message });
    throw error;
  }
});

// ── Edit ────────────────────────────────────────────────────────────────────

pluginsManageRoutes.get('/plugins-manage/:id/edit', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id, true);
  if (!found) return c.notFound();
  const { row: plugin, resolved } = found;
  const tenantId = pluginTenantId(c.env);
  const tenantVarNames = manifestTenantVars(resolved?.manifest);
  const tokenNames = (resolved?.manifest.serviceJobs ?? []).map((job) => job.token);
  const flash = c.req.query('flash');
  let tenantConfig: TenantConfigRead;
  try { tenantConfig = await readPluginTenantConfig(c, resolved, tenantId, [...tenantVarNames, ...tokenNames]); }
  catch { return auditUnavailable(c); }
  const serviceJobs = await serviceJobViews(c, plugin, resolved, tenantConfig.available ? tenantConfig.configured : null);
  const identity = (await pluginIdentityStates(c.env)).find((state) => state.rowId === id);
  return renderPage(c, pluginFormPage, {
    isNew: false,
    id: plugin.id,
    identityStatus: identity?.status ?? (plugin.enabled ? 'unreachable' : 'disabled'),
    identityPinnedId: identity?.pinnedId ?? '',
    identityServedId: identity?.servedId ?? '',
    identityAction: `/admin/plugins-manage/${plugin.id}/identity`,
    label: plugin.label,
    url: plugin.url,
    enabled: !!plugin.enabled,
    sortOrder: plugin.sort_order,
    config: plugin.config ?? '',
    viewSource: pluginViewSource(plugin.config),
    trustedUi: (() => { try { return JSON.parse(plugin.config || '{}').cmsTrustedUi === true; } catch { return false; } })(),
    secret: plugin.secret ?? '',
    tenantKvKey: `tenant:${tenantId}`,
    tenantVars: tenantVarNames.map((name) => ({ name, isSet: tenantConfig.configured.includes(name) })),
    tenantConfigAvailable: tenantConfig.available,
    tenantConfigPending: !!tenantConfig.retryable && (flash === 'connect-ok' || flash === 'rotate-connect-ok'),
    tenantConfigAction: `/admin/plugins-manage/${plugin.id}/tenant-config`,
    serviceJobs,
    // Connect is offered only when the plugin says it accepts enrollment AND
    // we have a canonical origin for it to verify us against.
    autoTenant: !!resolved && manifestAllowsAutoTenant(resolved.manifest) && !!tenantId,
    flash,
  });
});

pluginsManageRoutes.get('/plugins-manage/:id/tenant-config', async (c) => {
  const found = await resolvedPluginFor(c.env, Number(c.req.param('id')));
  if (!found) return c.notFound();
  try {
    const config = await readPluginTenantConfig(c, found.resolved, pluginTenantId(c.env), manifestTenantVars(found.resolved?.manifest));
    return c.json(config);
  } catch {
    return auditUnavailable(c);
  }
});

pluginsManageRoutes.post('/plugins-manage/:id/tenant-config', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id);
  if (!found) return c.notFound();
  const { row: plugin, resolved } = found;
  const tenantId = pluginTenantId(c.env);
  const names = manifestTenantVars(resolved?.manifest);
  const secret = resolved?.apiSecret || resolved?.secret || '';
  if (!resolved || !tenantId || !names.length || !secret) {
    return c.redirect(`/admin/plugins-manage/${id}/edit?flash=tenant-config-failed`);
  }

  const form = await c.req.formData();
  // The form never shows a stored value, so a blank field means "keep it";
  // removing one takes the explicit Clear box.
  const vars: Record<string, string | null> = {};
  const clear: string[] = [];
  for (const name of names) {
    if (form.get(`${TENANT_CLEAR_FORM_PREFIX}${name}`) === '1') {
      clear.push(name);
      vars[name] = null;
      continue;
    }
    const value = form.get(`${TENANT_VAR_FORM_PREFIX}${name}`);
    if (value === null || value === '') continue;
    if (typeof value !== 'string') {
      logAudit(c, 'plugin.tenant.config', 'plugin', plugin.url, { ok: false, keys: [name] });
      return c.redirect(`/admin/plugins-manage/${id}/edit?flash=tenant-config-failed`);
    }
    vars[name] = value;
  }

  try { await auditPluginManagement(c.env, resolved.manifest.id, 'tenant-config-write', contextActor(c)); }
  catch { return auditUnavailable(c); }
  try {
    const response = await resolved.fetcher.fetch(`${PLUGIN_ORIGIN}${TENANT_CONFIG_PATH}`, {
      method: 'PUT',
      headers: pluginHeaders(secret, tenantId, new Headers({ 'content-type': 'application/json' })),
      // `clear` is the instruction; the null is for a plugin on an SDK before 0.5.
      body: JSON.stringify({ vars, clear }),
    });
    const ok = response.ok;
    await response.body?.cancel();
    logAudit(c, 'plugin.tenant.config', 'plugin', plugin.url, {
      ok,
      keys: Object.keys(vars),
      status: response.status,
    });
    return c.redirect(`/admin/plugins-manage/${id}/edit?flash=${ok ? 'tenant-config-saved' : 'tenant-config-failed'}`);
  } catch (error) {
    console.error('Plugin tenant config update failed', { plugin: resolved.manifest.id });
    logAudit(c, 'plugin.tenant.config', 'plugin', plugin.url, { ok: false, keys: Object.keys(vars) });
    return c.redirect(`/admin/plugins-manage/${id}/edit?flash=tenant-config-failed`);
  }
});

/** Allow, renew or revoke an unattended job (service-jobs.ts). */
function serviceJobHandler(action: 'approve' | 'renew' | 'revoke') {
  return async (c: AppContext) => {
    const id = Number(c.req.param('id'));
    const key = str((await c.req.formData()).get(action === 'revoke' ? 'job' : 'key'));
    const result = await mutatePluginApproval(c, { id, action: `plugin.service_job.${action}`, key });
    if (result === 'missing') return c.notFound();
    const flash = result === 'proposed' ? result : `service-${result === 'approved' && action === 'renew' ? 'renewed' : result}`;
    return c.redirect(`/admin/plugins-manage/${id}/edit?flash=${flash}#service-access`);
  };
}
pluginsManageRoutes.post('/plugins-manage/:id/service-jobs/approve', serviceJobHandler('approve'));
pluginsManageRoutes.post('/plugins-manage/:id/service-jobs/renew', serviceJobHandler('renew'));
pluginsManageRoutes.post('/plugins-manage/:id/service-jobs/revoke', serviceJobHandler('revoke'));

/** Maps an enrollment outcome onto the flash code the edit page renders. */
function enrollFlash(prefix: string, result: { ok: boolean; code: string }): string {
  return result.ok ? `${prefix}-ok` : `${prefix}-${result.code}`;
}

pluginsManageRoutes.post('/plugins-manage/:id/connect', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id);
  if (!found) return c.notFound();
  const { row, resolved } = found;
  if (!resolved) return c.redirect(`/admin/plugins-manage/${id}/edit?flash=connect-unreachable`);

  const result = await enrollPluginTenant(c.env, resolved, contextActor(c));
  if (result.code === 'audit-unavailable') return auditUnavailable(c);
  if (result.ok) {
    // Enrollment changes the plugin's effective connection state outside D1.
    // Treat it like enable/disable: discard the resolved registry/config
    // snapshots, then eagerly resolve once so the redirect lands on freshly
    // validated plugin state instead of waiting for cache expiry.
    invalidate();
    await getPlugins(c.env);
  }
  logAudit(c, 'plugin.tenant.connect', 'plugin', row.url, {
    ok: result.ok,
    code: result.code,
    ...(result.detail ? { detail: result.detail } : {}),
  });
  return c.redirect(`/admin/plugins-manage/${id}/edit?flash=${enrollFlash('connect', result)}`);
});

pluginsManageRoutes.post('/plugins-manage/:id/disconnect', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id);
  if (!found) return c.notFound();
  const { row, resolved } = found;
  if (!resolved) return c.redirect(`/admin/plugins-manage/${id}/edit?flash=disconnect-unreachable`);

  const result = await revokePluginTenant(c.env, resolved, contextActor(c));
  logAudit(c, 'plugin.tenant.disconnect', 'plugin', row.url, {
    ok: result.ok,
    code: result.code,
    ...(result.auditUnavailable ? { audit_unavailable: true } : {}),
    ...(result.detail ? { detail: result.detail } : {}),
  });
  return c.redirect(`/admin/plugins-manage/${id}/edit?flash=${enrollFlash('disconnect', result)}`);
});

pluginsManageRoutes.post('/plugins-manage/:id/rotate-secret', async (c) => {
  const id = Number(c.req.param('id'));
  const mutation = await preparePluginRegistrationMutation(c);
  if (!mutation.row(id)) return c.notFound();
  const plugin = await mutation.rotate(id);

  // Rotation breaks the connection the instant it lands, so push the new
  // secret straight away for plugins that accept enrollment — otherwise the
  // admin is left with a plugin that 403s until they remember to reconnect.
  const resolved = (await getPlugins(c.env)).find((candidate) => candidate.binding === plugin.url);
  if (resolved && manifestAllowsAutoTenant(resolved.manifest)) {
    const result = await enrollPluginTenant(c.env, resolved, contextActor(c));
    if (result.code === 'audit-unavailable') return auditUnavailable(c);
    logAudit(c, 'plugin.tenant.connect', 'plugin', plugin.url, {
      ok: result.ok,
      code: result.code,
      after: 'rotate',
      ...(result.detail ? { detail: result.detail } : {}),
    });
    return c.redirect(`/admin/plugins-manage/${id}/edit?flash=${enrollFlash('rotate-connect', result)}`);
  }
  return c.redirect(`/admin/plugins-manage/${id}/edit?flash=secret-rotated`);
});

pluginsManageRoutes.post('/plugins-manage/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const mutation = await preparePluginRegistrationMutation(c);
  if (!mutation.row(id)) return c.notFound();
  const { input, error, raw } = readForm(await c.req.formData(), !!c.env.PLUGIN_VIEWS_BUCKET, !!c.env.PLUGIN_LOCAL_VIEWS);
  if (!input) return renderPage(c, pluginFormPage, { isNew: false, id, ...raw, error: error ?? undefined });
  try {
    await mutation.update(id,input);
  } catch (error) {
    if (error instanceof PluginRegistrationConflictError) return renderPage(c, pluginFormPage, { isNew: false, id, ...raw, error: error.message });
    throw error;
  }
  return c.redirect('/admin/plugins-manage');
});

pluginsManageRoutes.post('/plugins-manage/:id/toggle', async (c) => {
  const id = Number(c.req.param('id'));
  const mutation = await preparePluginRegistrationMutation(c);
  if (!mutation.row(id)) return c.notFound();
  await mutation.toggle(id);
  return c.redirect('/admin/plugins-manage');
});

/**
 * Re-approves a plugin's identity after its manifest id changed.
 *
 * A changed id is either a rename or a takeover, and the CMS cannot tell them
 * apart — so the plugin stays unresolved until an admin says which it is. The
 * capabilities the previous identity held are NOT carried over: asset,
 * page-type and file-prefix approvals were granted to that id and must be
 * granted again deliberately. Host-held state moves, because it is the
 * plugin's data rather than a privilege.
 */
pluginsManageRoutes.post('/plugins-manage/:id/identity', async (c) => {
  const id = Number(c.req.param('id'));
  const result = await mutatePluginApproval(c, {id, action:'plugin.identity.approve'});
  if (result === 'missing') return c.notFound();
  return c.redirect(`/admin/plugins-manage/${id}/edit?flash=${result === 'unreachable' ? 'identity-unreachable' : result}`);
});

pluginsManageRoutes.post('/plugins-manage/:id/delete', async (c) => {
  const id = Number(c.req.param('id'));
  const mutation = await preparePluginRegistrationMutation(c);
  if (!mutation.row(id)) return c.notFound();
  // Use the captured pin even when disabled/offline. Unpinned legacy rows
  // remove only their registry entry; do not infer ownership from a live URL.
  const pin = await getIdentityForRow(c.env.DB, id);
  await mutation.remove(id);
  // Unregistering releases the manifest id, so the credits its creator
  // supplied are forfeited — a Worker that later claims the id inherits
  // nothing. Inert when no credits feature is installed.
  if (pin) {
    await callFeatureService('credits', 'forfeit-plugin-wallet', c.env, {
      contributorId: pin.manifest_id,
      createdBy: String(c.get('user').sub),
    });
  }
  return c.redirect('/admin/plugins-manage');
});

// ── Asset approvals ────────────────────────────────────────────────────────
// A plugin's manifest only *declares* candidate JS/CSS files (PluginManifest.
// assets); nothing runs in CMS chrome until an admin explicitly approves a
// path here, pinning its content hash. See utils/plugin-assets.ts.

async function resolvedPluginFor(env: Env, id: number, announce = false) {
  const row = await getPlugin(env.DB, id);
  if (!row) return null;
  const resolved = (await getPlugins(env)).find((plugin) => plugin.binding === row.url);
  if (announce) {
    recordMetadataReads('plugin.registry-read', 'plugins', [row.id]);
    const identity = (await listIdentityApprovals(env.DB)).find(identity => identity.plugin_row_id === id);
    recordMetadataReads('plugin.identity-read', 'plugin_identity_approvals', identity ? [id] : []);
    const sourceId = resolved?.manifest.id ?? identity?.manifest_id;
    if (sourceId) recordContributorReads('plugin.metadata-read', [sourceId]);
  }
  return { row, resolved };
}

pluginsManageRoutes.get('/plugins-manage/:id/assets', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id, true);
  if (!found) return c.notFound();
  const { row, resolved } = found;
  if (!resolved) {
    return renderPage(c, pluginAssetsPage, {
      pluginId: id,
      pluginLabel: row.label || row.url,
      unreachable: true,
      assets: [],
      flash: c.req.query('flash') ?? undefined,
    });
  }

  const declared = resolved.manifest.assets ?? [];
  const approvals = new Map((await listApprovals(c.env.DB, resolved.manifest.id)).map((a) => [a.path, a]));
  recordMetadataReads('plugin.asset-approvals-read', 'plugin_asset_approvals', [...approvals.keys()].map(path => `${resolved.manifest.id}:${path}`));

  // Approval inspection fetches manifest-declared resources from the plugin.
  // Gate the exchange before starting any of the parallel requests.
  if (declared.length) {
    try { await auditPluginManagement(c.env, resolved.manifest.id, 'asset-inspect', contextActor(c)); }
    catch { return auditUnavailable(c); }
  }

  const assets = await Promise.all(declared.map(async (asset) => {
    const approval = approvals.get(asset.path);
    let currentIntegrity: string | null = null;
    let fetchError = false;
    try {
      const upstream = await resolved.fetcher.fetch(`${PLUGIN_ORIGIN}${asset.path}`);
      if (upstream.ok) currentIntegrity = await computeIntegrity(await limitedBytes(upstream));
      else fetchError = true;
    } catch {
      fetchError = true;
    }
    const approved = !!approval;
    const drifted = approved && currentIntegrity !== null && currentIntegrity !== approval.integrity;
    return {
      path: asset.path,
      label: asset.label || asset.path,
      approved,
      drifted,
      fetchError,
      approvedBy: approval?.approved_by ?? '',
      integrity: approval?.integrity ?? '',
      approveAction: `/admin/plugins-manage/${id}/assets/approve`,
      revokeAction: `/admin/plugins-manage/${id}/assets/revoke`,
    };
  }));

  return renderPage(c, pluginAssetsPage, {
    pluginId: id,
    pluginLabel: resolved.manifest.name || row.label || row.url,
    unreachable: false,
    assets,
    flash: c.req.query('flash') ?? undefined,
  });
});

// Keep each route and its action explicit. Bulk approvals have no form body.
async function personalGrantDenied(c: AppContext, action: string, key?: string | null) {
  if (action !== 'plugin.capability.approve' || !key ||
      !(key.startsWith(REVEAL) || key.startsWith(LOOKUP) || key.startsWith(IDENTITY) || key === PUBLISH_CONTACTS)) return false;
  if (await userCan(c, 'pii:reveal')) return false;
  await recordPolicyDenial(c, 'grant_exceeds_authority');
  return true;
}

function approvalHandler(action: PluginApprovalChange['action'], section: 'assets' | 'files' | 'page-types', field?: 'path' | 'prefix' | 'page_type' | 'capability' | 'labels') {
  return async (c: AppContext) => {
    const id = Number(c.req.param('id'));
    const change: PluginApprovalChange = { id, action };
    if (field) {
      const form = await c.req.formData();
      change.key = str(form.get(field));
      if (field === 'page_type') change.access = str(form.get('access'));
    }
    if (await personalGrantDenied(c, action, change.key)) return c.json({ error: 'grant_exceeds_authority' }, 403);
    const result = await mutatePluginApproval(c, change);
    if (result === 'missing' || result === 'unreachable') return c.notFound();
    if (result === 'invalid' && (field || section === 'page-types')) {
      return c.text(section === 'assets' ? 'Unknown asset path' : section === 'files' ? 'Unknown file prefix' : 'Unknown page type access', 400);
    }
    return c.redirect(`/admin/plugins-manage/${id}/${section}?flash=${result}`);
  };
}

pluginsManageRoutes.post('/plugins-manage/:id/assets/approve-all', approvalHandler('plugin.asset.approve_all', 'assets'));
pluginsManageRoutes.post('/plugins-manage/:id/assets/approve', approvalHandler('plugin.asset.approve', 'assets', 'path'));
pluginsManageRoutes.post('/plugins-manage/:id/assets/revoke', approvalHandler('plugin.asset.revoke', 'assets', 'path'));

// ── File-prefix approvals ─────────────────────────────────────────────────
// A manifest only declares candidate host-storage namespaces. Approval is
// explicit and global: an approved prefix also reserves every nested prefix
// from another plugin, so plugins cannot overwrite one another's R2 folders.

pluginsManageRoutes.get('/plugins-manage/:id/files', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id, true);
  if (!found) return c.notFound();
  const { row, resolved } = found;
  if (!resolved) {
    return renderPage(c, pluginFilePrefixesPage, {
      pluginId: id,
      pluginLabel: row.label || row.url,
      unreachable: true,
      prefixes: [],
      flash: c.req.query('flash') ?? undefined,
    });
  }

  const declared = resolved.manifest.filePrefixes ?? [];
  const approvals = new Map((await listFilePrefixApprovals(c.env.DB, resolved.manifest.id)).map((approval) => [approval.prefix, approval]));
  recordMetadataReads('plugin.file-approvals-read', 'plugin_file_prefix_approvals', [...approvals.keys()].map(prefix => `${resolved.manifest.id}:${prefix}`));
  const prefixes = await Promise.all(declared.map(async (prefix) => {
    const approval = approvals.get(prefix);
    const conflict = approval ? null : await findFilePrefixConflict(c.env.DB, resolved.manifest.id, prefix);
    if (conflict) {
      recordMetadataReads('plugin.file-approvals-read', 'plugin_file_prefix_approvals', [`${conflict.plugin_id}:${conflict.prefix}`]);
      recordContributorReads('plugin.conflict-metadata-read', [conflict.plugin_id]);
    }
    return {
      prefix,
      approved: !!approval,
      approvedBy: approval?.approved_by ?? '',
      conflict: !!conflict,
      conflictPluginId: conflict?.plugin_id ?? '',
      approveAction: `/admin/plugins-manage/${id}/files/approve`,
      revokeAction: `/admin/plugins-manage/${id}/files/revoke`,
    };
  }));

  return renderPage(c, pluginFilePrefixesPage, {
    pluginId: id,
    pluginLabel: resolved.manifest.name || row.label || row.url,
    unreachable: false,
    prefixes,
    flash: c.req.query('flash') ?? undefined,
  });
});

pluginsManageRoutes.post('/plugins-manage/:id/files/approve', approvalHandler('plugin.file_prefix.approve', 'files', 'prefix'));
pluginsManageRoutes.post('/plugins-manage/:id/files/revoke', approvalHandler('plugin.file_prefix.revoke', 'files', 'prefix'));

// ── Quota limits ───────────────────────────────────────────────────────────
// A plugin's manifest only *declares* which limits exist (PluginManifest.
// limits). Values are stored in settings. The host enforces page quotas on
// creates; plugins enforce operational limits. See utils/plugin-limits.ts.

function scopeKey(def: NormalizedLimitDef): string {
  if (def.scope === 'per_second') return 'view_strings.sections_plugin_limits.scope_per_second';
  if (def.scope === 'per_parent') return 'view_strings.sections_plugin_limits.scope_per_parent';
  if (def.scope === 'per_pointer') return 'view_strings.sections_plugin_limits.scope_per';
  return 'view_strings.sections_plugin_limits.scope_total';
}

function limitLabel(value: number | null): string {
  return value === null ? '' : String(value);
}

pluginsManageRoutes.get('/plugins-manage/:id/limits', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id, true);
  if (!found) return c.notFound();
  const { row, resolved } = found;
  if (!resolved) {
    return renderPage(c, pluginLimitsPage, {
      pluginId: id,
      pluginLabel: row.label || row.url,
      unreachable: true,
      limits: [],
      saveAction: `/admin/plugins-manage/${id}/limits`,
      flash: c.req.query('flash') ?? undefined,
    });
  }

  const allowed = await limitScopeTypes(c.env.DB, resolved.manifest);
  const defs = declaredLimits(resolved.manifest, allowed);
  const values = await loadLimitValues(c.env, resolved.manifest.id);

  const limits: PluginLimitRow[] = await Promise.all(defs.map(async (def) => {
    const configured = def.key in values;
    const effective = configured ? values[def.key] : def.defaultValue;
    // Scoped usage varies per parent/collection, so only totals are shown here.
    const usageLabel = def.scope === 'total' ? String(await countLimitUsage(c.env.DB, def, null)) : '';
    const usageKey = def.scope === 'per_second'
      ? 'view_strings.sections_plugin_limits.usage_not_counted'
      : def.scope === 'total'
        ? ''
        : 'view_strings.sections_plugin_limits.usage_varies_by_group';
    return {
      key: def.key,
      label: def.label,
      description: def.description,
      pageType: def.pageType ?? '',
      pageTypeKey: def.pageType ? '' : 'view_strings.sections_plugin_limits.email_delivery',
      scopeLabel: '',
      scopeKey: scopeKey(def),
      scopeDetail: def.scope === 'per_pointer' ? def.pointerKey ?? '' : '',
      defaultLabel: limitLabel(def.defaultValue),
      defaultKey: def.defaultValue === null ? 'view_strings.sections_plugin_limits.unlimited' : '',
      effectiveLabel: limitLabel(effective),
      effectiveKey: effective === null ? 'view_strings.sections_plugin_limits.unlimited' : '',
      usesDefault: !configured,
      usageLabel,
      usageKey,
      value: configured && values[def.key] !== null ? String(values[def.key]) : '',
      unlimited: configured && values[def.key] === null,
    };
  }));

  return renderPage(c, pluginLimitsPage, {
    pluginId: id,
    pluginLabel: resolved.manifest.name || row.label || row.url,
    unreachable: false,
    limits,
    saveAction: `/admin/plugins-manage/${id}/limits`,
    flash: c.req.query('flash') ?? undefined,
  });
});

pluginsManageRoutes.post('/plugins-manage/:id/limits', async (c) => {
  const id = Number(c.req.param('id'));
  if(!await mutatePluginSettings(c,id,'limits',await c.req.formData()))return c.notFound();
  return c.redirect(`/admin/plugins-manage/${id}/limits?flash=saved`);
});

// ── Credit costs ───────────────────────────────────────────────────────────
// A plugin's manifest only *declares* which chargeable actions exist
// (PluginManifest.credits). Prices configured here are stored in the settings
// table; the host deducts from the acting user's balance on each action and
// logs every change in credit_ledger. See utils/credits.ts.

function priceLabel(value: number): string {
  return value === 0 ? '' : String(value);
}

interface CreditPricingPayload {
  key: string;
  label: string;
  description: string;
  currency: string;
  currencyKey: string;
  chargeLabel: string;
  chargeKey: string;
  defaultValue: number;
  effectiveValue: number;
  configured: boolean;
  pluginOnly?: boolean;
}

/** The plugin's own wallets — credits its creator supplied — as the credits
 *  feature reports them. Absent when no credits feature is installed. */
type PluginWalletPayload = NonNullable<Parameters<typeof pluginCreditsPage>[1]['wallet']>;

pluginsManageRoutes.get('/plugins-manage/:id/credits', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id, true);
  if (!found) return c.notFound();
  const { row, resolved } = found;
  if (!resolved) {
    return renderPage(c, pluginCreditsPage, {
      pluginId: id,
      pluginLabel: row.label || row.url,
      unreachable: true,
      credits: [],
      wallet: null,
      saveAction: `/admin/plugins-manage/${id}/credits`,
      flash: c.req.query('flash') ?? undefined,
    });
  }

  // Prices come from whoever meters them; with no such feature installed the
  // list is empty and the screen shows a plugin with nothing chargeable.
  const pricing = await callFeatureService<CreditPricingPayload[]>(
    'credits',
    'pricing',
    c.env,
    { contributorId: resolved.manifest.id },
  ) ?? [];
  const credits: PluginCreditRow[] = pricing.map((row) => ({
    key: row.key,
    label: row.label,
    description: row.description,
    currency: row.currency,
    currencyKey: row.currencyKey,
    chargeLabel: row.chargeLabel,
    chargeKey: row.chargeKey,
    chargeDetail: row.chargeLabel,
    defaultLabel: priceLabel(row.defaultValue),
    defaultKey: row.defaultValue === 0 ? 'view_strings.sections_plugin_credits.free' : '',
    effectiveLabel: priceLabel(row.effectiveValue),
    effectiveKey: row.effectiveValue === 0 ? 'view_strings.sections_plugin_credits.free' : '',
    usesDefault: !row.configured,
    value: row.configured ? String(row.effectiveValue) : '',
    pluginOnly: row.pluginOnly === true,
  }));
  const wallet = await callFeatureService<PluginWalletPayload>(
    'credits',
    'plugin-wallet',
    c.env,
    { contributorId: resolved.manifest.id },
  ) ?? null;

  return renderPage(c, pluginCreditsPage, {
    pluginId: id,
    pluginLabel: resolved.manifest.name || row.label || row.url,
    unreachable: false,
    credits,
    wallet,
    saveAction: `/admin/plugins-manage/${id}/credits`,
    flash: c.req.query('flash') ?? undefined,
  });
});

pluginsManageRoutes.post('/plugins-manage/:id/credits', async (c) => {
  const id = Number(c.req.param('id'));
  const form = await c.req.formData();
  for (const [key, raw] of form) {
    if (!key.startsWith('value_') || !String(raw).trim()) continue;
    const price = Number(raw);
    if (!Number.isSafeInteger(price) || price < 0) return c.json({ error: 'invalid_price' }, 400);
  }
  if (!await mutatePluginSettings(c, id, 'pricing', form)) return c.notFound();
  return c.redirect(`/admin/plugins-manage/${id}/credits?flash=saved`);
});

// ── Page type access approvals ─────────────────────────────────────────────
// Manifest readTypes/writeTypes are delegated access requests. They are only
// honored by /__cms after an admin approves the specific plugin/type/access row.

pluginsManageRoutes.get('/plugins-manage/:id/page-types', async (c) => {
  const id = Number(c.req.param('id'));
  const found = await resolvedPluginFor(c.env, id, true);
  if (!found) return c.notFound();
  const { row, resolved } = found;
  const granted = (await capabilityGrants(c, id)).get(id) ?? new Set<string>();
  const taxonomyApproved = granted.has('taxonomy:create');
  if (!resolved) {
    return renderPage(c, pluginPageTypesPage, {
      pluginId: id,
      pluginLabel: row.label || row.url,
      unreachable: true, taxonomyApproved, publishing: publishingRows(undefined, granted, []), lookups: typeRows(LOOKUP, undefined, granted), reveals: typeRows(REVEAL, undefined, granted), identity: typeRows(IDENTITY, undefined, granted), permits: typeRows(PERMIT, undefined, granted),
      definedPageTypes: [],
      definedTaxonomies: [],
      pageTypes: [],
      labelChanges: [],
      flash: c.req.query('flash') ?? undefined,
    });
  }

  const declaredManifest = resolved.requestedManifest ?? resolved.manifest;
  const { readTypes, writeTypes } = requestedPageTypeScopes(declaredManifest.contentTypes);
  const definedPageTypes = Object.entries((resolved.requestedManifest ?? resolved.manifest).contentTypes?.blueprint ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([slug, blueprint]) => ({
      slug,
      fieldCount: Array.isArray(blueprint) ? blueprint.length : 0,
      viewHref: `/admin/page_types/view/${encodeURIComponent(slug)}`,
    }));
  const definedTaxonomies = Object.entries((resolved.requestedManifest ?? resolved.manifest).contentTypes?.taxonomies ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([slug, name]) => ({
      slug,
      name,
      viewHref: `/admin/taxonomies/view/${encodeURIComponent(slug)}`,
    }));
  const pageTypeNames = [...new Set([...readTypes, ...writeTypes])].sort();
  const approvalByKey = pageTypeApprovalIndex(resolved.pageTypeApprovals);

  const pageTypes = pageTypeNames.map((pageType) => {
    const readApproval = approvalByKey.get(`${pageType}:read`);
    const writeApproval = approvalByKey.get(`${pageType}:write`);
    return {
      pageType,
      pageTypeLabel: isPageTypeWildcard(pageType) ? 'All page types' : pageType,
      readDeclared: readTypes.has(pageType),
      writeDeclared: writeTypes.has(pageType),
      readApproved: !!readApproval,
      writeApproved: !!writeApproval,
      readApprovedBy: readApproval?.approved_by ?? '',
      writeApprovedBy: writeApproval?.approved_by ?? '',
      approveReadAction: `/admin/plugins-manage/${id}/page-types/approve`,
      revokeReadAction: `/admin/plugins-manage/${id}/page-types/revoke`,
      approveWriteAction: `/admin/plugins-manage/${id}/page-types/approve`,
      revokeWriteAction: `/admin/plugins-manage/${id}/page-types/revoke`,
    };
  });

  const siteTypes = Object.keys((await resolveCmsConfig(c.env)).blueprint).sort();
  return renderPage(c, pluginPageTypesPage, {
    pluginId: id,
    pluginLabel: (resolved.requestedManifest ?? resolved.manifest).name || row.label || row.url,
    unreachable: false, taxonomyApproved, taxonomyRequested: declaredManifest.capabilities?.includes('taxonomy:create'),
    publishing: publishingRows(declaredManifest, granted, siteTypes),
    lookups: typeRows(LOOKUP, declaredManifest, granted),
    reveals: typeRows(REVEAL, declaredManifest, granted, declaredManifest.capabilities?.includes(REVEAL_ANY) ? siteTypes : []),
    identity: typeRows(IDENTITY, declaredManifest, granted),
    permits: typeRows(PERMIT, declaredManifest, granted),
    definedPageTypes,
    definedTaxonomies,
    pageTypes,
    labelChanges: await pendingLabelChanges(c.env, resolved),
    flash: c.req.query('flash') ?? undefined,
  });
});

/**
 * The publish grants to show: one per thing the plugin asks for or still holds.
 * A publish target cannot say which page types it wants, so each is offered.
 */
function publishingRows(manifest: PluginManifest | undefined, granted: Set<string>, pageTypes: string[]): PluginPublishingRow[] {
  const all = `${PUBLISH_RECEIVE}*`;
  const offered = [
    ...(manifest?.capabilities?.includes(PUBLISH_TRIGGER) ? [PUBLISH_TRIGGER] : []),
    ...(manifest?.publishTarget ? [PUBLISH_CONTACTS, all, ...(granted.has(all) ? [] : pageTypes.map(type => PUBLISH_RECEIVE + type))] : []),
  ];
  return [...new Set([...offered, ...[...granted].filter(capability => capability.startsWith('publish:'))])].map(capability => ({
    capability,
    approved: granted.has(capability),
    pageType: capability.startsWith(PUBLISH_RECEIVE) && capability !== all ? capability.slice(PUBLISH_RECEIVE.length) : '',
  }));
}

/** The grants of one kind the plugin asks for or still holds, one per page type (or, for identity and permits, per detail).
 * `offered` are the page types to list for a plugin that asks for any. */
function typeRows(prefix: string, manifest: PluginManifest | undefined, granted: Set<string>, offered: string[] = []): PluginPublishingRow[] {
  return [...new Set([...manifest?.capabilities ?? [], ...offered.map(type => prefix + type), ...granted])]
    .filter(capability => capability.startsWith(prefix) && isGrantableCapability(capability))
    .map(capability => ({ capability, approved: granted.has(capability), pageType: capability.slice(prefix.length) }));
}

pluginsManageRoutes.post('/plugins-manage/:id/capabilities/approve', approvalHandler('plugin.capability.approve', 'page-types', 'capability'));
pluginsManageRoutes.post('/plugins-manage/:id/capabilities/revoke', approvalHandler('plugin.capability.revoke', 'page-types', 'capability'));

pluginsManageRoutes.post('/plugins-manage/:id/capabilities/taxonomy-create/:decision', async c => {
  const id = Number(c.req.param('id'));
  const decision = c.req.param('decision');
  if (decision !== 'approve' && decision !== 'revoke') return c.notFound();
  const result = await mutatePluginApproval(c, { id, action: `plugin.capability.${decision}`, key: 'taxonomy:create' });
  if (result === 'invalid') return c.text('The plugin must request taxonomy creation.', 400);
  if (result !== 'approved' && result !== 'revoked' && result !== 'proposed') return c.notFound();
  return c.redirect(`/admin/plugins-manage/${id}/page-types?flash=${result}`);
});

pluginsManageRoutes.post('/plugins-manage/:id/page-types/approve-all', approvalHandler('plugin.page_type.approve_all', 'page-types'));
pluginsManageRoutes.post('/plugins-manage/:id/page-types/approve', approvalHandler('plugin.page_type.approve', 'page-types', 'page_type'));
pluginsManageRoutes.post('/plugins-manage/:id/page-types/revoke', approvalHandler('plugin.page_type.revoke', 'page-types', 'page_type'));

// A plugin may protect a field more on its own, but not less: see type-rules.ts.
pluginsManageRoutes.post('/plugins-manage/:id/labels/approve', approvalHandler('plugin.labels.approve', 'page-types', 'labels'));

/** After any registry mutation, drop the plugin-list, manifest, and merged-config caches. */
function invalidate(): void {
  clearManifestCache();
  clearConfigCache();
}
