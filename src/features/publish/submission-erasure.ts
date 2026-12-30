// ============================================================
// Erasing purged pages from the published stores (W12, A.8.10).
//
// A submission's source row lives in PUBLISHED_DB, written by a public Worker;
// the CMS works on a draft mirror of it. An ordinary page can have a published
// copy left too, when its withdrawal failed. Purging either records the uuid in
// submission_erasures in the same batch as the purge, so the obligation to
// erase cannot be lost between the stores. This deletes the rows (and page
// files) afterwards and sets erased_at as the confirmation. Anything left
// pending, because a store was unreachable, is retried by cron.
//
// Plugin deliveries are tracked separately in publish_recipients. Purging a
// draft never clears a plugin removal obligation.
// ============================================================

import type { Env } from '../../types';
import { d1Adapter } from './d1';
import { getPublishAdapters } from './index';
import { publishedPageKeys } from './projection';

/** Uuids per pass, bounded by D1's cap on bound parameters. */
const ERASURE_CHUNK = 90;

/** The published database, also when it is no longer a target, and every other target that can be looked up. */
async function lookupStores(env: Env) {
  return [
    ...(env.PUBLISHED_DB ? [d1Adapter(env.PUBLISHED_DB, (pages) => publishedPageKeys(env, pages))] : []),
    ...(await getPublishAdapters(env)).filter((adapter) => adapter.operationMarkers && adapter.id !== 'd1'),
  ];
}

/** Which of these pages still have a published copy. A store that cannot answer counts as holding them all. */
export async function publishedCopies(env: Env, uuids: string[], includeRecipients = false): Promise<string[]> {
  if (!uuids.length) return [];
  const held = await Promise.all((await lookupStores(env)).map((store) => store.operationMarkers!('page', uuids)
    .then((markers) => [...markers.keys()], () => uuids)));
  // A plugin has no read API. It may hold the copy even if a send timed out.
  if (includeRecipients) {
    const known = await env.DB.prepare(`SELECT DISTINCT page_uuid FROM publish_recipients
      WHERE page_uuid IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(uuids)).all<{ page_uuid: string }>();
    held.push(known.results.map(row => row.page_uuid));
  }
  return [...new Set(held.flat())];
}

/** Erases up to one chunk of pending purged pages. Returns how many were confirmed. */
export async function eraseSubmissionSources(env: Env): Promise<number> {
  const pending = (await env.DB.prepare(
    'SELECT uuid FROM submission_erasures WHERE erased_at IS NULL ORDER BY requested_at, uuid LIMIT ?',
  ).bind(ERASURE_CHUNK).all<{ uuid: string }>()).results.map((row) => row.uuid);
  if (!pending.length) return 0;
  const stores = await lookupStores(env);
  if (!stores.length) return 0;
  for (const store of stores) await store.unpublishMany!(pending);
  await env.DB.prepare('UPDATE submission_erasures SET erased_at = CURRENT_TIMESTAMP WHERE erased_at IS NULL AND uuid IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(pending)).run();
  return pending.length;
}
