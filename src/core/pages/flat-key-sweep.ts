// ============================================================
// Background sweep that stores the fields of a group as single keys in pages
// saved before the CMS did so: `link: { label }` becomes `link__label`
// (lect/groups.ts), for cron.
//
// It only counts and logs what would change until the deployment sets
// FLAT_KEY_SWEEP = "true". A draft and its published copy are changed in the
// same step, or the page would show as edited since it was published. The
// published copy goes first: when the draft write fails, the step is repeated.
//
// The newest version of a page is changed with it. Older versions and trash
// are converted when they are opened. A published row without a draft, and
// copies in other publish targets, stay as they are.
//
// One pass is enough. It starts again when the page types or their grouped
// fields change, for example because a plugin was down during the first pass.
// ============================================================

import type { Env } from '../../types';
import type { CmsConfig } from '../../cms-config';
import type { AuditActor } from '../compliance/audit/types';
import { auditBackgroundReads } from '../compliance/audit/access-log';
import { resolveDataClasses } from '../compliance/classification/resolve';
import { assertRegulatedWritesAllowed } from '../compliance/regulated/writes';
import { resolveCmsConfig } from '../content-types/content-config';
import { DRAFT_ROW_SQL, rewriteDraftLects, type DraftRow } from './lect-rewrite';
import { canonicalLect, groupedNamesDeep } from './lect/groups';
import type { Lect } from './lect/model';

const STATE_KEY = 'flat_key_sweep';
/** Pages looked at per tick, and pages read per tick. */
const WINDOW = 500;
const SLICE = 10;
const ACTOR: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'system:flat-key-sweep' };

interface SweepState { fingerprint: string; cursor: number | 'done'; drafts: number; published: number }
interface PublishedRow { uuid: string; page_type: string; lect: string; updated_at: string }

/** Whether a lect has an object where a grouped field would be. Whether it is one depends on the page type. */
const HAS_GROUP = `EXISTS (SELECT 1 FROM json_tree(CASE WHEN json_valid(p.lect) THEN p.lect ELSE '{}' END) j
  JOIN json_each(?) g ON j.key = json_extract(g.value, '$[1]')
  WHERE replace(j.path, '"', '') GLOB '*.' || json_extract(g.value, '$[0]'))
  AND COALESCE(p.page_type, 'default') IN (SELECT value FROM json_each(?))`;

/** One slice of the sweep. Returns a line for the log when there is something to say. */
export async function runFlatKeySweep(env: Env): Promise<string | null> {
  const convert = (env.FLAT_KEY_SWEEP ?? '').trim().toLowerCase() === 'true';
  const config = await resolveCmsConfig(env);
  const types = JSON.stringify(Object.keys(config.blueprint).sort());
  const groups = JSON.stringify(groupedNamesDeep(config).map((name) => {
    const path = name.split('__');
    return [path.slice(0, -1).join('.'), path[path.length - 1]];
  }));
  const fingerprint = await digest(`${convert}|${types}|${groups}`);
  let state = await readState(env);
  if (state?.fingerprint !== fingerprint) state = { fingerprint, cursor: 0, drafts: 0, published: 0 };
  if (state.cursor === 'done') return null;

  const window = (await env.DB.prepare('SELECT id, uuid FROM pages WHERE id > ? ORDER BY id LIMIT ?')
    .bind(state.cursor, WINDOW).all<{ id: number; uuid: string }>()).results;
  if (!window.length) {
    await writeState(env, { ...state, cursor: 'done' });
    const found = `${state.drafts} page(s) and ${state.published} published copies`;
    if (convert) return `flat keys: done, changed ${found}`;
    return state.drafts + state.published ? `flat keys: ${found} would change. Set FLAT_KEY_SWEEP = "true" to change them` : null;
  }

  const uuids = JSON.stringify(window.map((row) => row.uuid));
  const drafts = (await env.DB.prepare(`${DRAFT_ROW_SQL} WHERE p.uuid IN (SELECT value FROM json_each(?)) AND ${HAS_GROUP}`)
    .bind(uuids, groups, types).all<DraftRow>()).results;
  const published = !env.PUBLISHED_DB ? [] : (await env.PUBLISHED_DB.prepare(`SELECT p.uuid, COALESCE(p.page_type, 'default') AS page_type, p.lect, p.updated_at
    FROM pages p WHERE p.uuid IN (SELECT value FROM json_each(?)) AND ${HAS_GROUP}`).bind(uuids, groups, types).all<PublishedRow>()).results;
  const held = new Set([...drafts, ...published].map((row) => row.uuid));
  const pages = window.filter((row) => held.has(row.uuid));
  const slice = new Set(pages.slice(0, SLICE).map((row) => row.uuid));

  const changes = await convertSlice(env, config, convert,
    drafts.filter((row) => slice.has(row.uuid)), published.filter((row) => slice.has(row.uuid)));
  await writeState(env, {
    fingerprint, cursor: pages.length > SLICE ? pages[SLICE - 1].id : window[window.length - 1].id,
    drafts: state.drafts + changes.drafts, published: state.published + changes.published,
  });
  return convert && changes.drafts + changes.published
    ? `flat keys: changed ${changes.drafts} page(s) and ${changes.published} published copies` : null;
}

async function convertSlice(env: Env, config: CmsConfig, write: boolean, drafts: DraftRow[], published: PublishedRow[]): Promise<{ drafts: number; published: number }> {
  if (!drafts.length && !published.length) return { drafts: 0, published: 0 };
  const policy = await resolveDataClasses(env, true);
  if (!policy.ok) throw new Error('Flat key sweep classification unavailable');
  await auditBackgroundReads(env, [
    ...[...new Set(drafts.map((row) => row.page_type))].map((type) => {
      const group = drafts.filter((row) => row.page_type === type);
      return {
        action: 'page.flat-key-sweep-read', kind: 'page_type' as const, key: type, targetType: 'page',
        ids: group.map((row) => String(row.id)), count: group.length,
        uuidById: Object.fromEntries(group.map((row) => [String(row.id), row.uuid])),
      };
    }),
    ...(published.length ? [{
      action: 'page.flat-key-sweep-live-read', kind: 'table' as const, key: 'pages', targetType: 'published_page',
      ids: published.map((row) => row.uuid), count: published.length,
    }] : []),
  ], ACTOR, { exact: true, policy });

  const changed = <Row extends { page_type: string; lect: string }>(rows: Row[]) => rows
    .map((row) => ({ row, lect: flatLect(config, row) })).filter(({ row, lect }) => lect !== row.lect);
  const live = changed(published);
  const pages = changed(drafts);
  if (write && live.length + pages.length) {
    assertRegulatedWritesAllowed(env);
    if (live.length) await env.PUBLISHED_DB!.batch(live.flatMap(({ row, lect }) => [
      env.PUBLISHED_DB!.prepare('UPDATE pages SET lect = ? WHERE uuid = ? AND lect IS ?').bind(lect, row.uuid, row.lect),
      // Nobody edited the page, so the time that the trigger sets is put back.
      env.PUBLISHED_DB!.prepare('UPDATE pages SET updated_at = ? WHERE uuid = ? AND lect IS ?').bind(row.updated_at, row.uuid, lect),
    ]));
    if (pages.length) await rewriteDraftLects(env, pages, { action: 'page.flat-key-sweep', actor: ACTOR, policy });
  }
  return { drafts: pages.length, published: live.length };
}

/** The stored JSON as it is when nothing in it is grouped. */
function flatLect(config: CmsConfig, row: { page_type: string; lect: string }): string {
  const stored = JSON.parse(row.lect) as Lect;
  const lect = JSON.stringify(canonicalLect(config, row.page_type, stored));
  return lect === JSON.stringify(stored) ? row.lect : lect;
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readState(env: Env): Promise<SweepState | null> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(STATE_KEY).first<{ value: string }>();
  return row ? JSON.parse(row.value) as SweepState : null;
}

async function writeState(env: Env, state: SweepState): Promise<void> {
  await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).bind(STATE_KEY, JSON.stringify(state)).run();
}
