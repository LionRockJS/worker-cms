import { adminLayout } from '../render/admin-layout';
import type { BaseTemplateProps } from '../render/layout-types';
import { renderView } from '../render/client-view';

export async function viewerHomePage(views: Fetcher, opts: BaseTemplateProps): Promise<string> {
  const body = await renderView(views, '/templates/viewer-home.json', {});
  return adminLayout(views, opts, { title: 'Dashboard', body });
}
