import { publicationWindow } from '../../core/pages/publication-window';
// ============================================================
// Publish registry — resolves the configured publish targets
// and orchestrates publish / unpublish across all of them.
//
// Built-in targets come from the comma-separated PUBLISH_TARGETS
// var (default "d1"): "d1" needs the PUBLISHED_DB binding, "r2"
// needs the PUBLISH_BUCKET binding. Plugin targets are discovered
// from plugin manifests (publishTarget: true), mirroring how
// lifecycle hooks are wired.
//
// The draft snapshot is built once from DB and fanned out to every
// target; per-target failures are collected (not thrown) so the
// admin can report partial publishes. The first adapter that
// implements live-state reads serves the admin UI's publish badges.
// ============================================================

import type { Env, Page } from '../../types';
import type {
  LivePageSnapshot,
  PublishAdapter,
  PublishSnapshot,
  PublishSnapshotTag,
  PublishedTag,
} from '../../contracts/publish';
import { reachedTarget, type PublishOutcome, type BulkPublishOutcome, type BulkUnpublishOutcome, type PublishRefusal } from '../publication';
import { d1Adapter, TagSlugConflictError } from './d1';
import { coreExtensions } from '../../core/extensions';
import { maskLectContactFields } from '../../core/render/privacy';
import { safeParseLect, stringifyLect } from '../../core/pages/lect/storage';
import { oweAnnouncement, settleAnnouncement } from './announcements';
import { orderedStore } from './ordered-store';
import { abortIf } from '../../core/db/transaction-guard';
import { forgetRecipients, reserveTrashRemovals } from './revisions';
import { pluginAdapter } from './plugin-adapter';
import { pointerNames, pointersToUuids } from '../../core/pages/lect/pointers';
import { r2Adapter } from './r2';
import { isSubmissionMirror, submissionMirrorIds } from './submission-mirrors';
import { publishedPageKeys, publishLectRules, publishProjector, sealedFields, type PublishLectRules, type SealedFields } from './projection';
import { regulatedPages } from '../../core/compliance/regulated/pages';
import { auditPublishTransfer, auditWithdrawal, sendPublicationDelivery, PublicationDispatchRefusedError, withdrawalReads, type WithdrawalRead } from './audit';
import type { AuditActor } from '../../core/compliance/audit/types';
import { classFor, publishable } from '../../core/compliance/classification/model';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import { inventoried } from '../../core/compliance/regulated/profile';
import { auditLiveReads } from './read-audit';
import { regulatedWritesBlocked } from '../../core/compliance/regulated/writes';

/** Whether this destination is approved to receive the page's type. */
const takes = (adapter: PublishAdapter, page: Page): boolean => adapter.accepts?.(page.page_type ?? 'default') ?? true;

const maskedLect = (lect: string | null): string | null =>
  lect === null ? null : stringifyLect(maskLectContactFields(safeParseLect(lect)).lect);
const outgoingTags = (adapter: PublishAdapter, tags: PublishedTag[]): PublishedTag[] =>
  adapter.hidesContacts ? tags.map((tag) => ({ ...tag, lect: maskedLect(tag.lect) })) : tags;

/** The snapshot as this destination may see it. */
const outgoing = (adapter: PublishAdapter, snapshot: PublishSnapshot): PublishSnapshot => (adapter.hidesContacts ? {
  ...snapshot,
  page: { ...snapshot.page, lect: maskedLect(snapshot.page.lect) },
  tagCatalogue: outgoingTags(adapter, snapshot.tagCatalogue),
} : snapshot);

const refusal = (reason: PublishRefusal): PublishOutcome => (
  { targets: [], failures: [], refused: true, refusedReason: reason }
);

const DEFAULT_TARGETS = 'd1';

export async function getPublishAdapters(env: Env, fields: SealedFields = sealedFields(env)): Promise<PublishAdapter[]> {
  const adapters: PublishAdapter[] = [];

  const targets = (env.PUBLISH_TARGETS ?? DEFAULT_TARGETS)
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);

  for (const target of targets) {
    if (target === 'd1') {
      if (env.PUBLISHED_DB) adapters.push(orderedStore(env, d1Adapter(env.PUBLISHED_DB, (pages) => publishedPageKeys(env, pages, fields))));
      else console.error('Publish target "d1" requires the PUBLISHED_DB binding');
    } else if (target === 'r2') {
      if (env.PUBLISH_BUCKET) adapters.push(orderedStore(env, r2Adapter(env.PUBLISH_BUCKET)));
      else console.error('Publish target "r2" requires the PUBLISH_BUCKET binding');
    } else {
      console.error(`Unknown publish target "${target}" in PUBLISH_TARGETS`);
    }
  }

  // Plugin publish targets, when the plugin platform is installed. Without it
  // this contributes nothing and publishing falls back to the built-ins.
  const extensions = coreExtensions();
  const plugins = await extensions.pluginPublishTargets?.(env) ?? [];
  adapters.push(...plugins.map((plugin) => pluginAdapter(plugin, env.DB)));
  const contributed = await extensions.publishAdapters?.(env);
  if (contributed) adapters.push(...contributed);

  return adapters;
}

/**
 * Snapshots for pages the caller already holds — the set-based form of
 * buildSnapshot. Costs one projection-rule lookup and one tag read per chunk
 * for the whole slice, where the per-page path costs two reads each.
 *
 * The input rows are never mutated: projection writes into a copy, so a caller
 * that goes on to use the same Page objects (lifecycle hooks, audit) still sees
 * the unthinned draft lect.
 */
async function buildSnapshots(env: Env, pages: Page[], fields: SealedFields, rules: PublishLectRules): Promise<PublishSnapshot[]> {
  if (!pages.length) return [];

  // Data minimization: project the lect BEFORE fan-out so every publish
  // target (D1, R2, plugin targets) receives the same thinned snapshot.
  const project = await publishProjector(env, fields, rules);
  const tagsByPage = await readSnapshotTags(env, pages.map((page) => page.id));
  const publishedAt = new Date().toISOString();

  // A field labelled a moment ago can still hold values in clear until the
  // sweep reaches the draft. Seal those here: a type that publishes ciphertext
  // must never send them readable.
  const crypto = await fields();
  const clear = pages.filter(({ page_type, lect }) => crypto.publishesCiphertext(page_type) && crypto.hasPlaintext(page_type, lect));
  const lects = await crypto.sealMany(clear.map((page) => ({ pageType: page.page_type, pageUuid: page.uuid, lect: page.lect })));
  const sealed = new Map(clear.map((page, index) => [page.id, lects[index]]));

  const projected = pages.map((page) => project({ page_type: page.page_type, lect: sealed.get(page.id) ?? page.lect }));
  const names = await pointerNames(env.DB, projected);

  // The W4b R5 marker is bookkeeping for this database, not content: it never
  // travels, so approved snapshot shapes stay as they are.
  return pages.map(({ last_operation_id: _marker, ...page }, index) => ({
    page: { ...page, lect: pointersToUuids(projected[index], names) },
    ...(tagsByPage.get(page.id) ?? { tags: [], tagCatalogue: [] }),
    publishedAt,
  }));
}

/** Page ids per tag read, bounded by D1's cap on bound parameters. */
const PAGE_ID_CHUNK = 90;

/** The link fields publishing has always carried, without the tag row's own. */
const tagLinksSql = (placeholders: string) => `SELECT pt.page_id, pt.uuid, pt.tag_id, t.uuid AS tag_uuid, pt.weight, t.slug, t.name
     FROM page_tags pt
     LEFT JOIN tags t ON t.id = pt.tag_id
     WHERE pt.page_id IN (${placeholders})
     ORDER BY pt.page_id ASC, pt.weight ASC, pt.id ASC`;

interface SnapshotTags {
  tags: PublishSnapshotTag[];
  tagCatalogue: PublishedTag[];
}

/**
 * Tag links per page, plus the catalogue rows behind them so a target that
 * stores tags separately can upsert the pair in one publish. Both come from one
 * read: `tags` is the link list every target already receives, `tagCatalogue`
 * is the distinct tag rows.
 *
 * Pages with no tags are absent from the map; callers default them to empty.
 */
async function readSnapshotTags(
  env: Env,
  pageIds: number[],
): Promise<Map<number, SnapshotTags>> {
  type LinkRow = PublishSnapshotTag & {
    page_id: number;
    tag_weight: number | null;
    taxonomy_slug: string | null;
    parent_tag: number | null;
    parent_uuid: string | null;
    lect: string | null;
  };

  const byPage = new Map<number, SnapshotTags>();
  const entry = (pageId: number): SnapshotTags => {
    const existing = byPage.get(pageId);
    if (existing) return existing;
    const created: SnapshotTags = { tags: [], tagCatalogue: [] };
    byPage.set(pageId, created);
    return created;
  };

  const unique = [...new Set(pageIds)];
  for (let index = 0; index < unique.length; index += PAGE_ID_CHUNK) {
    const chunk = unique.slice(index, index + PAGE_ID_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');

    let rows: LinkRow[];
    try {
      rows = (await env.DB.prepare(
        `SELECT pt.page_id, pt.uuid, pt.tag_id, pt.weight, t.slug, t.name,
                t.uuid AS tag_uuid, t.weight AS tag_weight, t.taxonomy_slug, t.parent_tag, t.parent_uuid, t.lect
         FROM page_tags pt
         LEFT JOIN tags t ON t.id = pt.tag_id
         WHERE pt.page_id IN (${placeholders})
         ORDER BY pt.page_id ASC, pt.weight ASC, pt.id ASC`,
      ).bind(...chunk).all<LinkRow>()).results;
    } catch (error) {
      // A tags table predating weight / taxonomy_slug / parent_tag / lect — the
      // legacy shape the tags admin probes for — cannot answer that query at all.
      // Send the links alone. A target that keeps a catalogue needs the tags
      // from a tag edit or from Admin → Tags → Sync published first.
      console.error('Publish: tag catalogue unavailable for this schema', error);
      const links = await env.DB.prepare(tagLinksSql(placeholders))
        .bind(...chunk)
        .all<PublishSnapshotTag & { page_id: number }>();
      for (const { page_id, uuid, tag_id, tag_uuid, weight, slug, name } of links.results) {
        entry(page_id).tags.push({ uuid, tag_id, tag_uuid, weight, slug, name });
      }
      continue;
    }

    // Deduped per page, matching what the single-page read always returned: a
    // page linking the same tag twice catalogues it once.
    const catalogued = new Map<number, Set<number>>();
    for (const row of rows) {
      const target = entry(row.page_id);
      target.tags.push({
        uuid: row.uuid,
        tag_id: row.tag_id,
        tag_uuid: row.tag_uuid,
        weight: row.weight,
        slug: row.slug,
        name: row.name,
      });
      // A link whose tag row is gone (LEFT JOIN miss) has nothing to catalogue.
      if (!row.tag_uuid) continue;
      const seen = catalogued.get(row.page_id) ?? new Set<number>();
      catalogued.set(row.page_id, seen);
      if (seen.has(row.tag_id)) continue;
      seen.add(row.tag_id);
      target.tagCatalogue.push(toPublishedTag({
        id: row.tag_id,
        uuid: row.tag_uuid,
        name: row.name,
        slug: row.slug,
        weight: row.tag_weight,
        taxonomy_slug: row.taxonomy_slug,
        parent_tag: row.parent_tag,
        parent_uuid: row.parent_uuid,
        lect: row.lect,
      }));
    }
  }

  return byPage;
}

/** The message for the user when a target refused a tag's slug. */
const slugConflict = (results: PromiseSettledResult<unknown>[]): { conflict?: string } => {
  const error = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : [])
    .find((reason) => reason instanceof TagSlugConflictError);
  return error ? { conflict: error.message } : {};
};

async function runOnAll(
  adapters: PublishAdapter[],
  run: (adapter: PublishAdapter) => Promise<void>,
): Promise<PublishOutcome> {
  const results = await Promise.allSettled(adapters.map((adapter) => run(adapter)));
  const failures: string[] = [];
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      failures.push(adapters[index].id);
      console.error(`Publish target ${adapters[index].id} failed:`, result.reason);
    }
  });
  return { targets: adapters.map((adapter) => adapter.id), failures, ...slugConflict(results) };
}

/** Publishes a draft page to every configured target. Null when a missing draft
 * is looked up outside containment. Admission refusals precede the snapshot. */
export async function publishPageToTargets(env: Env, pageId: number, actor?: AuditActor): Promise<PublishOutcome | null> {
  if (regulatedWritesBlocked(env)) return refusal('writes_unavailable');
  const page = await env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(pageId).first<Page>();
  if (!page) return null;
  if (await isSubmissionMirror(env, pageId)) return refusal('submission');
  if (!publicationWindow(page)) return refusal('invalid_publication_window');

  const regulated = await regulatedPages(env, [page]);
  if (regulated.unavailable) return refusal('classification_unavailable');
  if (regulated.ids.has(page.id)) return refusal('regulated');
  const rules = await publishLectRules(env);
  if (rules[page.page_type ?? ''] === null) return refusal('rules_unavailable');

  const fields = sealedFields(env);
  const built = (await buildSnapshots(env, [page], fields, rules))[0];
  const adapters = (await getPublishAdapters(env, fields)).filter((adapter) => takes(adapter, page));
  if (!adapters.length) return refusal('no_target');
  await oweAnnouncement(env, [page.uuid]).run();
  const outcome = await runOnAll(adapters, async (adapter) => {
    const snapshot = outgoing(adapter, built);
    const delivery = await auditPublishTransfer(env, adapter, 'page', [snapshot.page], snapshot.tagCatalogue, actor, [snapshot]);
    await sendPublicationDelivery(env, delivery, () => adapter.publish(snapshot, { operationId: delivery.id }));
  });
  if (reachedTarget(outcome)) await settleAnnouncement(env, [page.uuid]).run();
  return outcome;
}

/** Result of a bulk publish. `published` and `refused` are the input rows split
 *  by whether they reached the targets, so callers can attribute per-page
 *  outcomes without re-reading anything. `failures` is per-target for the whole
 *  slice, matching how unpublishPagesFromTargets reports. */

/**
 * Publishes many draft pages to every target in as few round-trips as possible.
 * Adapters that implement publishMany() write in bulk (D1: batched statements,
 * with the tag catalogue deduplicated across the slice; R2: one index rewrite
 * for the whole slice); the rest fall back to publish() per snapshot, in order.
 *
 * Callers pass pages they already hold, so nothing is re-read: the whole slice
 * costs one submission-mirror check and one tag read per chunk, where the
 * per-page path costs about six round trips each.
 *
 * Submission mirrors and regulated pages are refused exactly as in the
 * single-page path, and reported in `refused` instead of being sent to any
 * adapter, as are pages whose publishing rules are not known. A classification
 * outage refuses the whole slice.
 */
/** W4b R5c: restrict a send to one target and reuse an operation id, for reconciliation. */
export interface OperationScope {
  adapterId: string;
  operationId: string;
}

const scoped = (adapters: PublishAdapter[], scope?: OperationScope) =>
  scope ? adapters.filter((adapter) => adapter.id === scope.adapterId) : adapters;

export async function publishPagesToTargets(env: Env, pages: Page[], actor?: AuditActor, beforeDispatch?: (uuids: string[]) => Promise<void>, scope?: OperationScope): Promise<BulkPublishOutcome> {
  const nothing = { failures: [], published: [], confirmed: [], failedTargets: new Map<number, string[]>() };
  if (regulatedWritesBlocked(env)) return { targets: [], ...nothing, refused: pages,
    refusedRegulated: [], refusedReason: 'writes_unavailable' };
  const fields = sealedFields(env);
  const configured = scoped(await getPublishAdapters(env, fields), scope);
  if (!pages.length) return { targets: configured.map((adapter) => adapter.id), ...nothing, refused: [], refusedRegulated: [] };

  const mirrors = await submissionMirrorIds(env, pages.map((page) => page.id));
  const candidates = pages.filter((page) => !mirrors.has(page.id));

  const regulated = await regulatedPages(env, candidates);
  const refusedRegulated = regulated.unavailable
    ? candidates
    : candidates.filter((page) => regulated.ids.has(page.id));
  const regulatedIds = new Set(refusedRegulated.map((page) => page.id));
  const rules = await publishLectRules(env);
  const unregulated = candidates.filter((page) => !regulatedIds.has(page.id));
  const refusedRules = unregulated.filter((page) => rules[page.page_type ?? ''] === null);

  const refused = [...pages.filter((page) => mirrors.has(page.id)), ...refusedRegulated, ...refusedRules];
  const invalidWindows: Page[] = [];
  const publishable = unregulated.filter(page => {
    if (refusedRules.includes(page)) return false;
    if (publicationWindow(page)) return true;
    invalidWindows.push(page);
    refused.push(page);
    return false;
  });
  const refusals = { refused, refusedRegulated, ...(invalidWindows.length ? { invalidWindows } : {}), ...(refusedRules.length ? { refusedRules } : {}) };
  const adapters = configured.filter((adapter) => publishable.some((page) => takes(adapter, page)));
  const targets = adapters.map((adapter) => adapter.id);
  if (!adapters.length) return { targets, ...nothing, ...refusals };

  const built = await buildSnapshots(env, publishable, fields, rules);
  // A reconciliation (`scope`) settles the event of the publication it repeats.
  if (!scope) await oweAnnouncement(env, publishable.filter((page) => adapters.some((adapter) => takes(adapter, page))).map((page) => page.uuid)).run();
  const failures: string[] = [];
  const stored = new Map(adapters.map((adapter) => [adapter, new Set<string>()]));
  const results = await Promise.allSettled(adapters.map(async (adapter) => {
    const snapshots = built.filter((snapshot) => takes(adapter, snapshot.page)).map((snapshot) => outgoing(adapter, snapshot));
    if (adapter.publishMany) {
      const delivery = await auditPublishTransfer(env, adapter, 'page', snapshots.map(s => s.page), snapshots.flatMap(s => s.tagCatalogue), actor, snapshots, scope?.operationId);
      await sendPublicationDelivery(env, delivery, () => adapter.publishMany!(snapshots, { operationId: delivery.id }),
        beforeDispatch && (() => beforeDispatch(snapshots.map(snapshot => snapshot.page.uuid))));
      for (const snapshot of snapshots) stored.get(adapter)!.add(snapshot.page.uuid);
    } else {
      for (const snapshot of snapshots) {
        const delivery = await auditPublishTransfer(env, adapter, 'page', [snapshot.page], snapshot.tagCatalogue, actor, [snapshot], scope?.operationId);
        await sendPublicationDelivery(env, delivery, () => adapter.publish(snapshot, { operationId: delivery.id }),
          beforeDispatch && (() => beforeDispatch([snapshot.page.uuid])));
        stored.get(adapter)!.add(snapshot.page.uuid);
      }
    }
  }));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      if (result.reason instanceof PublicationDispatchRefusedError) throw result.reason;
      failures.push(adapters[index].id);
      console.error(`Publish target ${adapters[index].id} bulk publish failed:`, result.reason);
    }
  });

  // A page no approved target takes was not published anywhere.
  const published = publishable.filter((page) => adapters.some((adapter) => takes(adapter, page)));
  const confirmed = published.filter((page) => adapters.some((adapter) => stored.get(adapter)!.has(page.uuid)));
  if (!scope && confirmed.length) await settleAnnouncement(env, confirmed.map((page) => page.uuid)).run();
  const failedTargets = new Map(published.map((page) => [page.id,
    adapters.filter((adapter) => takes(adapter, page) && !stored.get(adapter)!.has(page.uuid)).map((adapter) => adapter.id)]));
  return { targets, failures, published, confirmed, failedTargets, ...refusals, ...slugConflict(results) };
}

/**
 * Removes a page from every configured target. Callers that have the page at
 * hand must pass its submission marker so source mirrors are refused.
 */
export async function unpublishPageFromTargets(env: Env, uuid: string, isSubmission = false, actor?: AuditActor): Promise<PublishOutcome> {
  if (isSubmission) return refusal('submission');
  await env.DB.batch(await reserveWithdrawals(env, [uuid]));
  const { targets, failures, auditFailures } = await dispatchReservedWithdrawals(env, [{ uuid }], actor);
  return { targets, failures, ...(auditFailures ? { auditFailures } : {}) };
}

export async function reserveWithdrawals(env: Env, uuids: string[]) {
  if (!uuids.length) return [];
  const recipients = new Map<string, { target: string; pages: string[] }>();
  const active = await getPublishAdapters(env);
  for (const adapter of active) {
    if (adapter.id === 'd1' || adapter.id === 'r2' || adapter.id.startsWith('plugin:')) {
      recipients.set(adapter.approvalKey ?? adapter.id, { target: adapter.id, pages: uuids });
    }
  }
  const ids = JSON.stringify(uuids);
  const previous = await env.DB.prepare(`SELECT recipient, target_id, page_uuid FROM publish_recipients
    WHERE page_uuid IN (SELECT value FROM json_each(?))`).bind(ids)
    .all<{ recipient: string; target_id: string; page_uuid: string }>();
  // Rows from the delivery history name a plugin, not its registration. The
  // plugin that has the name now answers for them; a missing one stays listed.
  const covered = active.flatMap((adapter) => adapter.approvalKey && adapter.approvalKey !== adapter.id ? [adapter.id] : []);
  for (const row of previous.results) {
    if (covered.includes(row.recipient)) continue;
    const entry = recipients.get(row.recipient) ?? { target: row.target_id, pages: [] };
    if (entry.pages !== uuids) entry.pages.push(row.page_uuid);
    recipients.set(row.recipient, entry);
  }
  const statements = [...recipients].flatMap(([recipient, entry]) =>
    reserveTrashRemovals(env.DB, entry.target, recipient, entry.pages));
  if (covered.length) statements.push(forgetRecipients(env.DB, covered, uuids));
  statements.push(settleAnnouncement(env, uuids));
  // A destination added during planning must never be silently omitted.
  statements.push(abortIf(env, `EXISTS (SELECT 1 FROM publish_recipients p
    WHERE page_uuid IN (SELECT value FROM json_each(?)) AND NOT EXISTS
      (SELECT 1 FROM publish_withdrawals w WHERE w.recipient=p.recipient AND w.page_uuid=p.page_uuid))`, [ids]));
  return statements;
}

export function dispatchReservedWithdrawals(env: Env, pages: Array<{ uuid: string; submission_origin?: number | boolean }>, actor?: AuditActor) {
  return unpublishPagesFromTargets(env, pages, actor, undefined, undefined, true);
}

/** Result of a bulk unpublish: `refusedCount` is how many pages were submission
 *  mirrors (skipped, never deleted), so callers can fold it into their metrics. */

/**
 * Removes many pages from every target in as few round-trips as possible.
 * Adapters that implement unpublishMany() delete in bulk (D1: one batch per
 * chunk; R2: one multi-key delete + a single index rewrite); the rest fall back
 * to unpublish() per uuid. Submission mirrors are refused exactly as in the
 * single-page path — publishing/unpublishing one would touch the shared live
 * row — and counted in `refusedCount` instead of being sent to any adapter.
 */
export async function unpublishPagesFromTargets(
  env: Env,
  pages: Array<{ uuid: string; submission_origin?: number | boolean }>,
  actor?: AuditActor,
  beforeDispatch?: (uuids: string[]) => Promise<void>,
  scope?: OperationScope,
  reserved = false,
): Promise<BulkUnpublishOutcome> {
  const targetable = pages.filter((page) => !page.submission_origin);
  const refusedCount = pages.length - targetable.length;
  const uuids = Array.from(new Set(targetable.map((page) => page.uuid)));
  const adapters = scoped(await getPublishAdapters(env), scope);
  const targets = adapters.map((adapter) => adapter.id);
  if (!uuids.length) return { targets, failures: [], refusedCount };
  const pending = reserved ? (await env.DB.prepare(`SELECT recipient, target_id, page_uuid, operation_id, revision
    FROM publish_withdrawals WHERE page_uuid IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(uuids)).all<{recipient: string; target_id: string; page_uuid: string; operation_id: string; revision: number}>()).results : [];
  const failures = [...new Set(pending.filter(row =>
    !adapters.some(adapter => (adapter.approvalKey ?? adapter.id) === row.recipient)).map(row => row.target_id))];
  const reservations = new Map(pending.map(row => [JSON.stringify([row.recipient, row.page_uuid]), row]));
  const auditFailures = new Set<string>();
  let metadata: Promise<WithdrawalRead[]> | undefined;
  const results = await Promise.allSettled(adapters.map(async (adapter) => {
    const reads = () => metadata ??= withdrawalReads(env, 'unpublish', uuids);
    if (adapter.unpublishMany) {
      const one = uuids.length === 1 ? reservations.get(JSON.stringify([adapter.approvalKey ?? adapter.id, uuids[0]])) : undefined;
      const intent = await auditWithdrawal(env, adapter, 'unpublish', uuids, reads, actor, one?.operation_id ?? scope?.operationId);
      if (!intent.audited) auditFailures.add(adapter.id);
      const reservedWithdrawals = reserved ? new Map(pending.filter(row => row.target_id === adapter.id)
        .map(row => [row.page_uuid, row.operation_id])) : undefined;
      const recorded = await sendPublicationDelivery(env, intent.delivery, () => adapter.unpublishMany!(uuids, {
        operationId: intent.delivery.id, reservedWithdrawals,
      }),
        beforeDispatch && (() => beforeDispatch(uuids)));
      if (!recorded) auditFailures.add(adapter.id);
    } else {
      let failure: Error | undefined;
      for (const uuid of uuids) {
        const reservation = reservations.get(JSON.stringify([adapter.approvalKey ?? adapter.id, uuid]));
        // Never allocate a fresh removal over an intervening restoration.
        if (reserved && adapter.id.startsWith('plugin:') && !reservation) continue;
        try {
          const intent = await auditWithdrawal(env, adapter, 'unpublish', [uuid],
            async () => (await reads()).filter(read => read.withdrawalUuid === uuid), actor, reservation?.operation_id ?? scope?.operationId);
          if (!intent.audited) auditFailures.add(adapter.id);
          const recorded = await sendPublicationDelivery(env, intent.delivery, () => adapter.unpublish(uuid, {
            operationId: intent.delivery.id, withdrawalRevision: reservation?.revision,
          }), beforeDispatch && (() => beforeDispatch([uuid])));
          if (!recorded) auditFailures.add(adapter.id);
        } catch (error) {
          if (error instanceof PublicationDispatchRefusedError) throw error;
          failure ??= error instanceof Error ? error : new Error('Withdrawal failed');
        }
      }
      if (failure) throw failure;
    }
  }));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      if (result.reason instanceof PublicationDispatchRefusedError) throw result.reason;
      if (!failures.includes(adapters[index].id)) failures.push(adapters[index].id);
      console.error(`Publish target ${adapters[index].id} bulk unpublish failed:`, result.reason);
    }
  });
  return { targets, failures, refusedCount, ...(auditFailures.size ? { auditFailures: targets.filter(id => auditFailures.has(id)) } : {}) };
}

/** Drops a deleted tag from targets that support it (best effort elsewhere). */
export async function removeTagFromTargets(env: Env, tagId: number | null, actor?: AuditActor, scope?: OperationScope, uuid?: string): Promise<PublishOutcome> {
  const adapters = scoped(await getPublishAdapters(env), scope).filter((adapter) => adapter.removeTag);
  const auditFailures = new Set<string>();
  const target = [uuid ?? String(tagId)];
  let metadata: Promise<WithdrawalRead[]> | undefined;
  const outcome = await runOnAll(adapters, async (adapter) => {
    const intent = await auditWithdrawal(env, adapter, 'remove-tag', target, () => metadata ??= withdrawalReads(env, 'remove-tag', target), actor, scope?.operationId);
    if (!intent.audited) auditFailures.add(adapter.id);
    const recorded = await sendPublicationDelivery(env, intent.delivery, () => adapter.removeTag!(tagId, { operationId: intent.delivery.id }, uuid));
    if (!recorded) auditFailures.add(adapter.id);
  });
  return { ...outcome, ...(auditFailures.size ? { auditFailures: outcome.targets.filter(id => auditFailures.has(id)) } : {}) };
}

/** Tag ids per read, bounded by D1's cap on bound parameters. */
const TAG_ID_CHUNK = 90;

/** Tags handed to a target per call; adapters that batch turn one into a trip. */
const TAG_SYNC_CHUNK = 45;

/**
 * Reads a tag in the shape targets want. Tolerates a tag table that predates
 * `weight` / `taxonomy_slug` — the same legacy shape the tags admin probes for
 * (see tagSchema in routes/admin/tags.ts) — so a resync on an old database
 * mirrors what it has instead of failing.
 */
function toPublishedTag(row: Record<string, unknown>): PublishedTag {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    name: String(row.name ?? ''),
    slug: String(row.slug ?? ''),
    weight: typeof row.weight === 'number' ? row.weight : 5,
    taxonomy_slug: (row.taxonomy_slug as string | null) ?? null,
    parent_tag: (row.parent_tag as number | null) ?? null,
    parent_uuid: (row.parent_uuid as string | null) ?? null,
    lect: (row.lect as string | null) ?? null,
  };
}

/** Every tag, or just the named ones, read in parameter-cap-sized chunks. */
async function readTags(env: Env, tagIds?: number[], taxonomyRequired = false): Promise<PublishedTag[]> {
  // Old schemas may omit taxonomy_slug only when no taxonomy policy depends
  // on it. Never turn an unknowable regulated taxonomy into the default one.
  const fields = taxonomyRequired ? '*, taxonomy_slug' : '*';
  if (!tagIds) {
    const rows = await env.DB.prepare(`SELECT ${fields} FROM tags ORDER BY id`).all<Record<string, unknown>>();
    return rows.results.map(toPublishedTag);
  }
  const unique = Array.from(new Set(tagIds));
  const tags: PublishedTag[] = [];
  for (let index = 0; index < unique.length; index += TAG_ID_CHUNK) {
    const chunk = unique.slice(index, index + TAG_ID_CHUNK);
    const rows = await env.DB.prepare(`SELECT ${fields} FROM tags WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk)
      .all<Record<string, unknown>>();
    tags.push(...rows.results.map(toPublishedTag));
  }
  return tags;
}

/**
 * Pushes tags to every target that keeps a catalogue, so a rename or a
 * re-grouping reaches readers immediately instead of waiting for every page
 * carrying the tag to be republished. Pass no ids to resync the whole table.
 * `count` is how many tags were actually found and sent.
 */
export async function publishTagsToTargets(
  env: Env,
  tagIds?: number[],
  actor?: AuditActor,
  scope?: OperationScope,
): Promise<PublishOutcome & { count: number; refusedCount?: number }> {
  if (regulatedWritesBlocked(env)) return { ...refusal('writes_unavailable'), count: 0 };
  const adapters = scoped(await getPublishAdapters(env), scope).filter((adapter) => adapter.publishTags && (adapter.accepts?.(null) ?? true));
  const targets = adapters.map((adapter) => adapter.id);
  if (!adapters.length || (tagIds && !tagIds.length)) return { targets, failures: [], count: 0 };
  const classes = await resolveDataClasses(env, true);
  if (!classes.ok) return { ...refusal('classification_unavailable'), count: 0 };
  let found: PublishedTag[];
  try {
    found = await readTags(env, tagIds, [...classes.exact.keys()].some(key => key.startsWith('taxonomy:')));
  } catch (error) {
    console.error('Publish: tag classification source unavailable', error);
    return { ...refusal('classification_unavailable'), count: 0 };
  }
  if (found.some(tag => !inventoried(env, 'taxonomy', tag.taxonomy_slug ?? 'default'))) {
    return { ...refusal('classification_unavailable'), count: 0 };
  }
  const tags = found.filter(tag => publishable(classFor(classes, 'taxonomy', tag.taxonomy_slug ?? 'default')));
  const refusedCount = found.length - tags.length;
  if (refusedCount && !tags.length) return { ...refusal('regulated'), count: 0, refusedCount };
  if (!tags.length) return { targets, failures: [], count: 0 };
  // Chunked so resyncing a large tag table stays inside the subrequest budget:
  // an adapter that batches (D1) turns each chunk into one round-trip.
  const outcome = await runOnAll(adapters, async (adapter) => {
    for (let index = 0; index < tags.length; index += TAG_SYNC_CHUNK) {
      const chunk = outgoingTags(adapter, tags.slice(index, index + TAG_SYNC_CHUNK));
      const delivery = await auditPublishTransfer(env, adapter, 'tags', [], chunk, actor, undefined, scope?.operationId);
      await sendPublicationDelivery(env, delivery, () => adapter.publishTags!(chunk, { operationId: delivery.id }));
    }
  });
  return { ...outcome, count: tags.length, ...(refusedCount ? { refusedCount } : {}) };
}

/** Pushes one tag, after an admin create or edit. */
export async function publishTagToTargets(env: Env, tagId: number, actor?: AuditActor): Promise<PublishOutcome> {
  return publishTagsToTargets(env, [tagId], actor);
}

/** First configured adapter that can answer live-state reads, if any. */
async function liveReader(env: Env): Promise<PublishAdapter | null> {
  const adapters = await getPublishAdapters(env);
  return adapters.find((adapter) => adapter.liveMap && adapter.listLiveByTypes) ?? null;
}

export async function getLiveLect(env: Env, uuid: string, actor?: AuditActor): Promise<string | null> {
  const reader = await liveReader(env);
  if (!reader) return null;
  const pages = [...(await reader.liveMap!([uuid])).values()];
  await auditLiveReads(env, reader, pages, actor);
  return pages.find(page => page.uuid === uuid)?.lect ?? null;
}

export async function liveMapForDraftPages(env: Env, draftPages: Page[], actor?: AuditActor): Promise<Map<string, LivePageSnapshot>> {
  const reader = await liveReader(env);
  if (!reader) return new Map();
  const uuids = Array.from(new Set(draftPages.map((page) => page.uuid)));
  if (!uuids.length) return new Map();
  const combined = new Map<string, LivePageSnapshot>();
  for (let index = 0; index < uuids.length; index += 90) {
    const chunk = uuids.slice(index, index + 90);
    const liveMap = await reader.liveMap!(chunk);
    liveMap.forEach((page, uuid) => combined.set(uuid, page));
  }
  await auditLiveReads(env, reader, [...combined.values()], actor);
  return combined;
}

export async function listLiveByTypes(env: Env, pageTypes: string[], actor?: AuditActor): Promise<LivePageSnapshot[]> {
  const reader = await liveReader(env);
  if (!reader) return [];
  const pages = await reader.listLiveByTypes!(pageTypes);
  await auditLiveReads(env, reader, pages, actor);
  return pages;
}

/** Human-readable flash fragment for a partially failed publish. */
export function describeFailures(outcome: PublishOutcome): string | null {
  if (!outcome.failures.length) return null;
  return outcome.failures.join(', ') + (outcome.conflict ? ` (${outcome.conflict})` : '');
}

/** Flash after an individual publish request. */
export function publishFlash(outcome: PublishOutcome): string {
  if (outcome.refusedReason === 'writes_unavailable') {
    return 'Publication is unavailable while regulated writes are contained';
  }
  if (outcome.refusedReason === 'regulated') {
    return 'This page holds regulated data and cannot be published';
  }
  if (outcome.refusedReason === 'classification_unavailable') {
    return 'Not published: the data classification could not be read, so regulated data cannot be ruled out';
  }
  if (outcome.refusedReason === 'rules_unavailable') {
    return 'Not published: the plugin that decides what this page type makes public could not be reached. Try again when it is back online';
  }
  if (outcome.refusedReason === 'invalid_publication_window') return 'Invalid publication window';
  if (outcome.refusedReason === 'no_target') return 'Not published: no publish target takes this page type';
  if (outcome.refused) return 'Submission pages cannot be published — they mirror source data from the published database';
  const failed = describeFailures(outcome);
  if (!failed) return 'Page published successfully';
  if (outcome.conflict && outcome.failures.length === outcome.targets.length) return `Page not published: ${outcome.conflict}`;
  return `Page published, but these targets failed: ${failed}`;
}
