import type { PagePublicationStatus } from '../../../contracts/publish';
import type { DashboardStatusFilterLink } from '../../../features/services';
import type { UiTranslator } from '../../i18n';
import { adminLayout } from '../../render/admin-layout';
import { renderView } from '../../render/client-view';
import type { BaseTemplateProps } from '../../render/layout-types';
import { dashboardPaginationModel, type DashboardPagination } from './pagination';
import { dashboardRows, type DashboardPage } from './rows';

interface DashboardBulkTagGroup {
  name: string;
  slug: string;
  isOther: boolean;
  tags: Array<{ id: number; name: string }>;
}

export async function dashboardPage(views: Fetcher, opts: BaseTemplateProps & {
  pages: DashboardPage[];
  flash?: string;
  returnPath?: string;
  pageTypeFilter?: string;
  statusFilter?: PagePublicationStatus | '';
  statusFilters?: DashboardStatusFilterLink[];
  /** This page type holds personal data (its blueprint declares a PII field). */
  privacyFields?: boolean;
  /** Whether this viewer holds `pii:reveal`. Without it the names are masked
   *  here, before they are serialized, rather than in the browser. */
  canRevealPii?: boolean;
  searchValue?: string;
  searchAction?: string;
  advancedSearchHref?: string;
  importHref?: string;
  exportHref?: string;
  bulkAction?: string;
  bulkTagGroups?: DashboardBulkTagGroup[];
  /** All page-type slugs, used to build the filter dropdown. */
  pageTypeChoices?: string[];
  pagination?: DashboardPagination;
  /** Drag-and-drop reorder, enabled only for a single page type with no status
   *  filter — see POST /admin/pages/reorder for why the other lists are out. */
  reorder?: boolean;
  /** Server-side UI translation for the page-list header and count summary. */
  t?: UiTranslator;
}): Promise<string> {
  const {
    pages,
    flash,
    returnPath = '/admin',
    pageTypeFilter,
    statusFilter = '',
    statusFilters = [],
    searchValue = '',
    searchAction = '/admin',
    advancedSearchHref = pageTypeFilter ? `/admin/advanced-search/${encodeURIComponent(pageTypeFilter)}` : '/admin/advanced-search',
    // Import/export live in the import-export plugin; empty hrefs hide the buttons.
    importHref = '',
    exportHref = '',
    bulkAction: requestedBulkAction,
    bulkTagGroups,
    pageTypeChoices = [],
    pagination,
  } = opts;
  // The reorder POST replays the same window the list rendered, so it has to be
  // told the effective (clamped) page and size, not what the query string asked.
  const canReorder = !!opts.reorder && !!pageTypeFilter && !statusFilter && pages.length > 1;
  const translate = opts.t ?? ((_key: string, fallback: string) => fallback);
  const showPageTypeColumn = !pageTypeFilter;
  const bulkRoute = pageTypeFilter
    ? `/admin/advanced-search/${encodeURIComponent(pageTypeFilter)}/bulk`
    : '/admin/advanced-search/bulk';
  const bulkParams = new URLSearchParams({ dashboard: '1' });
  if (statusFilter) bulkParams.set('status', statusFilter);
  const bulkAction = requestedBulkAction ?? `${bulkRoute}?${bulkParams.toString()}`;
  // One decision drives both: a withheld name is never accompanied by a
  // reveal toggle, and a toggle is never shown without a value to reveal.
  const withheldNames = !!opts.privacyFields && !opts.canRevealPii;
  const pageTypeOptions = pageTypeChoices.map((slug) => ({
    slug,
    href: `/admin/pages/list/${encodeURIComponent(slug)}`,
    isSelected: slug === pageTypeFilter,
  }));
  const paginationModel = dashboardPaginationModel(pagination, pages.length, statusFilter, translate);
  const pagesLabel = translate('nav.pages', 'Pages');
  const pageTitle = pageTypeFilter ? `${pagesLabel}: ${pageTypeFilter}` : pagesLabel;
  const body = await renderView(views, '/templates/dashboard.json', {
    publishEnabled: opts.publishEnabled !== false,
    flash,
    hasFlash: !!flash,
    returnPath,
    pageTypeFilter: pageTypeFilter ?? '',
    pageTitle,
    showPageTypeColumn,
    hasPageTypeChoices: pageTypeOptions.length > 0,
    allTypesSelected: !pageTypeFilter,
    pageTypeOptions,
    allTypesHref: '/admin/pages/list',
    privacyTable: withheldNames ? false : !!opts.privacyFields,
    hasRowControls: !!bulkTagGroups || canReorder,
    emptyColspan: bulkTagGroups || canReorder ? 4 : 3,
    statusFilter,
    hasStatusFilters: statusFilters.length > 0,
    statusFilters,
    importHref,
    hasImportHref: !!importHref,
    exportHref,
    hasExportHref: !!exportHref,
    ...paginationModel.count,
    hasPages: pages.length > 0,
    ...(bulkTagGroups && {
      searchValue,
      searchAction,
      advancedSearchHref,
      searchPlaceholder: pageTypeFilter ? `Search ${pageTypeFilter} pages` : 'Search pages',
      bulkAction,
      bulkTagGroups,
      hasSelectablePages: pages.some((page) => !page.isDraftMissing),
      hasBulkTagOptions: bulkTagGroups.some((group) => group.tags.length > 0),
    }),
    canReorder,
    reorderAction: canReorder ? '/admin/pages/reorder' : '',
    reorderPageType: pageTypeFilter ?? '',
    reorderPage: pagination?.currentPage ?? 1,
    reorderPageSize: pagination?.pageSize ?? pages.length,
    ...paginationModel.controls,
    pages: dashboardRows(pages, { withheldNames, showPageTypeColumn, returnPath }),
  });

  return adminLayout(views, opts, { title: pageTitle, body });
}
