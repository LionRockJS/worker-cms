// ============================================================
// Background sweep that replaces the page ids in stored draft pointers by
// uuids (docs/plugin-protocol.md, 9.12), for cron.
//
// A page type is left alone while a plugin that may read or write it does not
// say `uuids: true`. That includes a plugin that is disabled or does not
// answer, because nothing is known about it.
//
// Each tick looks at one slice of the drafts. After the last one the sweep
// rests for a day and starts again, because the editor still writes ids, a
// restored page can hold them, and a plugin can start to accept uuids.
//
// The newest version of a page is changed with it, so that it keeps mirroring
// the page. Older versions, trash and an id that names no page stay as they are.
// ============================================================

import type { AuditActor } from '../../core/compliance/audit/types';
import { auditBackgroundReads } from '../../core/compliance/audit/access-log';
import { classificationPolicyGuard } from '../../core/compliance/classification/guards';
import { classFor, strongestClass } from '../../core/compliance/classification/model';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import { pageSensitivityFloors } from '../../core/compliance/classification/sensitivity-floors';
import { beginSystemAuditedMutation } from '../../core/compliance/evidence/audited-mutation/runner';
import { pointerNames, pointersToUuids } from '../../core/pages/lect/pointers';
import type { Env } from '../../types';
import { isPageTypeWildcard } from './page-types';
import { getPlugins } from './registry';

const STATE_KEY = 'pointer_sweep';
/** Pages looked at per tick, and pages changed per tick. */
const WINDOW = 500;
const SLICE = 10;
const REST_MS = 24 * 60 * 60 * 1000;
const ACTOR: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'system:pointer-sweep' };

interface SweepState { cursor: number; restUntil?: number }

interface DraftRow {
  id: number;
  uuid: string;
  page_type: string;
  lect: string;
  updated_at: string;
  /** The newest version, when it mirrors the page. */
  version_id: number | null;
  version_updated_at: string | null;
}

/** The page types that wait, each with the plugins it waits for. */
async function waitingTypes(env: Env): Promise<Map<string, string[]>> {
  const { results } = await env.DB.prepare(`SELECT p.id, i.manifest_id, a.page_type FROM plugins p
    JOIN plugin_identity_approvals i ON i.plugin_row_id = p.id
    JOIN plugin_page_type_approvals a ON a.plugin_id = i.manifest_id
    GROUP BY p.id, a.page_type ORDER BY p.id, a.page_type`).all<{ id: number; manifest_id: string; page_type: string }>();
  const ready = new Set((await getPlugins(env)).filter((plugin) => plugin.manifest.uuids === true).map((plugin) => plugin.registration?.id));
  const waiting = new Map<string, string[]>();
  for (const { id, manifest_id, page_type } of results) {
    if (!ready.has(id)) waiting.set(page_type, [...waiting.get(page_type) ?? [], manifest_id]);
  }
  return waiting;
}

/** One slice of the sweep. Returns a line for the log when there is something to say. */
export async function runPointerSweep(env: Env, now = Date.now()): Promise<string | null> {
  const state = await readState(env);
  if (state.restUntil && now < state.restUntil) return null;
  const cursor = state.restUntil ? 0 : state.cursor;

  const waiting = await waitingTypes(env);
  const everything = [...waiting.keys()].some(isPageTypeWildcard);
  const last = everything ? null : await env.DB.prepare('SELECT MAX(id) AS id FROM (SELECT id FROM pages WHERE id > ? ORDER BY id LIMIT ?)')
    .bind(cursor, WINDOW).first<{ id: number | null }>();
  if (!last?.id) {
    await writeState(env, { cursor: 0, restUntil: now + REST_MS });
    const plugins = [...new Set([...waiting.values()].flat())];
    return plugins.length ? `draft pointers: ${everything ? 'all page types wait' : `${[...waiting.keys()].join(', ')} wait`} for uuids: true from ${plugins.join(', ')}` : null;
  }

  // Only pages with an id that names a page are read, and so audited.
  const rows = (await env.DB.prepare(`SELECT p.id, p.uuid, COALESCE(p.page_type, 'default') AS page_type, p.lect, p.updated_at,
      v.id AS version_id, v.updated_at AS version_updated_at
    FROM pages p LEFT JOIN page_versions v ON v.lect IS p.lect
      AND v.id = (SELECT id FROM page_versions WHERE page_id = p.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    WHERE p.id > ? AND p.id <= ? AND COALESCE(p.page_type, 'default') NOT IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM json_tree(CASE WHEN json_valid(p.lect) THEN p.lect ELSE '{}' END) j
        JOIN pages target ON target.id = CAST(j.atom AS INTEGER)
        WHERE (j.path GLOB '*._pointers' OR j.path GLOB '*."_pointers"') AND j.atom <> '' AND j.atom NOT GLOB '*[^0-9]*')
    ORDER BY p.id LIMIT ?`).bind(cursor, last.id, JSON.stringify([...waiting.keys()]), SLICE).all<DraftRow>()).results;
  if (rows.length) await convert(env, rows);
  await writeState(env, { cursor: rows.length === SLICE ? rows.at(-1)!.id : last.id });
  return rows.length ? `draft pointers: ${rows.length} page(s) now hold uuids` : null;
}

async function convert(env: Env, rows: DraftRow[]): Promise<void> {
  const policy = await resolveDataClasses(env, true);
  if (!policy.ok) throw new Error('Pointer sweep classification unavailable');
  await auditBackgroundReads(env, [...new Set(rows.map((row) => row.page_type))].map((type) => {
    const group = rows.filter((row) => row.page_type === type);
    return {
      action: 'page.pointer-sweep-read', kind: 'page_type' as const, key: type, targetType: 'page',
      ids: group.map((row) => String(row.id)), count: group.length,
      uuidById: Object.fromEntries(group.map((row) => [String(row.id), row.uuid])),
    };
  }), ACTOR, { exact: true, policy });

  const names = await pointerNames(env.DB, rows.map((row) => row.lect));
  const floors = await pageSensitivityFloors(env, rows.map((row) => row.uuid), 'uuid');
  const dataClass = strongestClass([
    ...rows.map((row) => classFor(policy, 'page_type', row.page_type)), ...floors.values(), classFor(policy, 'table', 'pages'),
  ]);
  const versions = rows.filter((row) => row.version_id !== null);
  // A page that was saved since it was read stops the batch, and the slice is tried again.
  const update = (table: string, id: number, row: DraftRow) =>
    ({ sql: `UPDATE ${table} SET lect = ? WHERE id = ? AND lect IS ?`, args: [pointersToUuids(row.lect, names), id, row.lect] });
  // Nobody edited these pages, so the time that the triggers set is put back.
  const restore = (table: string, times: Array<[number | null, string | null]>) => ({
    sql: `UPDATE ${table} SET updated_at = (SELECT json_extract(value, '$[1]') FROM json_each(?1) WHERE json_extract(value, '$[0]') = ${table}.id)
      WHERE id IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`,
    args: [JSON.stringify(times)], changes: times.length,
  });
  const mutation = await beginSystemAuditedMutation(env, { snapshot: {}, classify: [] }, {
    actor: ACTOR, policy, check: () => [classificationPolicyGuard(env, policy)],
  });
  await mutation.commit(() => ({
    groups: [{
      writes: [
        ...rows.map((row) => update('pages', row.id, row)),
        ...versions.map((row) => update('page_versions', row.version_id!, row)),
        restore('pages', rows.map((row) => [row.id, row.updated_at])),
        ...(versions.length ? [restore('page_versions', versions.map((row) => [row.version_id, row.version_updated_at]))] : []),
      ],
      evidence: { dataClass, entry: {
        action: 'page.pointer-sweep', entityType: 'pages', entityId: crypto.randomUUID(),
        detail: { ids: rows.map((row) => row.id), page_uuids: rows.map((row) => row.uuid) },
      } },
    }],
    expect: [],
  }));
}

async function readState(env: Env): Promise<SweepState> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(STATE_KEY).first<{ value: string }>();
  return row ? JSON.parse(row.value) as SweepState : { cursor: 0 };
}

async function writeState(env: Env, state: SweepState): Promise<void> {
  await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).bind(STATE_KEY, JSON.stringify(state)).run();
}
