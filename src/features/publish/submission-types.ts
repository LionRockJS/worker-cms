// ============================================================
// Submission types: the page types that public sites write into the published
// database and that this CMS imports and never publishes
// (docs/cms-publish-protocol.md section 11).
//
// The list is one settings row. An administrator edits it, and a type that a
// plugin declares in contentTypes.submissionTypes is added when it is first
// seen. It then stays, so a plugin that is away cannot turn submissions into
// ordinary pages. A type with published pages is refused either way: its
// published rows would all count as submissions.
// ============================================================

import type { Env } from '../../types';
import type { AuditActor } from '../../core/compliance/audit/types';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import type { SnapshotSpec } from '../../core/compliance/evidence/audited-mutation/contracts';
import { beginAuditedMutation, beginSystemAuditedMutation } from '../../core/compliance/evidence/audited-mutation/runner';
import { regulatedWritesBlocked } from '../../core/compliance/regulated/writes';
import { resultGuard } from '../../core/db/bounded-mutation';
import { coreExtensions } from '../../core/extensions';
import type { AppContext } from '../../core/http/context';

const KEY = 'submissions.types';
const FIELDS = ['key', 'value', 'created_at', 'updated_at'];
const UPSERT = `INSERT INTO settings(key,value) VALUES (?,?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`;
const PAGE_TYPE = /^[a-z][a-z0-9_-]{0,63}$/;
/** Published rows looked at for one answer. */
const SCAN_LIMIT = 5000;
const actor: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'system:submission-types' };

function parseTypes(value: unknown): string[] {
  const types: unknown = typeof value === 'string' ? JSON.parse(value) : [];
  return Array.isArray(types) ? types.filter((type): type is string => typeof type === 'string') : [];
}

const savedTypes = async (env: Env): Promise<string[]> =>
  parseTypes((await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(KEY).first<{ value: string }>())?.value);

const declaredTypes = async (env: Env): Promise<string[]> =>
  [...new Set(await coreExtensions().submissionTypes?.(env) ?? [])];

/** Whether this CMS published a page of the type. Rows that sites wrote do not
 *  count: they have a negative id, no draft, or a draft made by the import. */
async function hasPublishedPages(env: Env, type: string): Promise<boolean> {
  if (!env.PUBLISHED_DB) return false;
  const { results } = await env.PUBLISHED_DB.prepare('SELECT uuid FROM pages WHERE page_type = ? AND id > 0 ORDER BY created_at LIMIT ?')
    .bind(type, SCAN_LIMIT).all<{ uuid: string }>();
  return results.length > 0 && await env.DB.prepare(`SELECT 1 FROM pages p WHERE p.uuid IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = p.id AND v.action IN ('ingest-submission', 'pull-published')) LIMIT 1`)
    .bind(JSON.stringify(results.map((row) => row.uuid))).first() !== null;
}

const listSnapshot: SnapshotSpec = {
  table: 'settings', fields: FIELDS, where: 'key = ?', args: [KEY],
  read: { action: 'submission.types-read', kind: 'table', key: 'settings', targetType: 'settings', id: (row) => String(row.key) },
};

const listGuard = (context: { env: Env }, value: string, before: Record<string, unknown> | undefined, since: string) =>
  resultGuard(context, 'settings', FIELDS, [{ key: KEY, value, created_at: before?.created_at ?? null, updated_at: null }], since, 'key = ?', [KEY]);

/** Adds declared types. The caller already applies them, so a failure is
 *  logged and tried again on the next read. */
async function record(env: Env, added: string[]): Promise<void> {
  if (regulatedWritesBlocked(env)) return;
  try {
    const policy = await resolveDataClasses(env, true);
    if (!policy.ok) throw new Error('Submission type policy unavailable');
    const mutation = await beginSystemAuditedMutation(env, { snapshot: { list: listSnapshot }, classify: [['table', 'settings']] },
      { actor, policy, check: () => [] });
    const [before] = mutation.rows.list;
    const value = JSON.stringify([...new Set([...parseTypes(before?.value), ...added])].sort());
    if (value === before?.value) return;
    await mutation.commit((_rows, tools) => ({
      groups: [{
        writes: [{ sql: UPSERT, args: [KEY, value] }],
        evidence: { entry: { action: 'submission.types-declared', entityType: 'settings', entityId: KEY, detail: { added } }, dataClass: tools.dataClass() },
      }],
      expect: (since) => [listGuard({ env }, value, before, since)],
    }));
  } catch (error) {
    console.error('Submission types could not be saved', error);
  }
}

/** The list in force, with the types that plugins declare now. */
export async function submissionTypes(env: Env): Promise<Set<string>> {
  return includeDeclaredTypes(env, await savedTypes(env));
}

async function includeDeclaredTypes(env: Env, types: string[]) {
  const saved = new Set(types);
  const added: string[] = [];
  for (const type of await declaredTypes(env)) {
    if (!saved.has(type) && !await hasPublishedPages(env, type)) added.push(type);
  }
  if (added.length) await record(env, added);
  return new Set([...saved, ...added]);
}

/** Page types of published rows that this CMS neither knows nor imports: a
 *  submission type missing from the list, or copies whose page is gone. */
async function unknownTypes(env: Env, types: Set<string>): Promise<string[]> {
  if (!env.PUBLISHED_DB) return [];
  const { results } = await env.PUBLISHED_DB.prepare(`SELECT uuid, page_type, id < 0 AS written FROM pages
    WHERE page_type NOT IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC LIMIT ?`)
    .bind(JSON.stringify([...types]), SCAN_LIMIT).all<{ uuid: string; page_type: string; written: number }>();
  const known = await env.DB.prepare('SELECT uuid FROM pages WHERE uuid IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(results.filter((row) => !row.written).map((row) => row.uuid))).all<{ uuid: string }>();
  const drafts = new Set(known.results.map((row) => row.uuid));
  return [...new Set(results.filter((row) => !drafts.has(row.uuid)).map((row) => row.page_type))].sort();
}

const CHANGES = ['saved', 'invalid', 'published', 'declared'] as const;
type SubmissionTypeChange = typeof CHANGES[number];

/** What the settings screen shows. */
export async function submissionTypeSettings(c: AppContext) {
  const { env } = c;
  const notice = c.req.query('submission-types') as SubmissionTypeChange | undefined;
  const types = await submissionTypes(env);
  const declared = await declaredTypes(env);
  return {
    submissionTypes: [...types].sort().map((type) => ({ type, declared: declared.includes(type) })),
    refusedSubmissionTypes: declared.filter((type) => !types.has(type)),
    unknownPublishedTypes: await unknownTypes(env, types),
    submissionNoticeKey: notice && CHANGES.includes(notice) ? `settings.submission_types.${notice}` : '',
    submissionNoticeError: notice !== 'saved',
  };
}

/** An administrator adds a type to the list or takes it off. */
export async function changeSubmissionType(c: AppContext, type: string, operation: 'add' | 'remove'): Promise<SubmissionTypeChange> {
  if (operation === 'add') {
    if (!PAGE_TYPE.test(type) || type === 'default') return 'invalid';
    if (await hasPublishedPages(c.env, type)) return 'published';
  } else if ((await declaredTypes(c.env)).includes(type)) return 'declared';
  const mutation = await beginAuditedMutation(c, { permission: 'menu:manage', classify: [['table', 'settings']], snapshot: { list: listSnapshot } });
  const [before] = mutation.rows.list;
  const types = parseTypes(before?.value).filter((entry) => entry !== type);
  const value = JSON.stringify((operation === 'add' ? [...types, type] : types).sort());
  await mutation.commit(() => value === (before?.value ?? '[]') ? null : {
    writes: [{ sql: UPSERT, args: [KEY, value] }],
    evidence: { entry: { action: `submission.types-${operation}`, entityType: 'settings', entityId: KEY, detail: { page_type: type } } },
    expect: (since) => [listGuard(c, value, before, since)],
  });
  return 'saved';
}

// Read the submission policy and the page histories in one consistent snapshot.
export async function mirrorSnapshot(env: Env, pageIds: number[]) {
  const [setting, candidates] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(KEY),
    env.DB.prepare(`SELECT p.id, p.page_type, EXISTS(SELECT 1 FROM page_versions v
        WHERE v.page_id=p.id AND v.action IN ('ingest-submission','pull-published')) AS imported
      FROM pages p WHERE p.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(pageIds)),
  ]);
  const types = await includeDeclaredTypes(env, parseTypes(setting.results[0]?.value));
  return new Set(candidates.results.filter(row => row.imported || types.has(String(row.page_type))).map(row => Number(row.id)));
}
