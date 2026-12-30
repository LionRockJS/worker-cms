import { abortIf } from '../../../core/db/transaction-guard';
import { guard } from '../../../core/db/bounded-mutation';
import { serviceMutationAuditEvidence } from '../../../core/compliance/audit/receipts';
import { unavailable } from '../evidence-common';
import { capturePluginPageMutationAuthority } from '../page-update-evidence';
import { legacyPageFilter } from '../../../core/auth/access/page-access';
import { Hono } from 'hono';
import type { Env, Page, Variables } from '../../../types';
import { publication } from '../../services';
import { authenticatePlugin } from '../api/auth';
import { emitPluginHooks } from '../api/hooks';
import { pluginReadActor as apiActor } from '../api/read-audit';
import { asPositiveSafeInteger } from '../api/serialize';
import { isUuid, uuidRefs } from '../../../core/db/uuid-refs';
import type { HookPage } from '../hooks';
import { pageTypeScopeAllows } from '../page-types';
import { approvedCapabilities, capabilityRequested, PUBLISH_TRIGGER } from '../capabilities';
import { currentActingUser } from '../acting-user';
import { beginOperationReceipt } from '../operation-receipts';
import { buildRolePermissions, effectivePermissions } from '../../../core/auth/access/roles';

export const basePath = '/__cms';
export const requiresFeature = 'publish';
export const pluginPublishRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

const MAX_BATCH = 100;

// Publish draft pages to every configured target. This is intentionally a
// bounded, id-only operation: the caller cannot supply a page type or snapshot
// to smuggle content across its manifest scope, and every id is resolved from
// this tenant's draft DB before the existing publish pipeline builds the live
// snapshot.
pluginPublishRoutes.post('/pages/publish', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  // Publishing makes a draft public, so write access to a type is not enough.
  if (!capabilityRequested(auth.plugin.requestedManifest ?? auth.plugin.manifest, PUBLISH_TRIGGER)
    || !(await approvedCapabilities(c.env, auth.pluginId)).has(PUBLISH_TRIGGER)) {
    return c.json({ error: 'forbidden_capability', capability: PUBLISH_TRIGGER }, 403);
  }

  const body = await c.req.json().catch(() => null) as { ids?: unknown } | null;
  const rawIds = body && Array.isArray(body.ids) ? body.ids : null;
  if (!rawIds) return c.json({ error: 'invalid_body' }, 400);
  if (rawIds.length > MAX_BATCH) return c.json({ error: 'batch_too_large', max: MAX_BATCH }, 413);

  const candidates: Array<{ index: number; id: number }> = [];
  const errors: Array<{ index: number; id?: number; uuid?: string; error: string; page_type?: string; failed_targets?: string[] }> = [];
  const seenIds = new Set<number>();
  const ref = await uuidRefs(c.env.DB, 'pages', rawIds);
  for (let index = 0; index < rawIds.length; index++) {
    const id = asPositiveSafeInteger(ref(rawIds[index]));
    if (id === null) {
      errors.push({ index, error: 'invalid_id' });
      continue;
    }
    if (seenIds.has(id)) {
      errors.push({ index, id, error: 'duplicate_id' });
      continue;
    }
    seenIds.add(id);
    candidates.push({ index, id });
  }

  const pageById = new Map<number, Page>();
  if (candidates.length) {
    const ids = candidates.map((candidate) => candidate.id);
    const pages = await c.env.DB.prepare(
      `SELECT * FROM pages WHERE id IN (${ids.map(() => '?').join(',')}) AND ${legacyPageFilter('pages.uuid')}`,
    ).bind(...ids).all<Page>();
    for (const page of pages.results) pageById.set(page.id, page);
  }

  const publishable: Array<{ index: number; page: Page }> = [];
  for (const candidate of candidates) {
    const page = pageById.get(candidate.id);
    if (!page) {
      // A uuid that names no page has no id to answer with.
      const asked = rawIds[candidate.index];
      errors.push({ index: candidate.index, ...(isUuid(asked) ? { uuid: asked } : { id: candidate.id }), error: 'not_found' });
      continue;
    }
    const pageType = page.page_type ?? '';
    if (!pageTypeScopeAllows(auth.allowedTypes, pageType)) {
      errors.push({ index: candidate.index, id: candidate.id, uuid: page.uuid, error: 'forbidden_page_type', page_type: pageType });
      continue;
    }
    publishable.push({ index: candidate.index, page });
  }

  // One batched fan-out for the whole request rather than a publish per id: the
  // per-page helper costs about six round trips each, which a MAX_BATCH request
  // multiplies straight into the subrequest budget. Per-id outcomes are still
  // reported — the batched call hands back which pages it refused, and target
  // failures apply to the slice.
  const publishing = publication();
  if (!publishing) return c.notFound();
  const outcome = await publishing.publishPagesToTargets(c.env, publishable.map((item) => item.page), apiActor(c, auth.pluginId));
  if (outcome.refusedReason === 'writes_unavailable') {
    return c.json({ error: 'regulated_writes_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  }
  const refusedIds = new Set(outcome.refused.map((page) => page.id));
  const regulatedIds = new Set(outcome.refusedRegulated.map((page) => page.id));
  const invalidWindows = new Set(outcome.invalidWindows?.map(page => page.id));
  const unknownRules = new Set(outcome.refusedRules?.map((page) => page.id));

  const published: number[] = [];
  const publishedUuids: string[] = [];
  const hookPages: HookPage[] = [];
  for (const item of publishable) {
    if (refusedIds.has(item.page.id)) {
      errors.push({
        index: item.index,
        id: item.page.id,
        uuid: item.page.uuid,
        error: regulatedIds.has(item.page.id) ? 'regulated_publish_refused'
          : invalidWindows.has(item.page.id) ? 'invalid_publication_window'
          : unknownRules.has(item.page.id) ? 'publish_rules_unavailable' : 'submission_publish_refused',
      });
      continue;
    }
    if (!outcome.targets.length || !outcome.published.some((page) => page.id === item.page.id)) {
      errors.push({ index: item.index, id: item.page.id, uuid: item.page.uuid, error: 'no_publish_targets' });
      continue;
    }

    // Mirror the admin publish route: a partial target failure is observable
    // through the publish hook/audit, but is still returned as an error so a
    // caller such as EDM delivery cannot mint a link to incomplete live data.
    hookPages.push({
      id: item.page.id,
      uuid: item.page.uuid,
      page_type: item.page.page_type,
      name: item.page.name,
      slug: item.page.slug,
    });
    if (outcome.failures.length) {
      errors.push({
        index: item.index,
        id: item.page.id,
        uuid: item.page.uuid,
        error: 'publish_failed',
        failed_targets: outcome.failures,
      });
      continue;
    }
    published.push(item.page.id);
    publishedUuids.push(item.page.uuid);
  }

  emitPluginHooks(c, 'publish', hookPages, auth.pluginId);
  errors.sort((a, b) => a.index - b.index);
  return c.json({ published, published_uuids: publishedUuids, errors, count: published.length });
});

// Withdraw published copies while leaving drafts untouched (Plugin §10.1, H36/H42/H43).
pluginPublishRoutes.post('/pages/unpublish', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  if (!capabilityRequested(auth.plugin.requestedManifest ?? auth.plugin.manifest, PUBLISH_TRIGGER)
    || !(await approvedCapabilities(c.env, auth.pluginId)).has(PUBLISH_TRIGGER)) {
    return c.json({ error: 'forbidden_capability', capability: PUBLISH_TRIGGER }, 403);
  }

  const acting = currentActingUser(c);
  if (!acting?.verified) return c.json({ error: 'acting_token_required' }, 401);

  const [userRow, rolesRes, grantsRes] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT role FROM users WHERE id = ? AND disabled_at IS NULL').bind(acting.id),
    c.env.DB.prepare('SELECT name FROM roles ORDER BY name'),
    c.env.DB.prepare('SELECT role, permission FROM role_permissions ORDER BY role, permission'),
  ]);
  const user = userRow.results[0] as { role: string } | undefined;
  const permissions = user
    ? effectivePermissions(
      buildRolePermissions(rolesRes.results as Array<{ name: string }>, grantsRes.results as Array<{ role: string; permission: string }>),
      user.role,
    )
    : new Set<string>();
  if (!permissions.has('content:publish')) {
    return c.json({ error: 'forbidden_user_action' }, 403);
  }

  const authority = await capturePluginPageMutationAuthority(c, auth, 'unpublish');
  const rawBody = await c.req.arrayBuffer();
  const url = new URL(c.req.url);
  const receipt = await beginOperationReceipt({
    env: c.env,
    auth,
    operationId: c.req.header('x-cms-operation-id'),
    actorKey: `user:${acting.id}`,
    method: 'POST',
    path: url.pathname,
    query: url.search,
    bodyBytes: rawBody,
  });
  if (receipt.kind === 'response') return receipt.response;

  let body: { ids?: unknown } | null = null;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(rawBody)) as { ids?: unknown }; } catch { body = null; }
  const rawIds = body && Array.isArray(body.ids) ? body.ids : null;
  if (!rawIds) return receipt.commit(400, { error: 'invalid_body' });
  if (rawIds.length > MAX_BATCH) return receipt.commit(413, { error: 'batch_too_large', max: MAX_BATCH });

  const candidates: Array<{ index: number; id: number }> = [];
  const errors: Array<{ index: number; id?: number; uuid?: string; error: string; page_type?: string }> = [];
  const seenIds = new Set<number>();
  const ref = await uuidRefs(c.env.DB, 'pages', rawIds);
  for (let index = 0; index < rawIds.length; index++) {
    const id = asPositiveSafeInteger(ref(rawIds[index]));
    if (id === null) { errors.push({ index, error: 'invalid_id' }); continue; }
    if (seenIds.has(id)) { errors.push({ index, id, error: 'duplicate_id' }); continue; }
    seenIds.add(id);
    candidates.push({ index, id });
  }

  const pageById = new Map<number, Page>();
  if (candidates.length) {
    const ids = candidates.map((candidate) => candidate.id);
    const pages = await c.env.DB.prepare(
      `SELECT * FROM pages WHERE id IN (${ids.map(() => '?').join(',')}) AND ${legacyPageFilter('pages.uuid')}`,
    ).bind(...ids).all<Page>();
    for (const page of pages.results) pageById.set(page.id, page);
  }

  const publishing = publication();
  if (!publishing) return c.notFound();

  const submissionIds = candidates.length
    ? await publishing.submissionMirrorIds(c.env, candidates.map((candidate) => candidate.id))
    : new Set<number>();

  const scoped: Array<{ index: number; page: Page }> = [];
  for (const candidate of candidates) {
    const page = pageById.get(candidate.id);
    if (!page) {
      const asked = rawIds[candidate.index];
      errors.push({ index: candidate.index, ...(isUuid(asked) ? { uuid: asked } : { id: candidate.id }), error: 'not_found' });
      continue;
    }
    const pageType = page.page_type ?? '';
    if (!pageTypeScopeAllows(auth.allowedTypes, pageType)) {
      errors.push({ index: candidate.index, id: candidate.id, uuid: page.uuid, error: 'forbidden_page_type', page_type: pageType });
      continue;
    }
    if (submissionIds.has(page.id)) {
      errors.push({ index: candidate.index, id: candidate.id, uuid: page.uuid, error: 'submission_unpublish_refused' });
      continue;
    }
    scoped.push({ index: candidate.index, page });
  }

  const uuids = scoped.map(item => item.page.uuid);
  const liveUuids = new Set(await publishing.publishedCopies(c.env, uuids, true));
  const outstanding = await publishing.pendingWithdrawals(c.env, uuids);
  const unpublished: number[] = [];
  const unpublishedUuids: string[] = [];
  const fresh: Page[] = [];
  for (const { page, index } of scoped) {
    if (!liveUuids.has(page.uuid) && !outstanding.has(page.uuid)) {
      errors.push({ index, id: page.id, uuid: page.uuid, error: 'not_published' });
      continue;
    }
    unpublished.push(page.id);
    unpublishedUuids.push(page.uuid);
    if (!outstanding.has(page.uuid)) fresh.push(page);
  }
  errors.sort((a, b) => a.index - b.index);
  const result = { unpublished, unpublished_uuids: unpublishedUuids, errors, count: unpublished.length };
  let pending = outstanding.size > 0;
  if (fresh.length) {
    const ids = fresh.map(page => page.uuid);
    const checks = () => [
      ...authority.check(),
      abortIf(c.env, `NOT EXISTS (SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL AND role=?)
        OR NOT EXISTS (SELECT 1 FROM plugin_capability_approvals WHERE plugin_id=? AND capability=?)`,
        [acting.id, user!.role, auth.pluginId, PUBLISH_TRIGGER]),
      guard(c, 'roles', ['name'], rolesRes.results as {name:string}[], '1', []),
      guard(c, 'role_permissions', ['role','permission'], grantsRes.results as {role:string;permission:string}[], '1', []),
      guard(c, 'pages', ['id','uuid','page_type'], fresh.map(({ id, uuid, page_type }) => ({ id, uuid, page_type })),
        `uuid IN (SELECT value FROM json_each(?)) AND ${legacyPageFilter('pages.uuid')}`, [JSON.stringify(ids)]),
    ];
    try {
      await receipt.stageWithdrawal({ ...result, withdrawal: 'pending' }, [
        ...checks(), ...await publishing.reserveWithdrawals(c.env, ids), ...checks(),
      ]);
    } catch {
      return receipt.commit(503, { error: 'service_mutation_unavailable' });
    }
    try {
      const outcome = await publishing.dispatchReservedWithdrawals(c.env, fresh, apiActor(c, auth.pluginId));
      pending ||= !!outcome.failures.length;
    } catch {
      pending = true;
    }
    const hookPages: HookPage[] = fresh.map(({ id, uuid, page_type, name, slug }) => ({ id, uuid, page_type, name, slug }));
    emitPluginHooks(c, 'unpublish', hookPages, auth.pluginId);
  }
  return receipt.commit(200, { ...result, withdrawal: pending ? 'pending' : 'complete' });
});

// Pull live-only submissions into private records in a bounded, idempotent batch.
pluginPublishRoutes.post('/ingest/submissions', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const publishing = publication();
  if (!publishing) return c.notFound();
  const authority = await capturePluginPageMutationAuthority(c, auth, 'submission-ingest');
  const detail = { registry_id: authority.registryId, identity_fingerprint: authority.identityFingerprint };
  try {
    if (!(auth.plugin.manifest.hooks ?? []).includes('submission')) {
      const receipt = serviceMutationAuditEvidence(c.env, {
        action: 'submission.ingest', entityType: 'submission_ingest_operation', outcome: 'denied',
        detail: { ...detail, reason: 'submission_hook_required' },
      }, authority.actor, authority.dataClass, authority.policy, c);
      await c.env.DB.batch([...authority.check(), receipt.write, receipt.guard, ...authority.check(), receipt.guard]);
      return c.json({ error: 'submission_hook_required' }, 403);
    }

    const result = await publishing.ingestSubmissions(c.env, authority.actor, { ...authority, detail });
    return c.json({ ok: true, ...result });
  } catch {
    return unavailable(c, authority.actor);
  }
});
