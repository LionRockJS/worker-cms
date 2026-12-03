// ============================================================
// Declassification: lowering or removing a container's data class.
//
// Classification is otherwise monotonic — the triggers on data_classes only
// ever raise data_class_floors and page_sensitivity_floors. This is the one
// path down. It needs `classes:declassify` and a reason, and the person who
// does it is recorded as its reviewer (one person may do both).
//
// One D1 batch: the policy row and the container's floor are lowered or
// removed, then every page currently under the container (draft and trash)
// is recomputed from the classified sources it still has, and the
// data_class.declassify event commits with it. A level a page held for
// another reason (a copy or ingestion pin) is lowered too; that is the
// accepted cost of undoing a classification.
// ============================================================

import type { AppContext } from '../../core/http/context';
import { captureAccessAuthorization } from '../../core/auth/access/access-authorization';
import { recordPolicyDenial } from '../../core/compliance/audit/denials';
import { mutationAuditEvidence } from '../../core/compliance/audit/receipts';
import { recordAuditOutage } from '../../core/compliance/audit/audit-outages';
import { contextActor } from '../../core/compliance/audit/envelope';
import { classificationPolicyGuard } from '../../core/compliance/classification/guards';
import type { ContainerKind, DataClass, DataClassMap } from '../../core/compliance/classification/model';
import { clearDataClassCache, resolveDataClasses } from '../../core/compliance/classification/resolve';
import { resolveSensitiveFields, strongestFieldClass } from '../../core/compliance/field-crypto/sensitive-fields';
import { abortIf } from '../../core/db/transaction-guard';

export const MAX_REASON = 500;

export type DeclassifyTarget = DataClass | 'none';
export type DeclassifyOutcome = 'done' | 'not_lower' | 'declared_fields' | 'denied' | 'unavailable';

const LEVEL: Record<DeclassifyTarget, number> = { none: 0, pii: 1, phi: 2 };

/** The class the container itself holds, ignoring broader media prefixes. */
export function ownClass(policy: DataClassMap, kind: ContainerKind, key: string): DataClass | null {
  if (kind === 'media_prefix') return policy.prefixes.find((entry) => entry.key === key)?.class ?? null;
  return policy.exact.get(`${kind}:${key}`) ?? null;
}

export function isLowering(current: DataClass | null, to: DeclassifyTarget): current is DataClass {
  return !!current && LEVEL[to] < LEVEL[current];
}

/** Pages currently under a page type or taxonomy, in drafts and (when installed) trash. */
function pagesUnder(kind: ContainerKind, trash: boolean): string | null {
  const page = (pages: string, tags: string) => kind === 'page_type'
    ? `SELECT uuid FROM ${pages} WHERE COALESCE(page_type, 'default') = ?`
    : `SELECT p.uuid FROM ${tags} pt JOIN ${pages} p ON p.id = pt.page_id JOIN tags t ON t.id = pt.tag_id
       WHERE COALESCE(t.taxonomy_slug, 'default') = ?`;
  if (kind !== 'page_type' && kind !== 'taxonomy') return null;
  return trash ? `${page('pages', 'page_tags')} UNION ${page('trash_pages', 'trash_page_tags')}` : page('pages', 'page_tags');
}

export async function declassify(c: AppContext, input: {
  kind: ContainerKind; key: string; to: DeclassifyTarget; reason: string; note?: string;
}): Promise<DeclassifyOutcome> {
  const { kind, key, to, reason } = input;
  const env = c.env;
  const policy = await resolveDataClasses(env, true);
  if (!policy.ok) return 'unavailable';
  const current = ownClass(policy, kind, key);
  if (!isLowering(current, to)) return 'not_lower';
  if (kind === 'page_type') {
    const declared = (await resolveSensitiveFields(env))[key];
    // The sensitive-field cron would raise it straight back.
    if (declared && LEVEL[to] < LEVEL[strongestFieldClass(declared)]) return 'declared_fields';
  }

  try {
    const authorization = await captureAccessAuthorization(env, c.get('user'), 'classes:declassify');
    if (!authorization.allowed) {
      await recordPolicyDenial(c, 'management_permission_changed');
      return 'denied';
    }
    const trash = !!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trash_pages'").first();
    const affected = pagesUnder(kind, trash);
    const affectedArgs = affected ? (trash ? [key, key] : [key]) : [];
    const pages = affected
      ? (await env.DB.prepare(`SELECT COUNT(*) AS n FROM page_sensitivity_floors WHERE uuid IN (${affected})`)
        .bind(...affectedArgs).first<{ n: number }>())?.n ?? 0
      : 0;
    const sources = `SELECT uuid, level FROM sensitivity_page_sources${trash ? ' UNION ALL SELECT uuid, level FROM sensitivity_trash_sources' : ''}`;
    const remaining = `(SELECT MAX(s.level) FROM (${sources}) s WHERE s.uuid = page_sensitivity_floors.uuid)`;

    const evidence = mutationAuditEvidence(c, {
      action: 'data_class.declassify', entityType: 'settings', entityId: `${kind}:${key}`,
      detail: {
        previous_class: current, class: to, reason, reviewed_by: c.get('user').sub,
        pages_under_container: pages, classification_policy_version_before: policy.version,
      },
    }, current);
    const policyWrites = to === 'none' ? [
      env.DB.prepare('DELETE FROM data_classes WHERE container_kind = ? AND container_key = ?').bind(kind, key),
      env.DB.prepare('DELETE FROM data_class_floors WHERE container_kind = ? AND container_key = ?').bind(kind, key),
    ] : [
      // The upsert's trigger re-asserts the old floor; the update then lowers it.
      env.DB.prepare(`INSERT INTO data_classes (container_kind, container_key, class, note) VALUES (?, ?, ?, ?)
        ON CONFLICT(container_kind, container_key) DO UPDATE SET class = excluded.class, note = COALESCE(excluded.note, data_classes.note)`)
        .bind(kind, key, to, input.note || null),
      env.DB.prepare('UPDATE data_class_floors SET level = ? WHERE container_kind = ? AND container_key = ? AND level > ?')
        .bind(LEVEL[to], kind, key, LEVEL[to]),
    ];
    const pageWrites = affected ? [
      env.DB.prepare(`UPDATE page_sensitivity_floors SET level = ${remaining}
        WHERE uuid IN (${affected}) AND ${remaining} < level`).bind(...affectedArgs),
      env.DB.prepare(`DELETE FROM page_sensitivity_floors
        WHERE uuid IN (${affected}) AND ${remaining} IS NULL`).bind(...affectedArgs),
    ] : [];
    const expected = to === 'none'
      ? 'EXISTS (SELECT 1 FROM data_classes WHERE container_kind = ?1 AND container_key = ?2) OR EXISTS (SELECT 1 FROM data_class_floors WHERE container_kind = ?1 AND container_key = ?2)'
      : 'NOT EXISTS (SELECT 1 FROM data_classes WHERE container_kind = ?1 AND container_key = ?2 AND class = ?3) OR EXISTS (SELECT 1 FROM data_class_floors WHERE container_kind = ?1 AND container_key = ?2 AND level > 1)';

    await env.DB.batch([
      authorization.guard(),
      classificationPolicyGuard(env, policy),
      ...policyWrites,
      ...pageWrites,
      evidence.write,
      evidence.guard,
      abortIf(env, expected, to === 'none' ? [kind, key] : [kind, key, to]),
    ]);
  } catch {
    // As with data_class.set: the outcome of a failed batch is unknown, so do
    // not promise a rollback or retry it.
    console.error('declassification transaction failed');
    await recordAuditOutage(env, 'classification', [], contextActor(c), undefined, { captureIncomplete: true });
    return 'unavailable';
  } finally {
    clearDataClassCache();
  }
  return 'done';
}
