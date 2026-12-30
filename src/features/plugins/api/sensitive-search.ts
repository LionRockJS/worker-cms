// Who may search the fields labelled as personal or health data. Matching on a
// masked value tells the caller something about it, so filtering is a
// disclosure: a plugin could otherwise recover a value one character at a time
// while only ever being shown ***.
//
// The labels are the sensitiveFields declarations of the page type, from the
// deployment or the plugin that owns it. Nothing is inferred from a field's
// name: a field without a label is searchable, even where /__cms masks it.
//
// A search may use a labelled field only for a signed-in user whose own role
// holds pii:reveal, proven by the host-signed token and checked here. The
// plugin's word, a bare user id and a background job's token are not enough.
// Such searches are capped per user and plugin, and each is logged without its
// text.

import type { AppContext } from '../../../core/http/context';
import { effectivePermissions, resolveRolePermissions } from '../../../core/auth/access/roles';
import { mutationRow } from '../../../core/compliance/audit/envelope';
import { writeAuditRows } from '../../../core/compliance/audit/writers';
import type { SensitiveFieldMap } from '../../../contracts/sensitive-fields';
import { dottedPath } from '../../../core/compliance/field-crypto/sensitive-fields';
import { pluginReadActor } from './read-audit';

export const SENSITIVE_SEARCHES_PER_HOUR = 600;

export function maskedField(c: AppContext, field: string): Response {
  return c.json({ error: 'masked_field', field }, 403);
}

/** A lect path without its item indexes, as the search code reads it: `$.a[0].b`, `a[*].b` and `a__b` are all `a.b`. */
function pathSegments(path: string): string[] {
  return dottedPath(path).split('.').map((segment) => segment.replace(/\[[^\]]*\]/g, '').replace(/^\$/, '')).filter(Boolean);
}

/** Whether `path` is, or leads into, a labelled field of any of these page types. */
export function isLabelledPath(labels: SensitiveFieldMap, pageTypes: string[], path: string): boolean {
  const asked = pathSegments(path);
  return pageTypes.some((pageType) => Object.keys(Object.hasOwn(labels, pageType) ? labels[pageType].fields : {})
    .some((field) => pathSegments(field).every((segment, index) => segment === asked[index])));
}

async function actingUserMayReveal(c: AppContext): Promise<boolean> {
  const acting = c.get('actingUser');
  return !!acting?.verified && !!acting.session && userMayReveal(c, acting.id);
}

export async function userMayReveal(c: AppContext, userId: number): Promise<boolean> {
  const user = await c.env.DB.prepare('SELECT role FROM users WHERE id = ? AND disabled_at IS NULL')
    .bind(userId).first<{ role: string }>();
  return !!user && effectivePermissions(await resolveRolePermissions(c.env), user.role).has('pii:reveal');
}

/** Adds one to the `key` counter of the current hour, and returns it. */
export async function countThisHour(c: AppContext, key: string): Promise<number> {
  const hour = new Date().toISOString().slice(0, 13);
  const row = await c.env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, json_object('hour', ?, 'count', 1), CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET updated_at = CURRENT_TIMESTAMP, value = CASE
       WHEN json_extract(settings.value, '$.hour') = json_extract(excluded.value, '$.hour')
       THEN json_set(settings.value, '$.count', json_extract(settings.value, '$.count') + 1)
       ELSE excluded.value END
     RETURNING json_extract(value, '$.count') AS count`,
  ).bind(key, hour).first<{ count: number }>();
  return row?.count ?? Infinity;
}

/**
 * Decides one search request. `fields` are the lect paths it names, with the
 * page types they are looked up in, and `textTypes` the types its free text
 * covers. Returns whether labelled fields may be matched, or the refusal to
 * send. `wanted` is false when the plugin asked to leave them out.
 */
export async function sensitiveSearchAccess(
  c: AppContext, pluginId: string, labels: SensitiveFieldMap,
  request: { fields: Array<{ pageTypes: string[]; path: string }>; textTypes?: string[]; wanted?: boolean },
): Promise<boolean | Response> {
  const named = request.fields.filter(({ pageTypes, path }) => isLabelledPath(labels, pageTypes, path));
  const textTypes = (request.textTypes ?? []).filter((pageType) =>
    Object.values(Object.hasOwn(labels, pageType) ? labels[pageType].fields : {}).some((rule) => rule.search !== 'none'));
  if (!named.length && !textTypes.length) return false;
  if (request.wanted === false || !await actingUserMayReveal(c)) return named.length ? maskedField(c, named[0].path) : false;
  if (await countThisHour(c, `plugin.sensitive-search.${pluginId}.${c.get('actingUser')!.id}`) > SENSITIVE_SEARCHES_PER_HOUR) {
    return c.json({ error: 'sensitive_search_limited' }, 429, { 'Retry-After': '3600' });
  }
  // Awaited and strict: a search that cannot be accounted for does not run.
  await writeAuditRows(c, [mutationRow({
    action: 'plugin.sensitive-search', entityType: 'plugin', entityId: pluginId,
    detail: {
      page_types: [...new Set([...named.flatMap(({ pageTypes }) => pageTypes), ...textTypes])],
      fields: [...new Set(named.map(({ path }) => path))],
    },
  })], pluginReadActor(c, pluginId), true);
  return true;
}
