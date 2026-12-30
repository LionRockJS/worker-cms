import { publicationWindow } from '../../../core/pages/publication-window';
// Page creation for /__cms, shared by POST /pages and POST /pages/batch.
//
// Ids/slugs are planned up front. Durable intent precedes the optional credit
// reservation; pages, history, tags and final receipts share one guarded batch.

import { currentActingUser } from '../acting-user';
import type { AppContext } from '../../../core/http/context';
import type { ApiPage, PageInput, PluginAuth, PreparedCreate } from './types';
import { forbiddenPageTypeBody } from './auth';
import { asFiniteNumber, asPositiveSafeInteger, coerceLect, hasSubmittedValue } from './serialize';
import { isUuid, uuidRefs } from '../../../core/db/uuid-refs';
import { emitPluginHooks } from './hooks';
import { blueprintToLect } from '../../../core/pages/lect/blueprint';
import { canonicalLect } from '../../../core/pages/lect/groups';
import { mergeLects, stringifyLect } from '../../../core/pages/lect/storage';
import { resolveCmsConfig } from '../../../core/content-types/content-config';
import { withDraftMetadata } from '../../../core/pages/draft-metadata';
import { draftSlug } from '../../../core/http/slugs';
import { allocateSlug, existingSlugSet } from '../../../core/pages/database/page-queries';
import { pageTypeScopeAllows } from '../page-types';
import { serviceGrant } from '../service-grant';
import { reservePageCreates, type FeatureReservation } from '../../services';
import type { PluginPageMutationAuthority } from '../page-update-evidence';
import { preparePluginPageCreates, commitPluginPageCreates, recordPluginCreateReservationRefusal, recordPluginCreateFailure, PluginPageCreateUnavailableError } from '../page-create-evidence';
import { openPluginPages, serializePage } from './serialize';
import type { Page } from '../../../types';
import { assertRegulatedWritesAllowed } from '../../../core/compliance/regulated/writes';
import { recordAuditOutage } from '../../../core/compliance/audit/audit-outages';

/** Largest batch accepted by POST /pages/batch — bounds D1 write volume per call. */

/** Rows per DB.batch in POST /pages/duplicate. */
/** Max children cloned in one POST /pages/duplicate request before yielding a cursor. */

/** Rows trashed per DB.batch in DELETE /pages/children. */
/** Max children trashed in one DELETE /pages/children request before yielding (done:false). */

const CMS_ID_EPOCH_OFFSET = 1563741060;

/** Body accepted by POST /pages/duplicate — clone a related collection with a transform. */

// ── Create (shared by POST /pages and POST /pages/batch) ──────────────────────

/** Per-item create failure. `status` is what a batch-of-one maps it to. */
export interface CreateItemError {
  index: number;
  error: string;
  status: number;
  page_type?: string;
  message?: string;
}

export type BatchCreateResult =
  | { ok: true; created: ApiPage[]; errors: CreateItemError[] }
  | { ok: false; status: 400 | 401 | 402 | 403 | 409; body: Record<string, unknown> };

/**
 * The payer/attribution user for this plugin request: the user a host-signed
 * x-acting-user-token names, or the legacy asserted x-acting-user-id unless
 * PLUGIN_ACTING_USER_STRICT is on. Public flows without either stay uncharged,
 * and an asserted user is never charged: see payerProven.
 */
export function actingUserId(c: AppContext): number | null {
  return currentActingUser(c)?.id ?? null;
}
export type PrepareCreateResult = { ok: true; input: PreparedCreate } | { ok: false; status: number; error: string; page_type?: string; message?: string };

export function prepareCreateInput(
  c: AppContext,
  auth: PluginAuth,
  config: Awaited<ReturnType<typeof resolveCmsConfig>>,
  input: PageInput,
): PrepareCreateResult {
  const pageType = typeof input.page_type === 'string' ? input.page_type : '';
  if (!pageType) return { ok: false, status: 400, error: 'page_type_required' };
  if (!pageTypeScopeAllows(auth.allowedTypes, pageType)) return { ok: false, status: 403, ...forbiddenPageTypeBody(auth, pageType) };

  const name = typeof input.name === 'string' && input.name.trim()
    ? input.name.trim()
    : `Untitled ${pageType.replace(/[_-]/g, ' ')}`;
  const baseSlug = draftSlug(input.slug, name, pageType);
  const lect = stringifyLect(
    withDraftMetadata(
      mergeLects(
        blueprintToLect(pageType, config.blueprint, config.defaultLanguage),
        canonicalLect(config, pageType, coerceLect(input.lect)),
      ),
      0,
    ),
  );

  const timezone = input.timezone === undefined ? c.env.DEFAULT_TIMEZONE ?? '+0800' : input.timezone;
  if (!publicationWindow({ start: input.start, end: input.end, timezone })) {
    return { ok: false, status: 400, error: 'invalid_publication_window' };
  }
  const id = asPositiveSafeInteger(input.id);
  if (hasSubmittedValue(input.id) && id === null) return { ok: false, status: 400, error: 'invalid_id' };
  if (hasSubmittedValue(input.uuid) && !isUuid(input.uuid)) return { ok: false, status: 400, error: 'invalid_uuid' };
  const tags = [...new Set(tagIds(input.tags))];
  if (tags.length > 5000 || tags.some(id => !Number.isSafeInteger(id) || id <= 0)) return { ok: false, status: 400, error: 'invalid_tags' };
  const parentId = asPositiveSafeInteger(input.page_id);
  if (hasSubmittedValue(input.page_id) && parentId === null) return { ok: false, status: 400, error: 'invalid_parent_id' };

  return {
    ok: true,
    input: {
      id,
      uuid: isUuid(input.uuid) ? input.uuid : null,
      pageType,
      name,
      baseSlug,
      lect,
      weight: asFiniteNumber(input.weight) ?? 5,
      start: typeof input.start === 'string' ? input.start : null,
      end: typeof input.end === 'string' ? input.end : null,
      timezone: typeof timezone === 'string' ? timezone : null,
      parentId,
      tags,
    },
  };
}

export function tagIds(tags: unknown): number[] {
  if (!Array.isArray(tags)) return [];
  return tags.map(asFiniteNumber).filter((tagId): tagId is number => tagId !== null);
}

export async function draftPageIds(db: D1DatabaseClient, ids: number[]): Promise<Set<number>> {
  const unique = [...new Set(ids)];
  const out = new Set<number>();
  for (let index = 0; index < unique.length; index += 100) {
    const chunk = unique.slice(index, index + 100);
    if (!chunk.length) continue;
    const rows = await db.prepare(`SELECT id FROM pages WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk)
      .all<{ id: number }>();
    for (const row of rows.results) out.add(row.id);
  }
  return out;
}

export async function reservedPageIds(db: D1DatabaseClient, ids: number[]): Promise<Set<number>> {
  const unique = [...new Set(ids)];
  const out = new Set<number>();
  if (!unique.length) return out;
  const hasTrash = !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trash_pages'").first();
  const values = JSON.stringify(unique);
  const rows = await db.prepare(`SELECT id FROM pages WHERE id IN (SELECT value FROM json_each(?))
    ${hasTrash ? 'UNION SELECT id FROM trash_pages WHERE id IN (SELECT value FROM json_each(?))' : ''}`)
    .bind(...(hasTrash ? [values, values] : [values])).all<{ id: number }>();
  for (const row of rows.results) out.add(row.id);
  return out;
}

/** Which of these uuids name a page already, or named one that left a hold, a
 *  classification or an access rule behind. */
async function reservedPageUuids(db: D1DatabaseClient, uuids: string[]): Promise<Set<string>> {
  if (!uuids.length) return new Set();
  const trash = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trash_pages'").first();
  const tables = [['pages', 'uuid'], ...(trash ? [['trash_pages', 'uuid']] : []),
    ['page_sensitivity_floors', 'uuid'], ['page_access_policies', 'page_uuid'], ['record_holds', 'page_uuid']];
  const rows = await db.prepare(`WITH asked AS (SELECT value AS uuid FROM json_each(?))
    ${tables.map(([table, column]) => `SELECT ${column} AS uuid FROM ${table} WHERE ${column} IN (SELECT uuid FROM asked)`).join(' UNION ')}`)
    .bind(JSON.stringify(uuids)).all<{ uuid: string }>();
  return new Set(rows.results.map((row) => row.uuid));
}

/** Allocates a whole batch of page ids with one collision query in the normal
 * case, rather than spending one D1 subrequest per generated id. */
export async function generatedPageIds(db: D1DatabaseClient, count: number, usedIds: Set<number>): Promise<number[]> {
  const ids: number[] = [];
  while (ids.length < count) {
    const candidates = Array.from({ length: count - ids.length }, () => cmsId(usedIds));
    const reserved = await reservedPageIds(db, candidates);
    ids.push(...candidates.filter((id) => !reserved.has(id)));
  }
  return ids;
}

/**
 * Shared create executor behind POST /pages and POST /pages/batch: per-item
 * validation and id/parent finalization, an all-or-nothing quota check and
 * credit charge, then one DB.batch commit for the whole set. Single create is
 * a batch of one, so the two paths cannot drift apart.
 *
 * Credits: a batch of one charges the per-type action with entityType (the
 * ledger row plugins and admins expect from a single create); larger batches
 * charge one aggregate `page_create:batch` row with a per-type note.
 */
export async function createPages(c: AppContext, auth: PluginAuth, authority: PluginPageMutationAuthority, items: PageInput[]): Promise<BatchCreateResult> {
  assertRegulatedWritesAllowed(c.env);
  try { return await create(c, auth, authority, items); }
  catch (error) {
    if (error instanceof PluginPageCreateUnavailableError) throw error;
    await recordAuditOutage(c.env, 'health', [], authority.actor, undefined, { captureIncomplete: true });
    throw new PluginPageCreateUnavailableError(false);
  }
}
async function create(c: AppContext, auth: PluginAuth, authority: PluginPageMutationAuthority, items: PageInput[]): Promise<BatchCreateResult> {
  const config = await resolveCmsConfig(c.env);
  const forbiddenTypes: string[] = [];
  const prepared: PreparedCreate[] = [];
  const preparedIndexes: number[] = [];
  const created: ApiPage[] = [];
  const errors: CreateItemError[] = [];
  // An unknown uuid gets an id of its own here, so that an entry can name
  // another entry of the same batch as its parent.
  items = items.map(item => item && Object.hasOwn(item, 'parent_id') ? { ...item, page_id: item.parent_id } : item);
  const pageRef = await uuidRefs(c.env.DB, 'pages', items.flatMap((item) => [item.page_id, item.uuid]));
  const tagRef = await uuidRefs(c.env.DB, 'tags', items.flatMap((item) => Array.isArray(item.tags) ? item.tags : []));
  for (let i = 0; i < items.length; i++) {
    const result = prepareCreateInput(c, { ...auth, allowedTypes: authority.allowed }, config, {
      ...items[i], page_id: pageRef(items[i].page_id), tags: Array.isArray(items[i].tags) ? (items[i].tags as unknown[]).map(tagRef) : items[i].tags,
    });
    if (result.ok) {
      prepared.push(result.input);
      preparedIndexes.push(i);
    }
    else { errors.push({ index: i, error: result.error, status: result.status, page_type: result.page_type, message: result.message }); if (result.error === 'forbidden_page_type' && result.page_type) forbiddenTypes.push(result.page_type); }
  }

  if (!prepared.length) { await preparePluginPageCreates(c, authority, [], forbiddenTypes); return { ok: true, created, errors }; }

  const requestedIds = prepared.map((item) => item.id).filter((id): id is number => id !== null);
  const reservedIds = await reservedPageIds(c.env.DB, requestedIds);
  const usedIds = new Set<number>(requestedIds);
  const seenRequestedIds = new Set<number>();
  const usedUuids = await reservedPageUuids(c.env.DB, prepared.map((item) => item.uuid).filter(isUuid));
  const actualIdByRequestedId = new Map<number, number>();
  const finalized: PreparedCreate[] = [];
  const finalizedIndexes: number[] = [];
  const allocatedIds: number[] = [];
  const generatedIds = await generatedPageIds(
    c.env.DB,
    prepared.filter((item) => item.id === null).length,
    usedIds,
  );
  let generatedIdIndex = 0;
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const generatedId = item.id === null ? generatedIds[generatedIdIndex++] : 0;
    if (item.uuid !== null) {
      if (usedUuids.has(item.uuid)) {
        errors.push({ index: preparedIndexes[i], error: 'uuid_conflict', status: 409 });
        continue;
      }
      usedUuids.add(item.uuid);
    }
    if (item.id !== null) {
      if (reservedIds.has(item.id) || seenRequestedIds.has(item.id)) {
        errors.push({ index: preparedIndexes[i], error: 'id_conflict', status: 409 });
        continue;
      }
      seenRequestedIds.add(item.id);
      usedIds.add(item.id);
      actualIdByRequestedId.set(item.id, item.id);
      finalized.push(item);
      finalizedIndexes.push(preparedIndexes[i]);
      allocatedIds.push(item.id);
      if (item.uuid !== null) actualIdByRequestedId.set(pageRef(item.uuid) as number, item.id);
      continue;
    }

    const id = generatedId;
    if (item.uuid !== null) actualIdByRequestedId.set(pageRef(item.uuid) as number, id);
    finalized.push(item);
    finalizedIndexes.push(preparedIndexes[i]);
    allocatedIds.push(id);
  }
  for (let i = 0; i < finalized.length; i++) {
    const item = finalized[i];
    finalized[i] = {
      ...item,
      parentId: item.parentId !== null && actualIdByRequestedId.has(item.parentId)
        ? actualIdByRequestedId.get(item.parentId)!
        : item.parentId,
    };
  }

  const parentIds = finalized.map((item) => item.parentId).filter((id): id is number => id !== null);
  if (parentIds.length) {
    const existingParents = await draftPageIds(c.env.DB, parentIds);
    let removedInvalidParent = true;
    while (removedInvalidParent) {
      removedInvalidParent = false;
      const allocatedIdSet = new Set(allocatedIds);
      for (let i = finalized.length - 1; i >= 0; i--) {
        const parentId = finalized[i].parentId;
        if (parentId !== null && !existingParents.has(parentId) && !allocatedIdSet.has(parentId)) {
          finalized.splice(i, 1);
          allocatedIds.splice(i, 1);
          errors.push({ index: finalizedIndexes[i], error: 'parent_not_found', status: 400 });
          finalizedIndexes.splice(i, 1);
          removedInvalidParent = true;
        }
      }
    }
  }
  if (!finalized.length) { await preparePluginPageCreates(c, authority, [], forbiddenTypes); return { ok: true, created, errors }; }

  const usedSlugs = await existingSlugSet(c.env.DB, finalized.map(item => item.baseSlug));
  const plans = finalized.map((item,index) => ({ ...item, id: allocatedIds[index], uuid: item.uuid ?? crypto.randomUUID(), slug: allocateSlug(item.baseSlug, usedSlugs) }));
  const source = await preparePluginPageCreates(c, authority, plans, forbiddenTypes);
  if (source.violation) return { ok: false, status: 409, body: { error: 'limit_exceeded', violation: source.violation } };
  const typeCounts = new Map<string,number>();
  for (const item of finalized) typeCounts.set(item.pageType,(typeCounts.get(item.pageType) ?? 0)+1);
  let reservation: FeatureReservation | undefined;
  let saved: Page[];
  try {
    reservation = await reservePageCreates(c.env, { pageTypes: [...typeCounts].map(([pageType,count]) => ({ pageType,count })), payerUserId: actingUserId(c), serviceJob: !!serviceGrant(c), payerProven: !!currentActingUser(c)?.verified, contributorId: auth.pluginId, operationId: source.operationId });
    if (!reservation.ok) {
      await recordPluginCreateReservationRefusal(c, source, reservation.code);
      return { ok: false, status: reservation.status, body: { error: reservation.code, ...(reservation.details ?? {}) } };
    }
    saved = await commitPluginPageCreates(c, source, reservation.charged);
  } catch (error) {
    // Refund only a known non-commit. A lost D1 acknowledgment can follow a
    // complete page/receipt commit and must never give those pages away free.
    const known = error instanceof PluginPageCreateUnavailableError ? error.rollbackKnown : true;
    let refundState = reservation?.ok ? 'not_required' : reservation ? 'refused' : 'reservation_unconfirmed';
    if (reservation?.ok && reservation.charged > 0) {
      refundState = 'withheld_commit_unknown';
      if (known) { try { await reservation.refund(); refundState = 'attempted'; } catch { refundState = 'unconfirmed'; } }
    }
    await recordPluginCreateFailure(c, source, known, refundState);
    throw error instanceof PluginPageCreateUnavailableError ? error : new PluginPageCreateUnavailableError(known);
  }
  emitPluginHooks(c, 'create', saved.map(page => ({ id: page.id, uuid: page.uuid, page_type: page.page_type, name: page.name, slug: page.slug })), auth.pluginId, { evidenceCommitted: true, actor: authority.actor });
  return { ok: true, created: (await openPluginPages(c, auth, saved)).map(serializePage), errors };
}

export function cmsId(used: Set<number>): number {
  const random = new Uint32Array(1);
  let id = 0;
  do {
    crypto.getRandomValues(random);
    id = ((Math.floor(Date.now() / 1000) - CMS_ID_EPOCH_OFFSET) * 100000) + (random[0] % 100000);
  } while (used.has(id));
  used.add(id);
  return id;
}
