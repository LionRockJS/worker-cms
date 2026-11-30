import type { PagePublicationStatus } from '../../../contracts/publish';
import type { Page } from '../../../types';
import { maskPrivateValue } from '../../render/privacy';

export interface DashboardPage extends Page {
  isPublished: boolean;
  publicationStatus?: PagePublicationStatus;
  isDraftMissing?: boolean;
  contentPreview?: string;
  liveWeight?: number;
  hasLiveWeightDrift?: boolean;
  hasLiveLectDrift?: boolean;
  tagNames?: string[];
}

export function dashboardRows(
  pages: DashboardPage[],
  opts: { withheldNames: boolean; showPageTypeColumn: boolean; returnPath: string },
) {
  const { withheldNames, showPageTypeColumn, returnPath } = opts;
  const pageActionReturnQuery = `?return_to=${encodeURIComponent(returnPath)}`;

  return pages.map((page) => {
    const tagNames = page.tagNames ?? [];
    return {
      id: page.id,
      name: withheldNames ? maskPrivateValue(page.name, 'name') : page.name,
      slug: page.slug,
      tags: tagNames.slice(0, 5).map((name) => ({ name })),
      hasTags: tagNames.length > 0,
      hasMoreTags: tagNames.length > 5,
      pageType: page.page_type ?? '-',
      hasPageType: !!page.page_type,
      pageTypeHref: showPageTypeColumn && page.page_type ? `/admin/pages/list/${encodeURIComponent(page.page_type)}` : '',
      weight: page.weight,
      liveWeight: page.liveWeight,
      hasLiveWeight: page.liveWeight !== undefined,
      hasLiveWeightDrift: !!page.hasLiveWeightDrift,
      hasLiveLectDrift: !!page.hasLiveLectDrift,
      isDraftMissing: !!page.isDraftMissing,
      isSelectable: !page.isDraftMissing,
      isPublished: page.isPublished,
      publicationStatus: page.publicationStatus ?? (page.isPublished ? 'live' : 'draft'),
      weightAction: page.isDraftMissing ? '' : `/admin/pages/${page.id}/weight`,
      editHref: page.isDraftMissing ? '' : `/admin/pages/${page.id}/edit`,
      readHref: page.isDraftMissing ? '' : `/admin/pages/${page.id}/read`,
      publishAction: page.isDraftMissing ? '' : `/admin/pages/${page.id}/publish${pageActionReturnQuery}`,
      unpublishAction: page.isDraftMissing ? '' : `/admin/pages/${page.id}/unpublish`,
      deleteAction: page.isDraftMissing ? '' : `/admin/pages/${page.id}/delete`,
      pullAction: `/admin/pages/pull/${encodeURIComponent(page.uuid)}`,
    };
  });
}
