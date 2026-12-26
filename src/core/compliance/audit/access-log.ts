// Collect reads on the request context and flush them before a response or
// disclosure. Read classification and row preparation live in read-classification.ts.

import { classificationLabel, includeClassification, labelFile } from '../classification/labels';
import { createMiddleware } from 'hono/factory';
import type { Env, Variables } from '../../../types';
import type { AppContext } from '../../http/context';
import { wantsJsonResponse } from '../../http/error-response';
import { requestContext } from '../../http/request-context';
import type { DataClassMap } from '../classification/model';
import { contextActor } from './envelope';
import { prepareReadAudits } from './read-classification';
import type { AuditActor, AuditRow, PendingRead } from './types';
import { writeAuditRows, writeBackgroundAuditRows } from './writers';

/** Shared read boundaries use this to withhold a response without exposing source errors. */
export class ReadAuditUnavailableError extends Error {
  constructor() { super('Sensitive read audit unavailable'); }
}

function buffer(): PendingRead[] | undefined {
  const context = requestContext.getStore();
  if (!context) return undefined;
  context.pendingReads ??= [];
  return context.pendingReads;
}

/**
 * Announces that this request returned rows from a container. Cheap and
 * synchronous: it appends to the buffer on the request context and decides
 * nothing. Outside a request context it is a no-op.
 */
export function recordRead(read: PendingRead): void {
  buffer()?.push(read);
}

/**
 * Announces a set of pages, one entry per page type. A mixed list produces one
 * row per classified type — "read 12 patient_note rows" — rather than one row
 * for the whole page, which would be unattributable to a container, or one per
 * result, which would be unreadable.
 */
export function recordPageReads(
  action: string,
  pages: ReadonlyArray<{ id: number | string; uuid?: string; page_type?: string | null }>,
  opts: { actor?: AuditActor; queryFingerprint?: string; minimumClass?: PendingRead['minimumClass'] } = {},
): void {
  if (!pages.length) return;
  const byType = new Map<string, string[]>();
  for (const page of pages) {
    const type = page.page_type ?? 'default';
    const ids = byType.get(type) ?? [];
    ids.push(String(page.id));
    byType.set(type, ids);
  }
  for (const [type, ids] of byType) {
    recordRead({
      action,
      kind: 'page_type',
      key: type,
      targetType: 'page',
      ids,
      count: ids.length,
      queryFingerprint: opts.queryFingerprint,
      minimumClass: opts.minimumClass,
      actor: opts.actor,
      uuidById: Object.fromEntries(pages.filter(page => (page.page_type ?? 'default') === type && page.uuid).map(page => [String(page.id), page.uuid!])),
    });
  }
}

/** Taxonomy labels and tag values are sensitive even outside page reads. */
export function recordTagReads(action: string, tags: ReadonlyArray<{ id: string | number; taxonomy_slug?: string | null }>, actor?: AuditActor): void {
  const groups = new Map<string, Set<string>>();
  for (const tag of tags) {
    const key = tag.taxonomy_slug ?? 'default';
    const ids = groups.get(key) ?? new Set<string>();
    ids.add(String(tag.id));
    groups.set(key, ids);
  }
  for (const [key, ids] of groups) recordRead({ action, kind: 'taxonomy', key, targetType: 'tag', ids: [...ids], count: ids.size, actor });
}

export function recordTaxonomyReads(action: string, taxonomies: ReadonlyArray<{ slug: string }>, actor?: AuditActor): void {
  for (const { slug } of taxonomies) recordRead({ action, kind: 'taxonomy', key: slug, targetType: 'taxonomy', ids: [slug], count: 1, actor });
}

export function recordTableReads(action: string, table: string, ids: ReadonlyArray<string | number>, actor?: AuditActor): void {
  if (!ids.length) return;
  // Personal account records stay labelled even on installations without
  // a table policy. The signed-in user's navigation alone is not a user list.
  if ((table === 'users' && action !== 'user.chrome-read') || table === 'pending_users') includeClassification('pii');
  const unique = [...new Set(ids.map(String))];
  recordRead({ action, kind: 'table', key: table, targetType: table, ids: unique, count: unique.length, actor });
}

/** Shared metadata loaders may be used several times in one render. Keep one
 * identifier set per source/action/actor, including an empty lookup. No values. */
export function recordMetadataReads(action: string, table: string, ids: ReadonlyArray<string | number>, targetType = table): void {
  const pending = buffer();
  if (!pending) return;
  const previous = pending.find(read => read.action === action && read.kind === 'table' && read.key === table && read.targetType === targetType && !read.actor);
  const unique = [...new Set([...(previous?.ids ?? []), ...ids.map(String)])];
  if (previous) { previous.ids = unique; previous.count = unique.length; }
  else recordRead({ action, kind: 'table', key: table, targetType, ids: unique, count: unique.length });
}

export function recordContributorReads(action: string, ids: readonly string[]): void {
  for (const key of new Set(ids)) {
    const pending = buffer();
    if (!pending || pending.some(read => read.action === action && read.kind === 'plugin' && read.key === key && !read.actor)) continue;
    recordRead({ action, kind: 'plugin', key, targetType: 'plugin_metadata', ids: [key], count: 1 });
  }
}

/** Flush before a plugin/service side effect, not only before the HTTP reply. */
export async function flushReadAudit(c: AppContext, disclosure?: { destination: string; operation: string }): Promise<Response | null> {
  const context = requestContext.getStore();
  const pending = context?.pendingReads;
  if (!context || !pending?.length) return null;
  delete context.pendingReads;
  const detail = disclosure ? { ...disclosure, delivery_id: crypto.randomUUID(), phase: 'intent' } : undefined;
  const reads = detail ? pending.map(read => ({ ...read, detail: { ...read.detail, ...detail }, eventClass: 'export' as const })) : pending;
  try { await auditReads(c, reads, !!disclosure); return null; }
  catch (error) {
    console.error('access log unavailable; refusing disclosure', error);
    return auditUnavailable(c);
  }
}

/** `policy`: one the caller has proven was current when it read the rows. */
export async function auditBackgroundReads(env: Env, pending: PendingRead[], actor: AuditActor, options: { exact?: boolean; policy?: DataClassMap } = {}): Promise<AuditRow[]> {
  const groups = await prepareReadAudits(env, pending, actor, true, options.policy);
  for (const group of groups) {
    const strict = options.exact || group.strict || group.rows.some(row => row.eventClass === 'export');
    await writeBackgroundAuditRows(env, group.rows, group.actor, strict);
  }
  return groups.flatMap(group => group.rows);
}

export async function auditReads(c: AppContext, pending: PendingRead[], strict = false): Promise<void> {
  const groups = await prepareReadAudits(c.env, pending, contextActor(c), strict);
  for (const group of groups.values()) {
    for (const row of group.rows) includeClassification(row.dataClass);
    if (strict || group.strict) {
      await writeAuditRows(c, group.rows, group.actor, true);
    } else {
      const promise = writeAuditRows(c, group.rows, group.actor);
      try { c.executionCtx.waitUntil(promise); } catch { await promise; }
    }
  }
}

export function auditUnavailable(c: AppContext): Response {
  return wantsJsonResponse(c.req.raw)
    ? Response.json({ success: false, error: 'Audit log unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
    : new Response('Audit log unavailable', { status: 503, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
}

/**
 * Drains the request's announced reads and writes the classified ones.
 *
 * Mounted globally so it covers the admin screens, the contributor API and the
 * public media routes in one place. When nothing was announced it costs a map
 * lookup.
 */
export const accessLog = createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
  await next();
  const media = requestContext.getStore()?.pendingReads?.find(read => read.action === 'media.read' && read.kind === 'media_prefix');
  const refused = await flushReadAudit(c);
  if (refused) { c.res = refused; return; }
  const label = classificationLabel();
  if (!label || !c.res.ok || c.res.status === 204) return;
  const admin = c.req.path === '/admin' || c.req.path.startsWith('/admin/');
  if (!admin && !media) return;
  c.header('X-CMS-Classification', label);
  const headers = c.res.headers;
  if (media) labelFile(headers, media.key);
  if (admin && headers.get('Content-Type')?.startsWith('text/html')) {
    // The client renderer preserves this direct child of the bootstrap body.
    c.res = new HTMLRewriter().on('#cms-client-root', {
      element(el) {
        if (label === 'PII') {
          // The admin layout moves this marker into the sidebar after rendering.
          el.before('<span data-cms-classification="PII" hidden>PII</span>', { html: true });
          return;
        }
        el.before(`<div data-cms-classification="${label}" class="md:ml-64 bg-gray-900 px-4 py-2 text-sm font-semibold text-white">${label}</div>`, { html: true });
      },
    }).transform(c.res);
  }
});
