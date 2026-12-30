// ============================================================
// W4b R5b/R5c: look up and reconcile uncertain publication operations
// (docs/audit/plans/w4b-r5-operation-contract-2026-12-01.md).
//
// Lookup asks the destination which operation last wrote each target
// (PublishAdapter.operationMarkers). Reconciliation never replays the stored
// request: it rechecks the actor's authority and re-sends the target's CURRENT
// state through the ordinary publish path (approvals, classification and
// regulated gates included) under the same operation id. Targets a later
// operation has touched belong to that operation and are left alone. So are
// pages saved since: nobody decided to publish what the draft holds now.
// ============================================================

import type { AuditActor, Env, Page } from '../../types';
import type { PublishAdapter } from '../../contracts/publish';
import {
  recordOperationOutcome, resolveOperation, supersededTargets, uncertainOperations,
  type OperationRecord, type OperationResolution,
} from '../../core/compliance/operations/external-operations';
import { isUuid, uuidRefs } from '../../core/db/uuid-refs';
import { buildRolePermissions, effectivePermissions } from '../../core/auth/access/roles';
import { announceConfirmed } from './announcements';
import {
  getPublishAdapters, publishPagesToTargets, publishTagsToTargets, removeTagFromTargets, unpublishPagesFromTargets,
} from './index';

/** Tag operations stored before tags were named by uuid hold draft ids. An id
 *  stays when its tag is gone: the published row then still has that id. */
async function tagUuids(env: Env, targets: string[]): Promise<string[]> {
  const ids = targets.filter((target) => /^\d+$/.test(target));
  if (!ids.length) return targets;
  const { results } = await env.DB.prepare('SELECT CAST(id AS TEXT) AS id, uuid FROM tags WHERE CAST(id AS TEXT) IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids)).all<{ id: string; uuid: string }>();
  const uuids = new Map(results.map((row) => [row.id, row.uuid]));
  return targets.map((target) => uuids.get(target) ?? target);
}

const draftPagesByUuids = async (env: Env, uuids: string[]): Promise<Page[]> =>
  (await env.DB.prepare('SELECT * FROM pages WHERE uuid IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(uuids)).all<Page>()).results;

/** Same cap as the audit outbox; after it an operator decides. */
export const MAX_RECONCILE_ATTEMPTS = 8;

const KINDS = {
  'publish.page': { item: 'page', removal: false },
  'publish.unpublish': { item: 'page', removal: true },
  'publish.tags': { item: 'tag', removal: false },
  'publish.remove-tag': { item: 'tag', removal: true },
} as const;
type ReconcilableKind = keyof typeof KINDS;

export type LookupResult =
  | { result: 'applied' | 'superseded' | 'unknown'; missing: [] }
  | { result: 'absent'; missing: string[] };

/** Whether each target holds this operation's effect, a later operation's, or neither. */
export async function lookupOperation(env: Env, operation: OperationRecord, adapter: PublishAdapter | undefined): Promise<LookupResult> {
  const kind = KINDS[operation.kind as ReconcilableKind];
  if (!kind || !adapter?.operationMarkers) return { result: 'unknown', missing: [] };
  const targets = kind.item === 'tag' ? await tagUuids(env, operation.targets) : operation.targets;
  const markers = await adapter.operationMarkers(kind.item, targets);
  const later = await supersededTargets(env, { ...operation, targets });
  const landed = (target: string) => (kind.removal ? !markers.has(target) : markers.get(target) === operation.id);
  const pending = targets.filter((target) => !landed(target));
  if (!pending.length) return { result: 'applied', missing: [] };
  const missing = pending.filter((target) => !later.has(target));
  return missing.length ? { result: 'absent', missing } : { result: 'superseded', missing: [] };
}

/** The recorded actor, if it may still publish. Withdrawals only remove data and need no grant. */
async function currentActor(env: Env, operation: OperationRecord, removal: boolean): Promise<AuditActor | 'withheld' | 'manual'> {
  const { userId, via } = operation.actor;
  if (userId === null) {
    // Service actors carry no session; plugin-asserted publication goes to an operator.
    return via?.startsWith('system:') ? { userId: null, roles: null, sessionSid: null, via } : 'manual';
  }
  if (!/^\d+$/.test(userId)) return 'manual';
  const [users, roles, grants] = await env.DB.batch([
    env.DB.prepare('SELECT role FROM users WHERE disabled_at IS NULL AND id = ?').bind(userId),
    env.DB.prepare('SELECT name FROM roles ORDER BY name'),
    env.DB.prepare('SELECT role, permission FROM role_permissions ORDER BY role, permission'),
  ]);
  const user = users.results[0] as { role: string } | undefined;
  if (!user) return removal ? { userId, roles: null, sessionSid: null, via: 'system:reconcile' } : 'withheld';
  const permissions = effectivePermissions(buildRolePermissions(roles.results as Array<{ name: string }>,
    grants.results as Array<{ role: string; permission: string }>), user.role);
  if (!removal && !permissions.has('content:publish')) return 'withheld';
  return { userId, roles: user.role, sessionSid: null, via: 'system:reconcile' };
}

export type ReconcileOutcome = OperationResolution | 'withheld' | 'retry' | 'manual' | 'unknown' | 'capped';

/** Look up one uncertain operation and resolve, re-apply or leave it. */
export async function reconcileOperation(env: Env, operation: OperationRecord, adapters?: PublishAdapter[]): Promise<ReconcileOutcome> {
  if (operation.state !== 'uncertain') return 'unknown';
  const adapter = (adapters ?? await getPublishAdapters(env)).find(({ id }) => id === operation.destination);
  const lookup = await lookupOperation(env, operation, adapter);
  if (lookup.result === 'unknown') return 'unknown';
  const announce = async () => {
    if (operation.kind === 'publish.page') await announceConfirmed(env, operation.targets, { ...operation.actor, roles: null, sessionSid: null });
  };
  if (lookup.result !== 'absent') {
    const resolution = lookup.result === 'superseded' ? 'superseded' : operation.attempts > 1 ? 'reapplied' : 'confirmed';
    await resolveOperation(env, operation.id, resolution);
    if (resolution !== 'superseded') await announce();
    return resolution;
  }
  if (operation.attempts >= MAX_RECONCILE_ATTEMPTS) return 'capped';

  const kind = KINDS[operation.kind as ReconcilableKind];
  const actor = await currentActor(env, operation, kind.removal);
  if (actor === 'manual') return 'manual';
  if (actor === 'withheld') {
    await recordOperationOutcome(env, operation, 'withheld');
    return 'withheld';
  }
  const scope = { adapterId: operation.destination, operationId: operation.id };
  const ids = lookup.missing;
  const withheld = async () => {
    await recordOperationOutcome(env, operation, 'withheld');
    return 'withheld' as const;
  };
  let failed: boolean;
  let targets = operation.targets;
  if (operation.kind === 'publish.page') {
    const drafts = await draftPagesByUuids(env, ids);
    const pages = drafts.filter((page) => page.updated_at <= operation.createdAt);
    if (!pages.length) {
      const resolution = drafts.length ? 'superseded' : 'abandoned';
      await resolveOperation(env, operation.id, resolution);
      return resolution;
    }
    targets = targets.filter((uuid) => !ids.includes(uuid) || pages.some((page) => page.uuid === uuid));
    const outcome = await publishPagesToTargets(env, pages, actor, undefined, scope);
    // A plugin that is away can come back, so its page types are tried again.
    if (outcome.refusedRules) return 'retry';
    // Regulated pages, submission mirrors and write containment are refusals, not failures to retry.
    if (!outcome.published.length && outcome.refused.length) return withheld();
    failed = outcome.failures.length > 0 || outcome.published.length === 0;
  } else if (operation.kind === 'publish.unpublish') {
    failed = (await unpublishPagesFromTargets(env, ids.map((uuid) => ({ uuid })), actor, undefined, scope)).failures.length > 0;
  } else if (operation.kind === 'publish.tags') {
    const draftId = await uuidRefs(env.DB, 'tags', ids);
    const outcome = await publishTagsToTargets(env, ids.map((ref) => Number(draftId(ref))), actor, scope);
    if (outcome.refused) return withheld();
    if (!outcome.count) {
      await resolveOperation(env, operation.id, 'abandoned');
      return 'abandoned';
    }
    failed = outcome.failures.length > 0;
  } else {
    const [ref] = ids;
    failed = (await removeTagFromTargets(env, isUuid(ref) ? null : Number(ref), actor, scope, isUuid(ref) ? ref : undefined)).failures.length > 0;
  }
  if (failed) return 'retry';
  // The send reported done; confirm at the destination before closing it.
  const confirmed = await lookupOperation(env, { ...operation, targets, attempts: operation.attempts + 1 }, adapter);
  if (confirmed.result === 'applied' || confirmed.result === 'superseded') {
    await resolveOperation(env, operation.id, confirmed.result === 'superseded' ? 'superseded' : 'reapplied');
    if (confirmed.result === 'applied') await announce();
    return confirmed.result === 'superseded' ? 'superseded' : 'reapplied';
  }
  await recordOperationOutcome(env, operation, 'uncertain');
  return 'retry';
}

/** Cron step: reconcile up to `limit` uncertain publication operations. */
export async function reconcileOperations(env: Env, limit = 20): Promise<Partial<Record<ReconcileOutcome, number>>> {
  const operations = (await uncertainOperations(env, limit, 'publish.%')).filter(({ kind }) => kind in KINDS);
  const counts: Partial<Record<ReconcileOutcome, number>> = {};
  if (!operations.length) return counts;
  const adapters = await getPublishAdapters(env);
  for (const operation of operations) {
    let outcome: ReconcileOutcome;
    try {
      outcome = await reconcileOperation(env, operation, adapters);
    } catch (error) {
      console.error(`external operation ${operation.id} reconciliation failed`, error);
      outcome = 'retry';
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}

