import type { Env } from '../../../types';
import { requestContext } from '../../http/request-context';
import { recordAuditOutage } from '../audit/audit-outages';
import { classificationVersionSchemaFailureSql, sensitivitySchemaFailureSql } from './guards';
import { CONTAINER_KINDS, type ContainerKind, type DataClass, type DataClassMap } from './model';

const EMPTY: DataClassMap = { exact: new Map(), prefixes: [], size: 0, ok: false };

function isDataClass(value: string): value is DataClass {
  return value === 'pii' || value === 'phi';
}

/** Resolves the classification map, cached for the rest of this request. */
export async function resolveDataClasses(env: Env, fresh = false, reportFailure = true): Promise<DataClassMap> {
  const context = requestContext.getStore();
  if (!fresh && context?.dataClasses) return context.dataClasses;
  if (!env.DB) return EMPTY;

  let ok = true;
  const rows = await env.DB.prepare(`WITH policy AS (
    SELECT container_kind, container_key, class FROM data_classes
    UNION ALL SELECT container_kind, container_key, CASE level WHEN 2 THEN 'phi' WHEN 1 THEN 'pii' ELSE 'invalid' END FROM data_class_floors
    UNION ALL SELECT 'table', 'sensitivity_schema', 'invalid' WHERE ${sensitivitySchemaFailureSql}
    UNION ALL SELECT 'table', 'classification_version_schema', 'invalid' WHERE ${classificationVersionSchemaFailureSql}
  ) SELECT p.container_kind, p.container_key, p.class, v.version
    FROM classification_policy_version v LEFT JOIN policy p ON 1 = 1 WHERE v.id = 1`)
    .all<{ container_kind: string | null; container_key: string; class: string; version: number }>()
    .catch((error) => {
      console.error('data_classes lookup failed', error);
      ok = false;
      return { results: [] as Array<{ container_kind: string | null; container_key: string; class: string; version: number }> };
    });
  const version = rows.results[0]?.version;
  ok = ok && Number.isSafeInteger(version) && version >= 0;
  const map: DataClassMap = { exact: new Map(), prefixes: [], size: 0, ok, version };
  const effective = new Map<string, { kind: ContainerKind; key: string; class: DataClass }>();
  for (const row of rows.results) {
    if (row.container_kind === null) continue;
    if (!isDataClass(row.class) || !CONTAINER_KINDS.includes(row.container_kind as ContainerKind) || !row.container_key.trim()) {
      map.ok = false;
      continue;
    }
    const id = `${row.container_kind}:${row.container_key}`;
    const previous = effective.get(id);
    if (!previous || row.class === 'phi') effective.set(id, { kind: row.container_kind as ContainerKind, key: row.container_key, class: row.class });
  }
  for (const row of effective.values()) {
    map.size++;
    if (row.kind === 'media_prefix') {
      map.prefixes.push({ key: row.key, class: row.class });
    } else {
      map.exact.set(`${row.kind}:${row.key}`, row.class);
    }
  }
  // Stable specificity order for grouped evidence; protection uses the highest
  // matching class so a narrower prefix cannot lower an older PHI boundary.
  map.prefixes.sort((a, b) => b.key.length - a.key.length);

  if (!map.ok && reportFailure) await recordAuditOutage(env, 'classification');

  if (context) context.dataClasses = map;
  return map;
}

/** Clears this request's classification cache after a mutation. */
export function clearDataClassCache(): void {
  const context = requestContext.getStore();
  if (context) delete context.dataClasses;
}
