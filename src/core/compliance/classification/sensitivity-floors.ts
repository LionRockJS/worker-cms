import type { Env } from '../../../types';
import type { AuditRow } from '../audit/types';
import { classAtLevel, classLevel, isClassLevel, strongestClass, type DataClass } from './model';

/** Durable page identity survives retyping, association changes and trash/restore. */
export async function pageSensitivityFloors(env: Env, ids: string[], source: 'pages' | 'trash_pages' | 'page_versions' | 'uuid' = 'pages'): Promise<Map<string, DataClass>> {
  if (!ids.length) return new Map();
  if (source === 'trash_pages' && !await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trash_pages'").first()) {
    if (env.REGULATED_MODE === 'true' || await env.DB.prepare('SELECT 1 FROM page_sensitivity_floors LIMIT 1').first()) {
      throw new Error('Deleted source requires UUID provenance');
    }
    return new Map();
  }
  const from = source === 'uuid' ? 'page_sensitivity_floors f'
    : source === 'page_versions' ? 'page_versions v JOIN pages p ON p.id = v.page_id JOIN page_sensitivity_floors f ON f.uuid = p.uuid'
      : `${source} p JOIN page_sensitivity_floors f ON f.uuid = p.uuid`;
  const key = source === 'uuid' ? 'f.uuid' : source === 'page_versions' ? 'v.id' : 'p.id';
  const rows = await env.DB.prepare(`SELECT ${key} AS id, f.level FROM ${from} WHERE ${key} IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids)).all<{ id: string | number; level: number }>();
  const floors = new Map<string, DataClass>();
  for (const row of rows.results) {
    if (!isClassLevel(row.level)) throw new Error('Page sensitivity invalid');
    floors.set(String(row.id), classAtLevel(row.level)!);
  }
  return floors;
}

/** Counts/search probes must not downgrade a container holding floored pages. */
export async function typeSensitivityFloors(env: Env, types: string[], trash = false): Promise<Map<string, DataClass>> {
  if (!types.length) return new Map();
  const rows = await env.DB.prepare(`SELECT COALESCE(p.page_type, 'default') AS key, MAX(f.level) AS level
    FROM ${trash ? 'trash_pages' : 'pages'} p JOIN page_sensitivity_floors f ON f.uuid = p.uuid
    WHERE COALESCE(p.page_type, 'default') IN (SELECT value FROM json_each(?)) GROUP BY COALESCE(p.page_type, 'default')`)
    .bind(JSON.stringify(types)).all<{ key: string; level: number }>();
  return new Map(rows.results.map(row => {
    if (!isClassLevel(row.level)) throw new Error('Page sensitivity invalid');
    return [row.key, classAtLevel(row.level)!];
  }));
}

/** Copy protection is committed with the new page, including new UUIDs. */
export function copySensitivityStatement(db: D1DatabaseClient, sourceUuid: string, targetUuid: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO page_sensitivity_floors (uuid, level)
    SELECT ?, level FROM page_sensitivity_floors WHERE uuid = ?
    ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level)`).bind(targetUuid, sourceUuid);
}

/** Protect an incoming source before it can be materialized under a lower container. */
export function pinSensitivityStatement(db: D1DatabaseClient, uuid: string, dataClass: DataClass): D1PreparedStatement {
  return db.prepare(`INSERT INTO page_sensitivity_floors (uuid, level) VALUES (?, ?)
    ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level)`).bind(uuid, classLevel(dataClass));
}

/** Incoming UUIDs inherit the actual audited source, not a local tag-ID guess. */
export function incomingSensitivityStatements(db: D1DatabaseClient, rows: AuditRow[]): D1PreparedStatement[] {
  const floors = new Map<string, DataClass>();
  for (const row of rows) {
    if (!['published_page', 'live_page'].includes(row.targetType ?? '') || row.dataClass === 'none') continue;
    for (const uuid of row.targetIds ?? (row.targetId ? [row.targetId] : [])) {
      floors.set(uuid, strongestClass([floors.get(uuid), row.dataClass]) as DataClass);
    }
  }
  return [...floors].map(([uuid, dataClass]) => pinSensitivityStatement(db, uuid, dataClass));
}
