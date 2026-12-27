import { coreExtensions } from '../extensions';
import { adminCssIntegrity } from '../../generated/admin-css-integrity';
import { builtinRoleTranslationKey } from '../auth/access/roles';
import { currentCspNonce } from '../http/request-context';
import { escHtml } from './html';
import { customIconHref } from './icon-sprite';
import type { LayoutOptions } from './layout-types';
import { isClientView } from './client-view';
import { appearanceStyleSheet } from './theme';

/**
 * Browser scripts the core chrome always loads. Features append to this via
 * CmsFeature.clientAssets; the combined list drives both the bootstrap shell
 * below and the `<script>` tags in layout/default.liquid, which used to be two
 * hand-maintained copies of the same seven paths.
 */
export const CORE_CLIENT_ASSETS: readonly string[] = [
  '/assets/table-filter.js',
  '/assets/privacy-table.js',
  '/assets/color-tag.js',
  '/assets/picture-field.js',
  '/assets/page-ref.js',
  '/assets/richtext-md.js',
  '/assets/editor.js',
];

/**
 * Admin pages only. layout/default.liquid loads it too; the script binds once
 * per page, so the bootstrap and the rendered layout cannot double its timer.
 */
const ADMIN_KEEPALIVE_ASSET = '/assets/session-keepalive.js';

/** The bootstrap starts the renderer once. It loads engines on demand. */
const BOOTSTRAP_CLIENT_ASSETS: readonly string[] = [
  '/assets/image-preview.js',
  '/assets/client-render.js',
];

export async function layout(views: Fetcher, opts: LayoutOptions): Promise<string> {
  const { admin = false, userName = '', userRole = '', userAvatar = '' } = opts;
  const normalizedUserAvatar = userAvatar.trim();
  const hasUserAvatar = normalizedUserAvatar.length > 0;
  const userRoleLabel = userRole.split(',').map((role) => role.trim()).filter(Boolean).join(', ');
  const userRoleItems = userRole.split(',').map((role) => role.trim()).filter(Boolean).map((role) => ({
    label: role,
    labelKey: builtinRoleTranslationKey(role),
  }));
  const nonce = currentCspNonce();
  const revision = opts.viewRevision || 'dev';
  const revisionQuery = assetRevisionQuery(revision);
  const iconHrefPrefix = `/assets/icons.svg${revisionQuery}`;
  const appIcon = opts.appIcon || 'document';
  // The bootstrap shell only needs general chrome assets. Collaboration assets
  // belong exclusively to the rendered editor document: loading Yjs in both
  // phases creates two module copies and breaks Yjs constructor identity.
  const installedAssets = opts.clientAssets ?? CORE_CLIENT_ASSETS;
  const syncAssets = opts.editorSync && coreExtensions().collaboration?.assets;
  const documentAssets = syncAssets
    ? [...installedAssets, ...syncAssets.filter((asset) => !installedAssets.includes(asset))]
    : [...installedAssets];
  const layoutData = {
    ...opts,
    body: isClientView(opts.body) ? '' : opts.body,
    admin,
    userName,
    userRole,
    userAvatar: normalizedUserAvatar,
    hasUserAvatar,
    userRoleLabel,
    userRoleItems,
    sidebarWallets: opts.sidebarWallets ?? [],
    userInitial: userName.trim().charAt(0).toUpperCase() || '?',
    appIcon,
    appIconHref: customIconHref(appIcon) || `${iconHrefPrefix}#${appIcon}`,
    contentClass: admin ? 'md:ml-64' : '',
    canManageUsers: opts.canManageUsers ?? false,
    canManageRoles: opts.canManageRoles ?? false,
    canManagePlugins: opts.canManagePlugins ?? false,
    canManageMenu: opts.canManageMenu ?? false,
    sidebarNav: opts.sidebarNav ?? [],
    sidebarSettingsNav: opts.sidebarSettingsNav ?? [],
    showSidebarPages: opts.showSidebarPages ?? true,
    showSidebarTags: opts.showSidebarTags ?? true,
    showSidebarTaxonomies: opts.showSidebarTaxonomies ?? true,
    showSidebarPageTypes: opts.showSidebarPageTypes ?? true,
    showSidebarBlockTypes: opts.showSidebarBlockTypes ?? true,
    showSidebarUsers: opts.showSidebarUsers ?? true,
    showSidebarRoles: opts.showSidebarRoles ?? true,
    showSidebarPlugins: opts.showSidebarPlugins ?? true,
    showSidebarMenu: opts.showSidebarMenu ?? true,
    showSidebarTrash: opts.showSidebarTrash ?? true,
    pluginNav: opts.pluginNav ?? [],
    pluginSettingsNav: opts.pluginSettingsNav ?? [],
    viewRevision: revision,
    assetRevisionQuery: revisionQuery,
    adminCssIntegrity,
    iconHrefPrefix,
    nonce,
    uiLocale: opts.uiLocale || 'en',
    uiDirection: opts.uiDirection || 'ltr',
    uiLocaleOptions: opts.uiLocaleOptions ?? [],
    uiLocaleAction: opts.uiLocaleAction || '/admin/profile/locale',
    uiLocaleReturnTo: opts.uiLocaleReturnTo || '/admin',
    systemTimezone: opts.systemTimezone || '+0000',
    clientAssets: documentAssets,
  };
  const payload = {
    nonce,
    viewRevision: revision,
    viewBasePath: admin ? '/admin/views' : '/views',
    layoutPath: '/layout/default.liquid',
    layoutData,
    bodyView: isClientView(opts.body) ? opts.body : null,
    approvedPluginAssets: opts.approvedPluginAssets ?? {},
    catalogHref: opts.catalogHref || '',
  };

  void views;
  return `<!DOCTYPE html>
<html lang="${escHtml(opts.uiLocale || 'en')}" dir="${escHtml(opts.uiDirection || 'ltr')}" class="h-full overflow-x-hidden bg-gray-50">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escHtml(opts.title)} - ${escHtml(opts.siteTitle)}</title>
  <script nonce="${escHtml(nonce)}">
    // Apply the saved theme before the loading screen is painted.
    try {
      if (window.localStorage.getItem('worker-cms-theme') === 'light') {
        document.documentElement.setAttribute('data-theme', 'light');
      }
    } catch (error) {
      // The stylesheet defaults to dark when storage is unavailable.
    }
  </script>
  <link rel="stylesheet" href="/assets/admin.css${escHtml(revisionQuery)}" integrity="${adminCssIntegrity}">
  <style nonce="${escHtml(nonce)}">${appearanceStyleSheet(opts.appPrimaryColor, opts.appFont)}</style>
</head>
<body class="h-full overflow-x-hidden">
  <div id="cms-client-root" class="min-h-full">${loadingMarkup()}</div>
  <script id="cms-render-payload" type="application/json" nonce="${escHtml(nonce)}">${jsonScript(payload)}</script>
  ${[...BOOTSTRAP_CLIENT_ASSETS, ...(admin ? [ADMIN_KEEPALIVE_ASSET] : []), ...installedAssets]
    .map((src) => `<script src="${escHtml(src)}${escHtml(revisionQuery)}" nonce="${escHtml(nonce)}" defer></script>`)
    .join('\n  ')}
</body>
</html>`;
}

export function assetRevisionQuery(revision?: string): string {
  const value = revision || 'dev';
  return value ? `?r=${encodeURIComponent(value)}` : '';
}

/** JSON safe to place inside a <script> element: no </script>, <!-- or line separators. */
export function jsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function loadingMarkup(): string {
  return `<div role="status" aria-label="Loading" class="min-h-screen flex items-center justify-center text-gray-500">
    <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true" class="block">
      <circle cx="16" cy="16" r="12" fill="none" stroke="currentColor" stroke-width="3" opacity="0.2"></circle>
      <path d="M28 16a12 12 0 0 0-12-12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round">
        <animateTransform attributeName="transform" type="rotate" from="0 16 16" to="360 16 16" dur="0.8s" repeatCount="indefinite"></animateTransform>
      </path>
    </svg>
  </div>`;
}
