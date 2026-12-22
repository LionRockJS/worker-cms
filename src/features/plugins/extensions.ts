import { currentActingUser, pluginActingToken } from './acting-user';
import { recordOperationOutcome, recordOperationSent, type ExternalOperation } from '../../core/compliance/operations/external-operations';
import { abortIf } from '../../core/db/transaction-guard';
import { effectivePermissions, resolveRolePermissions, splitRoles } from '../../core/auth/access/roles';
// The plugin platform's implementations of core's extension points.
//
// Importing this module registers them. Core calls whatever is registered and
// does nothing when the platform is absent, which is what makes the platform
// droppable: nothing in core/ names it.

import {
  registerCoreExtensions,
  type ContentTypeContributorInfo,
  type ContributedContentTypes,
  type ContributedNavItem,
  type ContributedLimitSummary,
  type ContributedPermission,
  type ImportExportHrefs,
  type ApiCallerIdentity,
  type EditorScript,
  type EditViewContext,
  type PageCreateCandidate,
  type ReadViewContext,
} from '../../core/extensions';
import type { PublishLectRule, PublishPluginTarget } from '../../contracts/publish';
import { flattenMessages } from '../../core/i18n';
import type { AppContext } from '../../core/http/context';
import type { Env, JWTPayload } from '../../types';
import { allPluginPermissions, getPlugins, pluginAutoPublishesPageType, pluginById, pluginNav, PLUGIN_ORIGIN, PLUGIN_PREFIX } from './registry';
import { approvedUserEmail, pluginTenantId, pluginUserHeader, pluginUserPermissions, setPluginAuthHeaders } from './proxy';
import { deliverHooks } from './hooks';
import { checkCreateLimits, createCandidate, effectiveLimitsForPlugin, limitViolationMessage } from './limits';
import { importExportHrefs } from './import-export';
import { pluginEditorScripts, pluginEditView, pluginNewView, pluginReadView } from './edit-view';
import { viewsFor } from './views';
import { listPlugins } from './store';
import { approvedCapabilities, PUBLISH_CONTACTS, receives } from './capabilities';
import { authenticatePlugin } from './api/auth';
import { snapshotPluginCredential } from './evidence-common';
import { recordContributorReads } from '../../core/compliance/audit/access-log';
import { parseSensitiveFields, type SensitiveFieldMap } from '../../core/compliance/field-crypto/sensitive-fields';

registerCoreExtensions({
  async pluginPublishTargets(env: Env): Promise<PublishPluginTarget[]> {
    const targets: PublishPluginTarget[] = [];
    for (const plugin of (await getPlugins(env)).filter((candidate) => candidate.manifest.publishTarget)) {
      if (!plugin.secret) {
        console.error(`Plugin ${plugin.manifest.id} declares publishTarget but has no secret configured`);
        continue;
      }
      const id = plugin.manifest.id;
      const registration = plugin.registration;
      if (!registration) continue;
      const recipient = JSON.stringify([registration.uuid, plugin.binding]);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(recipient));
      const suffix = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      const approved = await approvedCapabilities(env, id);
      targets.push({
        id,
        approvalKey: `plugin:${id}:${suffix}`,
        accepts: (pageType) => receives(approved, pageType),
        hidesContacts: !approved.has(PUBLISH_CONTACTS),
        async send(path, body, operationId) {
          const current = await pluginById(env, id);
          if (!current?.secret || !current.manifest.publishTarget ||
              current.registration?.uuid !== registration.uuid || current.binding !== plugin.binding) {
            throw new Error('Publish plugin is no longer available');
          }
          const headers = new Headers({ 'content-type': 'application/json' });
          setPluginAuthHeaders(headers, current.secret, pluginTenantId(env));
          // W4b R5 (D3): lets a plugin recognise a retry of the same operation.
          if (operationId) headers.set('x-cms-operation-id', operationId);
          return current.fetcher.fetch(`${PLUGIN_ORIGIN}${PLUGIN_PREFIX}${path}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
          });
        },
      });
    }
    return targets;
  },

  async contentTypes(env: Env): Promise<ContributedContentTypes[]> {
    return (await getPlugins(env))
      .filter(plugin => !!plugin.manifest.contentTypes)
      .map(plugin => ({ ...plugin.manifest.contentTypes!, auditContributorId: plugin.manifest.id }));
  },

  async sidebarNav(env: Env): Promise<ContributedNavItem[]> {
    return pluginNav(env);
  },

  async localeCatalog(env: Env, localeCode: string): Promise<Record<string, string>> {
    const plugins = (await getPlugins(env)).filter((plugin) => plugin.manifest.i18n === true);
    recordContributorReads('plugin.locale-metadata-read', plugins.map(plugin => plugin.manifest.id));
    return pluginBundledCatalog(plugins.map(plugin => plugin.fetcher), localeCode);
  },

  /**
   * A rule is honored only when the declaring plugin also owns the type's
   * blueprint, so a plugin cannot thin out pages it does not own. First
   * declaration wins on (unexpected) overlap.
   */
  async lectRules(env: Env): Promise<Record<string, PublishLectRule>> {
    const rules: Record<string, PublishLectRule> = {};
    for (const plugin of await getPlugins(env)) {
      const declared = plugin.manifest.contentTypes?.publishLect ?? {};
      const owned = plugin.manifest.contentTypes?.blueprint ?? {};
      for (const [pageType, rule] of Object.entries(declared)) {
        if (!Object.hasOwn(owned, pageType)) continue;
        if (!Object.hasOwn(rules, pageType)) rules[pageType] = rule;
      }
    }
    return rules;
  },

  /** Same ownership rule as lectRules: only types the plugin's blueprint owns. */
  async sensitiveFields(env: Env): Promise<SensitiveFieldMap> {
    const declarations: SensitiveFieldMap = {};
    for (const plugin of await getPlugins(env)) {
      const owned = plugin.manifest.contentTypes?.blueprint ?? {};
      const declared = parseSensitiveFields(plugin.manifest.contentTypes?.sensitiveFields);
      for (const [pageType, declaration] of Object.entries(declared)) {
        if (!Object.hasOwn(owned, pageType)) continue;
        if (!Object.hasOwn(declarations, pageType)) declarations[pageType] = declaration;
      }
    }
    return declarations;
  },

  async notifyPageEvent(env, user: JWTPayload | undefined, event, pages, actor): Promise<void> {
    await deliverHooks(env, user, event, pages, actor);
  },

  /** Replays a queued admin request against the plugin that owns it. */
  async runPluginAction(env: Env, job): Promise<{ status: number; location: string | null }> {
    const plugin = await pluginById(env, job.pluginId);
    if (!plugin) throw new Error(`Plugin ${job.pluginId} is not available`);
    if (!plugin.secret) throw new Error(`Plugin ${job.pluginId} has no secret configured`);

    const roleMap = await resolveRolePermissions(env, true);
    const permissions = await pluginUserPermissions(env, plugin.manifest, job.user.role);
    if (!splitRoles(job.user.role).includes('admin')) {
      const granted = effectivePermissions(roleMap, job.user.role);
      if (!granted.has('plugin:access') || !permissions.length) throw new Error('Job plugin permission revoked');
    }
    const registration = plugin.registration;
    if (!registration) throw new Error('Job plugin registration unavailable');
    await job.beforeDispatch(permissions, [abortIf(env, `NOT EXISTS (SELECT 1 FROM plugins p
      JOIN plugin_identity_approvals i ON i.plugin_row_id = p.id
      WHERE p.id = ? AND p.uuid = ? AND p.url = ? AND p.enabled = 1 AND COALESCE(p.secret, '') = ?
        AND i.manifest_id = ?)`, [registration.id, registration.uuid, plugin.binding, plugin.apiSecret, job.pluginId])]);
    const headers = new Headers();
    headers.set('x-cms-user', pluginUserHeader(job.user, permissions, effectivePermissions(roleMap, job.user.role).has('pii:reveal'),
      await pluginActingToken(env, job.pluginId, job.user, { background: true }), await approvedUserEmail(env, plugin, job.user)));
    setPluginAuthHeaders(headers, plugin.secret, pluginTenantId(env));
    headers.set('x-cms-background-job', '1');
    if (job.contentType) headers.set('content-type', job.contentType);

    // W4b R4: one operation per job, reused by every retry of it, so the
    // plugin can recognise a repeat and an uncertain dispatch reaches an operator.
    const operation: ExternalOperation | null = job.operationId ? {
      id: job.operationId, kind: 'plugin.dispatch', destination: `plugin:${job.pluginId}`,
      targets: [job.operationId.replace(/^job:/, '')], actor: { userId: String(job.user.sub), via: null }, dataClass: 'none',
    } : null;
    if (operation) {
      headers.set('x-cms-operation-id', operation.id);
      await recordOperationSent(env, operation);
    }
    let response: Response;
    try {
      response = await plugin.fetcher.fetch(`${PLUGIN_ORIGIN}${job.path}`, {
        method: job.method,
        headers,
        body: job.method === 'GET' || job.method === 'HEAD' ? undefined : job.body ?? undefined,
        redirect: 'manual',
      });
    } catch (error) {
      if (operation) await recordOperationOutcome(env, operation, 'uncertain').catch(() => {});
      throw error;
    }

    // Response bodies may contain regulated content; status is sufficient for
    // the job failure record, which must not copy that content into logs.
    await response.body?.cancel();
    const failed = response.status < 200 || response.status >= 400;
    if (operation) await recordOperationOutcome(env, operation, failed ? 'uncertain' : 'done').catch(() => {});
    if (failed) throw new Error(`Plugin action returned ${response.status}`);
    return { status: response.status, location: response.headers.get('location') };
  },

  /** CMS assets first, then each active plugin's own view endpoint. */
  viewSource(env: Env): Fetcher {
    return viewsFor(env);
  },

  async contentTypeContributors(env: Env): Promise<ContentTypeContributorInfo[]> {
    const plugins = await getPlugins(env);
    recordContributorReads('plugin.schema-metadata-read', plugins.map(plugin => plugin.manifest.id));
    return plugins.map((plugin) => ({
      name: plugin.manifest.name,
      contentTypes: plugin.manifest.contentTypes,
    }));
  },

  async autoPublishesPageType(env: Env, pageType: string): Promise<boolean> {
    return pluginAutoPublishesPageType(env, pageType);
  },

  async checkCreateLimits(env: Env, candidates: readonly PageCreateCandidate[]): Promise<string | null> {
    const violation = await checkCreateLimits(
      env,
      candidates.map((candidate) => createCandidate(candidate.pageType, candidate.parentId, candidate.lect)),
    );
    return violation ? limitViolationMessage(violation) : null;
  },

  async importExportHrefs(env: Env, pageType?: string): Promise<ImportExportHrefs> {
    return importExportHrefs(env, pageType);
  },

  async contributedPermissions(env: Env): Promise<ContributedPermission[]> {
    const plugins = await getPlugins(env);
    recordContributorReads('plugin.permission-metadata-read', plugins.filter(plugin => plugin.manifest.permissions?.length).map(plugin => plugin.manifest.id));
    return allPluginPermissions(env);
  },

  /** `mode` picks the endpoint: a plugin declares editViews and newViews separately. */
  async pageEditView(c: AppContext, context: EditViewContext): Promise<Response | null> {
    return context.mode === 'new'
      ? pluginNewView(c, context.pageType, context)
      : pluginEditView(c, context.pageType, context);
  },

  async pageEditorScripts(env: Env, pageType: string): Promise<EditorScript[]> {
    return pluginEditorScripts(env, pageType);
  },

  async pageReadView(c: AppContext, context: ReadViewContext): Promise<Response | null> {
    return pluginReadView(c, context.pageType, context);
  },

  async limitSummaries(env: Env): Promise<ContributedLimitSummary[]> {
    const [plugins, records] = await Promise.all([getPlugins(env), listPlugins(env.DB)]);
    const idByUrl = new Map(records.map((record) => [record.url, record.id]));
    const hrefs = (binding: string, section: 'credits' | 'limits') => {
      const id = idByUrl.get(binding);
      return id ? `/admin/plugins-manage/${id}/${section}` : '/admin/plugins-manage';
    };
    const summaries = await Promise.all(plugins.map(async (plugin) => {
      const limits = await effectiveLimitsForPlugin(env, plugin);
      const contributorLabel = plugin.manifest.name || plugin.label || plugin.manifest.id;
      return limits.map((limit) => ({
        contributorId: plugin.manifest.id,
        contributorLabel,
        key: limit.def.key,
        label: limit.def.label,
        description: limit.def.description,
        scope: limit.def.scope,
        pointerKey: limit.def.pointerKey ?? undefined,
        value: limit.value,
        manageHref: hrefs(plugin.binding, 'limits'),
      }));
    }));
    const result = summaries.flat();
    recordContributorReads('plugin.limit-metadata-read', result.map(row => row.contributorId));
    return result;
  },

  async authenticateApiCaller(c: AppContext): Promise<ApiCallerIdentity | Response> {
    const auth = await authenticatePlugin(c);
    return auth instanceof Response ? auth : {
      callerId: auth.pluginId,
      captureMutationAuthority: () => snapshotPluginCredential(c, auth),
    };
  },

  actingUser(c: AppContext): { id: number; verified: boolean } | null {
    return currentActingUser(c);
  },
});

async function pluginBundledCatalog(plugins: Fetcher[], code: string): Promise<Record<string, string>> {
  const catalogs = await Promise.all(plugins.map(async (plugin) => {
    try {
      const response = await plugin.fetch(
        `${PLUGIN_ORIGIN}${PLUGIN_PREFIX}/views/locales/${encodeURIComponent(code)}.json`,
      );
      if (!response.ok) return {};
      return flattenMessages(await response.json());
    } catch {
      return {};
    }
  }));
  return Object.assign({}, ...catalogs);
}
