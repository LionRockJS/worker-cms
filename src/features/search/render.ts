import { requestPageFilter } from '../../core/auth/access/page-access';
import { recordTagReads, recordTaxonomyReads } from '../../core/compliance/audit/access-log';
// The advanced-search page controller.
//
// Lived in utils/admin-render.ts, which is why every admin route — trash,
// users, roles — transitively imported the search engine, the publish layer
// and the projection code that only this one screen needs.

import type { AppContext } from '../../core/http/context';
import { advancedSearchPage, bulkReplacePreviewPage } from './template';
import { num } from '../../core/http/forms';
import { queryFingerprint } from '../../core/compliance/audit/read-classification';
import { recordRead } from '../../core/compliance/audit/access-log';
import {
  advancedSearchOperator,
  advancedSearchOrder,
  advancedSearchPageTypes,
  advancedSearchPathOptionsByPageType,
  advancedSearchSelectedPageType,
  advancedSearchSort,
  advancedSearchTargetPageTypes,
  performAdvancedSearch,
  withPathForms,
  withTagIds,
} from '../../core/search/database/search';
import {
  advancedSearchFormCriteria,
  advancedSearchPageSize,
  advancedSearchQueryString,
  advancedSearchTagGroups,
  parseAdvancedSearchCriteria,
} from './query';
import { resolveCmsConfig } from '../../core/content-types/content-config';
import { draftPagesByIds, editorTaxonomy } from '../../core/pages/database/page-queries';
import { publication } from '../services';
import { renderPage } from '../../core/render/chrome';
import { jsonScript } from '../../core/render/layout';
import { coreExtensions } from '../../core/extensions';
import { resolveBulkTargetIds } from '../../core/pages/bulk-action';
import { previewLectTextReplacement, replaceLiteralText } from '../../core/pages/lect/replace-text';
import { safeParseLect } from '../../core/pages/lect/storage';
import { BlindSearch } from '../../core/search/blind-index';
import { userCan } from '../../core/auth/access/permissions';

const BULK_REPLACE_PREVIEW_PAGE_LIMIT = 100;
const BULK_REPLACE_PREVIEW_CHANGE_LIMIT = 500;

export async function renderAdvancedSearch(c: AppContext, defaultPageType = 'all', canSelectPageType = true) {
  const config = await resolveCmsConfig(c.env);
  const parsedCriteria = await withTagIds(c.env.DB, parseAdvancedSearchCriteria(c.req.url));
  const selectedPageType = canSelectPageType
    ? advancedSearchSelectedPageType(c.req.query('page_type'), defaultPageType, config)
    : advancedSearchSelectedPageType(undefined, defaultPageType, config);
  const pageTypes = advancedSearchTargetPageTypes(selectedPageType, config);
  const criteria = withPathForms(parsedCriteria, pageTypes, config);
  const operator = advancedSearchOperator(c.req.query('operator'));
  const pageSize = advancedSearchPageSize(c.req.query('pagesize'));
  const requestedPage = Math.max(num(c.req.query('page'), 1), 1);
  const sort = advancedSearchSort(c.req.query('sort'));
  const order = advancedSearchOrder(c.req.query('order'));
  const hasSearch = criteria.length > 0;

  const taxonomy = await editorTaxonomy(c.env.DB);
  recordTagReads('tag.filter-options', taxonomy.tags);
  recordTaxonomyReads('taxonomy.filter-options', taxonomy.taxonomies);

  const result = hasSearch
    ? await performAdvancedSearch(c.env.DB, pageTypes, criteria, operator, {
        access: await requestPageFilter(c, 'read', 'p.uuid'),
        blind: await BlindSearch.forEnv(c.env, await userCan(c, 'pii:reveal')),
        limit: pageSize,
        page: requestedPage,
        sort,
        order,
      })
    : {
        results: [],
        pagination: {
          total: 0,
          totalPages: 1,
          currentPage: requestedPage,
          limit: pageSize,
        },
      };

  // A search over a classified page type is a read of it, recorded against the
  // types that were *searched* rather than the types that happened to match: a
  // search returning nothing still asked the container a question, and that is
  // the shape a probe takes. The criteria are hashed, never stored — in a CMS
  // holding regulated data the search term is frequently the identifier being
  // searched for.
  if (hasSearch) {
    const idsByType = new Map<string, string[]>();
    for (const row of result.results) {
      const type = row.page_type ?? 'default';
      idsByType.set(type, [...(idsByType.get(type) ?? []), String(row.id)]);
    }
    const fingerprint = await queryFingerprint(JSON.stringify(criteria));
    for (const pageType of pageTypes) {
      const ids = idsByType.get(pageType) ?? [];
      recordRead({
        action: 'page.search',
        kind: 'page_type',
        key: pageType,
        targetType: 'page',
        ids,
        count: ids.length,
        queryFingerprint: fingerprint,
        uuidById: Object.fromEntries(result.results.filter(row => (row.page_type ?? 'default') === pageType).map(row => [String(row.id), row.uuid])),
      });
    }
  }

  // Only the rows on this results page need a live status, so look those up
  // by uuid rather than reading every live page of the searched types.
  const pages = await publication()?.annotateDraftPages(c.env, result.results)
    ?? result.results.map(page => ({ ...page, isPublished: false }));
  const routeBase = selectedPageType === 'all'
    ? '/admin/advanced-search'
    : `/admin/advanced-search/${encodeURIComponent(selectedPageType)}`;
  // CSV export lives in the import-export plugin now; the button only shows
  // when that plugin is registered and enabled.
  const exportBase = (await coreExtensions().importExportHrefs?.(c.env, selectedPageType))?.searchExportHref ?? '';
  const queryWithoutPage = advancedSearchQueryString(criteria, operator, pageSize, { sort, order });
  const pageQuery = (page: number) => advancedSearchQueryString(criteria, operator, pageSize, {
    sort,
    order,
    page,
  });
  const maxCriterionIndex = criteria.reduce((max, criterion) => Math.max(max, criterion.index), 0);
  const pathOptionsByPageType = advancedSearchPathOptionsByPageType(config);

  return renderPage(c, advancedSearchPage, {
      siteTitle: `${c.env.SITE_TITLE ?? '0xCMS'} · Advanced Search`,
      pageTitle: selectedPageType === 'all' ? 'Advanced Search' : `Advanced Search: ${selectedPageType}`,
      pageType: selectedPageType,
      canSelectPageType,
      pageTypes: advancedSearchPageTypes(config).map((pageType) => ({
        value: pageType,
        label: pageType,
        selected: pageType === selectedPageType,
      })),
      routeBase,
      criteria: advancedSearchFormCriteria(criteria, taxonomy.taxonomies, taxonomy.tags),
      tagGroups: advancedSearchTagGroups(taxonomy.taxonomies, taxonomy.tags),
      pathOptions: pathOptionsByPageType[selectedPageType] ?? pathOptionsByPageType.all,
      pathOptionsByPageTypeJson: jsonScript(pathOptionsByPageType),
      nextCriterionIndex: Math.max(2, maxCriterionIndex + 1),
      operator,
      pageSize,
      sort,
      order,
      hasSearch,
      count: result.pagination.total,
      currentPage: result.pagination.currentPage,
      totalPages: result.pagination.totalPages,
      previousHref: result.pagination.currentPage > 1 ? `${routeBase}?${pageQuery(result.pagination.currentPage - 1)}` : '',
      nextHref: result.pagination.currentPage < result.pagination.totalPages ? `${routeBase}?${pageQuery(result.pagination.currentPage + 1)}` : '',
      resetHref: routeBase,
      exportHref: exportBase ? `${exportBase}&${queryWithoutPage}` : '',
      hasExportHref: !!exportBase,
      bulkAction: `${routeBase}/bulk?${queryWithoutPage}`,
      currentHref: `${routeBase}?${pageQuery(result.pagination.currentPage)}`,
      queryWithoutPage,
      pages,
  });
}

export async function renderBulkReplacePreview(c: AppContext, input: {
  scope: 'selected' | 'all';
  ids: number[];
  pageTypes: string[];
  criteria: ReturnType<typeof parseAdvancedSearchCriteria>;
  operator: ReturnType<typeof advancedSearchOperator>;
  status?: 'draft' | 'scheduled' | 'live' | 'ended';
  searchText: string;
  replacementText: string;
  returnTo: string;
}): Promise<Response> {
  const access = await requestPageFilter(c, 'write', 'p.uuid');
  const targetIds = input.scope === 'all'
    ? await resolveBulkTargetIds(c.env, {
        pageTypes: input.pageTypes,
        criteria: input.criteria,
        operator: input.operator,
        status: input.status,
        revealSensitive: await userCan(c, 'pii:reveal'),
      }, undefined, access)
    : input.ids;
  const previewPages = await draftPagesByIds(c.env.DB, targetIds.slice(0, BULK_REPLACE_PREVIEW_PAGE_LIMIT), access);
  const changes: Array<{
    pageName: string;
    pageEditHref: string;
    fieldPath: string;
    currentValue: string;
    futureValue: string;
  }> = [];
  let previewedChangeCount = 0;
  let affectedPageCount = 0;

  for (const page of previewPages) {
    const preview = previewLectTextReplacement(safeParseLect(page.lect), input.searchText, input.replacementText);
    const futurePageName = replaceLiteralText(page.name, input.searchText, input.replacementText);
    const pageNameChange = futurePageName === page.name ? [] : [{
      path: 'page.name',
      currentValue: page.name,
      futureValue: futurePageName,
    }];
    const pageChanges = [...pageNameChange, ...preview.changes];
    if (pageChanges.length) affectedPageCount += 1;
    previewedChangeCount += pageChanges.length;
    for (const change of pageChanges) {
      if (changes.length >= BULK_REPLACE_PREVIEW_CHANGE_LIMIT) break;
      changes.push({
        pageName: page.name,
        pageEditHref: `/admin/pages/${page.id}/edit`,
        fieldPath: change.path,
        currentValue: change.currentValue,
        futureValue: change.futureValue,
      });
    }
  }

  const previewTruncated = targetIds.length > previewPages.length
    || previewedChangeCount > changes.length;
  const requestUrl = new URL(c.req.url);
  return renderPage(c, bulkReplacePreviewPage, {
    pageTitle: 'Preview search and replace',
    returnTo: input.returnTo,
    confirmAction: `${requestUrl.pathname}${requestUrl.search}`,
    scope: input.scope,
    selectedPageIds: input.scope === 'selected' ? targetIds : [],
    searchText: input.searchText,
    replacementText: input.replacementText,
    targetPageCount: targetIds.length,
    previewPageCount: previewPages.length,
    affectedPageCount,
    displayedChangeCount: changes.length,
    previewTruncated,
    hasChanges: changes.length > 0,
    canConfirm: previewedChangeCount > 0 || targetIds.length > previewPages.length,
    changes,
  });
}
