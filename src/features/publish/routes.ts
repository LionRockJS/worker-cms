import { notice } from '../../core/http/notice';
import { requestPageAllowed } from '../../core/auth/access/page-access';
import { pageIdParam } from '../../core/db/uuid-refs';
import { Hono } from 'hono';
import type { Env, Variables } from '../../types';
import { announcePageEvent } from '../../core/pages/events';
import { appendQuery, safeAdminReturnPath } from '../../core/http/urls';
import { requirePermission } from '../../core/auth/access/guards';
import { requireAdminFormToken } from '../../core/http/admin-form-token';
import { contextActor } from '../../core/compliance/audit/envelope';
import { logAudit } from '../../core/compliance/audit/writers';
import { describeFailures, publishFlash, publishPageToTargets, publishTagsToTargets, unpublishPageFromTargets } from './index';
import { reachedTarget } from '../publication';
import { pullPublishedPageToDraft } from './pull';
import { contentMutationUnavailable } from '../../core/compliance/evidence/pages/draft-content';
import { RegulatedWritesUnavailableError } from '../../core/compliance/regulated/writes';
import { flushReadAudit, ReadAuditUnavailableError, recordTableReads } from '../../core/compliance/audit/access-log';
import { isSubmissionMirror } from './submission-mirrors';
import { changeSubmissionType } from './submission-types';
import { captureAccessAuthorization } from '../../core/auth/access/access-authorization';
import { mutationAuditEvidence } from '../../core/compliance/audit/receipts';
import { classFor } from '../../core/compliance/classification/model';
import { assertRegulatedWritesAllowed } from '../../core/compliance/regulated/writes';
import { latestPublicationApproval, parsePublicationApprovals } from './approvals';
import { abortIf } from '../../core/db/transaction-guard';
import { operationRecord, resolveOperationStatement, uncertainOperations } from '../../core/compliance/operations/external-operations';
import { MAX_RECONCILE_ATTEMPTS, reconcileOperation } from './operations';

export const publishRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

const approvalHeaders = { 'Cache-Control': 'no-store' } as const;

publishRoutes.get('/settings/publication-approvals', requirePermission('menu:manage'), requireAdminFormToken, async c => {
  try {
    const authority = await captureAccessAuthorization(c.env, c.get('user'), 'menu:manage');
    if (!authority.allowed || !authority.admin) return c.notFound();
    const revision = await latestPublicationApproval(c.env);
    if (revision) recordTableReads('publish.approvals-read', 'publication_approvals', [revision.version]);
    const refused = await flushReadAudit(c);
    if (refused) return refused;
    return c.json({
      version: revision?.version ?? 0,
      rules: revision ? JSON.parse(revision.rules) : [],
      approvedBy: revision?.approved_by ?? null,
    }, 200, approvalHeaders);
  } catch {
    return c.json({ error: 'publication_approvals_unavailable' }, 503, approvalHeaders);
  }
});

publishRoutes.post('/settings/publication-approvals', requirePermission('menu:manage'), requireAdminFormToken, async c => {
  assertRegulatedWritesAllowed(c.env);
  const input = await c.req.json<{ version?: unknown; rules?: unknown }>().catch(() => null);
  const rules = parsePublicationApprovals(input?.rules);
  if (!rules || typeof input?.version !== 'number' || !Number.isSafeInteger(input.version) ||
      input.version < 0 || input.version >= Number.MAX_SAFE_INTEGER) {
    return c.json({ error: 'invalid_publication_approvals' }, 400, approvalHeaders);
  }
  const encoded = JSON.stringify(rules);
  if (new TextEncoder().encode(encoded).byteLength > 64 * 1024) {
    return c.json({ error: 'publication_approvals_too_large' }, 413, approvalHeaders);
  }
  try {
    const user = c.get('user');
    const authority = await captureAccessAuthorization(c.env, user, 'menu:manage');
    if (!authority.allowed || !authority.admin) return c.notFound();
    const current = await latestPublicationApproval(c.env);
    if (input.version !== (current?.version ?? 0)) return c.json({ error: 'publication_approvals_changed' }, 409, approvalHeaders);
    const version = input.version + 1;
    const evidence = mutationAuditEvidence(c, {
      action: 'publish.approvals-replace', entityType: 'settings', entityId: version,
      detail: { previous_version: input.version, rule_count: rules.length },
    }, classFor(authority.policy, 'table', 'publication_approvals') ?? 'none',
    { requirePreviousChange: true, policy: authority.policy });
    await c.env.DB.batch([
      authority.guard(),
      c.env.DB.prepare('INSERT INTO publication_approvals (version, rules, approved_by) SELECT ?, ?, ? WHERE ? = COALESCE((SELECT MAX(version) FROM publication_approvals), 0)')
        .bind(version, encoded, user.sub, input.version),
      evidence.write,
      evidence.guard,
      abortIf(c.env, 'NOT EXISTS (SELECT 1 FROM publication_approvals WHERE version = ? AND rules = ? AND approved_by = ?)',
        [version, encoded, Number(user.sub)]),
    ]);
    return c.json({ version }, 200, approvalHeaders);
  } catch {
    return c.json({ error: 'publication_approvals_unavailable' }, 503, approvalHeaders);
  }
});

// ── Uncertain publication operations (W4b R5c operator queue) ─────────────────
// Operations the sweep could not settle: no lookup at the destination (plugin
// targets), a plugin actor, or the attempt cap. Metadata only, never content.

publishRoutes.get('/settings/publication-operations', requirePermission('menu:manage'), requireAdminFormToken, async c => {
  try {
    const authority = await captureAccessAuthorization(c.env, c.get('user'), 'menu:manage');
    if (!authority.allowed || !authority.admin) return c.notFound();
    const operations = await uncertainOperations(c.env, 100);
    const { results: pendingWithdrawals } = await c.env.DB.prepare(`SELECT target_id AS destination,
      COUNT(*) AS pending, MIN(retry_at) AS nextRetry, MAX(attempts) AS attempts
      FROM publish_withdrawals GROUP BY target_id ORDER BY target_id`).all<{ destination: string }>();
    const { results: withdrawals } = await c.env.DB.prepare(`SELECT recipient, target_id AS destination, page_uuid AS pageUuid,
      operation_id AS operationId, attempts, retry_at AS nextRetry FROM publish_withdrawals ORDER BY attempts DESC, rowid LIMIT 100`).all();
    recordTableReads('publish.operations-read', 'publish_withdrawals', pendingWithdrawals.map(row => row.destination));
    recordTableReads('publish.operations-read', 'external_operations', operations.map(({ id }) => id));
    const refused = await flushReadAudit(c);
    if (refused) return refused;
    return c.json({ pendingWithdrawals, withdrawals, operations: operations.map(operation => ({
      id: operation.id, kind: operation.kind, destination: operation.destination, targets: operation.targets,
      actorUserId: operation.actor.userId, attempts: operation.attempts, capped: operation.attempts >= MAX_RECONCILE_ATTEMPTS,
      createdAt: operation.createdAt, updatedAt: operation.updatedAt,
    })) }, 200, approvalHeaders);
  } catch {
    return c.json({ error: 'publication_operations_unavailable' }, 503, approvalHeaders);
  }
});

/** Run the lookup, and reconciliation if the target is missing, for one operation now. */
publishRoutes.post('/settings/publication-operations/:id/check', requirePermission('menu:manage'), requireAdminFormToken, async c => {
  assertRegulatedWritesAllowed(c.env);
  try {
    const authority = await captureAccessAuthorization(c.env, c.get('user'), 'menu:manage');
    if (!authority.allowed || !authority.admin) return c.notFound();
    const operation = await operationRecord(c.env, c.req.param('id'));
    if (!operation) return c.json({ error: 'operation_not_found' }, 404, approvalHeaders);
    if (operation.state !== 'uncertain') return c.json({ error: 'operation_not_uncertain', state: operation.state }, 409, approvalHeaders);
    const outcome = await reconcileOperation(c.env, operation);
    logAudit(c, 'publish.operation-check', 'external_operation', operation.id, { outcome, attempts: operation.attempts });
    return c.json({ outcome, state: (await operationRecord(c.env, operation.id))?.state ?? null }, 200, approvalHeaders);
  } catch {
    return c.json({ error: 'publication_operations_unavailable' }, 503, approvalHeaders);
  }
});

/** Close an uncertain operation by hand, with the operator's reason in the audit record. */
publishRoutes.post('/settings/publication-operations/:id/resolve', requirePermission('menu:manage'), requireAdminFormToken, async c => {
  assertRegulatedWritesAllowed(c.env);
  const input = await c.req.json<{ reason?: unknown }>().catch(() => null);
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 10 || reason.length > 500) return c.json({ error: 'reason_required' }, 400, approvalHeaders);
  try {
    const authority = await captureAccessAuthorization(c.env, c.get('user'), 'menu:manage');
    if (!authority.allowed || !authority.admin) return c.notFound();
    const operation = await operationRecord(c.env, c.req.param('id'));
    if (!operation) return c.json({ error: 'operation_not_found' }, 404, approvalHeaders);
    if (operation.state !== 'uncertain') return c.json({ error: 'operation_not_uncertain', state: operation.state }, 409, approvalHeaders);
    const evidence = mutationAuditEvidence(c, {
      action: 'publish.operation-resolve', entityType: 'external_operation', entityId: operation.id,
      detail: { resolution: 'manual', reason, kind: operation.kind, destination: operation.destination, attempts: operation.attempts },
    }, classFor(authority.policy, 'table', 'external_operations') ?? 'none',
    { requirePreviousChange: true, policy: authority.policy });
    await c.env.DB.batch([
      authority.guard(),
      resolveOperationStatement(c.env, operation.id, 'manual'),
      evidence.write,
      evidence.guard,
      abortIf(c.env, "NOT EXISTS (SELECT 1 FROM external_operations WHERE id = ? AND state = 'resolved' AND resolution = 'manual')", [operation.id]),
    ]);
    return c.json({ id: operation.id, resolution: 'manual' }, 200, approvalHeaders);
  } catch {
    return c.json({ error: 'publication_operations_unavailable' }, 503, approvalHeaders);
  }
});

/** Most operations one bulk call may close; the response says whether more match. */
export const MAX_BULK_RESOLVE = 100;

const FILTER_KEYS = ['kind', 'destination', 'createdBefore'] as const;
type BulkFilter = Partial<Record<typeof FILTER_KEYS[number], string>>;

/** `{ ids }` or `{ filter }`, never both; null when the selection is malformed. */
function bulkSelection(input: { ids?: unknown; filter?: unknown } | null): { ids: string[] } | { filter: BulkFilter } | null {
  const short = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
  if (Array.isArray(input?.ids) && input.filter === undefined) {
    const ids = [...new Set(input.ids)];
    return ids.length >= 1 && ids.length <= MAX_BULK_RESOLVE && ids.every(short) ? { ids } : null;
  }
  const filter = input?.filter;
  if (input?.ids !== undefined || !filter || typeof filter !== 'object' || Array.isArray(filter)) return null;
  const entries = Object.entries(filter);
  if (!entries.length || entries.some(([key, value]) => !(FILTER_KEYS as readonly string[]).includes(key) || !short(value))) return null;
  const parsed = filter as BulkFilter;
  if (parsed.createdBefore !== undefined && Number.isNaN(Date.parse(parsed.createdBefore))) return null;
  return { filter: parsed };
}

/**
 * Close many uncertain operations by hand under one reason, for example every
 * hook a plugin missed during an outage. Select them by `ids`, or by a filter
 * of `kind`, `destination` and `createdBefore` (oldest first). All or nothing:
 * if any selected operation stops being uncertain before the batch commits,
 * nothing is resolved and the caller gets 409 to retry.
 */
publishRoutes.post('/settings/publication-operations/resolve-bulk', requirePermission('menu:manage'), requireAdminFormToken, async c => {
  assertRegulatedWritesAllowed(c.env);
  const input = await c.req.json<{ reason?: unknown; ids?: unknown; filter?: unknown }>().catch(() => null);
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 10 || reason.length > 500) return c.json({ error: 'reason_required' }, 400, approvalHeaders);
  const selection = bulkSelection(input);
  if (!selection) return c.json({ error: 'invalid_selection' }, 400, approvalHeaders);
  let selectedIds = '[]';
  try {
    const authority = await captureAccessAuthorization(c.env, c.get('user'), 'menu:manage');
    if (!authority.allowed || !authority.admin) return c.notFound();
    const clauses = ["state = 'uncertain'"];
    const args: string[] = [];
    if ('ids' in selection) { clauses.push('id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(selection.ids)); }
    else {
      const { kind, destination, createdBefore } = selection.filter;
      if (kind !== undefined) { clauses.push('kind = ?'); args.push(kind); }
      if (destination !== undefined) { clauses.push('destination = ?'); args.push(destination); }
      if (createdBefore !== undefined) { clauses.push('created_at < ?'); args.push(new Date(createdBefore).toISOString().replace('T', ' ').slice(0, 19)); }
    }
    const { results } = await c.env.DB.prepare(`SELECT id, kind, destination FROM external_operations
      WHERE ${clauses.join(' AND ')} ORDER BY rowid LIMIT ?`).bind(...args, MAX_BULK_RESOLVE + 1)
      .all<{ id: string; kind: string; destination: string }>();
    const selected = results.slice(0, MAX_BULK_RESOLVE);
    if (!selected.length) return c.json({ error: 'no_uncertain_operations' }, 404, approvalHeaders);
    const resolvedIds = selected.map(({ id }) => id);
    selectedIds = JSON.stringify(resolvedIds);
    const evidence = mutationAuditEvidence(c, {
      action: 'publish.operation-resolve-bulk', entityType: 'external_operation', entityId: resolvedIds[0],
      detail: {
        resolution: 'manual', reason, count: resolvedIds.length, ids: resolvedIds,
        kinds: [...new Set(selected.map(({ kind }) => kind))], destinations: [...new Set(selected.map(({ destination }) => destination))],
        selection: 'ids' in selection ? 'ids' : selection.filter,
      },
    }, classFor(authority.policy, 'table', 'external_operations') ?? 'none',
    // Not requirePreviousChange (that means exactly one row): the count guard
    // below asserts every selected operation changed.
    { policy: authority.policy });
    await c.env.DB.batch([
      authority.guard(),
      c.env.DB.prepare(`UPDATE external_operations SET state = 'resolved', resolution = 'manual',
        resolved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE state = 'uncertain' AND id IN (SELECT value FROM json_each(?))`).bind(selectedIds),
      // Every selected operation was still uncertain, or nothing commits.
      abortIf(c.env, 'changes() <> ?', [resolvedIds.length]),
      evidence.write,
      evidence.guard,
    ]);
    return c.json({ resolved: resolvedIds.length, ids: resolvedIds, more: results.length > MAX_BULK_RESOLVE }, 200, approvalHeaders);
  } catch {
    const still = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM external_operations
      WHERE state = 'uncertain' AND id IN (SELECT value FROM json_each(?))`).bind(selectedIds).first<{ n: number }>().catch(() => null);
    if (still && still.n < (JSON.parse(selectedIds) as string[]).length) return c.json({ error: 'operations_changed' }, 409, approvalHeaders);
    return c.json({ error: 'publication_operations_unavailable' }, 503, approvalHeaders);
  }
});

/** Stop waiting for removals an operator has verified by other means, such as
 * from a plugin that no longer exists. Names each operation, so a removal
 * reserved since then is never closed with it. */
publishRoutes.post('/settings/publication-withdrawals/close', requirePermission('menu:manage'), requireAdminFormToken, async c => {
  assertRegulatedWritesAllowed(c.env);
  const input = await c.req.json<{ reason?: unknown; recipient?: unknown; operations?: unknown }>().catch(() => null);
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 10 || reason.length > 500) return c.json({ error: 'reason_required' }, 400, approvalHeaders);
  const recipient = input?.recipient;
  const operations = Array.isArray(input?.operations) ? [...new Set(input.operations)] : [];
  if (typeof recipient !== 'string' || !recipient || !operations.length || operations.length > 100
    || !operations.every((id): id is string => typeof id === 'string' && !!id)) return c.json({ error: 'invalid_selection' }, 400, approvalHeaders);
  try {
    const authority = await captureAccessAuthorization(c.env, c.get('user'), 'menu:manage');
    if (!authority.allowed || !authority.admin) return c.notFound();
    const { results } = await c.env.DB.prepare(`SELECT page_uuid, operation_id, target_id, attempts FROM publish_withdrawals
      WHERE recipient = ? AND operation_id IN (SELECT value FROM json_each(?)) LIMIT 101`).bind(recipient, JSON.stringify(operations))
      .all<{ page_uuid: string; operation_id: string; target_id: string; attempts: number }>();
    if (!results.length || results.length > 100) return c.json({ error: 'withdrawal_not_found' }, 404, approvalHeaders);
    const selected = JSON.stringify(results.map(row => [row.page_uuid, row.operation_id]));
    const rows = "SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)";
    const evidence = mutationAuditEvidence(c, {
      action: 'publish.withdrawal-close', entityType: 'publish_withdrawal', entityId: results[0].operation_id,
      detail: { reason, recipient, destination: results[0].target_id, count: results.length, page_uuids: results.map(row => row.page_uuid) },
    }, classFor(authority.policy, 'table', 'publish_withdrawals') ?? 'none', { policy: authority.policy });
    await c.env.DB.batch([
      authority.guard(),
      c.env.DB.prepare(`DELETE FROM publish_recipients WHERE recipient = ? AND page_uuid IN
        (SELECT json_extract(value, '$[0]') FROM json_each(?))`).bind(recipient, selected),
      c.env.DB.prepare(`DELETE FROM publish_withdrawals WHERE recipient = ? AND (page_uuid, operation_id) IN (${rows})`).bind(recipient, selected),
      // Every selected removal was still the pending one, or nothing commits.
      abortIf(c.env, 'changes() <> ?', [results.length]),
      evidence.write,
      evidence.guard,
    ]);
    return c.json({ closed: results.length }, 200, approvalHeaders);
  } catch {
    return c.json({ error: 'publication_operations_unavailable' }, 503, approvalHeaders);
  }
});

// ── Publish (DRAFT → PUBLISHED) ───────────────────────────────────────────────

publishRoutes.post('/pages/:id/publish', requirePermission('content:publish'), async (c) => {
  const pageId = await pageIdParam(c);
  if (!await requestPageAllowed(c, pageId, 'write', true)) return c.notFound();
  const backHref = safeAdminReturnPath(c.req.query('return_to'));
  const outcome = await publishPageToTargets(c.env, pageId, contextActor(c));
  if (!outcome) return c.notFound();

  const page = await c.env.DB.prepare('SELECT uuid, name, slug, page_type FROM pages WHERE id = ?')
    .bind(pageId)
    .first<{ uuid: string; name: string; slug: string; page_type: string | null }>();
  if (reachedTarget(outcome)) {
    announcePageEvent(c, 'publish', {
      id: pageId,
      uuid: page?.uuid,
      name: page?.name,
      slug: page?.slug,
      page_type: page?.page_type,
    });
  }

  return c.redirect(appendQuery(backHref, await notice(c, publishFlash(outcome))));
});

// ── Pull published page (PUBLISHED → DRAFT) ───────────────────────────────────

publishRoutes.post('/pages/pull/:uuid', requirePermission('content:write'), async (c) => {
  const result = await pullPublishedPageToDraft(c, c.req.param('uuid')).catch(error => {
    if (error instanceof RegulatedWritesUnavailableError || error instanceof ReadAuditUnavailableError) throw error;
    return contentMutationUnavailable(c, error);
  });
  if (result instanceof Response) return result;
  if (!result) return c.notFound();

  if (result.created) {
    announcePageEvent(c, 'submission', {
      id: result.page.id,
      uuid: result.page.uuid,
      page_type: result.page.page_type,
      name: result.page.name,
      slug: result.page.slug,
    });
  }

  const flash = result.created ? 'Published page pulled to draft' : 'Draft already exists';
  return c.redirect(`/admin/pages/${result.page.id}/edit?${await notice(c, flash)}`);
});

// ── Unpublish (remove from published DB) ──────────────────────────────────────

publishRoutes.post('/pages/:id/unpublish', requirePermission('content:publish'), async (c) => {
  const pageId = await pageIdParam(c);
  if (!await requestPageAllowed(c, pageId, 'write', true)) return c.notFound();
  const backHref = safeAdminReturnPath(c.req.query('return_to'));

  const page = await c.env.DB.prepare('SELECT uuid, name, slug, page_type FROM pages WHERE id = ?')
    .bind(pageId)
    .first<{ uuid: string; name: string; slug: string; page_type: string | null }>();
  if (!page) return c.notFound();

  const outcome = await unpublishPageFromTargets(c.env, page.uuid, await isSubmissionMirror(c.env, pageId), contextActor(c));
  if (outcome.refused) {
    return c.redirect(appendQuery(backHref, await notice(c, 'Submission pages cannot be unpublished — they mirror source data from the published database')));
  }

  announcePageEvent(c, 'unpublish', {
    id: pageId,
    uuid: page.uuid,
    name: page.name,
    slug: page.slug,
    page_type: page.page_type,
  });

  const problems = [outcome.failures.length ? 'some targets could not be withdrawn' : '',
    outcome.auditFailures?.length ? 'audit evidence incomplete' : ''].filter(Boolean);
  const flash = problems.length ? `Withdrawal requested; ${problems.join('; ')}` : 'Page unpublished';
  return c.redirect(appendQuery(backHref, await notice(c, flash)));
});

// Backfills the published tag catalogue. A database that published pages before
// the catalogue existed has tag links whose ids resolve to nothing there; edits
// push one tag at a time, this pushes the lot.
publishRoutes.post('/tags/sync-published', requirePermission('tag:write'), async (c) => {
  const outcome = await publishTagsToTargets(c.env, undefined, contextActor(c));
  logAudit(c, 'tag.sync-published', 'tag', undefined, { count: outcome.count, failures: outcome.failures });
  const error = outcome.refusedReason === 'writes_unavailable' ? 'Publication is unavailable while regulated writes are contained'
    : outcome.refusedReason === 'classification_unavailable' ? 'Tag classification unavailable'
    : outcome.refusedCount ? `${outcome.refusedCount} regulated tags withheld`
    : describeFailures(outcome);
  const status = error ? await notice(c, error, 'error') : `synced=${outcome.count}`;
  return c.redirect(`/admin/tags?${status}`);
});

for (const operation of ['add', 'remove'] as const) {
  publishRoutes.post(`/settings/submission-types/${operation}`, requirePermission('menu:manage'), requireAdminFormToken, async (c) => {
    const type = String((await c.req.formData()).get('page_type') ?? '').trim();
    return c.redirect(`/admin/settings/system?submission-types=${await changeSubmissionType(c, type, operation)}`, 303);
  });
}
