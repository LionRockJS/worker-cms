import { fingerprint } from '../../../core/db/bounded-mutation';
import { serviceDenied, serviceAllowsPage, serviceAllowsCreate, serviceAllowsWindow, serviceGrant } from '../service-grant';
import { publicationWindow } from '../../../core/pages/publication-window';
import { isMasked, maskLectContactFields } from '../../../core/render/privacy';
import { isLabelledPath, maskedField, sensitiveSearchAccess } from './sensitive-search';
import { pluginPageFilter } from '../acting-user';
import { lookupPages } from './lookup';
// Page read/write for /__cms: list, search, get, create, update, duplicate,
// publish and delete.
//
// NOTE on ordering: Hono matches in registration order, so the static
// /pages/* paths (batch, children, search, publish, duplicate) must stay ahead
// of the /pages/:id catch-alls for PATCH and DELETE. test/cms-api-routes.test.ts
// pins that.

import { Hono } from 'hono';
import type { Env, Variables, Page } from '../../../types';
import type {
  AdvancedSearchInput,
  ApiPage,
  ApiPageResourceCollection,
  ApiPageResourceTag,
  DuplicateInput,
  PageInput,
  PageListBatchInput,
  PluginAuth,
} from './types';
import type { LivePageSnapshot } from '../../../contracts/publish';
import type { AppContext } from '../../../core/http/context';
import { authenticatePlugin, forbiddenPageType, forbiddenPageTypeBody } from './auth';
import { recordPageReads, recordRead, recordTagReads } from '../../../core/compliance/audit/access-log';
import { countPageMetadata } from '../../../core/pages/database/count-metadata';
import { pluginReadActor as apiActor } from './read-audit';
import {
  asFiniteNumber,
  asPositiveSafeInteger,
  coerceLect,
  LISTABLE_PAGE_FIELDS,
  pageTagsByPageId,
  parseApiSearchCriteria,
  requestedSearchPageTypes,
  serializePage,
  serializePartialPage,
  openPluginPages,
  stringList,
  versionAction,
} from './serialize';
import { createPages } from './create';
import { isUuid, pageNames, pointerForms, uuidRefs } from '../../../core/db/uuid-refs';
import { emitPluginHooks } from './hooks';
import { jsonSearchTerm } from '../../../core/search/chinese';
import { textMatch } from '../../../core/search/text-match';
import { advancedSearchOperator, advancedSearchOrder, advancedSearchSort, advancedSearchSortPaths, performAdvancedSearch, withPathForms, withTagIds } from '../../../core/search/database/search';
import { lectForPage } from '../../../core/pages/editor';
import { canonicalLect } from '../../../core/pages/lect/groups';
import { mergeLects, safeParseLect, stringifyLect } from '../../../core/pages/lect/storage';
import { resolveCmsConfig } from '../../../core/content-types/content-config';
import { resolveSensitiveFields } from '../../../core/compliance/field-crypto/sensitive-fields';
import { withDraftMetadata } from '../../../core/pages/draft-metadata';
import { ensureUniqueDraftSlug, wouldLoop } from '../../../core/pages/database/page-queries';
import { draftSlug } from '../../../core/http/slugs';
import { pageTypeScopeAllows } from '../page-types';
import { publication } from '../../services';
import { deletePluginPages } from '../page-delete-evidence';
import { duplicatePluginPages } from '../page-duplicate-evidence';
import { coreExtensions } from '../../../core/extensions';
import { capturePluginPageMutationAuthority, readPluginPageUpdateSources, commitPluginPageUpdates, type PluginPageUpdate, type PluginPageUpdateDenial } from '../page-update-evidence';
import { BlindSearch } from '../../../core/search/blind-index';

const MAX_BATCH = 100;
const MAX_LIST_BATCH_QUERIES = 20;
const MAX_LIST_BATCH_PAGES = 500;
const PAGE_TYPE_TOKEN = /^[a-z][a-z0-9_-]{0,63}$/;
const TAXONOMY_TOKEN = /^[a-z][a-z0-9_-]{0,63}$/;
// A top-level lect scalar the list route may filter on. Interpolated into the
// JSON path literal, so it must never admit quotes, dots or brackets.
const LECT_FIELD_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const NUMERIC_BOUND = /^-?\d+(\.\d+)?$/;

// An equality filter on a sealed field compares blind-index tokens, since the
// stored value is ciphertext. For a caller who may not search it, it matches
// nothing. Null when the field is not sealed for this page type.
async function sealedFieldFilter(env: Env, pageType: string, field: string, values: string[], alias: string, allowed: boolean): Promise<{ sql: string; params: unknown[] } | null> {
  const blind = await BlindSearch.forEnv(env, allowed);
  if (!pageType || !blind.declaringTypes([pageType], field).length) return null;
  return await blind.exactCondition(pageType, field, values, alias) ?? { sql: '0', params: [] };
}

function rangeBound(value: string): string | number {
  return NUMERIC_BOUND.test(value) ? Number(value) : value;
}
const LIST_BATCH_SORTS = {
  weight: 'weight',
  name: 'name COLLATE NOCASE',
  created_at: 'created_at',
  updated_at: 'updated_at',
  published_at: 'COALESCE(start, created_at)',
} as const;
const LIST_BATCH_OUTER_SORTS = {
  weight: 'p.weight',
  name: 'p.name COLLATE NOCASE',
  created_at: 'p.created_at',
  updated_at: 'p.updated_at',
  published_at: 'COALESCE(p.start, p.created_at)',
} as const;

interface PageListBatchGroupBy {
  tagTaxonomy: string;
  includeUntagged: boolean;
}

interface PageListBatchQuery {
  key: string;
  pageType: string;
  limit: number;
  sort: keyof typeof LIST_BATCH_SORTS;
  order: 'ASC' | 'DESC';
  groupBy: PageListBatchGroupBy | null;
  field: { key: string; values: string[] } | null;
  range: { key: string; from: string; to: string } | null;
  ids: number[] | null;
}

interface PageResourceRow extends Page {
  resource_tag_id?: number | null;
  resource_tag_uuid?: string | null;
  resource_tag_slug?: string | null;
  resource_tag_name?: string | null;
  resource_tag_weight?: number | null;
  resource_tag_taxonomy_slug?: string | null;
  resource_tag_parent_tag?: number | null;
  resource_tag_parent_uuid?: string | null;
  resource_tag_created_at?: string | null;
  resource_tag_updated_at?: string | null;
  resource_tag_lect?: string | null;
}

export const pagesApiRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

/** Live metadata can belong to a different type than its draft counterpart. */
function liveSourceRefusal(c: AppContext, auth: PluginAuth, liveMap: Map<string, LivePageSnapshot> | null): Response | null {
  for (const page of liveMap?.values() ?? []) {
    if (page.page_type === undefined) return c.json({ error: 'live_source_unavailable' }, 503, { 'Cache-Control': 'no-store' });
    if (!pageTypeScopeAllows(auth.readableTypes, page.page_type ?? 'default')) return c.json({ error: 'forbidden_live_source' }, 403, { 'Cache-Control': 'no-store' });
  }
  return null;
}

/** Announces a read of one known page type. Used where the response may be a
 *  column projection, so the rows cannot be trusted to carry page_type. */
function announceTypeRead(
  c: AppContext,
  pluginId: string,
  pageType: string,
  rows: ReadonlyArray<{ id?: number; uuid?: string }>,
): void {
  recordRead({
    action: 'page.read',
    kind: 'page_type',
    key: pageType,
    targetType: 'page',
    ids: rows.map((row) => row.id).filter((id): id is number => typeof id === 'number').map(String),
    count: rows.length,
    actor: apiActor(c, pluginId),
    uuidById: Object.fromEntries(rows.filter(row => row.id !== undefined && row.uuid).map(row => [String(row.id), row.uuid!])),
  });
}

pagesApiRoutes.get('/pages', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const pageType = (c.req.query('page_type') ?? '').trim();
  if (!pageType) return c.json({ error: 'page_type_required' }, 400);
  if (!pageTypeScopeAllows(auth.readableTypes, pageType)) return forbiddenPageType(c, auth, pageType);

  const limit = Math.min(Math.max(asFiniteNumber(c.req.query('limit')) ?? 50, 1), 500);
  const offset = Math.max(asFiniteNumber(c.req.query('offset')) ?? 0, 0);
  const q = (c.req.query('q') ?? '').trim();
  // Optional parent filter: e.g. all `guest` pages belonging to one event.
  const query = new URL(c.req.url).searchParams;
  for (const key of ['ids', 'slugs', 'field_values', 'pointer_values']) {
    const values = query.getAll(key);
    if (values.length > 1 || (values.length && !stringList(values[0]).length)) {
      return c.json({ error: 'invalid_query' }, 400);
    }
  }
  const parentRef = c.req.query('parent_id') ?? c.req.query('page_id');
  const parentId = asFiniteNumber((await uuidRefs(c.env.DB, 'pages', [parentRef]))(parentRef));
  if (parentRef !== undefined && (parentId === null || !Number.isSafeInteger(parentId) || parentId <= 0)) {
    return c.json({ error: 'invalid_parent_id' }, 400);
  }

  // Optional column projection, e.g. fields=id — the same criteria/limit/offset
  // but without reading (or JSON-parsing) lect, which dominates the cost of
  // listing fat rows the caller only needs ids from. Whitelisted column names
  // only, so interpolating them into the SELECT is safe.
  const fieldsParam = (c.req.query('fields') ?? '').trim();
  const includeLiveStatus = c.req.query('include_live_status') === '1';
  let fields: string[] | null = null;
  if (fieldsParam) {
    fields = [...new Set(fieldsParam.split(',').map((field) => field.trim()).filter(Boolean))];
    if (!fields.length || fields.some((field) => !LISTABLE_PAGE_FIELDS.has(field))) {
      return c.json({ error: 'invalid_fields' }, 400);
    }
  }

  // Optional pointer filter: pointer_key=mail_list&pointer_value=123
  // or pointer_key=mail_list&pointer_values=123,456.
  const pointerKey = (c.req.query('pointer_key') ?? '').trim();
  const pointerValue = (c.req.query('pointer_value') ?? '').trim();
  const pointerValuesParam = (c.req.query('pointer_values') ?? '').trim();
  const pointerValues = [
    ...(pointerValue ? [pointerValue] : []),
    ...pointerValuesParam.split(',').map((value) => value.trim()).filter(Boolean),
  ].filter((value, index, values) => values.indexOf(value) === index);
  if ((pointerKey && pointerValues.length === 0) || (!pointerKey && pointerValues.length > 0)) {
    return c.json({ error: 'pointer_key_and_value_required_together' }, 400);
  }
  if (pointerKey && !/^[a-z0-9_-]+$/i.test(pointerKey)) {
    return c.json({ error: 'invalid_pointer_key' }, 400);
  }
  if (pointerValues.length > 500) {
    return c.json({ error: 'too_many_pointer_values' }, 400);
  }

  // Optional top-level scalar filter: field_key=status&field_value=issued
  // or field_key=status&field_values=issued,acknowledged. Values compare as
  // text, which is how editor and Plugin API writes store lect attributes.
  const fieldKey = (c.req.query('field_key') ?? '').trim();
  const fieldValue = (c.req.query('field_value') ?? '').trim();
  const fieldValues = [
    ...(fieldValue ? [fieldValue] : []),
    ...stringList(c.req.query('field_values')),
  ].filter((value, index, values) => values.indexOf(value) === index);
  if ((fieldKey && fieldValues.length === 0) || (!fieldKey && fieldValues.length > 0)) {
    return c.json({ error: 'field_key_and_value_required_together' }, 400);
  }
  if (fieldKey && !LECT_FIELD_KEY.test(fieldKey)) {
    return c.json({ error: 'invalid_field_key' }, 400);
  }
  if (fieldValues.length > 50) {
    return c.json({ error: 'too_many_field_values' }, 400);
  }

  // Optional inclusive range on one top-level scalar:
  // range_key=deadline&range_from=2026-01-01&range_to=2026-12-31. Numeric
  // bounds bind as numbers so they compare with numeric lect values; anything
  // else (ISO dates) compares as text.
  const rangeKey = (c.req.query('range_key') ?? '').trim();
  const rangeFrom = (c.req.query('range_from') ?? '').trim();
  const rangeTo = (c.req.query('range_to') ?? '').trim();
  if ((rangeKey && !rangeFrom && !rangeTo) || (!rangeKey && (rangeFrom || rangeTo))) {
    return c.json({ error: 'range_key_and_bound_required_together' }, 400);
  }
  if (rangeKey && !LECT_FIELD_KEY.test(rangeKey)) {
    return c.json({ error: 'invalid_range_key' }, 400);
  }
  const labels = await resolveSensitiveFields(c.env);
  // A range halves the possible values with every call, so no one gets one.
  if (rangeKey && isLabelledPath(labels, [pageType], rangeKey)) return maskedField(c, rangeKey);

  // Optional direct lookup: ids=1,2&slugs=a,b matches pages whose id OR slug is
  // listed — bulk import target resolution without one GET per row.
  const idsParam = [...new Set(stringList(query.get('ids')))];
  const slugsParam = [...new Set(stringList(query.get('slugs')))];
  if (idsParam.length > 500 || slugsParam.length > 500) {
    return c.json({ error: 'too_many_lookup_values' }, 400);
  }
  if (idsParam.some((value) => !/^-?\d+$/.test(value) && !isUuid(value))) {
    return c.json({ error: 'invalid_ids' }, 400);
  }
  const lookupRef = await uuidRefs(c.env.DB, 'pages', idsParam);
  const lookupIds = idsParam.map((value) => Number(lookupRef(value)));

  const params: unknown[] = [pageType];
  let where = `WHERE page_type = ? AND ${pluginPageFilter(c, 'p.uuid', 'read')}`;
  if (lookupIds.length || slugsParam.length) {
    // JSON-array binds (not one placeholder per value) keep a 500-entry lookup
    // within D1's 100-bound-parameters-per-query limit.
    const parts: string[] = [];
    if (lookupIds.length) {
      parts.push('id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(lookupIds));
    }
    if (slugsParam.length) {
      parts.push('slug IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(slugsParam));
    }
    where += ` AND (${parts.join(' OR ')})`;
  }
  if (parentId !== null) {
    where += ' AND page_id = ?';
    params.push(parentId);
  }
  if (pointerKey && pointerValues.length > 0) {
    // The JSON path is inlined as a literal (pointerKey is validated to
    // [a-z0-9_-] above): SQLite only uses the expression indexes from the
    // initial schema when the indexed expression appears verbatim in the
    // query — a bound parameter would force a full scan.
    const pointerPath = `'$._pointers.${pointerKey}'`;
    where += ` AND json_extract(lect, ${pointerPath}) IN (SELECT value FROM json_each(?))`;
    params.push(JSON.stringify(pointerForms(pointerValues, await pageNames(c.env.DB, pointerValues))));
  }
  const sensitive = await sensitiveSearchAccess(c, auth.pluginId, labels, {
    fields: fieldKey ? [{ pageTypes: [pageType], path: fieldKey }] : [], textTypes: q ? [pageType] : [],
  });
  if (sensitive instanceof Response) return sensitive;
  const sealedFilter = fieldKey ? await sealedFieldFilter(c.env, pageType, fieldKey, fieldValues, 'p.', sensitive) : null;
  if (sealedFilter) {
    where += ` AND ${sealedFilter.sql}`;
    params.push(...sealedFilter.params);
  } else if (fieldKey) {
    // Inlined like the pointer path above, so a deployment that adds an
    // expression index on this field gets it used.
    const fieldPath = `'$.${fieldKey}'`;
    where += ` AND json_extract(lect, ${fieldPath}) IN (SELECT value FROM json_each(?))`;
    params.push(JSON.stringify(fieldValues));
  }
  if (rangeKey) {
    const rangePath = `'$.${rangeKey}'`;
    if (rangeFrom) {
      where += ` AND json_extract(lect, ${rangePath}) >= ?`;
      params.push(rangeBound(rangeFrom));
    }
    if (rangeTo) {
      where += ` AND json_extract(lect, ${rangePath}) <= ?`;
      params.push(rangeBound(rangeTo));
    }
  }
  if (q) {
    const text = await textMatch(q);
    const json = await textMatch(jsonSearchTerm(q));
    // Labelled fields are ciphertext in `lect`, so a permitted user's text is matched in the blind index too.
    const labelled = sensitive ? await (await BlindSearch.forEnv(c.env, true)).condition([pageType], '', q, 'p') : null;
    where += ` AND (${text.sql('name')} OR ${text.sql('slug')} OR ${json.sql('lect')}${labelled ? ` OR ${labelled.sql}` : ''})`;
    params.push(...text.params, ...text.params, ...json.params, ...(labelled?.params ?? []));
  }

  // count=0 skips the COUNT(*) (a scan of the whole filtered set) — callers
  // paginating with offset only need the total once, on the first page.
  const skipCount = c.req.query('count') === '0';

  // Identity projections also need the lect to recognize contact records.
  const select = fields ? [...new Set(['id', 'uuid', ...(fields.some(key => ['name', 'slug', 'lect'].includes(key)) ? ['page_type', 'lect'] : []), ...fields.map(key => key === 'parent_id' ? 'page_id' : key)])].join(', ') : '*';
  const [rows, totalRow] = await Promise.all([
    // Ids first: sorting whole rows would read every skipped page's lect, so each
    // step further into a long list would cost more than the last.
    c.env.DB.prepare(`SELECT ${select} FROM pages WHERE id IN (
        SELECT id FROM pages p ${where} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?
      ) ORDER BY updated_at DESC, id DESC`)
      .bind(...params, limit, offset)
      .all<Page>(),
    skipCount
      ? Promise.resolve(null)
      : countPageMetadata(c.env.DB, where.replace(/^WHERE\s+/, ''), params, { types: [pageType] }),
  ]);

  // Checking live state needs a full draft row (its UUID is the stable
  // draft/live join key), so keep fields= projections lean and predictable.
  const liveMap = includeLiveStatus && !fields ? await publication()?.liveMapForDraftPages(c.env, rows.results, apiActor(c, auth.pluginId)) ?? null : null;
  const liveRefusal = liveSourceRefusal(c, auth, liveMap);
  if (liveRefusal) return liveRefusal;
  const tagsMap = c.req.query('include_tags') === '1' && !fields
    ? await pageTagsByPageId(c.env.DB, rows.results.map((row) => row.id))
    : null;
  if (tagsMap) recordTagReads('tag.plugin-list', [...tagsMap.values()].flat(), apiActor(c, auth.pluginId));
  announceTypeRead(c, auth.pluginId, pageType, rows.results);
  const listed = await openPluginPages(c, auth, rows.results);
  return c.json({
    pages: fields
      ? listed.map((row) => serializePartialPage(row, fields))
      : listed.map((row) => ({
          ...serializePage(row),
          ...(liveMap ? { isPublished: liveMap.has(row.uuid) } : {}),
          ...(tagsMap ? { tags: tagsMap.get(row.id) ?? [] } : {}),
        })),
    total: skipCount ? -1 : (totalRow ?? 0),
    limit,
    offset,
  });
});

// Several independent page-type lists in one authenticated host call and one
// D1 batch. Each SELECT keeps its own ORDER BY/LIMIT so SQLite can use the
// relevant page-type index rather than ranking a combined cross-type result.
pagesApiRoutes.post('/pages/list-batch', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as PageListBatchInput | null;
  const rawQueries = body && Array.isArray(body.queries) ? body.queries : null;
  if (!rawQueries) return c.json({ error: 'invalid_body' }, 400);
  if (rawQueries.length > MAX_LIST_BATCH_QUERIES) {
    return c.json({ error: 'batch_too_large', max: MAX_LIST_BATCH_QUERIES }, 413);
  }

  const queries: PageListBatchQuery[] = [];
  const keys = new Set<string>();
  const labels = await resolveSensitiveFields(c.env);
  let requestedPages = 0;
  for (const raw of rawQueries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: 'invalid_query' }, 400);
    }
    const input = raw as Record<string, unknown>;
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    const pageType = typeof input.page_type === 'string' ? input.page_type.trim() : '';
    const limit = typeof input.limit === 'number' && Number.isSafeInteger(input.limit) ? input.limit : 0;
    const sort = typeof input.sort === 'string' && input.sort in LIST_BATCH_SORTS
      ? input.sort as keyof typeof LIST_BATCH_SORTS
      : null;
    const orderValue = typeof input.order === 'string' ? input.order.toUpperCase() : '';
    const order = orderValue === 'ASC' || orderValue === 'DESC' ? orderValue : null;
    const rawGroupBy = input.group_by;
    let groupBy: PageListBatchGroupBy | null = null;
    if (rawGroupBy !== undefined) {
      if (!rawGroupBy || typeof rawGroupBy !== 'object' || Array.isArray(rawGroupBy)) {
        return c.json({ error: 'invalid_query' }, 400);
      }
      const groupInput = rawGroupBy as Record<string, unknown>;
      const tagTaxonomy = typeof groupInput.tag_taxonomy === 'string'
        ? groupInput.tag_taxonomy.trim()
        : '';
      const includeUntagged = groupInput.include_untagged === undefined
        ? false
        : groupInput.include_untagged;
      if (!TAXONOMY_TOKEN.test(tagTaxonomy) || typeof includeUntagged !== 'boolean') {
        return c.json({ error: 'invalid_query' }, 400);
      }
      groupBy = { tagTaxonomy, includeUntagged };
    }
    if (!PAGE_TYPE_TOKEN.test(key) || !PAGE_TYPE_TOKEN.test(pageType) || limit < 1 || limit > 500 || !sort || !order) {
      return c.json({ error: 'invalid_query' }, 400);
    }
    // Optional top-level scalar filter, same semantics as GET /pages
    // field_key/field_values: values compare as text.
    let field: PageListBatchQuery['field'] = null;
    if (input.field_key !== undefined || input.field_values !== undefined) {
      const fieldKey = typeof input.field_key === 'string' ? input.field_key.trim() : '';
      const fieldValues = Array.isArray(input.field_values) ? input.field_values : null;
      if (!LECT_FIELD_KEY.test(fieldKey) || !fieldValues || fieldValues.length === 0
        || fieldValues.length > 50 || fieldValues.some((value) => typeof value !== 'string')) {
        return c.json({ error: 'invalid_query' }, 400);
      }
      field = { key: fieldKey, values: [...new Set(fieldValues as string[])] };
    }
    // Optional inclusive range on a top-level scalar, as GET /pages
    // range_key/range_from/range_to: at least one bound.
    let range: PageListBatchQuery['range'] = null;
    if (input.range_key !== undefined || input.range_from !== undefined || input.range_to !== undefined) {
      const rangeKey = typeof input.range_key === 'string' ? input.range_key.trim() : '';
      const from = input.range_from === undefined ? '' : typeof input.range_from === 'string' ? input.range_from.trim() : null;
      const to = input.range_to === undefined ? '' : typeof input.range_to === 'string' ? input.range_to.trim() : null;
      if (!LECT_FIELD_KEY.test(rangeKey) || from === null || to === null || (!from && !to)) {
        return c.json({ error: 'invalid_query' }, 400);
      }
      if (isLabelledPath(labels, [pageType], rangeKey)) return maskedField(c, rangeKey);
      range = { key: rangeKey, from, to };
    }
    // Optional id lookup, as GET /pages ids=: still scoped to page_type.
    let ids: number[] | null = null;
    if (input.ids !== undefined) {
      if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > 500
        || input.ids.some((id) => !Number.isSafeInteger(id) && !isUuid(id))) {
        return c.json({ error: 'invalid_query' }, 400);
      }
      const ref = await uuidRefs(c.env.DB, 'pages', input.ids);
      ids = [...new Set(input.ids.map(ref) as number[])];
    }
    if (keys.has(key)) return c.json({ error: 'duplicate_key', key }, 400);
    if (!pageTypeScopeAllows(auth.readableTypes, pageType)) return forbiddenPageType(c, auth, pageType);
    keys.add(key);
    requestedPages += limit;
    queries.push({ key, pageType, limit, sort, order, groupBy, field, range, ids });
  }
  if (requestedPages > MAX_LIST_BATCH_PAGES) {
    return c.json({ error: 'batch_too_large', max: MAX_LIST_BATCH_PAGES }, 413);
  }
  if (!queries.length) return c.json({ pages_by_type: {} });

  const sensitive = await sensitiveSearchAccess(c, auth.pluginId, labels, {
    fields: queries.flatMap((query) => query.field ? [{ pageTypes: [query.pageType], path: query.field.key }] : []),
  });
  if (sensitive instanceof Response) return sensitive;
  const sealedFilters = await Promise.all(queries.map((query) => query.field
    ? sealedFieldFilter(c.env, query.pageType, query.field.key, query.field.values, 'pages.', sensitive) : null));
  const results = await c.env.DB.batch<PageResourceRow>(queries.map((query, queryIndex) => {
    const sort = LIST_BATCH_SORTS[query.sort];
    // Field and range paths are inlined (keys validated by LECT_FIELD_KEY) so
    // an expression index on them can be used, as in GET /pages.
    let where = `page_type = ? AND ${pluginPageFilter(c, 'pages.uuid', 'read')}`;
    const whereParams: unknown[] = [query.pageType];
    if (query.ids) {
      where += ' AND id IN (SELECT value FROM json_each(?))';
      whereParams.push(JSON.stringify(query.ids));
    }
    const sealedFilter = sealedFilters[queryIndex];
    if (sealedFilter) {
      where += ` AND ${sealedFilter.sql}`;
      whereParams.push(...sealedFilter.params);
    } else if (query.field) {
      where += ` AND json_extract(lect, '$.${query.field.key}') IN (SELECT value FROM json_each(?))`;
      whereParams.push(JSON.stringify(query.field.values));
    }
    if (query.range?.from) {
      where += ` AND json_extract(lect, '$.${query.range.key}') >= ?`;
      whereParams.push(rangeBound(query.range.from));
    }
    if (query.range?.to) {
      where += ` AND json_extract(lect, '$.${query.range.key}') <= ?`;
      whereParams.push(rangeBound(query.range.to));
    }
    if (!query.groupBy) {
      return c.env.DB.prepare(
        `SELECT * FROM pages WHERE ${where} ORDER BY ${sort} ${query.order}, id ${query.order} LIMIT ?`,
      ).bind(...whereParams, query.limit);
    }
    const outerSort = LIST_BATCH_OUTER_SORTS[query.sort];
    return c.env.DB.prepare(
      `WITH selected AS (
         SELECT * FROM pages
         WHERE ${where}
         ORDER BY ${sort} ${query.order}, id ${query.order}
         LIMIT ?
       )
       SELECT p.*,
              resource_tag.id AS resource_tag_id,
              resource_tag.uuid AS resource_tag_uuid,
              resource_tag.slug AS resource_tag_slug,
              resource_tag.name AS resource_tag_name,
              resource_tag.weight AS resource_tag_weight,
              resource_tag.taxonomy_slug AS resource_tag_taxonomy_slug,
              resource_tag.parent_tag AS resource_tag_parent_tag,
              resource_tag.parent_uuid AS resource_tag_parent_uuid,
              resource_tag.created_at AS resource_tag_created_at,
              resource_tag.updated_at AS resource_tag_updated_at,
              resource_tag.lect AS resource_tag_lect
       FROM selected p
       LEFT JOIN (
         SELECT pt.page_id, t.id, t.uuid, t.slug, t.name, t.weight, t.taxonomy_slug,
                t.parent_tag, t.parent_uuid, t.created_at, t.updated_at, t.lect
         FROM page_tags pt
         JOIN tags t ON t.id = pt.tag_id
         WHERE t.taxonomy_slug = ?
       ) resource_tag ON resource_tag.page_id = p.id
       ORDER BY ${outerSort} ${query.order}, p.id ${query.order},
                resource_tag.weight ASC, resource_tag.name COLLATE NOCASE ASC`,
    ).bind(...whereParams, query.limit, query.groupBy.tagTaxonomy);
  }));

  queries.forEach((query, index) => {
    if (!query.groupBy) return;
    recordTagReads('tag.plugin-group', results[index].results.flatMap(row => typeof row.resource_tag_id === 'number'
      ? [{ id: row.resource_tag_id, taxonomy_slug: row.resource_tag_taxonomy_slug ?? query.groupBy!.tagTaxonomy }] : []), apiActor(c, auth.pluginId));
  });
  queries.forEach((query, index) => announceTypeRead(c, auth.pluginId, query.pageType, results[index].results));
  const opened = await Promise.all(results.map((result) => openPluginPages(c, auth, result.results)));
  return c.json({
    pages_by_type: Object.fromEntries(queries.map((query, index) => [
      query.key,
      pageResourceCollection(opened[index], query),
    ])),
  });
});

function pageResourceCollection(
  rows: PageResourceRow[],
  query: PageListBatchQuery,
): ApiPageResourceCollection {
  const pages = new Map<number, ApiPage>();
  const groupedPageIds = new Map<number, number[]>();
  const tags = new Map<number, ApiPageResourceTag>();
  const untaggedPageIds: number[] = [];

  for (const row of rows) {
    if (!pages.has(row.id)) pages.set(row.id, serializePage(row));
    if (!query.groupBy) continue;
    if (typeof row.resource_tag_id !== 'number') {
      if (query.groupBy.includeUntagged) untaggedPageIds.push(row.id);
      continue;
    }
    const tagId = row.resource_tag_id;
    if (!tags.has(tagId)) {
      tags.set(tagId, {
        id: tagId,
        uuid: row.resource_tag_uuid ?? '',
        slug: row.resource_tag_slug ?? '',
        name: row.resource_tag_name ?? '',
        weight: row.resource_tag_weight ?? 0,
        taxonomy_slug: row.resource_tag_taxonomy_slug ?? query.groupBy.tagTaxonomy,
        parent_tag: row.resource_tag_parent_tag ?? null,
        parent_uuid: row.resource_tag_parent_uuid ?? null,
        created_at: row.resource_tag_created_at ?? '',
        updated_at: row.resource_tag_updated_at ?? '',
        lect: maskLectContactFields(safeParseLect(row.resource_tag_lect)).lect,
      });
    }
    const pageIds = groupedPageIds.get(tagId) ?? [];
    pageIds.push(row.id);
    groupedPageIds.set(tagId, pageIds);
  }

  const sortedTags = [...tags.values()].sort((left, right) =>
    left.weight - right.weight || left.name.localeCompare(right.name) || left.id - right.id);
  const groups: ApiPageResourceCollection['groups'] = sortedTags.map((tag) => ({
    tag,
    pages: (groupedPageIds.get(tag.id) ?? []).flatMap((id) => {
      const page = pages.get(id);
      return page ? [page] : [];
    }),
  }));
  if (query.groupBy?.includeUntagged && untaggedPageIds.length > 0) {
    groups.push({
      tag: null,
      pages: untaggedPageIds.flatMap((id) => {
        const page = pages.get(id);
        return page ? [page] : [];
      }),
    });
  }
  return { pages: [...pages.values()], groups };
}

// Advanced page search for plugins. Unlike GET /pages?q=..., this accepts
// multiple criteria with field paths and tag filters, matching the admin
// advanced-search semantics while staying scoped to the caller's read access.
pagesApiRoutes.post('/pages/search', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const body = await c.req.json().catch(() => null) as AdvancedSearchInput | null;
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body' }, 400);

  const parsedCriteria = parseApiSearchCriteria(body.criteria);
  if (!parsedCriteria) return c.json({ error: 'invalid_criteria' }, 400);
  const config = await resolveCmsConfig(c.env);
  const requestedPageTypes = requestedSearchPageTypes(body);
  const pageTypes = requestedPageTypes.length === 0 || requestedPageTypes.includes('all')
    ? Object.keys(config.blueprint).filter((pageType) => pageTypeScopeAllows(auth.readableTypes, pageType))
    : requestedPageTypes;

  if (!pageTypes.length) return c.json({ error: 'page_type_required' }, 400);
  for (const pageType of pageTypes) {
    if (!pageTypeScopeAllows(auth.readableTypes, pageType)) return forbiddenPageType(c, auth, pageType);
  }
  const criteria = withPathForms(await withTagIds(c.env.DB, parsedCriteria), pageTypes, config);

  const limit = Math.min(Math.max(Math.trunc(asFiniteNumber(body.limit ?? body.pagesize) ?? 20), 1), 500);
  const page = Math.max(Math.trunc(asFiniteNumber(body.page) ?? 1), 1);
  const sort = advancedSearchSort(typeof body.sort === 'string' ? body.sort : undefined);
  const order = advancedSearchOrder(typeof body.order === 'string' ? body.order : undefined);
  const operator = advancedSearchOperator(typeof body.operator === 'string' ? body.operator : undefined);
  const labels = await resolveSensitiveFields(c.env);
  const searching = criteria.filter((criterion) => criterion.term);
  // Only the signed-in user's own permission opens labelled fields to a search.
  // A plugin may still ask for less with `sealed: false`.
  const sealed = await sensitiveSearchAccess(c, auth.pluginId, labels, {
    fields: searching.flatMap(({ path }) => path ? [{ pageTypes, path }] : []),
    textTypes: searching.some(({ path }) => !path) ? pageTypes : [],
    wanted: (body as { sealed?: unknown }).sealed !== false,
  });
  if (sealed instanceof Response) return sealed;

  const result = await performAdvancedSearch(c.env.DB, pageTypes, criteria, operator, {
    access: { sql: pluginPageFilter(c, 'p.uuid', 'read'), args: [] },
    blind: await BlindSearch.forEnv(c.env, sealed),
    limit,
    page,
    sort,
    sortPaths: advancedSearchSortPaths(body.sort, pageTypes, config, labels),
    order,
  });

  recordPageReads('page.search', result.results, { actor: apiActor(c, auth.pluginId) });

  const tagsMap = (body as { include_tags?: unknown }).include_tags === true
    ? await pageTagsByPageId(c.env.DB, result.results.map((row) => row.id))
    : null;

  if (tagsMap) recordTagReads('tag.plugin-search', [...tagsMap.values()].flat(), apiActor(c, auth.pluginId));
  return c.json({
    pages: (await openPluginPages(c, auth, result.results)).map((row) => ({
      ...serializePage(row),
      ...(tagsMap ? { tags: tagsMap.get(row.id) ?? [] } : {}),
    })),
    total: result.pagination.total,
    limit: result.pagination.limit,
    offset: (result.pagination.currentPage - 1) * result.pagination.limit,
    pagination: result.pagination,
    page_types: pageTypes,
    sealed,
  });
});

pagesApiRoutes.post('/pages/lookup', lookupPages);

// Read a single page (scoped to the plugin's content types).
pagesApiRoutes.get('/pages/:id', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const id = asFiniteNumber((await uuidRefs(c.env.DB, 'pages', [c.req.param('id')]))(c.req.param('id')));
  if (id === null) return c.json({ error: 'invalid_id' }, 400);

  const page = await c.env.DB.prepare(`SELECT * FROM pages WHERE id = ? AND ${pluginPageFilter(c, 'pages.uuid', 'read')}`).bind(id).first<Page>();
  if (!page) return c.json({ error: 'not_found' }, 404);
  if (!pageTypeScopeAllows(auth.readableTypes, page.page_type ?? '')) return forbiddenPageType(c, auth, page.page_type ?? '');
  recordPageReads('page.read', [page], { actor: apiActor(c, auth.pluginId) });

  const result = await pageRepresentation(c, auth, page);
  if (result instanceof Response) return result;
  return c.json(result.body, 200, { ETag: result.etag, 'Cache-Control': 'no-store' });
});

type PageTagRef = { tag_id: number; uuid: string };

async function pageRepresentation(c: AppContext, auth: PluginAuth, page: Page, capturedTags?: PageTagRef[]) {
  const tags = capturedTags ?? (await c.env.DB.prepare(
    'SELECT pt.tag_id, t.uuid FROM page_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.page_id = ? ORDER BY pt.id',
  ).bind(page.id).all<PageTagRef>()).results;
  let liveMap: Map<string, LivePageSnapshot> | null = null;
  if (c.req.query('include_live_status') === '1') {
    try {
      liveMap = await publication()?.liveMapForDraftPages(c.env, [page], apiActor(c, auth.pluginId)) ?? null;
    } catch {
      return c.json({ error: 'live_source_unavailable' }, 503, { 'Cache-Control': 'no-store' });
    }
    const refusal = liveSourceRefusal(c, auth, liveMap);
    if (refusal) return refusal;
  }
  const [opened] = await openPluginPages(c, auth, [page]);
  const body = {
    page: {
      ...serializePage(opened),
      tags: tags.map(t => t.tag_id),
      tag_uuids: tags.map(t => t.uuid),
      ...(liveMap ? { isPublished: liveMap.has(page.uuid) } : {}),
    },
  };
  return { body, etag: '"' + await fingerprint(JSON.stringify(body)) + '"' };
}

// Create a page.
pagesApiRoutes.post('/pages', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const authority = await capturePluginPageMutationAuthority(c, auth, 'create');
  const body = await c.req.json().catch(() => null) as PageInput | null;
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body' }, 400);

  if (!serviceAllowsCreate(c, body)) return serviceDenied(c);
  const result = await createPages(c, auth, authority, [body]);
  if (!result.ok) return c.json(result.body, result.status);
  recordPageReads('page.create-result', result.created, { actor: authority.actor });
  if (result.created.length) return c.json({ page: result.created[0] }, 201);
  const failure = result.errors[0];
  return c.json(
    { error: failure.error, page_type: failure.page_type, message: failure.message },
    failure.status as 400 | 403 | 409,
  );
});

// Batch-create pages (bulk import / bulk add-to-list). Each entry may carry its
// own page_type; all must be within the plugin's scope.
pagesApiRoutes.post('/pages/batch', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;

  const authority = await capturePluginPageMutationAuthority(c, auth, 'create');
  const body = await c.req.json().catch(() => null) as { pages?: unknown } | null;
  const items = body && Array.isArray(body.pages) ? body.pages : null;
  if (!items) return c.json({ error: 'invalid_body' }, 400);
  if (items.length > MAX_BATCH) return c.json({ error: 'batch_too_large', max: MAX_BATCH }, 413);

  if (items.some(item => !serviceAllowsCreate(c, item))) return serviceDenied(c);
  const result = await createPages(c, auth, authority, items.map((item) => (item ?? {}) as PageInput));
  if (!result.ok) return c.json(result.body, result.status);
  recordPageReads('page.create-result', result.created, { actor: authority.actor });
  return c.json({
    created: result.created,
    // Per-item errors keep the wire shape bulk callers already parse.
    errors: result.errors.map(({ index, error }) => ({ index, error })),
    count: result.created.length,
  });
});

// Server-side bulk clone of a parent's child pages.
//
// Built for "duplicate a guest list / event with all its guests" without the
// plugin streaming every child page out and back: the clone reads the source
// rows here (where D1 is local) and writes copies in the same Worker, applying
// one uniform lect transform — drop occurrence-specific blocks, then merge
// overrides (e.g. reset `status`, repoint `_pointers` at the new event/list).
//
// Each request freezes at most 1,000 original sources and commits copies in
// guarded chunks of 100,
// and returns `next_cursor` (the last source id copied) when more remain. The
// caller re-POSTs with that cursor until `done` — so an arbitrarily large list
// duplicates across several bounded requests instead of one that times out.
pagesApiRoutes.post('/pages/duplicate', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;
  const authority = await capturePluginPageMutationAuthority(c, auth, 'duplicate');
  const body = await c.req.json().catch(() => null) as DuplicateInput | null;
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid_body' }, 400);
  if (!serviceAllowsCreate(c, body)) return serviceDenied(c);
  return duplicatePluginPages(c, auth, authority, body);
});

// Batch-update page lect (up to MAX_BATCH). This is the generic bulk mutation
// path for plugin jobs: authenticate/configure once, merge each partial lect,
// then commit every page + distinct version pair in one D1 transaction. Valid
// rows are applied while malformed, missing, duplicate, or forbidden rows are
// reported by input index, matching POST /pages/batch semantics.
//
// Page Sync notifications are intentionally omitted. They are a best-effort
// live-editor overlay and would turn a 100-page server-side batch back into 100
// Durable Object subrequests. Version history, audit, and hooks are preserved.
pagesApiRoutes.patch('/pages/batch', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;
  if (c.req.header('If-Match') !== undefined) return c.json({ error: 'invalid_precondition' }, 400);
  const authority = await capturePluginPageMutationAuthority(c, auth);
  const body = await c.req.json().catch(() => null) as { pages?: unknown } | null;
  const items = body && Array.isArray(body.pages) ? body.pages : null;
  if (!items) return c.json({ error: 'invalid_body' }, 400);
  if (items.length > MAX_BATCH) return c.json({ error: 'batch_too_large', max: MAX_BATCH }, 413);
  const candidates: Array<{ index: number; id: number; input: PageInput }> = [];
  const errors: Array<{ index: number; error: string }> = [];
  const seenIds = new Set<number>();
  const ref = await uuidRefs(c.env.DB, 'pages', items.map((item) => (item as PageInput | null)?.id));
  for (let index = 0; index < items.length; index++) {
    const raw = items[index];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push({ index, error: 'invalid_item' }); continue; }
    const input = raw as PageInput, id = asPositiveSafeInteger(ref(input.id));
    if (id === null) { errors.push({ index, error: 'invalid_id' }); continue; }
    if (seenIds.has(id)) { errors.push({ index, error: 'duplicate_id' }); continue; }
    seenIds.add(id);
    if (!Object.hasOwn(input, 'lect') || !input.lect || typeof input.lect !== 'object' || Array.isArray(input.lect)) { errors.push({ index, error: 'invalid_lect' }); continue; }
    candidates.push({ index, id, input });
  }
  if (!candidates.length) return c.json({ updated: [], errors, count: 0 });
  const source = await readPluginPageUpdateSources(c, authority, candidates.map(row => row.id));
  if (source.pages.some(page => !serviceAllowsPage(c, page))) return serviceDenied(c);
  const config = await resolveCmsConfig(c.env);
  const changes: PluginPageUpdate[] = [], denied: PluginPageUpdateDenial[] = [];
  for (const candidate of candidates) {
    const page = source.pages.find(row => row.id === candidate.id);
    if (!page) { errors.push({ index: candidate.index, error: 'not_found' }); continue; }
    if (!pageTypeScopeAllows(authority.allowed, page.page_type ?? '')) {
      errors.push({ index: candidate.index, error: 'forbidden_page_type' }); denied.push({ page, reason: 'forbidden_page_type' }); continue;
    }
    const merged = mergeLects(lectForPage(config, page.page_type ?? 'default', page.lect), canonicalLect(config, page.page_type ?? 'default', coerceLect(candidate.input.lect)));
    changes.push({ before: page, next: { ...page, lect: stringifyLect(withDraftMetadata(merged, 0)) }, action: versionAction(candidate.input.version_action, 'update') });
  }
  const saved = await commitPluginPageUpdates(c, source, changes, denied);
  emitPluginHooks(c, 'update', saved.map(page => ({ id: page.id, uuid: page.uuid, page_type: page.page_type, name: page.name, slug: page.slug })), auth.pluginId, { evidenceCommitted: true, actor: authority.actor });
  recordPageReads('page.update-result', saved, { actor: authority.actor });
  errors.sort((a,b) => a.index-b.index);
  return c.json({ updated: (await openPluginPages(c, auth, saved)).map(serializePage), errors, count: saved.length });
});

// Update a page (PUT/PATCH are equivalent here — both partial-merge).
pagesApiRoutes.put('/pages/:id', (c) => updatePage(c));
pagesApiRoutes.patch('/pages/:id', (c) => updatePage(c));

async function updatePage(c: AppContext): Promise<Response> {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;
  const authority = await capturePluginPageMutationAuthority(c, auth);
  const id = asPositiveSafeInteger((await uuidRefs(c.env.DB, 'pages', [c.req.param('id')]))(c.req.param('id')));
  if (id === null) return c.json({ error: 'invalid_id' }, 400);
  const source = await readPluginPageUpdateSources(c, authority, [id]);
  const page = source.pages[0];
  if (!page) {
    await commitPluginPageUpdates(c, source, []);
    return c.json({ error: 'not_found' }, 404);
  }
  if (!pageTypeScopeAllows(authority.allowed, page.page_type ?? '')) {
    await commitPluginPageUpdates(c, source, [], [{ page, reason: 'forbidden_page_type' }]);
    return c.json(forbiddenPageTypeBody(auth, page.page_type ?? ''), 403);
  }
  if (!serviceAllowsPage(c, page)) return serviceDenied(c);
  const body = await c.req.json().catch(() => null) as PageInput | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'invalid_body' }, 400);
  if (!serviceAllowsWindow(c, body)) return serviceDenied(c);
  const ifMatch = c.req.header('If-Match');
  if (ifMatch !== undefined && !/^"[!#-~]*"$/.test(ifMatch)) return c.json({ error: 'invalid_precondition' }, 400);
  // Use the same snapshot of page and links that the final D1 transaction guards.
  const tagUuid = new Map(source.tags.map(tag => [tag.id, String(tag.uuid)]));
  const captured = [...source.links].sort((a, b) => Number(a.id) - Number(b.id))
    .map(link => ({ tag_id: Number(link.tag_id), uuid: tagUuid.get(link.tag_id)! }));
  if (ifMatch !== undefined || (c.req.method === 'PATCH' && c.req.query('include_live_status') === '1')) {
    const current = await pageRepresentation(c, auth, page, captured);
    if (current instanceof Response) return current;
    if (ifMatch !== undefined && current.etag !== ifMatch) {
      await commitPluginPageUpdates(c, source, [], [{ page, reason: 'version_precondition' }]);
      return c.json({ error: 'precondition_failed' }, 412);
    }
  }
  if (Object.hasOwn(body, 'if_lect')) {
    if (!body.if_lect || typeof body.if_lect !== 'object' || Array.isArray(body.if_lect)) return c.json({ error: 'invalid_if_lect' }, 400);
    // The plugin's snapshot is what it read: the masked projection, or for a job
    // the real values where its grant lets it read them.
    const snapshot = stringifyLect(coerceLect(body.if_lect));
    const matches = async (asRead: boolean) => {
      const [current] = await openPluginPages(c, auth, [page], asRead);
      return stringifyLect(safeParseLect(current.lect)) === snapshot;
    };
    if (!await matches(false) && !(serviceGrant(c) && await matches(true))) {
      await commitPluginPageUpdates(c, source, [], [{ page, reason: 'version_precondition' }]);
      return c.json({ error: 'version_conflict' }, 409);
    }
  }
  let tags: number[] | undefined;
  if (Array.isArray(body.tags)) {
    tags = [...new Set(body.tags.map(await uuidRefs(c.env.DB, 'tags', body.tags)).map(Number).filter(Number.isFinite))];
    if (tags.length > 5000 || tags.some(tag => !Number.isSafeInteger(tag) || tag <= 0)) return c.json({ error: 'invalid_tags' }, 400);
  }
  const parent = 'parent_id' in body ? body.parent_id : 'page_id' in body ? body.page_id : page.page_id;
  const parentId = parent === null ? null : asPositiveSafeInteger((await uuidRefs(c.env.DB, 'pages', [parent]))(parent));
  if (parent !== null && parentId === null) return c.json({ error: 'invalid_parent_id' }, 400);
  if (parentId !== null && parentId !== page.page_id && await wouldLoop(c.env.DB, id, parentId)) {
    return c.json({ error: 'invalid_parent_id' }, 400);
  }
  const config = await resolveCmsConfig(c.env);
  const pageType = page.page_type ?? 'default';
  const name = typeof body.name === 'string' && body.name.trim() && !isMasked(body.name) ? body.name.trim() : page.name;
  const slug = typeof body.slug === 'string' && body.slug.trim() && !isMasked(body.slug) ? await ensureUniqueDraftSlug(c.env.DB, draftSlug(body.slug, page.name, page.page_type ?? 'default', page.slug), id) : page.slug;
  const merged = 'lect' in body ? mergeLects(lectForPage(config, pageType, page.lect), canonicalLect(config, pageType, coerceLect(body.lect))) : safeParseLect(page.lect);
  const next: Page = { ...page, name, slug, lect: stringifyLect(withDraftMetadata(merged, 0)), weight: asFiniteNumber(body.weight) ?? page.weight,
    start: 'start' in body ? (typeof body.start === 'string' ? body.start : null) : page.start,
    end: 'end' in body ? (typeof body.end === 'string' ? body.end : null) : page.end,
    timezone: 'timezone' in body ? (typeof body.timezone === 'string' ? body.timezone : null) : page.timezone, page_id: parentId };
  if (['start', 'end', 'timezone'].some(key => Object.hasOwn(body, key)) && !publicationWindow({ ...page, ...body })) {
    return c.json({ error: 'invalid_publication_window' }, 400);
  }
  const [saved] = await commitPluginPageUpdates(c, source, [{ before: page, next, tags, action: versionAction(body.version_action, 'update') }]);
  await coreExtensions().collaboration?.notify(c.env, id, 'saved');
  emitPluginHooks(c, 'update', [{ id, uuid: page.uuid, page_type: pageType, name, slug }], auth.pluginId, { evidenceCommitted: true, actor: authority.actor });
  recordPageReads('page.update-result', [saved], { actor: authority.actor });
  if (c.req.method === 'PATCH') {
    const updated = await pageRepresentation(c, auth, saved, tags === undefined ? captured : undefined);
    if (updated instanceof Response) return updated;
    return c.json(updated.body, 200, { ETag: updated.etag, 'Cache-Control': 'no-store' });
  }
  return c.json({ page: serializePage((await openPluginPages(c, auth, [saved]))[0]) });
}

// Static deletion routes must precede the single-ID catch-all.
for (const mode of ['batch','children'] as const) {
  const remove = async (c: AppContext) => {
    const auth=await authenticatePlugin(c);if(auth instanceof Response)return auth;
    const authority=await capturePluginPageMutationAuthority(c,auth,'delete');
    const body=await c.req.json().catch(()=>null);
    return deletePluginPages(c,auth,authority,mode,body);
  };
  pagesApiRoutes.delete(`/pages/${mode}`, remove);
  pagesApiRoutes.post(`/pages/delete-${mode}`, remove);
}

pagesApiRoutes.delete('/pages/:id', async c => {
  const auth=await authenticatePlugin(c);if(auth instanceof Response)return auth;
  const authority=await capturePluginPageMutationAuthority(c,auth,'delete');
  return deletePluginPages(c,auth,authority,'single',c.req.param('id'));
});
