// POST /pages/lookup: which pages hold exactly this email address.
//
// Plugins see a labelled address as *** and may not search for one without a
// permitted user (sensitive-search.ts), yet some have to recognize a person by
// an address they were given: a public form has no signed-in user at all. This
// answers that one question, for a plugin an administrator approved for it. It
// takes one whole address, matches it exactly and returns page ids and uuids only.
// Sealed values are matched in the blind index. A page stored before its field
// was labelled holds the address in clear, with no index rows, until the sweep
// reaches it, so clear values are compared too. It covers email fields alone: phone and id numbers are short
// enough to try in sequence. Every call is capped, and audited without the
// address before it runs.

import { mutationRow } from '../../../core/compliance/audit/envelope';
import { recordPageReads } from '../../../core/compliance/audit/access-log';
import { writeAuditRows } from '../../../core/compliance/audit/writers';
import type { AppContext } from '../../../core/http/context';
import { isMasked } from '../../../core/render/privacy';
import { BlindSearch } from '../../../core/search/blind-index';
import { LectFieldCrypto } from '../../../core/compliance/field-crypto/lect-fields';
import { resolveSensitiveFields } from '../../../core/compliance/field-crypto/sensitive-fields';
import { pluginPageFilter } from '../acting-user';
import { approvedCapabilities, capabilityRequested, LOOKUP } from '../capabilities';
import { pageTypeScopeAllows } from '../page-types';
import { authenticatePlugin, forbiddenPageType } from './auth';
import { pluginReadActor } from './read-audit';
import { countThisHour } from './sensitive-search';

export const LOOKUPS_PER_HOUR = 300;
const MAX_FIELDS = 8;
const MAX_VALUE = 320;
const MAX_IDS = 100;

type PageRow = { id: number; uuid: string; page_type: string };

export async function lookupPages(c: AppContext): Promise<Response> {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as { page_type?: unknown; fields?: unknown; value?: unknown } | null;
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body' }, 400);
  const pageType = typeof body.page_type === 'string' ? body.page_type.trim() : '';
  if (!pageType) return c.json({ error: 'page_type_required' }, 400);
  if (!pageTypeScopeAllows(auth.readableTypes, pageType)) return forbiddenPageType(c, auth, pageType);
  const capability = LOOKUP + pageType;
  if (!capabilityRequested(auth.plugin.requestedManifest ?? auth.plugin.manifest, capability)
    || !(await approvedCapabilities(c.env, auth.pluginId)).has(capability)) {
    return c.json({ error: 'forbidden_capability', capability }, 403);
  }

  const value = typeof body.value === 'string' ? body.value.trim() : '';
  if (!value || value.length > MAX_VALUE || isMasked(value)) return c.json({ error: 'invalid_value' }, 400);
  const fields = Array.isArray(body.fields) ? [...new Set(body.fields as unknown[])] : [];
  if (!fields.length || fields.length > MAX_FIELDS) return c.json({ error: 'invalid_fields' }, 400);
  const labels = await resolveSensitiveFields(c.env);
  const rules = Object.hasOwn(labels, pageType) ? labels[pageType].fields : {};
  for (const field of fields) {
    const rule = typeof field === 'string' && Object.hasOwn(rules, field) ? rules[field] : null;
    if (rule?.kind !== 'email' || rule.class !== 'pii' || !rule.search.startsWith('exact')) return c.json({ error: 'invalid_fields' }, 400);
  }

  // Signed-in users have their own allowance, so that a flood of requests from
  // a plugin's public page cannot use up theirs.
  const acting = c.get('actingUser');
  const caller = acting?.verified ? acting.id : 'plugin';
  if (await countThisHour(c, `plugin.email-lookup.${auth.pluginId}.${caller}`) > LOOKUPS_PER_HOUR) {
    return c.json({ error: 'lookup_limited' }, 429, { 'Retry-After': '3600' });
  }
  const actor = pluginReadActor(c, auth.pluginId);
  // Awaited and strict: a lookup that cannot be accounted for does not run.
  await writeAuditRows(c, [mutationRow({
    action: 'plugin.email-lookup', entityType: 'plugin', entityId: auth.pluginId, detail: { page_type: pageType, fields },
  })], actor, true);

  const access = pluginPageFilter(c, 'p.uuid', 'read');
  const blind = await BlindSearch.forEnv(c.env, true);
  // Clear values first: a page the sweep seals in between is then in the index.
  const found = await clearMatches(c, pageType, fields as string[], value.toLowerCase(), access);
  const matches = (await Promise.all((fields as string[]).map((field) => blind.exactCondition(pageType, field, [value], 'p.')))).filter((match) => match !== null);
  const indexed = matches.length ? (await c.env.DB.prepare(
    `SELECT id, uuid, page_type FROM pages p WHERE page_type = ? AND ${access}
       AND (${matches.map((match) => match.sql).join(' OR ')}) ORDER BY id LIMIT ?`,
  ).bind(pageType, ...matches.flatMap((match) => match.params), MAX_IDS).all<PageRow>()).results : [];
  const results = [...new Map([...found, ...indexed].map((row) => [row.id, row])).values()].sort((a, b) => a.id - b.id).slice(0, MAX_IDS);
  recordPageReads('page.lookup', results, { actor });
  return c.json({ ids: results.map((row) => row.id), uuids: results.map((row) => row.uuid) });
}

/** Pages holding `address` in clear in one of these fields. SQL finds the whole value anywhere in the lect; the field is checked here. */
async function clearMatches(c: AppContext, pageType: string, fields: string[], address: string, access: string): Promise<PageRow[]> {
  const { results } = await c.env.DB.prepare(
    `SELECT id, uuid, page_type, lect FROM pages p WHERE page_type = ? AND ${access}
       AND CASE WHEN instr(lower(p.lect), ?) > 0 AND json_valid(p.lect)
         THEN EXISTS (SELECT 1 FROM json_tree(p.lect) WHERE type = 'text' AND lower(trim(atom)) = ?) ELSE 0 END`,
  ).bind(pageType, JSON.stringify(address).slice(1, -1), address).all<PageRow & { lect: string }>();
  const crypto = await LectFieldCrypto.forEnv(c.env);
  return results
    .filter((row) => fields.some((field) => crypto.clearValues(row.lect, field).some((value) => String(value).trim().toLowerCase() === address)))
    .map(({ id, uuid, page_type }) => ({ id, uuid, page_type }));
}
