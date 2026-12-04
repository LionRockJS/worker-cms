// ============================================================
// A page type that declares sensitive fields is classified at least as
// strictly as its strictest field (cron).
//
// Declarations come from deployment config or plugin manifests and can appear
// without any admin action (a plugin redeploy is enough), so each tick checks
// them against the live policy. A type below its fields gets an ordinary
// data_classes row, written with its own audit event exactly like an admin
// classification. Its triggers set the floor, so dropping the declaration
// later does not lower the class: that still needs a reviewed declassification.
// ============================================================

import type { Env } from '../../../../types';
import type { AuditActor } from '../../audit/types';
import { beginSystemAuditedMutation } from '../audited-mutation/runner';
import { resolveSensitiveFields, strongestFieldClass } from '../../field-crypto/sensitive-fields';
import { abortIf } from '../../../db/transaction-guard';
import { classFor, type DataClass } from '../../classification/model';
import { clearDataClassCache, resolveDataClasses } from '../../classification/resolve';

const ACTOR: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'system:sensitive-field-classes' };
const NOTE = 'Raised automatically: the page type declares sensitive fields';

/** True when `current` is below what the type's fields require. */
function below(current: DataClass | null, required: DataClass): boolean {
  return !current || (required === 'phi' && current !== 'phi');
}

/** Raises every under-classified page type that declares sensitive fields. Returns the page types raised. */
export async function raiseSensitiveFieldClasses(env: Env): Promise<string[]> {
  const declarations = Object.entries(await resolveSensitiveFields(env));
  if (!declarations.length) return [];
  const raised: string[] = [];
  for (const [pageType, declaration] of declarations) {
    const required = strongestFieldClass(declaration);
    const policy = await resolveDataClasses(env, true);
    if (!policy.ok) throw new Error('Classification unavailable');
    const current = classFor(policy, 'page_type', pageType);
    if (!below(current, required)) continue;

    const mutation = await beginSystemAuditedMutation(env, { snapshot: {}, classify: [] }, { actor: ACTOR, policy, check: () => [] });
    try {
      await mutation.commit(() => ({
        writes: [{
          sql: `INSERT INTO data_classes (container_kind, container_key, class, note) VALUES ('page_type', ?, ?, ?)
            ON CONFLICT(container_kind, container_key) DO UPDATE SET class = excluded.class`,
          args: [pageType, required, NOTE],
        }],
        // The class row and its floor each advance the policy generation once.
        policyVersionAdvance: 2,
        classify: [required],
        evidence: { entry: {
          action: 'data_class.set', entityType: 'settings', entityId: `page_type:${pageType}`,
          detail: { class: required, previous_class: current ?? 'none', source: 'sensitive_fields',
            classification_policy_version_before: policy.version },
        } },
        expect: [abortIf(env, "NOT EXISTS (SELECT 1 FROM data_classes WHERE container_kind = 'page_type' AND container_key = ? AND class = ?)",
          [pageType, required])],
      }));
    } finally {
      clearDataClassCache();
    }
    raised.push(pageType);
  }
  return raised;
}
