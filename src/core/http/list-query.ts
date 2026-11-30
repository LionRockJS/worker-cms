import { num } from './forms';

export const DASHBOARD_DEFAULT_PAGE_SIZE = 100;
export const DASHBOARD_MAX_PAGE_SIZE = 100;
export type DashboardStatusFilter = '' | 'draft' | 'scheduled' | 'live' | 'ended';

export function dashboardPageSize(value: string | null | undefined): number {
  return Math.min(Math.max(num(value, DASHBOARD_DEFAULT_PAGE_SIZE), 1), DASHBOARD_MAX_PAGE_SIZE);
}

export function dashboardPageNumber(value: string | null | undefined): number {
  return Math.max(num(value, 1), 1);
}

export function dashboardStatusFilter(value: string | null | undefined): DashboardStatusFilter {
  return value === 'draft' || value === 'scheduled' || value === 'live' || value === 'ended' ? value : '';
}

export function dashboardPageHref(
  routeBase: string,
  page: number,
  pageSize: number,
  extraParams: Record<string, string | number | null | undefined> = {},
): string {
  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('pagesize', String(pageSize));
  for (const [key, value] of Object.entries(extraParams)) {
    if (value != null && value !== '') params.set(key, String(value));
  }
  return `${routeBase}?${params.toString()}`;
}
