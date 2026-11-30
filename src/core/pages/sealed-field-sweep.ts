// ============================================================
// Background sweep for sealed lect fields (cron).
//
// Writers seal declared fields from the moment a type is declared, but rows
// written before that hold the values in clear, published copies may still
// carry them, and key rotation leaves rows under the old version. Each cron
// tick does ONE bounded step, the first that has work, in this order:
//
//   1. kek   re-wrap page keys held under a non-current kek version
//   2. pages, page_versions, trash_pages, trash_page_versions
//            seal values still in clear (audited, like any content write);
//            every draft page passed is also re-indexed, which covers pages
//            sealed before the blind index existed
//   3. live  re-project published copies: seal what is in clear, strip what
//            the type no longer publishes, add missing page keys
//   4. idx   re-index pages whose tokens use a non-current idx version
//
// Steps 2-3 keep a cursor per table in settings, tied to a digest of the
// declarations: declaring a field, or changing a publish mode, restarts them.
// Once a pass is done they cost one settings read per tick. Rerunning a step
// is harmless — every write is guarded on the row still holding what was read.
//
// Versions are sealed against their page's sealed lect, so a version whose
// values match the page carries the same ciphertext, and the newest version
// keeps mirroring the page byte for byte.
// ============================================================

import type { Env } from '../../types';
import type { AuditActor } from '../compliance/audit/types';
import { auditBackgroundReads } from '../compliance/audit/access-log';
import { classificationPolicyGuard } from '../compliance/classification/guards';
import { classFor, strongestClass } from '../compliance/classification/model';
import { resolveDataClasses } from '../compliance/classification/resolve';
import { pageSensitivityFloors } from '../compliance/classification/sensitivity-floors';
import { beginSystemAuditedMutation } from '../compliance/evidence/audited-mutation/runner';
import { parseKeyring, parsePublishKek } from '../compliance/field-crypto/keyring';
import { LectFieldCrypto } from '../compliance/field-crypto/lect-fields';
import { assertRegulatedWritesAllowed } from '../compliance/regulated/writes';
import { abortIf } from '../db/transaction-guard';
import { reindexPages } from '../search/blind-index';

const STATE_KEY = 'sealed_field_sweep';
/** Rows per step: each sealed row costs a write and its row-count check, under D1's batch cap. */
const SLICE = 20;
const KEY_SLICE = 100;
const INDEX_SLICE = 20;

type TableStage = 'pages' | 'page_versions' | 'trash_pages' | 'trash_page_versions';
type Stage = TableStage | 'live';
const STAGES: Stage[] = ['pages', 'page_versions', 'trash_pages', 'trash_page_versions', 'live'];

interface SweepState {
  fingerprint: string;
  cursors: Partial<Record<Stage, number | 'done'>>;
}

export interface SweepStep {
  step: 'kek' | Stage | 'idx';
  read: number;
  changed: number;
}

const ACTOR: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'system:sealed-field-sweep' };

/** Rows a table step reads: the row, its page's identity, and (for versions) the page's own lect. */
const SOURCES: Record<TableStage, string> = {
  pages: 'SELECT p.id, p.uuid AS page_uuid, p.page_type, p.lect, NULL AS previous FROM pages p',
  page_versions: 'SELECT v.id, p.uuid AS page_uuid, p.page_type, v.lect, p.lect AS previous FROM page_versions v JOIN pages p ON p.id = v.page_id',
  trash_pages: 'SELECT p.id, p.uuid AS page_uuid, p.page_type, p.lect, NULL AS previous FROM trash_pages p',
  trash_page_versions: 'SELECT v.id, p.uuid AS page_uuid, p.page_type, v.lect, p.lect AS previous FROM trash_page_versions v JOIN trash_pages p ON p.id = v.page_id',
};

interface SourceRow {
  id: number;
  page_uuid: string;
  page_type: string | null;
  lect: string | null;
  previous: string | null;
}

/** One bounded step of sealed-field maintenance, or null when there is nothing to do. */
export async function runSealedFieldSweep(env: Env): Promise<SweepStep | null> {
  const fields = await LectFieldCrypto.forEnv(env);
  if (!fields.hasDeclarations || !env.PII_KEYRING) return null;
  const keyring = parseKeyring(env.PII_KEYRING);

  const rewrapped = await fields.keys.rewrapStale(KEY_SLICE);
  if (rewrapped) return { step: 'kek', read: rewrapped, changed: rewrapped };

  const fingerprint = await fields.fingerprint();
  let state = await readState(env);
  if (state?.fingerprint !== fingerprint) state = { fingerprint, cursors: {} };
  for (const stage of STAGES) {
    const cursor = state.cursors[stage] ?? 0;
    if (cursor === 'done') continue;
    const outcome = stage === 'live'
      ? await sweepLive(env, fields, cursor)
      : await sweepTable(env, fields, stage, cursor);
    state.cursors[stage] = outcome.next ?? 'done';
    await writeState(env, state);
    if (outcome.read) return { step: stage, read: outcome.read, changed: outcome.changed };
  }

  const stale = await env.DB.prepare('SELECT DISTINCT page_uuid FROM page_blind_tokens WHERE idx_kid <> ? LIMIT ?')
    .bind(keyring.idx.current, INDEX_SLICE).all<{ page_uuid: string }>();
  if (stale.results.length) {
    await reindexPages(env, stale.results.map((row) => row.page_uuid), fields);
    return { step: 'idx', read: stale.results.length, changed: stale.results.length };
  }
  return null;
}

async function readState(env: Env): Promise<SweepState | null> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(STATE_KEY).first<{ value: string }>();
  try {
    const state = row ? JSON.parse(row.value) as SweepState : null;
    return state && typeof state.fingerprint === 'string' && state.cursors && typeof state.cursors === 'object' ? state : null;
  } catch {
    return null;
  }
}

async function writeState(env: Env, state: SweepState): Promise<void> {
  await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).bind(STATE_KEY, JSON.stringify(state)).run();
}

async function tableExists(env: Env, table: string): Promise<boolean> {
  return !!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").bind(table).first();
}

/** Seals the declared values still in clear among the next slice of one table. */
async function sweepTable(env: Env, fields: LectFieldCrypto, table: TableStage, cursor: number): Promise<{ read: number; changed: number; next?: number }> {
  if (table.startsWith('trash') && !await tableExists(env, 'trash_pages')) return { read: 0, changed: 0 };
  const alias = table.endsWith('versions') ? 'v' : 'p';
  const rows = (await env.DB.prepare(`${SOURCES[table]}
    WHERE COALESCE(p.page_type, 'default') IN (SELECT value FROM json_each(?)) AND ${alias}.id > ?
    ORDER BY ${alias}.id LIMIT ?`).bind(JSON.stringify(fields.declaredTypes()), cursor, SLICE).all<SourceRow>()).results;
  if (!rows.length) return { read: 0, changed: 0 };

  const policy = await resolveDataClasses(env, true);
  if (!policy.ok) throw new Error('Sealed-field sweep classification unavailable');
  const byType = new Map<string, SourceRow[]>();
  for (const row of rows) byType.set(row.page_type ?? 'default', [...byType.get(row.page_type ?? 'default') ?? [], row]);
  await auditBackgroundReads(env, [...byType].map(([type, group]) => ({
    action: 'page.seal-sweep-read', kind: 'page_type' as const, key: type,
    targetType: table.endsWith('versions') ? 'page_version' : 'page',
    ids: group.map((row) => String(row.id)), count: group.length,
    uuidById: Object.fromEntries(group.map((row) => [String(row.id), row.page_uuid])),
  })), ACTOR, { exact: true, policy });

  const plain = rows.filter((row) => fields.hasPlaintext(row.page_type, row.lect));
  if (plain.length) {
    assertRegulatedWritesAllowed(env);
    const sealed = await fields.sealMany(plain.map((row) => ({
      pageType: row.page_type, pageUuid: row.page_uuid, lect: row.lect, previous: row.previous ?? row.lect,
    })));
    const floors = await pageSensitivityFloors(env, plain.map((row) => row.page_uuid), 'uuid');
    const dataClass = strongestClass([
      ...plain.map((row) => classFor(policy, 'page_type', row.page_type ?? 'default')),
      ...floors.values(), classFor(policy, 'table', table),
    ]);
    const outcome = plain.map((row, index) => [row.id, sealed[index]]);
    const mutation = await beginSystemAuditedMutation(env, { snapshot: {}, classify: [] }, {
      actor: ACTOR, policy, check: () => [classificationPolicyGuard(env, policy)],
    });
    await mutation.commit(() => ({
      groups: [{
        writes: plain.map((row, index) => ({ sql: `UPDATE ${table} SET lect = ? WHERE id = ? AND lect IS ?`, args: [sealed[index], row.id, row.lect] })),
        evidence: { dataClass, entry: {
          action: 'page.seal-sweep', entityType: table, entityId: crypto.randomUUID(),
          detail: { ids: plain.map((row) => row.id), page_uuids: [...new Set(plain.map((row) => row.page_uuid))] },
        } },
      }],
      expect: [abortIf(env, `EXISTS (SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (
        SELECT 1 FROM ${table} t WHERE t.id = json_extract(e.value, '$[0]') AND t.lect IS json_extract(e.value, '$[1]')))`, [JSON.stringify(outcome)])],
    }));
  }
  if (table === 'pages') await reindexPages(env, rows.map((row) => row.page_uuid), fields);
  return { read: rows.length, changed: plain.length, next: rows.at(-1)!.id };
}

/** Brings the next slice of published copies in line with what publication now produces. */
async function sweepLive(env: Env, fields: LectFieldCrypto, cursor: number): Promise<{ read: number; changed: number; next?: number }> {
  const published = env.PUBLISHED_DB;
  if (!published) return { read: 0, changed: 0 };
  const rows = (await published.prepare(`SELECT id, uuid, page_type, lect FROM pages
    WHERE COALESCE(page_type, 'default') IN (SELECT value FROM json_each(?)) AND id > ? ORDER BY id LIMIT ?`)
    .bind(JSON.stringify(fields.declaredTypes()), cursor, SLICE).all<{ id: number; uuid: string; page_type: string | null; lect: string | null }>()).results;
  if (!rows.length) return { read: 0, changed: 0 };
  await auditBackgroundReads(env, [{
    action: 'page.seal-sweep-live-read', kind: 'table', key: 'pages', targetType: 'published_page',
    ids: rows.map((row) => row.uuid), count: rows.length,
  }], ACTOR, { exact: true });

  // A ciphertext page published before keys travelled with it has sealed
  // values and no keys on the published side.
  const keyed = new Set((await published.prepare('SELECT DISTINCT page_uuid FROM published_page_keys WHERE page_uuid IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(rows.map((row) => row.uuid))).all<{ page_uuid: string }>()).results.map((row) => row.page_uuid));
  const due = rows.filter((row) => fields.needsPublishFix(row.page_type, row.lect)
    || (fields.publishesCiphertext(row.page_type) && !keyed.has(row.uuid) && /"enc:1:/.test(row.lect ?? '')));
  if (due.length) {
    const sealed = await fields.sealMany(due.map((row) => ({ pageType: row.page_type, pageUuid: row.uuid, lect: row.lect, previous: row.lect })));
    const ciphertext = due.filter((row) => fields.publishesCiphertext(row.page_type)).map((row) => row.uuid);
    const keys = ciphertext.length ? await fields.keys.exportForPublish(ciphertext, parsePublishKek(env.PII_PUBLISH_KEK)) : [];
    const statements = due.flatMap((row, index) => {
      const projected = fields.projectForPublish(row.page_type, sealed[index]);
      return [
        published.prepare('UPDATE pages SET lect = ? WHERE uuid = ? AND lect IS ?').bind(projected, row.uuid, row.lect),
        published.prepare('DELETE FROM published_page_keys WHERE page_uuid = ?').bind(row.uuid),
        ...keys.filter((key) => key.page_uuid === row.uuid).map((key) => published
          .prepare('INSERT INTO published_page_keys (page_uuid, version, wrapped_dek) VALUES (?, ?, ?)').bind(row.uuid, key.version, key.wrapped_dek)),
      ];
    });
    for (let i = 0; i < statements.length; i += 90) await published.batch(statements.slice(i, i + 90));
  }
  return { read: rows.length, changed: due.length, next: rows.at(-1)!.id };
}
