import { dashboardPageHref } from '../http/list-query';
import type { DashboardListResult } from '../pages/database/page-queries';

export function dashboardPagination(
  routeBase: string,
  result: { results: unknown[]; pagination: DashboardListResult['pagination'] },
  params: Record<string, string | number | null | undefined> = {},
) {
  const { currentPage, totalPages, limit } = result.pagination;

  return {
    total: result.pagination.total,
    totalPages,
    currentPage,
    pageSize: limit,
    firstHref: currentPage > 1 ? dashboardPageHref(routeBase, 1, limit, params) : '',
    previousHref: currentPage > 1 ? dashboardPageHref(routeBase, currentPage - 1, limit, params) : '',
    nextHref: currentPage < totalPages ? dashboardPageHref(routeBase, currentPage + 1, limit, params) : '',
    lastHref: currentPage < totalPages ? dashboardPageHref(routeBase, totalPages, limit, params) : '',
  };
}
