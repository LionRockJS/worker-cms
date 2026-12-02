import { signedNotice } from '../../core/http/notice';
import { requireTrashLifecycle } from '../services';
import { captureContentJobAuthorization } from '../../core/auth/access/access-authorization';
import { pageAccessFilter, pageAccessGuard } from '../../core/auth/access/page-access';
import { featureInstalled } from '../index';
import { abortIf } from '../../core/db/transaction-guard';
// Running a claimed job: replay a recorded admin request, or walk a bulk page
// action one bounded slice at a time, re-queueing itself until the set is done.
//
// The bulk action itself is core (core/pages/bulk-action.ts) — the search
// screen runs the same code inline when this feature is not installed. What
// lives here is the durability: the claim, the cursor, the running totals.

import { coreExtensions } from '../../core/extensions';
import { auditBackgroundReads } from '../../core/compliance/audit/access-log';
import { effectivePermissions, resolveRolePermissions } from '../../core/auth/access/roles';
import type { Env, Permission } from '../../types';
import {
  applyBulkPageAction,
  bulkActionFlash,
  resolveBulkTargetIds,
  BULK_ACTION_PAGE_LIMIT,
  isLocalBulkEdit,
} from '../../core/pages/bulk-action';
import { draftPagesByIds } from '../../core/pages/database/page-queries';
import {
  AdminJobOutcomeUnavailableError,
  claimAdminJob,
  claimedJobBindings,
  claimedJobSql,
  completeAdminJob,
  failAdminJob,
  requeueAdminJob,
  type AdminJobRecord,
  type AdvancedSearchBulkActionPayload,
} from './queue';
import { prepareLocalBulkCheckpoint } from './local-bulk-checkpoint';
import { appendQuery } from '../../core/http/urls';
import { assertRegulatedWritesAllowed } from '../../core/compliance/regulated/writes';

export async function runCmsAdminJob(env: Env, jobId: string): Promise<void> {
  // Keep durable work queued; do not claim it and convert containment into a
  // terminal failure or replay an opaque plugin request.
  assertRegulatedWritesAllowed(env);
  const job = await claimAdminJob(env, jobId);
  if (!job) return;

  let requeued = false;
  try {
    if (!job.user) throw new Error('Job user missing');
    const current = await env.DB.prepare('SELECT email, name, role FROM users WHERE id = ? AND disabled_at IS NULL')
      .bind(job.user.sub).first<{ email: string; name: string; role: string }>();
    if (!current) throw new Error('Job user no longer exists');
    job.user = { ...job.user, ...current };
    if (job.type === 'plugin_admin_action') {
      await runPluginAdminActionJob(env, job);
    } else if (job.type === 'advanced_search_bulk_action') {
      requeued = await runAdvancedSearchBulkActionJob(env, job);
    } else {
      throw new Error(`Unsupported admin job type ${job.type}`);
    }
  } catch (error) {
    // An outcome write can fail after the job has already affected a destination.
    if (error instanceof AdminJobOutcomeUnavailableError) throw error;
    await failAdminJob(env, job, error);
    console.error(`[cms] admin job ${job.id} failed`, error);
  }
  if (requeued) {
    if (env.ADMIN_JOBS_QUEUE) await env.ADMIN_JOBS_QUEUE.send({ kind: 'cms_admin_job', jobId: job.id });
    else await runCmsAdminJob(env, job.id);
  }
}

function claimGuard(env: Env, job: AdminJobRecord) {
  return abortIf(env, `NOT EXISTS (SELECT 1 FROM admin_jobs WHERE id = ? AND type = ?
    AND plugin_id IS ? AND method IS ? AND path IS ? AND content_type IS ?${claimedJobSql})`,
  [job.id, job.type, job.pluginId, job.method, job.path, job.contentType, ...claimedJobBindings(job)]);
}

async function runPluginAdminActionJob(env: Env, job: AdminJobRecord): Promise<void> {
  if (!job.pluginId || !job.method || !job.path || !job.user) throw new Error('Admin job is missing plugin request data');

  const run = coreExtensions().runPluginAction;
  if (!run) throw new Error('Plugin admin actions require the plugin platform');

  await auditBackgroundReads(env, [{ action: 'job.plugin-disclosure', kind: 'table', key: 'admin_jobs',
    targetType: 'admin_job', ids: [job.id], count: 1, eventClass: 'export',
    detail: { job_id: job.id, destination: job.pluginId, phase: 'intent' },
  }, { action: 'job.plugin-disclosure', kind: 'plugin', key: job.pluginId, targetType: 'plugin', ids: [job.pluginId], count: 1,
    eventClass: 'export', detail: { job_id: job.id, destination: job.pluginId, phase: 'intent' },
  }, { action: 'user.job-disclosure', kind: 'table', key: 'users', targetType: 'users', ids: [job.user.sub], count: 1,
    eventClass: 'export', detail: { job_id: job.id, destination: job.pluginId, phase: 'intent' },
  }], { userId: job.user.sub, roles: job.user.role, sessionSid: job.user.sid ?? null, via: null });

  const user = job.user;
  const result = await run(env, {
    pluginId: job.pluginId,
    method: job.method,
    path: job.path,
    contentType: job.contentType,
    body: job.body,
    async beforeDispatch(permissions, destinationChecks) {
      const { authorization, delegationGuard } = await captureContentJobAuthorization(env, user, claimGuard(env, job), 'plugin:access');
      if (!authorization.allowed || (!authorization.admin &&
        (!permissions.length || permissions.some(permission => !authorization.permissions.has(permission as Permission))))) {
        throw new Error('Job plugin permission revoked');
      }
      await env.DB.batch([delegationGuard, authorization.guard(), ...destinationChecks]);
    },
    user: {
      sub: job.user.sub,
      email: job.user.email,
      name: job.user.name,
      role: job.user.role,
    },
    operationId: `job:${job.id}`,
  });

  await completeAdminJob(env, job, result.status, result.location);
}

async function runAdvancedSearchBulkActionJob(env: Env, job: AdminJobRecord): Promise<boolean> {
  if (!job.user) throw new Error('Admin job is missing user data');
  let input = parseAdvancedSearchBulkActionJob(job.body);
  if ((input.action === 'publish' || input.action === 'unpublish') && !featureInstalled('publish')) {
    throw new Error('Publishing is unavailable in this build');
  }
  const required: Permission = input.action === 'publish' || input.action === 'unpublish' ? 'content:publish'
    : input.action === 'delete' ? 'content:delete' : 'content:write';
  const current = await env.DB.prepare('SELECT role FROM users WHERE id = ? AND disabled_at IS NULL')
    .bind(job.user.sub).first<{ role: string }>();
  if (current?.role !== job.user.role ||
      !effectivePermissions(await resolveRolePermissions(env, true), current.role).has(required)) {
    throw new Error('Job permission revoked');
  }

  if (input.action === 'delete') requireTrashLifecycle();

  const access = pageAccessFilter(job.user, 'write', 'p.uuid', true);
  if (input.scope === 'all' && !input.resolvedAll) {
    input = {
      ...input,
      ids: await resolveBulkTargetIds(env, {
        pageTypes: input.pageTypes,
        criteria: input.criteria,
        operator: input.operator,
        status: input.status,
        revealSensitive: effectivePermissions(await resolveRolePermissions(env, true), current.role).has('pii:reveal'),
      }, { userId: job.user.sub, roles: job.user.role, sessionSid: job.user.sid ?? null, via: null }, access),
      cursor: 0,
      resolvedAll: true,
    };
  }

  const cursor = Math.max(0, input.cursor ?? 0);
  const pageIds = input.ids.slice(cursor, cursor + BULK_ACTION_PAGE_LIMIT);
  const byType = new Map<string, string[]>();
  for (const page of await draftPagesByIds(env.DB, pageIds, access)) {
    const key = page.page_type ?? 'default';
    const ids = byType.get(key) ?? [];
    ids.push(String(page.id)); byType.set(key, ids);
  }
  await auditBackgroundReads(env, [...byType].map(([key, ids]) => ({
    action: 'page.job-read', kind: 'page_type', key, targetType: 'page', ids, count: ids.length,
    detail: { job_id: job.id, operation: input.action },
  })), { userId: job.user.sub, roles: job.user.role, sessionSid: job.user.sid ?? null, via: null });
  const nextCursor = cursor + pageIds.length;
  const user = job.user;
  const lease = {
    id: job.id, attempt: job.attempts,
    guard: claimGuard(env, job),
    async authorizePublication(uuids: string[]) {
      const { authorization, delegationGuard } = await captureContentJobAuthorization(env, user, claimGuard(env, job), 'content:publish');
      if (!authorization.allowed) throw new Error('Job publication permission revoked');
      await env.DB.batch([delegationGuard, authorization.guard(), pageAccessGuard(env, user, uuids, true)]);
    },
  };
  const options = { targetTagIds: input.targetTagIds, searchText: input.searchText, replacementText: input.replacementText };
  if (isLocalBulkEdit(input.action)) {
    let checkpoint: Awaited<ReturnType<typeof prepareLocalBulkCheckpoint>> | undefined;
    try {
      await applyBulkPageAction(env, user, input.action, pageIds, options, { job: { ...lease, async checkpoint(changed, dataClass) {
        checkpoint = await prepareLocalBulkCheckpoint(env, job, user, input, cursor, nextCursor, changed, dataClass);
        return checkpoint.statements;
      } } });
    } catch (error) {
      // An acknowledgement can be lost after the page edit and checkpoint commit.
      if (!checkpoint || !await checkpoint.committed()) throw error;
    }
    if (!checkpoint) throw new Error('Local job checkpoint missing');
    return checkpoint.queued;
  }
  const outcome = await applyBulkPageAction(env, user, input.action, pageIds, options, { job: lease });
  const updated = (input.updated ?? 0) + outcome.updated;
  const refused = (input.refused ?? 0) + outcome.refused;
  const failedTargets = Array.from(new Set([...(input.failedTargets ?? []), ...outcome.failedTargets]));

  if (nextCursor < input.ids.length) {
    const nextInput: AdvancedSearchBulkActionPayload = {
      ...input,
      cursor: nextCursor,
      updated,
      refused,
      failedTargets,
    };
    return requeueAdminJob(env, job, JSON.stringify(nextInput));
  }

  await completeAdminJob(env, job, 200, appendQuery(
    input.returnTo,
    await signedNotice(env.JWT_SECRET, job.user.sub, bulkActionFlash(input.action, updated, refused, failedTargets)),
  ));
  return false;
}

function parseAdvancedSearchBulkActionJob(body: string | null): AdvancedSearchBulkActionPayload {
  const value = body ? JSON.parse(body) as Partial<AdvancedSearchBulkActionPayload> : null;
  if (!value || typeof value !== 'object') throw new Error('Admin job is missing bulk action payload');
  if (value.action !== 'publish' && value.action !== 'unpublish' && value.action !== 'delete' && value.action !== 'add_tag' && value.action !== 'remove_tag' && value.action !== 'replace_text') {
    throw new Error('Admin job has invalid bulk action');
  }
  const scope = value.scope === 'all' ? 'all' : 'selected';
  const ids = Array.isArray(value.ids)
    ? value.ids.filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
    : [];
  const pageTypes = Array.isArray(value.pageTypes)
    ? value.pageTypes.filter((pageType): pageType is string => typeof pageType === 'string' && pageType.length > 0)
    : [];
  const criteria = Array.isArray(value.criteria) ? value.criteria : [];
  const operator = value.operator === 'OR' || value.operator === 'NOT' ? value.operator : 'AND';
  const status = value.status === 'draft'
    || value.status === 'scheduled'
    || value.status === 'live'
    || value.status === 'ended'
    ? value.status
    : undefined;
  const targetTagIds = Array.isArray(value.targetTagIds)
    ? value.targetTagIds.filter((tagId): tagId is number => typeof tagId === 'number' && Number.isInteger(tagId) && tagId > 0)
    : [];
  const searchText = typeof value.searchText === 'string' ? value.searchText : '';
  const replacementText = typeof value.replacementText === 'string' ? value.replacementText : '';
  if (value.action === 'replace_text' && !searchText) throw new Error('Admin job is missing search text');
  if (searchText.length > 5000 || replacementText.length > 5000) throw new Error('Admin job replacement text is too long');
  const returnTo = typeof value.returnTo === 'string' && value.returnTo.startsWith('/admin')
    ? value.returnTo
    : '/admin/advanced-search';
  const cursor = typeof value.cursor === 'number' && Number.isFinite(value.cursor) ? Math.max(0, value.cursor) : 0;
  const updated = typeof value.updated === 'number' && Number.isFinite(value.updated) ? Math.max(0, value.updated) : 0;
  const refused = typeof value.refused === 'number' && Number.isFinite(value.refused) ? Math.max(0, value.refused) : 0;
  const failedTargets = Array.isArray(value.failedTargets)
    ? value.failedTargets.filter((target): target is string => typeof target === 'string' && target.length > 0)
    : [];
  const resolvedAll = value.resolvedAll === true;
  if (scope === 'all' && !pageTypes.length) throw new Error('Admin job is missing page types');
  return { action: value.action, scope, ids, pageTypes, criteria, operator, status, targetTagIds, searchText, replacementText, returnTo, resolvedAll, cursor, updated, refused, failedTargets };
}
