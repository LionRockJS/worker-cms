// ============================================================
// Erasing a person's sealed fields.
//
// The subject of a page key is the page, so erasing a person means finding the
// pages that hold their value and destroying those pages' keys. Every sealed
// value of those pages — in the draft, its history, trash, published copies,
// R2 snapshots and database backups — then no longer opens.
//
// Steps, in this order:
//   1. find: the blind index, over every searchable declared field of every
//      declared page type, in pages and trash. Exact fields match exactly;
//      n-gram fields match as search does, so the admin reviews the list.
//   2. published copies first: their declared values are emptied and their
//      published key copies deleted. Those copies are separate wrapped keys,
//      so destroying the CMS key alone would leave published values readable.
//      If this fails, nothing else is done.
//   3. one audited batch: declared values emptied in the page (with a history
//      row mirroring it), every key version shredded, every search token
//      removed. Held pages are refused, never erased.
// ============================================================

import type { AppContext } from '../http/context';
import { ACTIVE_HOLD } from '../compliance/record-holds';
import { ContentBatchEvidenceUnavailableError } from '../compliance/evidence/pages/batch';
import { beginAuditedMutation } from '../compliance/evidence/audited-mutation/runner';
import type { PlannedWrite } from '../compliance/evidence/audited-mutation/contracts';
import type { ContainerKind } from '../compliance/classification/model';
import { LectFieldCrypto } from '../compliance/field-crypto/lect-fields';
import { abortIf } from '../db/transaction-guard';
import { NEXT_SNAPSHOT_ID_SQL } from '../db/snapshot-id';
import { BlindSearch } from '../search/blind-index';
import type { Env } from '../../types';

export interface ErasureMatch {
  id: number;
  uuid: string;
  name: string;
  pageType: string;
  /** Declared fields whose tokens matched. */
  fields: string[];
  trashed: boolean;
  held: boolean;
}

export interface ErasureOutcome {
  erased: number;
  refusedHeld: number;
  publishedCopies: number;
}

const MATCH_LIMIT = 200;
const BATCH = 90;

async function hasTable(db: D1DatabaseClient, table: string): Promise<boolean> {
  return !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").bind(table).first();
}

/** Pages (and trashed pages) holding `value` in a searchable declared field. */
export async function findErasureMatches(env: Env, value: string): Promise<ErasureMatch[]> {
  const term = value.trim();
  if (!term) return [];
  const fields = await LectFieldCrypto.forEnv(env);
  if (!fields.hasDeclarations) return [];
  const search = await BlindSearch.forEnv(env, true);
  const tables = await hasTable(env.DB, 'trash_pages') ? ['pages', 'trash_pages'] : ['pages'];
  const probes: Array<{ table: string; field: string; statement: D1PreparedStatement }> = [];
  for (const pageType of fields.declaredTypes()) {
    for (const [field, rule] of Object.entries(fields.declaration(pageType)!.fields)) {
      if (rule.search === 'none') continue;
      const condition = await search.condition([pageType], field, term, 'p');
      if (!condition) continue;
      for (const table of tables) {
        probes.push({ table, field, statement: env.DB.prepare(`SELECT p.id, p.uuid, p.name, COALESCE(p.page_type, 'default') AS page_type
          FROM ${table} p WHERE ${condition.sql} ORDER BY p.id LIMIT ${MATCH_LIMIT}`).bind(...condition.params) });
      }
    }
  }
  const matches = new Map<string, ErasureMatch>();
  for (let i = 0; i < probes.length; i += BATCH) {
    const slice = probes.slice(i, i + BATCH);
    const results = await env.DB.batch<{ id: number; uuid: string; name: string; page_type: string }>(slice.map((probe) => probe.statement));
    results.forEach((result, index) => {
      const { table, field } = slice[index];
      for (const row of result.results) {
        const key = `${table}:${row.uuid}`;
        const match = matches.get(key) ?? { id: row.id, uuid: row.uuid, name: row.name, pageType: row.page_type, fields: [], trashed: table === 'trash_pages', held: false };
        if (!match.fields.includes(field)) match.fields.push(field);
        matches.set(key, match);
      }
    });
  }
  if (!matches.size) return [];
  const held = await env.DB.prepare(`SELECT DISTINCT page_uuid FROM record_holds WHERE page_uuid IN (SELECT value FROM json_each(?)) AND ${ACTIVE_HOLD}`)
    .bind(JSON.stringify([...new Set([...matches.values()].map((match) => match.uuid))])).all<{ page_uuid: string }>();
  const heldUuids = new Set(held.results.map((row) => row.page_uuid));
  return [...matches.values()].map((match) => ({ ...match, held: heldUuids.has(match.uuid) }));
}

/**
 * Erases the selected pages among the current matches for `value`. A uuid that
 * no longer matches is ignored, and a held page is refused. Throws when the
 * published copies cannot be cleared or the audited batch cannot commit.
 */
export async function eraseSealedPages(c: AppContext, value: string, uuids: string[]): Promise<ErasureOutcome> {
  const env = c.env;
  const selected = new Set(uuids);
  const chosen = (await findErasureMatches(env, value)).filter((match) => selected.has(match.uuid));
  const targets = chosen.filter((match) => !match.held);
  const refusedHeld = new Set(chosen.filter((match) => match.held).map((match) => match.uuid)).size;
  if (!targets.length) return { erased: 0, refusedHeld, publishedCopies: 0 };

  const fields = await LectFieldCrypto.forEnv(env);
  const targetUuids = [...new Set(targets.map((match) => match.uuid))];
  const uuidJson = JSON.stringify(targetUuids);
  const publishedCopies = await clearPublishedCopies(env, fields, targetUuids);

  const rows: Array<{ table: 'pages' | 'trash_pages'; id: number; uuid: string; page_type: string | null; lect: string | null }> = [];
  for (const table of [...new Set(targets.map((match) => match.trashed ? 'trash_pages' as const : 'pages' as const))]) {
    const found = await env.DB.prepare(`SELECT id, uuid, page_type, lect FROM ${table} WHERE uuid IN (SELECT value FROM json_each(?))`)
      .bind(uuidJson).all<{ id: number; uuid: string; page_type: string | null; lect: string | null }>();
    rows.push(...found.results.map((row) => ({ table, ...row })));
  }
  const [liveKeys, tokens] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM page_keys WHERE page_uuid IN (SELECT value FROM json_each(?)) AND wrapped_dek IS NOT NULL').bind(uuidJson).first<{ n: number }>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM page_blind_tokens WHERE page_uuid IN (SELECT value FROM json_each(?))').bind(uuidJson).first<{ n: number }>(),
  ]);

  const writes: PlannedWrite[] = [];
  const expected: Array<[string, number, string | null]> = [];
  let cleared = 0;
  for (const row of rows) {
    const blanked = fields.blank(row.page_type, row.lect);
    if (!blanked.cleared) continue;
    cleared += blanked.cleared;
    writes.push({ sql: `UPDATE ${row.table} SET lect = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND lect IS ?`, args: [blanked.lect, row.id, row.lect] });
    // The newest version mirrors the draft, so the erasure is a history entry too.
    if (row.table === 'pages') {
      writes.push({ sql: `INSERT INTO page_versions (id, uuid, page_id, lect, action) VALUES (${NEXT_SNAPSHOT_ID_SQL}, ?, ?, ?, 'erase')`,
        args: [crypto.randomUUID(), row.id, blanked.lect] });
    }
    expected.push([row.table, row.id, blanked.lect]);
  }
  writes.push(
    { sql: `UPDATE page_keys SET wrapped_dek = NULL, shredded_at = CURRENT_TIMESTAMP
        WHERE page_uuid IN (SELECT value FROM json_each(?)) AND wrapped_dek IS NOT NULL`, args: [uuidJson], changes: liveKeys?.n ?? 0 },
    { sql: 'DELETE FROM page_blind_tokens WHERE page_uuid IN (SELECT value FROM json_each(?))', args: [uuidJson], changes: tokens?.n ?? 0 },
  );

  const containers: Array<[ContainerKind, string]> = [
    ['table', 'pages'], ['table', 'page_versions'], ['table', 'page_keys'], ['table', 'page_blind_tokens'],
    ...(rows.some((row) => row.table === 'trash_pages') ? [['table', 'trash_pages'] as [ContainerKind, string]] : []),
    ...[...new Set(rows.map((row) => row.page_type ?? 'default'))].map((type) => ['page_type', type] as [ContainerKind, string]),
  ];
  const mutation = await beginAuditedMutation(c, {
    permission: 'pii:erase',
    classify: containers,
    snapshot: {},
    unavailable: () => new ContentBatchEvidenceUnavailableError(),
  });
  await mutation.commit(() => ({
    writes,
    evidence: {
      entry: {
        action: 'page.erase', entityType: 'page', entityId: targetUuids[0],
        detail: { page_uuids: targetUuids, values_cleared: cleared, published_copies: publishedCopies, refused_held: refusedHeld },
      },
      targetIds: targetUuids,
    },
    expect: [
      abortIf(env, `EXISTS (SELECT 1 FROM page_keys WHERE page_uuid IN (SELECT value FROM json_each(?)) AND wrapped_dek IS NOT NULL)
        OR EXISTS (SELECT 1 FROM page_blind_tokens WHERE page_uuid IN (SELECT value FROM json_each(?)))`, [uuidJson, uuidJson]),
      ...expected.map(([table, id, lect]) => abortIf(env, `NOT EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND lect IS ?)`, [id, lect])),
    ],
  }));
  return { erased: targetUuids.length, refusedHeld, publishedCopies };
}

/** Empties declared values in the published copies and deletes their key copies. Returns how many copies it changed. */
async function clearPublishedCopies(env: Env, fields: LectFieldCrypto, uuids: string[]): Promise<number> {
  const published = env.PUBLISHED_DB;
  if (!published) return 0;
  const uuidJson = JSON.stringify(uuids);
  const rows = (await published.prepare('SELECT uuid, page_type, lect FROM pages WHERE uuid IN (SELECT value FROM json_each(?))')
    .bind(uuidJson).all<{ uuid: string; page_type: string | null; lect: string | null }>()).results;
  const updates = rows.flatMap((row) => {
    const blanked = fields.blank(row.page_type, row.lect);
    return blanked.cleared ? [published.prepare('UPDATE pages SET lect = ? WHERE uuid = ? AND lect IS ?')
      .bind(fields.projectForPublish(row.page_type, blanked.lect), row.uuid, row.lect)] : [];
  });
  const statements = [...updates];
  if (await hasTable(published, 'published_page_keys')) {
    statements.push(published.prepare('DELETE FROM published_page_keys WHERE page_uuid IN (SELECT value FROM json_each(?))').bind(uuidJson));
  }
  for (let i = 0; i < statements.length; i += BATCH) await published.batch(statements.slice(i, i + BATCH));
  return updates.length;
}
