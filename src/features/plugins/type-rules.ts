// ============================================================
// What each plugin declared about the page types it may write: which it owns,
// what publishing keeps (publishLect) and which fields are personal or health
// data (sensitiveFields).
//
// A manifest is only there while the plugin answers, and it can change at any
// time. Read live, a rule disappeared with an unreachable or disabled plugin
// (so whole pages were published) and a plugin could relabel health data as
// personal data to be shown it. So the host keeps its own copy:
//
//   • while a plugin resolves, its record follows the manifest, except that
//     labels only ever get stricter. A weaker or missing label takes effect
//     once an administrator approves it;
//   • while it does not, the record applies;
//   • a type it may write that was never recorded has no known rule. Its
//     publishLect is null, and publishing it is refused.
//
// Records belong to the registration and are deleted with it.
// ============================================================

import { cmsConfig } from '../../cms-config';
import type { PublishLectRule } from '../../contracts/publish';
import type { SensitiveFieldMap, SensitiveTypeDeclaration } from '../../contracts/sensitive-fields';
import { recordAuditOutage } from '../../core/compliance/audit/audit-outages';
import type { AuditActor } from '../../core/compliance/audit/types';
import { classLevel } from '../../core/compliance/classification/model';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import type { SnapshotSpec } from '../../core/compliance/evidence/audited-mutation/contracts';
import { beginAuditedMutation, beginSystemAuditedMutation } from '../../core/compliance/evidence/audited-mutation/runner';
import { parseSensitiveFields } from '../../core/compliance/field-crypto/sensitive-fields';
import { regulatedWritesBlocked } from '../../core/compliance/regulated/writes';
import { fingerprint, guard } from '../../core/db/bounded-mutation';
import type { AppContext } from '../../core/http/context';
import type { Env } from '../../types';
import { isPageTypeWildcard } from './page-types';
import { clearManifestCache, getPlugins, manifestFetchedAt } from './registry';

export interface TypeRules {
  /** False for a type the plugin may write but another party defines. */
  owned: boolean;
  publishLect?: PublishLectRule;
  sensitiveFields?: SensitiveTypeDeclaration;
}
type RuleMap = Record<string, TypeRules>;
type LivePlugin = Awaited<ReturnType<typeof getPlugins>>[number];
interface SavedRow { plugin_row_id: number; rules: string; saved_at: number }

const FIELDS = ['plugin_row_id', 'rules', 'saved_at'];
const UPSERT = `INSERT INTO plugin_type_rules (plugin_row_id, rules, saved_at) VALUES (?, ?, ?)
  ON CONFLICT(plugin_row_id) DO UPDATE SET rules = excluded.rules, saved_at = excluded.saved_at`;
const registryActor: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'service:plugin-registry' };

/** Every label either declaration has, each at the stricter of its two settings. */
export function strictestLabels(saved?: SensitiveTypeDeclaration, declared?: SensitiveTypeDeclaration): SensitiveTypeDeclaration | undefined {
  if (!saved || !declared) return saved ?? declared;
  const fields = { ...saved.fields };
  for (const [path, rule] of Object.entries(declared.fields)) {
    if (classLevel(rule.class) >= classLevel(fields[path]?.class)) fields[path] = rule;
  }
  return { publish: saved.publish === 'strip' ? 'strip' : declared.publish, fields };
}

/** Labels the manifest declares now, for the types this plugin owns. */
function declaredLabels(plugin: LivePlugin): SensitiveFieldMap {
  return parseSensitiveFields(plugin.manifest.contentTypes?.sensitiveFields);
}

/** The record for a plugin that resolved: its manifest, over what was saved. */
function currentRules(saved: RuleMap, plugin: LivePlugin): RuleMap {
  const { blueprint = {}, publishLect = {} } = plugin.manifest.contentTypes ?? {};
  const labels = declaredLabels(plugin);
  const writable = plugin.pageTypeApprovals.filter((entry) => entry.access === 'write' && !isPageTypeWildcard(entry.page_type));
  const types = new Set([
    ...writable.map((entry) => entry.page_type), ...Object.keys(blueprint),
    // A type it owned keeps its rules when the plugin drops it or loses access.
    ...Object.keys(saved).filter((type) => saved[type].owned),
  ]);
  return Object.fromEntries([...types].sort().map((type): [string, TypeRules] => {
    const before = Object.hasOwn(saved, type) ? saved[type] : undefined;
    if (!Object.hasOwn(blueprint, type)) return [type, before?.owned ? before : { owned: false }];
    const rule = Object.hasOwn(publishLect, type) ? publishLect[type] : undefined;
    const sensitiveFields = strictestLabels(before?.sensitiveFields, Object.hasOwn(labels, type) ? labels[type] : undefined);
    return [type, { owned: true, ...(rule && { publishLect: rule }), ...(sensitiveFields && { sensitiveFields }) }];
  }));
}

const missingTable = (error: unknown): boolean => error instanceof Error && /no such table: plugin/i.test(error.message);

interface Registration { id: number; types: string[]; row?: SavedRow }

/** Every registration, enabled or not, with the page types it may write and its
 *  record. One query, because every publish and every sealed read needs it. */
async function registrations(env: Env, recorded = true): Promise<Registration[]> {
  try {
    const { results } = await env.DB.prepare(`SELECT p.id, ${recorded ? 'r.rules, r.saved_at' : 'NULL AS rules, NULL AS saved_at'},
        (SELECT json_group_array(a.page_type) FROM plugin_identity_approvals i
          JOIN plugin_page_type_approvals a ON a.plugin_id = i.manifest_id AND a.access = 'write'
          WHERE i.plugin_row_id = p.id) AS types
      FROM plugins p ${recorded ? 'LEFT JOIN plugin_type_rules r ON r.plugin_row_id = p.id' : ''}
      ORDER BY p.sort_order, p.id`).all<{ id: number; rules: string | null; saved_at: number; types: string }>();
    return results.map(({ id, rules, saved_at, types }) => ({
      id, types: JSON.parse(types) as string[], ...(rules !== null && { row: { plugin_row_id: id, rules, saved_at } }),
    }));
  } catch (error) {
    if (!missingTable(error)) throw error;
    // Before the migration nothing is known, so offline plugins block publishing.
    return recorded ? registrations(env, false) : [];
  }
}

/**
 * The rules in force for contributed page types. Types a resolved plugin owns
 * come first (first declaration wins, as for blueprints); records of plugins
 * that are away, or no longer own a type, fill in the rest. Labels from both
 * apply together. `publishLect` is null for a type whose rule is not known.
 */
export async function typeRules(env: Env): Promise<{
  publishLect: Record<string, PublishLectRule | null>;
  sensitiveFields: SensitiveFieldMap;
}> {
  if (!env.DB) return { publishLect: {}, sensitiveFields: {} };
  const [plugins, registered] = await Promise.all([getPlugins(env), registrations(env)]);
  const live = new Map(plugins.map((plugin) => [plugin.registration?.id, plugin]));
  const owners = new Map<string, TypeRules>();
  const records: Array<[string, TypeRules]> = [];
  const unknown = new Set<string>();

  for (const { id, types, row } of registered) {
    const before = row ? JSON.parse(row.rules) as RuleMap : {};
    const plugin = live.get(id);
    if (plugin) {
      const now = currentRules(before, plugin);
      const blueprint = plugin.manifest.contentTypes?.blueprint ?? {};
      for (const [type, rules] of Object.entries(now)) {
        if (!Object.hasOwn(blueprint, type)) records.push([type, rules]);
        else if (!owners.has(type)) owners.set(type, rules);
      }
      await record(env, plugin, row, JSON.stringify(now));
    } else {
      records.push(...Object.entries(before));
      for (const type of types) {
        if (!isPageTypeWildcard(type) && !Object.hasOwn(before, type) && !Object.hasOwn(cmsConfig.blueprint, type)) unknown.add(type);
      }
    }
  }
  for (const [type, rules] of records) {
    if (!rules.owned) continue;
    const owner = owners.get(type);
    owners.set(type, owner ? { ...owner, sensitiveFields: strictestLabels(rules.sensitiveFields, owner.sensitiveFields) } : rules);
  }

  const publishLect: Array<[string, PublishLectRule | null]> = [...unknown].filter((type) => !owners.has(type)).map((type) => [type, null]);
  const sensitiveFields: Array<[string, SensitiveTypeDeclaration]> = [];
  for (const [type, rules] of owners) {
    if (rules.publishLect) publishLect.push([type, rules.publishLect]);
    if (rules.sensitiveFields) sensitiveFields.push([type, rules.sensitiveFields]);
  }
  return { publishLect: Object.fromEntries(publishLect), sensitiveFields: Object.fromEntries(sensitiveFields) };
}

const savedRow = async (env: Env, id: number): Promise<SavedRow | undefined> =>
  (await registrations(env)).find((entry) => entry.id === id)?.row;

const rulesSnapshot = (id: number): SnapshotSpec => ({
  table: 'plugin_type_rules', fields: FIELDS, where: 'plugin_row_id = ?', args: [id],
  read: { action: 'plugin.type-rules-read', kind: 'table', key: 'plugin_type_rules', targetType: 'plugin_type_rules', id: (row) => String(row.plugin_row_id) },
});
const savedGuard = (env: Env, id: number, rules: string, savedAt: number) =>
  guard({ env }, 'plugin_type_rules', FIELDS, [{ plugin_row_id: id, rules, saved_at: savedAt }], 'plugin_row_id = ?', [id]);

/** Saves a changed record. The caller already applies it, so a failure is
 *  reported and tried again on the next read rather than failing this one. */
async function record(env: Env, plugin: LivePlugin, row: SavedRow | undefined, rules: string): Promise<void> {
  const registration = plugin.registration;
  if (!registration || row?.rules === rules || (!row && rules === '{}') || regulatedWritesBlocked(env)) return;
  // A manifest cached before an administrator's decision must not undo it.
  if (row && manifestFetchedAt(plugin.binding) < row.saved_at) return;
  const { id, uuid } = registration;
  try {
    const policy = await resolveDataClasses(env, true);
    if (!policy.ok) throw new Error('Type rules policy unavailable');
    const mutation = await beginSystemAuditedMutation(env, {
      snapshot: { saved: rulesSnapshot(id) },
      classify: [['table', 'plugin_type_rules'], ['plugin', plugin.manifest.id]],
    }, { actor: registryActor, policy, check: () => [] });
    if (mutation.rows.saved[0]?.rules !== row?.rules) return; // Another request saved first.
    const now = Date.now();
    const rulesFingerprint = await fingerprint(rules);
    await mutation.commit((_rows, tools) => ({
      groups: [{
        writes: [{ sql: UPSERT, args: [id, rules, now] }],
        // Not a 'plugin' event: page creates treat those as a changed plugin and
        // abort, but this only stores rules the same request already applies.
        evidence: {
          entry: { action: 'plugin.type-rules.record', entityType: 'plugin_type_rules', entityId: uuid, detail: { id, rules_fingerprint: rulesFingerprint } },
          dataClass: tools.dataClass(),
        },
      }],
      expect: [savedGuard(env, id, rules, now)],
    }));
  } catch (error) {
    // Two requests can see the same change; one of them losing is not an outage.
    const current = await savedRow(env, id).catch(() => undefined);
    if (current && current.rules !== row?.rules) return;
    console.error(`Plugin ${plugin.manifest.id}: page type rules could not be saved`, error);
    await recordAuditOutage(env, 'health', [], registryActor, undefined, { captureIncomplete: true });
  }
}

export interface LabelChange {
  pageType: string;
  /** Page type and a digest of the declaration shown, so that approving it
   *  cannot approve one the plugin serves a moment later. */
  key: string;
  /** `to` is null when the label is removed; `field` is null for the type's publish mode. */
  changes: Array<{ field: string | null; from: string; to: string | null }>;
}

/** The weaker labels a plugin now declares, which wait for approval. */
async function weakerLabels(saved: RuleMap, plugin: LivePlugin): Promise<LabelChange[]> {
  const labels = declaredLabels(plugin);
  const found: LabelChange[] = [];
  for (const [pageType, { sensitiveFields: inForce }] of Object.entries(currentRules(saved, plugin))) {
    if (!inForce) continue;
    const declared = Object.hasOwn(labels, pageType) ? labels[pageType] : undefined;
    const changes: LabelChange['changes'] = [];
    for (const [field, rule] of Object.entries(inForce.fields)) {
      const next = declared && Object.hasOwn(declared.fields, field) ? declared.fields[field] : undefined;
      if (next?.class !== rule.class) changes.push({ field, from: rule.class, to: next?.class ?? null });
    }
    if (declared && declared.publish !== inForce.publish) changes.push({ field: null, from: inForce.publish, to: declared.publish });
    if (changes.length) found.push({ pageType, changes, key: `${pageType}#${(await fingerprint(JSON.stringify(declared ?? null))).slice(0, 32)}` });
  }
  return found;
}

export async function pendingLabelChanges(env: Env, plugin: LivePlugin): Promise<LabelChange[]> {
  const row = plugin.registration && await savedRow(env, plugin.registration.id);
  return row ? weakerLabels(JSON.parse(row.rules) as RuleMap, plugin) : [];
}

/** An administrator accepts the labels one page type declares now. */
export async function approveLabelChange(c: AppContext, id: number, key: string): Promise<'approved' | 'invalid' | 'unreachable'> {
  clearManifestCache();
  const plugin = (await getPlugins(c.env)).find((candidate) => candidate.registration?.id === id);
  if (!plugin) return 'unreachable';
  const pageType = key.slice(0, key.lastIndexOf('#'));
  const mutation = await beginAuditedMutation(c, {
    permission: 'plugin:manage',
    classify: [['table', 'plugin_type_rules'], ['plugin', plugin.manifest.id], ['page_type', pageType]],
    snapshot: { saved: rulesSnapshot(id) },
  });
  const [row] = mutation.rows.saved;
  const saved = row ? JSON.parse(String(row.rules)) as RuleMap : {};
  const change = (await weakerLabels(saved, plugin)).find((candidate) => candidate.key === key);
  if (!change) {
    await mutation.commit(() => null);
    return 'invalid';
  }
  const rules = currentRules(saved, plugin);
  const { sensitiveFields: _replaced, ...rest } = rules[pageType];
  const declared = declaredLabels(plugin);
  rules[pageType] = Object.hasOwn(declared, pageType) ? { ...rest, sensitiveFields: declared[pageType] } : rest;
  const next = JSON.stringify(rules), now = Date.now();
  await mutation.commit(() => ({
    writes: [{ sql: UPSERT, args: [id, next, now] }],
    evidence: { entry: { action: 'plugin.labels.approve', entityType: 'plugin', entityId: plugin.registration!.uuid,
      detail: { id, page_type: pageType, changes: change.changes } } },
    expect: [savedGuard(c.env, id, next, now)],
  }));
  return 'approved';
}
