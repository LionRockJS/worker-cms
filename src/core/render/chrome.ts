import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppContext } from '../http/context';
import { buildBaseProps } from './base-props';
import type { BaseTemplateProps } from './layout-types';

/**
 * Renders an admin page template with the shared base props pre-filled.
 * `extra` supplies the page-specific fields and may override base props
 * (e.g. a page-specific siteTitle). `views` defaults to env.VIEWS; pass
 * viewSourceFor(env) for templates that resolve plugin-owned snippets.
 * `status` overrides the 200 default (e.g. 422 validation re-renders).
 */
export async function renderPage<P extends BaseTemplateProps>(
  c: AppContext,
  page: (views: Fetcher, props: P) => Promise<string>,
  extra: Omit<P, keyof BaseTemplateProps> & Partial<BaseTemplateProps>,
  views: Fetcher = c.env.VIEWS,
  status?: ContentfulStatusCode,
): Promise<Response> {
  const base = await buildBaseProps(c);
  const html = await page(views, { ...base, ...extra } as unknown as P);
  return status ? c.html(html, status) : c.html(html);
}
