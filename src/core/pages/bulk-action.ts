import { pageAccessFilter, type PageAccessFilter } from '../auth/access/page-access';
import { applyLocalPageChanges, type LocalPageChange, type ContentBatchContext } from '../compliance/evidence/batch-mutation-evidence';
// Applying one action to many pages: publish, unpublish, move to trash, change tags,
// or replace text in draft content.
//
// Core, not a feature, for the same reason the advanced-search query builder
// is: two callers need it and neither may depend on the other. The search
// screen runs it inline when there is nothing durable to run it on, and the
// jobs feature runs it one bounded slice at a time from a queue. All it
// touches is core — pages, the publish targets, the trash, the audit
// log — so it carries no job or screen concepts of its own.

import { coreExtensions, type PageEvent, type PageEventPage } from '../extensions';
import { publication, requireTrashLifecycle } from '../../features/services';
import type { Env, JWTPayload, Page } from '../../types';
import type { TrashedPageRef } from './trash-lifecycle';
import { advancedSearchMatchingPageIds, type AdvancedSearchCriterion, type AdvancedSearchOperator } from '../search/database/search';
import { logAuditBatch, type AuditActor } from '../compliance/audit/audit';
import { withDraftMetadata } from './page-logic';
import { safeParseLect, stringifyLect } from './lect/storage';
import { type Lect } from './lect/model';
import { assertRegulatedWritesAllowed } from '../compliance/regulated-writes';

/** The bulk actions a page listing offers. */
export type BulkPageAction = 'publish' | 'unpublish' | 'delete' | 'add_tag' | 'remove_tag' | 'replace_text';

export function isLocalBulkEdit(action: BulkPageAction): action is 'add_tag' | 'remove_tag' | 'replace_text' {
  return action === 'add_tag' || action === 'remove_tag' || action === 'replace_text';
}

/** Extra values used only by the bulk actions that need them. */
export interface BulkPageActionOptions {
  targetTagIds?: number[];
  searchText?: string;
  replacementText?: string;
}

export interface LectTextReplacementPreview {
  path: string;
  currentValue: string;
  futureValue: string;
}

/**
 * Pages per slice. A slice is sized to fit one Worker invocation's subrequest
 * budget: publishing fans out to every configured target per page, so a larger
 * slice is what makes a bulk action fail at the 1000-subrequest limit.
 */
export const BULK_ACTION_PAGE_LIMIT = 100;

/** What one slice of a bulk action achieved. */
export interface BulkPageActionOutcome {
  updated: number;
  /** Pages the publish targets declined: submission mirrors and regulated pages. */
  refused: number;
  /** Targets that errored, by name. */
  failedTargets: Set<string>;
}

/** The criteria half of a bulk action over a whole result set. */
export interface BulkTargetQuery {
  pageTypes: string[];
  criteria: AdvancedSearchCriterion[];
  operator: AdvancedSearchOperator;
  /** Narrows to a page-list publication status. */
  status?: 'draft' | 'scheduled' | 'live' | 'ended';
}

/**
 * Every page id a `scope: 'all'` bulk action covers. Resolved once, up front:
 * the criteria are evaluated against the draft table now, so a page edited
 * while the action runs cannot slip in or out of the set half way through.
 */
export async function resolveBulkTargetIds(env: Env, query: BulkTargetQuery, actor?: AuditActor, access?: PageAccessFilter): Promise<number[]> {
  const ids = await advancedSearchMatchingPageIds(env.DB, query.pageTypes, query.criteria, query.operator, access);
  if (!query.status) return ids;

  const publishing = publication();
  if (!publishing) return query.status === 'draft' ? ids : [];
  const pages = await draftPagesByIds(env.DB, ids);
  return publishing.filterDraftIdsByStatus(env, pages, query.pageTypes, query.status, actor);
}

/**
 * Applies `action` to `ids`. Caller-bounded: pass at most
 * BULK_ACTION_PAGE_LIMIT ids per call, and drive the slices yourself.
 */
export async function applyBulkPageAction(
  env: Env,
  user: JWTPayload,
  action: BulkPageAction,
  ids: number[],
  options: BulkPageActionOptions = {},
  context: ContentBatchContext = {},
): Promise<BulkPageActionOutcome> {
  const publishing = publication();
  if (action !== 'unpublish') assertRegulatedWritesAllowed(env);
  const failedTargets = new Set<string>();
  let updated = 0;
  let refused = 0;

  const localEdit = isLocalBulkEdit(action);
  if (!ids.length) {
    if (localEdit && context.job?.checkpoint) await applyLocalPageChanges(env, user, [], context);
    return { updated, refused, failedTargets };
  }
  const access = pageAccessFilter(user, 'write', 'p.uuid', true);
  if (localEdit &&
      (ids.length > BULK_ACTION_PAGE_LIMIT || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length)) {
    throw new Error('Invalid bulk target manifest');
  }
  if (action === 'delete' && ids.length > BULK_ACTION_PAGE_LIMIT) throw new Error('Invalid lifecycle slice');
  const requested = [...new Set(ids)];
  const authorized = await env.DB.prepare(`SELECT id FROM pages p
    WHERE id IN (SELECT value FROM json_each(?)) AND ${access.sql}`)
    .bind(JSON.stringify(requested), ...access.args).all<{ id: number }>();
  const allowed = new Set(authorized.results.map(page => page.id));
  ids = requested.filter(id => allowed.has(id));
  if (!ids.length) {
    if (localEdit && context.job?.checkpoint) await applyLocalPageChanges(env, user, [], context);
    return { updated, refused, failedTargets };
  }

  if (localEdit) {
    const pages = await draftPagesByIds(env.DB,[...new Set(ids)]);
    const changes: LocalPageChange[] = [];
    if (action === 'replace_text') {
      const searchText=options.searchText??'';
      if (!searchText) return {updated,refused,failedTargets};
      for (const page of pages) {
        const replaced=replaceLectText(safeParseLect(page.lect),searchText,options.replacementText??'');
        const name=replaceLiteralText(page.name,searchText,options.replacementText??'');
        if (!replaced.changed && name===page.name) continue;
        const lect=replaced.changed ? stringifyLect(withDraftMetadata(replaced.lect,Number.parseInt(user.sub,10)||0)):page.lect;
        changes.push({before:page,name,lect});
      }
    } else {
      const tagIds=[...new Set((options.targetTagIds??[]).filter(id=>Number.isSafeInteger(id)&&id>0))];
      if (tagIds.length>5000) throw new Error('Bulk tag manifest requires review');
      const [tags,links]=await env.DB.batch([
        env.DB.prepare('SELECT id FROM tags WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id').bind(JSON.stringify(tagIds)),
        env.DB.prepare('SELECT page_id,tag_id FROM page_tags WHERE page_id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 5001').bind(JSON.stringify(pages.map(p=>p.id))),
      ]);
      if (links.results.length>5000) throw new Error('Bulk tag manifest requires review');
      const existing=new Set((tags.results as Array<{id:number}>).map(t=>t.id));
      for (const page of pages) {
        const old=(links.results as Array<{page_id:number;tag_id:number}>).filter(l=>l.page_id===page.id).map(l=>l.tag_id);
        const next=action==='add_tag' ? [...new Set([...old,...existing])] : old.filter(id=>!existing.has(id));
        if (action==='add_tag' ? [...existing].every(id=>old.includes(id)) : next.length===old.length) continue;
        changes.push({before:page,tags:next,previousTagIds:old});
      }
    }
    await applyLocalPageChanges(env,user,changes,context);
    await emitPageLifecycle(env,user,'update',changes.map(c=>({...c.before,name:c.name??c.before.name})),true);
    return {updated:changes.length,refused,failedTargets};
  }

  if (action === 'delete') {
    const deleted: TrashedPageRef[] = [];
    for (const chunk of [ids]) {
      const local=await requireTrashLifecycle().mutatePageLifecycle(env,user,'trash',{ids:chunk},context);
      const trashed=local.pages;
      if (!trashed.length) continue;
      // Withdraw the whole committed slice with one batch per target.
      const outcome = await publishing?.unpublishPagesFromTargets(env, trashed, { userId: user.sub, roles: user.role, sessionSid: user.sid ?? null, via: null });
      refused += outcome?.refusedCount ?? 0;
      outcome?.failures.forEach((target) => failedTargets.add(target));
      deleted.push(...trashed);
      updated += trashed.length;
    }
    await emitPageLifecycle(env, user, 'delete', deleted,true);
    return { updated, refused, failedTargets };
  }

  if (!publishing) throw new Error('Publishing is unavailable in this build');

  // Publish and unpublish both fan out to every configured target, so both go
  // through the set-based form: one submission-mirror check and one tag read
  // for the slice, and one batch per target — not the ~6 round trips per page
  // the per-page helpers cost, which is what put a full slice within reach of
  // the 1000-subrequest limit.
  const pages = await draftPagesByIds(env.DB, ids);
  const succeeded: Page[] = [];

  if (action === 'publish') {
    const outcome = await publishing.publishPagesToTargets(env, pages, {
      userId: user.sub, roles: user.role, sessionSid: user.sid ?? null, via: null,
    }, context.job?.authorizePublication);
    outcome.failures.forEach((target) => failedTargets.add(target));
    succeeded.push(...outcome.published);
    updated += outcome.published.length;
    refused += outcome.refused.length;
  } else {
    const mirrors = await publishing.submissionMirrorIds(env.DB, pages.map((page) => page.id));
    const outcome = await publishing.unpublishPagesFromTargets(
      env,
      pages.map((page) => ({ uuid: page.uuid, submission_origin: mirrors.has(page.id) ? 1 : 0 })),
      { userId: user.sub, roles: user.role, sessionSid: user.sid ?? null, via: null },
      context.job?.authorizePublication,
    );
    outcome.failures.forEach((target) => failedTargets.add(target));
    succeeded.push(...pages.filter((page) => !mirrors.has(page.id)));
    updated += succeeded.length;
    refused += outcome.refusedCount;
  }

  await emitPageLifecycle(env, user, action, succeeded);

  return { updated, refused, failedTargets };
}

/** The flash a finished bulk action reports. */
export function bulkActionFlash(
  action: BulkPageAction,
  count: number,
  refused = 0,
  failedTargets: string[] = [],
): string {
  const past = action === 'delete'
    ? 'moved to trash'
    : action === 'add_tag'
      ? 'tagged'
      : action === 'remove_tag'
        ? 'had tags removed'
        : action === 'replace_text'
          ? 'had text replaced'
        : `${action}ed`;
  const pageLabel = count === 1 ? 'page' : 'pages';
  const base = count === 0 ? 'No pages updated' : `${count} ${pageLabel} ${past}`;
  const notes: string[] = [];
  if (refused) {
    notes.push(`${refused} ${refused === 1 ? 'page was' : 'pages were'} skipped (submission mirrors or regulated data)`);
  }
  if (failedTargets.length) notes.push(`target failures: ${failedTargets.join(', ')}`);
  return notes.length ? `${base}; ${notes.join('; ')}` : base;
}

/**
 * Literal, case-sensitive replacement in user-authored Lect values. Structural
 * metadata and pointer values are left intact, while blocks/items are walked
 * recursively. JSON keys are never modified.
 */
export function replaceLectText(lect: Lect, searchText: string, replacementText: string): { lect: Lect; changed: boolean } {
  const result = transformLectText(lect, searchText, replacementText);
  return { lect: result.lect, changed: result.changes.length > 0 };
}

/** Literal, case-sensitive replacement for a single text value. */
export function replaceLiteralText(value: string, searchText: string, replacementText: string): string {
  return searchText && value.includes(searchText)
    ? value.split(searchText).join(replacementText)
    : value;
}

/** Builds the field-level before/after rows used by the confirmation preview. */
export function previewLectTextReplacement(
  lect: Lect,
  searchText: string,
  replacementText: string,
): { lect: Lect; changes: LectTextReplacementPreview[] } {
  return transformLectText(lect, searchText, replacementText);
}

function transformLectText(
  lect: Lect,
  searchText: string,
  replacementText: string,
): { lect: Lect; changes: LectTextReplacementPreview[] } {
  if (!searchText) return { lect, changes: [] };
  const changes: LectTextReplacementPreview[] = [];

  const visit = (value: unknown, path: string[], key = ''): unknown => {
    if (typeof value === 'string') {
      if (key.startsWith('_') || !value.includes(searchText)) return value;
      const futureValue = replaceLiteralText(value, searchText, replacementText);
      changes.push({ path: path.join('.'), currentValue: value, futureValue });
      return futureValue;
    }
    if (Array.isArray(value)) {
      return value.map((entry, index) => visit(entry, [
        ...path.slice(0, -1),
        `${path.at(-1) ?? 'item'}[${index + 1}]`,
      ]));
    }
    if (!value || typeof value !== 'object') return value;

    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      const displayKey = childKey === '_blocks' ? 'blocks' : childKey === '_tags' ? 'tags' : childKey;
      result[childKey] = childKey === '_pointers'
        ? childValue
        : visit(childValue, [...path, displayKey], childKey);
    }
    return result;
  };

  return { lect: visit(lect, []) as Lect, changes };
}

// Records audit rows and fires lifecycle hooks for a whole batch of pages at
// once: one DB.batch of audit inserts instead of an INSERT per page, and hooks
// delivered in chunked bulk POSTs rather than one fetch per page. Both are
// best-effort (a failed audit or hook never fails the bulk action), mirroring
// the plugin bulk path.
async function emitPageLifecycle(
  env: Env,
  user: JWTPayload,
  event: PageEvent,
  pages: PageEventPage[],
  durableEvidence = false,
): Promise<void> {
  if (!pages.length) return;
  const auditPromise = durableEvidence ? Promise.resolve() : logAuditBatch(env, user, pages.map((page) => ({
    action: `page.${event}`,
    entityType: 'page',
    entityId: page.id,
    detail: { name: page.name, slug: page.slug, page_type: page.page_type },
  })));
  const hooksPromise = coreExtensions().notifyPageEvent?.(env, user, event, pages) ?? Promise.resolve();
  await Promise.allSettled([auditPromise, hooksPromise]);
}

/** Draft rows for `ids`, in the order given, skipping ids that no longer exist. */
export async function draftPagesByIds(db: D1DatabaseClient, ids: number[], access?: PageAccessFilter): Promise<Page[]> {
  const pages: Page[] = [];
  for (const chunk of chunks(ids)) {
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await db.prepare(`SELECT p.* FROM pages p WHERE id IN (${placeholders}) AND ${access?.sql ?? '1'}`)
      .bind(...chunk, ...(access?.args ?? []))
      .all<Page>();
    pages.push(...rows.results);
  }
  const byId = new Map(pages.map((page) => [page.id, page]));
  return ids.map((id) => byId.get(id)).filter((page): page is Page => !!page);
}

function chunks<T>(values: T[], size = 90): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}
