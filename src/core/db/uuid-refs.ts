// Pages and tags are known by `uuid` outside this database and by `id` inside
// it (docs/cms-core-protocol.md, 4.4). Routes turn a uuid into the id at their
// edge, so everything behind them keeps working with ids. Only the shape of a
// uuid counts as one: a value with only digits is always an id.

import type { AppContext } from '../http/context';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * Looks up the uuids among `values` and returns the function that replaces them
 * by ids. Other values stay as they are. A uuid that names nothing becomes an
 * id that no row has, so a route answers as it does for any unknown id.
 */
export async function uuidRefs(db: D1DatabaseClient, table: 'pages' | 'tags', values: unknown[]): Promise<(value: unknown) => unknown> {
  const uuids = [...new Set(values.map((value) => typeof value === 'string' ? value.trim() : value).filter(isUuid))];
  if (!uuids.length) return (value) => value;
  const ids = new Map(uuids.map((uuid, index) => [uuid, Number.MAX_SAFE_INTEGER - index]));
  const rows = await db.prepare(`SELECT id, uuid FROM ${table} WHERE uuid IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(uuids)).all<{ id: number; uuid: string }>();
  for (const row of rows.results) ids.set(row.uuid, row.id);
  return (value) => typeof value === 'string' ? ids.get(value.trim()) ?? value : value;
}

/** A posted list whose items name a page in `page_id`, with ids for its uuids. */
export async function withPageIds(db: D1DatabaseClient, body: unknown, key: string): Promise<unknown> {
  const items = (body as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(items)) return body;
  const ref = await uuidRefs(db, 'pages', items.map((item) => item?.page_id));
  return { [key]: items.map((item) => isUuid(item?.page_id) ? { ...item, page_id: ref(item.page_id) } : item) };
}

/** The page id in the path, given there as an id or a uuid. NaN when it is neither. */
export async function pageIdParam(c: AppContext, name = 'id'): Promise<number> {
  const value = c.req.param(name) ?? '';
  return parseInt(String((await uuidRefs(c.env.DB, 'pages', [value]))(value)), 10);
}

/** Id to uuid, for each page that one of these values names by either. */
export type PageNames = Map<string, string>;

export async function pageNames(db: D1DatabaseClient, values: string[]): Promise<PageNames> {
  const ids = [...new Set(values.filter((value) => /^\d+$/.test(value)))].map(Number).filter(Number.isSafeInteger);
  const uuids = [...new Set(values.filter(isUuid))];
  if (!ids.length && !uuids.length) return new Map();
  const rows = await db.prepare(`SELECT id, uuid FROM pages WHERE id IN (SELECT value FROM json_each(?))
    UNION SELECT id, uuid FROM pages WHERE uuid IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids), JSON.stringify(uuids)).all<{ id: number; uuid: string }>();
  return new Map(rows.results.map((row) => [String(row.id), row.uuid]));
}

/** A stored pointer holds the id or the uuid of a page. Adds the other form of each value. */
export function pointerForms(values: string[], names: PageNames): string[] {
  const wanted = new Set(values);
  const forms = new Set(values);
  for (const [id, uuid] of names) if (wanted.has(id) || wanted.has(uuid)) forms.add(id).add(uuid);
  return [...forms];
}
