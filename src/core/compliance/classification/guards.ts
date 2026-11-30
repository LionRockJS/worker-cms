import type { Env } from '../../../types';
import { abortIf } from '../../db/transaction-guard';
import type { DataClassMap } from './model';

// Presence checks are part of classification admission, including on an
// existing deployment with retained trash tables but the feature disabled.
const coreObjects = ['table:data_class_floors', 'table:page_sensitivity_floors', 'view:sensitivity_page_sources',
  ...['class_insert', 'class_update', 'page_insert', 'page_update', 'link_insert', 'link_update', 'tag_update', 'policy_insert', 'policy_update',
    'retype_guard', 'tag_move_guard', 'taxonomy_rename'].map(name => `trigger:sensitivity_${name}`)];
const trashObjects = ['view:sensitivity_trash_sources',
  ...['page_insert', 'page_update', 'link_insert', 'link_update', 'tag_update', 'policy_insert', 'policy_update'].map(name => `trigger:sensitivity_trash_${name}`)];
const missing = (objects: string[]) => `(SELECT COUNT(*) FROM sqlite_master WHERE type || ':' || name IN (${objects.map(name => `'${name}'`).join(',')})) <> ${objects.length}`;
export const sensitivitySchemaFailureSql = `${missing(coreObjects)} OR
  (EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trash_pages') AND ${missing(trashObjects)})`;

/** Missing version machinery refuses classification rather than silently
 * accepting a generation that no longer follows policy writes. */
export const classificationVersionSchemaFailureSql = `(SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (
  'classification_version_data_classes_insert', 'classification_version_data_classes_update', 'classification_version_data_classes_delete',
  'classification_version_data_class_floors_insert', 'classification_version_data_class_floors_update', 'classification_version_data_class_floors_delete')) <> 6`;

export function classificationPolicyFailureSql(policy: DataClassMap): string {
  if (!policy.ok || !Number.isSafeInteger(policy.version)) throw new Error('Versioned classification required');
  return `NOT EXISTS (SELECT 1 FROM classification_policy_version WHERE id = 1 AND version = ${policy.version})
    OR (${classificationVersionSchemaFailureSql}) OR (${sensitivitySchemaFailureSql})`;
}

/** Same batch as mutation/evidence; a changed generation aborts all writes. */
export function classificationPolicyGuard(env: Env, policy: DataClassMap): D1PreparedStatement {
  return abortIf(env, classificationPolicyFailureSql(policy));
}
