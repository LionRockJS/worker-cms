import type { PagePublicationStatus } from '../../../contracts/publish';
import type { UiTranslator } from '../../i18n';

export interface DashboardPagination {
  total: number;
  totalPages: number;
  currentPage: number;
  pageSize: number;
  firstHref: string;
  previousHref: string;
  nextHref: string;
  lastHref: string;
}

export function dashboardPaginationModel(
  pagination: DashboardPagination | undefined,
  rowCount: number,
  statusFilter: PagePublicationStatus | '',
  translate: UiTranslator,
) {
  const pageCount = pagination?.total ?? rowCount;
  const paginationStart = pagination && pageCount > 0
    ? ((pagination.currentPage - 1) * pagination.pageSize) + 1
    : rowCount ? 1 : 0;
  const paginationEnd = pagination
    ? Math.min(pageCount, paginationStart + rowCount - 1)
    : rowCount;
  const countSubjectKey = statusFilter === 'live'
    ? pageCount === 1 ? 'pages.count.live_page' : 'pages.count.live_pages'
    : statusFilter === 'scheduled'
      ? pageCount === 1 ? 'pages.count.scheduled_page' : 'pages.count.scheduled_pages'
      : statusFilter === 'ended'
        ? pageCount === 1 ? 'pages.count.ended_page' : 'pages.count.ended_pages'
        : statusFilter === 'draft'
          ? pageCount === 1 ? 'pages.count.draft_page' : 'pages.count.draft_pages'
          : pageCount === 1 ? 'pages.count.page' : 'pages.count.pages';
  const countSubjectFallback = statusFilter === 'live'
    ? pageCount === 1 ? 'live page' : 'live pages'
    : statusFilter === 'scheduled'
      ? pageCount === 1 ? 'scheduled page' : 'scheduled pages'
      : statusFilter === 'ended'
        ? pageCount === 1 ? 'ended page' : 'ended pages'
        : statusFilter === 'draft'
          ? pageCount === 1 ? 'draft page' : 'draft pages'
          : pageCount === 1 ? 'page' : 'pages';
  const countSubject = translate(countSubjectKey, countSubjectFallback);
  const countDraftSuffix = statusFilter ? '' : ` ${translate('pages.count.in_draft', 'in draft')}`;
  const countShowing = translate('pages.count.showing', 'Showing');
  const countOf = translate('pages.count.of', 'of');
  const pageCountLabel = pagination && pageCount > 0
    ? `${countShowing} ${paginationStart}-${paginationEnd} ${countOf} ${pageCount} ${countSubject}${countDraftSuffix}`
    : `${pageCount} ${countSubject}${countDraftSuffix}`;

  return {
    count: {
      pageCount,
      pageCountLabel,
      paginatedCount: !!pagination && pageCount > 0,
      paginationStart,
      paginationEnd,
      singularCount: pageCount === 1,
    },
    controls: {
      showPagination: !!pagination && pagination.totalPages > 1,
      currentPage: pagination?.currentPage ?? 1,
      totalPages: pagination?.totalPages ?? 1,
      hasFirstPage: !!pagination?.firstHref,
      hasPreviousPage: !!pagination?.previousHref,
      hasNextPage: !!pagination?.nextHref,
      hasLastPage: !!pagination?.lastHref,
      firstHref: pagination?.firstHref ?? '',
      previousHref: pagination?.previousHref ?? '',
      nextHref: pagination?.nextHref ?? '',
      lastHref: pagination?.lastHref ?? '',
    },
  };
}
