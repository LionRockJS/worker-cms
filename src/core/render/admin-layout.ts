import { layout } from './layout';
import type { ApprovedPluginAssets, BaseTemplateProps, NavFlags } from './layout-types';
import type { RenderedView } from './client-view';
import type { EditorScript } from '../extensions';

/**
 * Wraps a rendered page body in the standard admin layout, forwarding the
 * shared base props (site title, user identity, nav flags). Page functions
 * pass their full opts object as `base` and supply the page title + body.
 */
export async function adminLayout(
  views: Fetcher,
  base: BaseTemplateProps,
  opts: { title: string; body: RenderedView; approvedPluginAssets?: ApprovedPluginAssets; editorSync?: boolean; editorScripts?: EditorScript[] },
): Promise<string> {
  return layout(views, {
    ...navFlags(base),
    title: opts.title,
    siteTitle: base.siteTitle,
    appIcon: base.appIcon,
    appPrimaryColor: base.appPrimaryColor,
    appFont: base.appFont,
    body: opts.body,
    admin: true,
    userName: base.userName,
    userRole: base.userRole,
    userAvatar: base.userAvatar,
    sidebarWallets: base.sidebarWallets,
    pluginNav: base.pluginNav,
    pluginSettingsNav: base.pluginSettingsNav,
    viewRevision: base.viewRevision,
    cmsOnce: base.cmsOnce,
    adminFormToken: base.adminFormToken,
    uiLocale: base.uiLocale,
    uiDirection: base.uiDirection,
    uiLocaleOptions: base.uiLocaleOptions,
    uiLocaleAction: base.uiLocaleAction,
    uiLocaleReturnTo: base.uiLocaleReturnTo,
    catalogHref: base.catalogHref,
    systemTimezone: base.systemTimezone,
    clientAssets: base.clientAssets,
    approvedPluginAssets: opts.approvedPluginAssets,
    editorSync: opts.editorSync ?? false,
    editorScripts: opts.editorScripts ?? [],
  });
}

/** Extracts the nav-gating flags from a page's props for forwarding to layout().
 *  Accepts any props object (the flags come from buildBaseProps at runtime). */
export function navFlags(opts: unknown): NavFlags {
  const o = (opts ?? {}) as NavFlags;
  return {
    canManageUsers: o.canManageUsers,
    canManageRoles: o.canManageRoles,
    canManagePlugins: o.canManagePlugins,
    canManageMenu: o.canManageMenu,
    sidebarNav: o.sidebarNav,
    sidebarSettingsNav: o.sidebarSettingsNav,
    showSidebarPages: o.showSidebarPages,
    showSidebarTags: o.showSidebarTags,
    showSidebarTaxonomies: o.showSidebarTaxonomies,
    showSidebarPageTypes: o.showSidebarPageTypes,
    showSidebarBlockTypes: o.showSidebarBlockTypes,
    showSidebarUsers: o.showSidebarUsers,
    showSidebarRoles: o.showSidebarRoles,
    showSidebarPlugins: o.showSidebarPlugins,
    showSidebarMenu: o.showSidebarMenu,
    showSidebarTrash: o.showSidebarTrash,
  };
}
