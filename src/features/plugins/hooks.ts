import { pluginHeaders } from './transport';
import { MASK } from '../../core/render/privacy';
import { recordOperationOutcome, recordOperationSent, type ExternalOperation } from '../../core/compliance/operations/external-operations';
import { legacyPageFilter } from '../../core/auth/access/page-access';
// ============================================================
// Lifecycle hook dispatch — fans a CMS event out to every plugin
// that subscribed to it in its manifest.
//
// Hooks are best-effort: delivered via executionCtx.waitUntil so
// they never block the editor response, and failures are logged
// rather than surfaced to the user.
// ============================================================

import type { AppContext } from '../../core/http/context';
import type { Env, JWTPayload } from '../../types';
import type { PluginHookEvent } from './types';
import { pluginsForHook, pluginById, PLUGIN_ORIGIN, PLUGIN_PREFIX } from './registry';
import { pluginTenantId } from './proxy';
import { auditHookDelivery } from './hook-audit';
import type { AuditActor } from '../../core/compliance/audit/types';
import { logAudit } from '../../core/compliance/audit/writers';
import { approvedReadablePageTypes, pageTypeScopeAllows } from './page-types';

/** A minimal page snapshot delivered to plugins. Plugins receive whatever the
 *  triggering handler has on hand — `id` is always present. */
export interface HookPage {
  id: number;
  uuid?: string;
  page_type?: string | null;
  name?: string;
  slug?: string;
}

/** Lifecycle events the CMS emits. */
export type HookEvent = PluginHookEvent;

/**
 * Fire-and-forget hook dispatch. Safe to call from any admin handler; it never
 * throws and never blocks the response.
 */
export function dispatchHook(c: AppContext, event: HookEvent, page: HookPage): void {
  // Every page lifecycle event flows through here — the natural choke point
  // for the audit trail.
  logAudit(c, `page.${event}`, 'page', page.id, {
    name: page.name,
    slug: page.slug,
    page_type: page.page_type,
  });

  const promise = deliverHook(c.env, c.get('user'), event, page).catch(error => console.error('hook delivery withheld or failed', error));
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    // No ExecutionContext (e.g. unit tests) — let the promise run detached.
    void promise.catch(() => {});
  }
}

/**
 * Awaitable core: POSTs the event to each subscribed plugin. Exported so tests
 * can await delivery deterministically.
 */
export async function deliverHook(
  env: Env,
  user: JWTPayload | undefined,
  event: HookEvent,
  page: HookPage,
): Promise<void> {
  await deliverHooks(env, user, event, [page]);
}

/** Pages per bulk hook POST — bounds the payload size per delivery. */
const HOOK_BATCH_SIZE = 100;

/**
 * Bulk delivery: one POST per subscribed plugin per HOOK_BATCH_SIZE pages,
 * instead of one fetch per page — a thousand-guest bulk delete used to fan out
 * a thousand subrequests (and their CPU) from a single invocation. The payload
 * carries the chunk in `pages`; `page` stays set to the first entry so handlers
 * written for single-page payloads keep working.
 */
export async function deliverHooks(
  env: Env,
  user: JWTPayload | undefined,
  event: HookEvent,
  pages: HookPage[],
  initiatingActor?: AuditActor,
): Promise<void> {
  if (!pages.length) return;
  const plugins = await pluginsForHook(env, event);
  if (plugins.length === 0) return;

  const actor: AuditActor = initiatingActor ?? { userId: user?.sub ?? null, roles: user?.role ?? null, sessionSid: user?.sid ?? null, via: user ? null : 'system:background' };
  const userPayload = user
    ? { id: user.sub, email: MASK, name: MASK, role: user.role }
    : null;
  const tenantId = pluginTenantId(env);

  for (let start = 0; start < pages.length; start += HOOK_BATCH_SIZE) {
    const candidates = pages.slice(start, start + HOOK_BATCH_SIZE);
    // A per-page access policy governs which *users* see a page; it says
    // nothing about plugins. Pages without one go to every subscriber, as
    // before. A page with one goes only to plugins whose declared and
    // admin-approved page-type scope covers its type.
    const rows = await env.DB.prepare(`SELECT target.key AS idx,
        COALESCE(json_extract(target.value,'$.page_type'), p.page_type) AS page_type,
        NOT ${legacyPageFilter("COALESCE(json_extract(target.value,'$.uuid'),p.uuid)")} AS restricted
      FROM json_each(?) target
      LEFT JOIN pages p ON p.id = json_extract(target.value,'$.id')`)
      .bind(JSON.stringify(candidates.map(({ id, uuid, page_type }) => ({ id, uuid, page_type: page_type ?? null }))))
      .all<{ idx: number; page_type: string | null; restricted: number }>();

    for (const candidate of plugins) {
      // Re-read host-owned enablement/secret immediately before each chunk.
      const plugin = await pluginById(env, candidate.manifest.id);
      if (!plugin || !plugin.secret || !(plugin.manifest.hooks ?? []).includes(event)) continue;
      const restricted = rows.results.filter(row => row.restricted);
      const scope = restricted.length
        ? await approvedReadablePageTypes(env.DB, plugin.manifest.id, plugin.manifest.contentTypes)
        : null;
      const chunk = rows.results
        .filter(row => !row.restricted || (row.page_type !== null && scope !== null
          && pageTypeScopeAllows(scope.approved, row.page_type) && pageTypeScopeAllows(scope.declared, row.page_type)))
        .map(row => candidates[row.idx]);
      const withheld = rows.results.length - chunk.length;
      if (withheld) {
        console.warn(`Plugin hook ${event}: ${withheld} page(s) with an access policy withheld from plugin `
          + `${plugin.manifest.id}: their page type is outside its approved scope`);
      }
      if (!chunk.length) continue;
      // A hook may outlive a deleted page. Send stable references only.
      const references = chunk.map(({ id, uuid, page_type }) => ({ id, uuid, page_type }));
      const body = JSON.stringify({ event, page: references[0], pages: references, user: userPayload });
      const deliveryId = await auditHookDelivery(env, plugin, user, event, chunk, actor);
      // W4b R4: the hook's audit delivery id is its operation id. Hooks stay
      // best-effort for the caller; an uncertain one waits for an operator.
      const operation: ExternalOperation = { id: deliveryId, kind: 'plugin.hook', destination: `plugin:${plugin.manifest.id}`,
        targets: chunk.map(page => page.uuid ?? String(page.id)), actor: { userId: actor.userId, via: actor.via }, dataClass: 'none' };
      try {
        await recordOperationSent(env, operation);
      } catch (error) {
        console.error(`Plugin hook ${event} not sent: its operation could not be recorded`, error);
        continue;
      }
      let outcome: 'done' | 'uncertain' = 'uncertain';
      try {
        const response = await plugin.fetcher.fetch(`${PLUGIN_ORIGIN}${PLUGIN_PREFIX}/hooks/${event}`, {
          method: 'POST', body,
          headers: pluginHeaders(plugin.secret, tenantId, new Headers({
            'content-type': 'application/json', 'x-cms-operation-id': operation.id,
          })),
        });
        if (!response.ok) console.error(`Plugin hook ${event} returned ${response.status}`);
        else outcome = 'done';
        await response.body?.cancel();
      } catch (error) { console.error(`Plugin hook ${event} failed:`, error); }
      await recordOperationOutcome(env, operation, outcome).catch(() => {});
    }
  }
}
