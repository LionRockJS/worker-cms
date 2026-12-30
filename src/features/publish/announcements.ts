// A page is announced as published once, when the first target confirms it
// (P23, P24). That can happen long after the request, in the reconciliation
// sweep, so a publication owes its event from before the first send.

import type { AuditActor, Env } from '../../types';
import { coreExtensions, type PageEventPage } from '../../core/extensions';

export const oweAnnouncement = (env: Env, uuids: string[]) =>
  env.DB.prepare('INSERT OR IGNORE INTO publish_unannounced (page_uuid) SELECT value FROM json_each(?)').bind(JSON.stringify(uuids));

/** The caller announces these pages, or a withdrawal makes the event moot. */
export const settleAnnouncement = (env: Env, uuids: string[]) =>
  env.DB.prepare('DELETE FROM publish_unannounced WHERE page_uuid IN (SELECT value FROM json_each(?)) RETURNING page_uuid').bind(JSON.stringify(uuids));

/** Announces the pages a late confirmation is the first one for. */
export async function announceConfirmed(env: Env, uuids: string[], actor: AuditActor): Promise<void> {
  const owed = (await settleAnnouncement(env, uuids).all<{ page_uuid: string }>()).results.map((row) => row.page_uuid);
  if (!owed.length) return;
  const { results } = await env.DB.prepare('SELECT id, uuid, page_type, name, slug FROM pages WHERE uuid IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(owed)).all<PageEventPage>();
  if (results.length) await coreExtensions().notifyPageEvent?.(env, undefined, 'publish', results, actor);
}
