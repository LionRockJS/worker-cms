import type { PageAccessFilter } from '../../auth/access/page-access';
// Advanced-search option parsing, blueprint path-spec machinery, and SQL building.
// Shared by the search route, plugin page queries, and bulk jobs.

import { cmsConfig } from '../../../cms-config';
import type { BlueprintEntry, CmsConfig } from '../../../cms-config';
import type { Page } from '../../../types';
import { strParam } from '../../http/forms';
import { jsonSearchTerm } from '../chinese';
import { textMatch } from '../text-match';
import type { BlindSearch } from '../blind-index';
import { uuidRefs } from '../../db/uuid-refs';
import { countPageMetadata } from '../../pages/database/count-metadata';
import { dottedPath } from '../../compliance/field-crypto/sensitive-fields';
import { storedPathForms } from '../../pages/lect/groups';
import type { AdvancedSearchCriterion, AdvancedSearchOperator } from '../../extensions';

export type { AdvancedSearchCriterion, AdvancedSearchOperator };

export interface AdvancedSearchResult {
  results: Page[];
  pagination: {
    total: number;
    totalPages: number;
    currentPage: number;
    limit: number;
  };
}

export interface AdvancedSearchIdRow {
  id: number;
}

/** A search may name its tags by id or uuid. */
export async function withTagIds(db: D1DatabaseClient, criteria: AdvancedSearchCriterion[]): Promise<AdvancedSearchCriterion[]> {
  const ref = await uuidRefs(db, 'tags', criteria.flatMap((criterion) => criterion.tags));
  return criteria.map((criterion) => ({ ...criterion, tags: [...new Set(criterion.tags.map((tag) => String(ref(tag))))] }));
}

/** Adds both stored forms of a path that names a field in a group (`link.url`, `link__url`). */
export function withPathForms(criteria: AdvancedSearchCriterion[], pageTypes: string[], config: CmsConfig): AdvancedSearchCriterion[] {
  return criteria.map((criterion) => {
    const paths = pathForms(criterion.path, pageTypes, config);
    return paths.length > 1 ? { ...criterion, paths } : criterion;
  });
}

function pathForms(path: string, pageTypes: string[], config: CmsConfig): string[] {
  return uniqueSorted([path, ...pageTypes.flatMap((type) => storedPathForms(path, config.blueprint[type] ?? []))]);
}

export type BlueprintPathKind = 'scalar' | 'localized' | 'pointer';

export interface BlueprintPathSpec {
  path: string;
  kind: BlueprintPathKind;
}

export function advancedSearchOperator(value: string | null | undefined): AdvancedSearchOperator {
  const operator = strParam(value).toUpperCase();
  return operator === 'OR' || operator === 'NOT' ? operator : 'AND';
}

const SORT_COLUMNS = ['id', 'name', 'slug', 'weight', 'created_at', 'updated_at'];

export function advancedSearchSort(value: string | null | undefined): string {
  const sort = strParam(value);
  return SORT_COLUMNS.includes(sort) ? sort : 'updated_at';
}

/** Where a declared, unsealed blueprint field to sort by is stored (a repeated item sorts by its first row), or null. */
export function advancedSearchSortPaths(value: unknown, pageTypes: string[], config: CmsConfig, sealed: Record<string, { fields: Record<string, unknown> }>): string[] | null {
  if (typeof value !== 'string' || SORT_COLUMNS.includes(value)
    || pageTypes.some((type) => Object.keys(sealed[type]?.fields ?? {}).some((field) => dottedPath(field) === dottedPath(value)))) return null;
  const forms = pathForms(value, pageTypes, config);
  const options = advancedSearchPathOptions(pageTypes, config);
  return forms.some((path) => options.includes(path)) ? forms.map((path) => path.replaceAll('[*]', '[0]')) : null;
}

export function advancedSearchOrder(value: string | null | undefined): 'ASC' | 'DESC' {
  return strParam(value).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
}

export function advancedSearchPageTypes(config: CmsConfig = cmsConfig): string[] {
  return Object.keys(config.blueprint);
}

export function advancedSearchSelectedPageType(value: string | null | undefined, fallback = 'all', config: CmsConfig = cmsConfig): string {
  const pageTypes = advancedSearchPageTypes(config);
  const requested = strParam(value || fallback);
  return pageTypes.includes(requested) ? requested : 'all';
}

export function advancedSearchTargetPageTypes(selectedPageType: string, config: CmsConfig = cmsConfig): string[] {
  const pageTypes = advancedSearchPageTypes(config);
  return selectedPageType === 'all' ? pageTypes : [selectedPageType];
}

export function blueprintFieldPath(raw: string, prefix = ''): string {
  return raw.replace(prefix, '').split(':')[0];
}

export function childPath(parent: string, child: string): string {
  return parent ? `${parent}.${child}` : child;
}

export function collectBlueprintPathSpecs(entries: BlueprintEntry[], parentPath = ''): BlueprintPathSpec[] {
  const specs: BlueprintPathSpec[] = [];

  for (const entry of entries) {
    if (typeof entry === 'string') {
      if (entry.startsWith('@')) {
        specs.push({ path: childPath(parentPath, blueprintFieldPath(entry, '@')), kind: 'scalar' });
      } else if (entry.startsWith('*')) {
        specs.push({ path: childPath(parentPath, `_pointers.${blueprintFieldPath(entry, '*')}`), kind: 'pointer' });
      } else {
        specs.push({ path: childPath(parentPath, blueprintFieldPath(entry)), kind: 'localized' });
      }
      continue;
    }

    for (const [itemName, definitions] of Object.entries(entry)) {
      const itemPath = childPath(parentPath, `${itemName}[*]`);
      specs.push(...collectBlueprintPathSpecs(definitions, itemPath));
    }
  }

  return specs;
}

export function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean))).sort((left, right) => left.localeCompare(right));
}

export function advancedSearchPathSpecs(pageTypes: string[], config: CmsConfig = cmsConfig): BlueprintPathSpec[] {
  const specs = pageTypes.flatMap((pageType) => collectBlueprintPathSpecs(config.blueprint[pageType] ?? []));
  const byPath = new Map<string, BlueprintPathSpec>();
  for (const spec of specs) byPath.set(spec.path, spec);
  return Array.from(byPath.values()).sort((left, right) => left.path.localeCompare(right.path));
}

export function advancedSearchPathOptions(pageTypes: string[], config: CmsConfig = cmsConfig): string[] {
  return advancedSearchPathSpecs(pageTypes, config).map((spec) => spec.path);
}

export function advancedSearchPathOptionsByPageType(config: CmsConfig = cmsConfig): Record<string, string[]> {
  const pageTypeOptions = Object.fromEntries(
    advancedSearchPageTypes(config).map((pageType) => [pageType, advancedSearchPathOptions([pageType], config)]),
  );
  return {
    all: uniqueSorted(Object.values(pageTypeOptions).flat()),
    ...pageTypeOptions,
  };
}

/** The paths around each `[*]`: `a[*].b[*].c` is a, b and c. Null without a wildcard between two paths. */
export function wildcardJsonPathParts(path: string): string[] | null {
  const parts = path.split('[*]').map((part) => part.replace(/^\./, ''));
  return parts.length > 1 && parts.every(Boolean) ? parts : null;
}

export function sqliteJsonPath(path: string): string {
  const normalized = path.replace(/^\$?\.?/, '');
  if (!normalized) return '$';

  return `$${normalized.split('.').filter(Boolean).map((segment) => {
    const match = segment.match(/^([A-Za-z_][A-Za-z0-9_]*)(\[\d+])?$/);
    if (match) return `.${match[1]}${match[2] ?? ''}`;
    return `.${JSON.stringify(segment)}`;
  }).join('')}`;
}

export function getPathValue(source: unknown, path: string): unknown {
  const segments = path.split('.').filter(Boolean);
  let current = source as Record<string, unknown> | undefined;
  for (const segment of segments) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[segment] as Record<string, unknown> | undefined;
  }
  return current;
}

export async function advancedSearchCondition(
  criterion: AdvancedSearchCriterion,
  pageAlias: string,
  pageTypes: string[] = [],
  blind?: BlindSearch,
): Promise<{ conditions: string[]; params: unknown[] }> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (criterion.term) {
    const text = await textMatch(criterion.term);
    // The same term, for comparing with JSON text instead of with one value.
    const jsonTerm = jsonSearchTerm(criterion.term);
    const json = jsonTerm === criterion.term ? text : await textMatch(jsonTerm);
    // Sealed fields hold ciphertext, so they are searched through the blind
    // index instead of their JSON (see core/search/blind-index.ts).
    const declared = blind ? blind.declaringTypes(pageTypes, criterion.path) : [];
    const sealed = declared.length ? await blind!.condition(declared, criterion.path, criterion.term, pageAlias) : null;

    if (criterion.path) {
      const plainForms: string[] = [];
      const plainParams: unknown[] = [];
      // A path to an object or a list, such as a field without its language, reads as JSON text.
      const matches = (path: string) => {
        const value = `json_extract(${pageAlias}.lect, ${path})`;
        return json === text ? text.sql(value)
          : `iif(json_type(${pageAlias}.lect, ${path}) IN ('object', 'array'), ${json.sql(value)}, ${text.sql(value)})`;
      };
      const matchParams = (path: string) => json === text ? [path, ...text.params]
        : [path, path, ...json.params, path, ...text.params];
      for (const stored of criterion.paths ?? [criterion.path]) {
        const wildcardParts = wildcardJsonPathParts(stored);
        if (wildcardParts) {
          const [first, ...rest] = wildcardParts.map(sqliteJsonPath);
          const paths = [first, ...rest.map((path) => path.slice(1))];
          const last = rest.length - 1;
          // One json_each per wildcard. Paths continue from an item's fullkey, as
          // reading its value fails the whole search when that is plain text.
          const items = rest.map((_, i) => `json_each(${pageAlias}.lect, ${i ? `item${i - 1}.fullkey || ` : ''}?) item${i}`);
          plainForms.push(`EXISTS (
            SELECT 1 FROM ${items.join(', ')}
            WHERE ${matches(`item${last}.fullkey || ?`)}
          )`);
          plainParams.push(...paths.slice(0, -1), ...matchParams(paths[paths.length - 1]));
        } else {
          plainForms.push(matches('?'));
          plainParams.push(...matchParams(sqliteJsonPath(stored)));
        }
      }
      const plain = plainForms.length > 1 ? `(${plainForms.join(' OR ')})` : plainForms[0];
      if (declared.length) {
        // Types declaring the field match by token only (nothing, for a
        // searcher who may not see it); the others keep the JSON match.
        conditions.push(`(${sealed?.sql ?? '1=0'} OR (COALESCE(${pageAlias}.page_type, 'default') NOT IN (${declared.map(() => '?').join(',')}) AND ${plain}))`);
        params.push(...(sealed?.params ?? []), ...declared, ...plainParams);
      } else {
        conditions.push(plain);
        params.push(...plainParams);
      }
    } else {
      conditions.push(`(${text.sql(`${pageAlias}.name`)} OR ${json.sql(`${pageAlias}.lect`)}${sealed ? ` OR ${sealed.sql}` : ''})`);
      params.push(...text.params, ...json.params, ...(sealed?.params ?? []));
    }
  }

  if (criterion.tags.length > 0) {
    const placeholders = criterion.tags.map(() => '?').join(',');
    conditions.push(`${pageAlias}.id IN (
      SELECT page_id FROM page_tags
      WHERE tag_id IN (${placeholders})
      GROUP BY page_id
      HAVING COUNT(DISTINCT tag_id) = ?
    )`);
    params.push(...criterion.tags, criterion.tags.length);
  }

  return { conditions, params };
}

export async function performAdvancedSearch(
  db: D1DatabaseClient,
  pageTypes: string[],
  criteria: AdvancedSearchCriterion[],
  operator: AdvancedSearchOperator,
  options: {
    limit: number;
    page: number;
    sort: string;
    /** Sorts by the first of these lect paths with a value instead of `sort`; see advancedSearchSortPaths. */
    sortPaths?: string[] | null;
    order: 'ASC' | 'DESC';
    access?: PageAccessFilter;
    /** Searches sealed fields through the blind index; without it they match only their ciphertext. */
    blind?: BlindSearch;
  },
): Promise<AdvancedSearchResult> {
  const { whereSql, baseParams } = await advancedSearchWhere(pageTypes, criteria, operator, options.access, options.blind);
  const total = await countPageMetadata(db, whereSql, baseParams, { types: pageTypes });
  const totalPages = Math.max(1, Math.ceil(total / options.limit));
  const currentPage = Math.min(options.page, totalPages);
  const currentOffset = (currentPage - 1) * options.limit;

  // json_each reads a plain value and a { language: value } field alike.
  const sortPaths = options.sortPaths ?? [];
  const orderSql = sortPaths.length
    ? `COALESCE(${sortPaths.map(() => `(SELECT lower(trim(field.value)) FROM json_each(p.lect, ?) field WHERE trim(field.value) <> '' LIMIT 1)`).join(', ')}, NULL) ${options.order} NULLS LAST`
    : `${options.sort} ${options.order}`;
  const pages = await db.prepare(
    `SELECT * FROM pages p
     WHERE ${whereSql}
     ORDER BY ${orderSql}, p.id DESC
     LIMIT ? OFFSET ?`,
  )
    .bind(...baseParams, ...sortPaths.map(sqliteJsonPath), options.limit, currentOffset)
    .all<Page>();

  return {
    results: pages.results,
    pagination: {
      total,
      totalPages,
      currentPage,
      limit: options.limit,
    },
  };
}

export async function advancedSearchWhere(
  pageTypes: string[],
  criteria: AdvancedSearchCriterion[],
  operator: AdvancedSearchOperator,
  access?: PageAccessFilter,
  blind?: BlindSearch,
): Promise<{ whereSql: string; baseParams: unknown[] }> {
  // Bulk actions from ordinary page lists intentionally have no search
  // criteria: in that context an empty query means every page of the selected
  // type(s), including records outside the current pagination page.
  let searchCondition = criteria.length === 0 ? '1=1' : '1=0';
  let searchParams: unknown[] = [];
  const pageTypePlaceholders = pageTypes.map(() => '?').join(',');

  if (criteria.length > 0 && operator === 'NOT') {
    const base = await advancedSearchCondition(criteria[0], 'p', pageTypes, blind);
    const baseCondition = base.conditions.length ? `(${base.conditions.join(' AND ')})` : '1=1';
    const excludeConditions: string[] = [];
    const excludeParams: unknown[] = [];

    for (const criterion of criteria.slice(1)) {
      const exclusion = await advancedSearchCondition(criterion, 'excluded', pageTypes, blind);
      if (!exclusion.conditions.length) continue;
      excludeConditions.push(`(${exclusion.conditions.join(' AND ')})`);
      excludeParams.push(...exclusion.params);
    }

    searchCondition = baseCondition;
    searchParams = base.params;
    if (excludeConditions.length) {
      searchCondition += ` AND p.id NOT IN (
        SELECT excluded.id FROM pages excluded
        WHERE excluded.page_type IN (${pageTypePlaceholders}) AND (${excludeConditions.join(' OR ')})
      )`;
      searchParams.push(...pageTypes, ...excludeParams);
    }
  } else if (criteria.length > 0) {
    const criterionConditions: string[] = [];
    for (const criterion of criteria) {
      const condition = await advancedSearchCondition(criterion, 'p', pageTypes, blind);
      if (!condition.conditions.length) continue;
      criterionConditions.push(`(${condition.conditions.join(' AND ')})`);
      searchParams.push(...condition.params);
    }
    searchCondition = criterionConditions.length ? `(${criterionConditions.join(` ${operator} `)})` : '1=0';
  }

  const whereSql = `p.page_type IN (${pageTypePlaceholders}) AND ${searchCondition} AND ${access?.sql ?? '1'}`;
  const baseParams = [...pageTypes, ...searchParams, ...(access?.args ?? [])];

  return { whereSql, baseParams };
}

export async function advancedSearchMatchingPageIds(
  db: D1DatabaseClient,
  pageTypes: string[],
  criteria: AdvancedSearchCriterion[],
  operator: AdvancedSearchOperator,
  access?: PageAccessFilter,
  blind?: BlindSearch,
): Promise<number[]> {
  const { whereSql, baseParams } = await advancedSearchWhere(pageTypes, criteria, operator, access, blind);
  const rows = await db.prepare(
    `SELECT p.id FROM pages p
     WHERE ${whereSql}
     ORDER BY p.id ASC`,
  )
    .bind(...baseParams)
    .all<AdvancedSearchIdRow>();

  return rows.results.map((row) => row.id);
}
