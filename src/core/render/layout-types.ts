import type { RenderedView } from './client-view';
import type { EditorScript } from '../extensions';

export interface SidebarNavItem {
  label: string;
  translationKey?: string;
  href: string;
  icon: string;
  iconHref?: string;
  isSettingsGroup?: boolean;
  isActive?: boolean;
}

/** A compact balance contributed to the sidebar by an optional feature. */
export interface SidebarWallet {
  currency: string;
  userBalance: number;
  sharedBalance: number;
  unitKey: string;
  icon: string;
  className: string;
}

/** Nav-gating flags forwarded into the sidebar; default false (hidden). */
export interface NavFlags {
  canManageUsers?: boolean;
  canManageRoles?: boolean;
  canManagePlugins?: boolean;
  canManageMenu?: boolean;
  sidebarNav?: SidebarNavItem[];
  sidebarSettingsNav?: SidebarNavItem[];
  showSidebarPages?: boolean;
  showSidebarTags?: boolean;
  showSidebarTaxonomies?: boolean;
  showSidebarPageTypes?: boolean;
  showSidebarBlockTypes?: boolean;
  showSidebarUsers?: boolean;
  showSidebarRoles?: boolean;
  showSidebarPlugins?: boolean;
  showSidebarMenu?: boolean;
  showSidebarTrash?: boolean;
}

/**
 * Template props shared by every authenticated admin page (built by
 * buildBaseProps). Page opts extend this and add page-specific fields.
 */
export interface BaseTemplateProps extends NavFlags {
  siteTitle: string;
  appIcon: string;
  /** Saved admin accent colour (`#rrggbb`) and interface font key. */
  appPrimaryColor: string;
  appFont: string;
  userName: string;
  userRole: string;
  userAvatar: string;
  /** Optional feature-contributed balances shown in the sidebar footer. */
  sidebarWallets?: SidebarWallet[];
  /** Whether the installed credits feature's interface is visible. */
  showCredits?: boolean;
  publishEnabled?: boolean;
  currentUserId: string;
  /** Navigation entries contributed by active plugins, filtered to the user's roles. */
  pluginNav: Array<{ label: string; href: string }>;
  /** Plugin nav entries targeting the Settings group (group: 'settings'). */
  pluginSettingsNav: Array<{ label: string; href: string }>;
  /** Cache-busting revision appended to browser-fetched view files. */
  viewRevision: string;
  /** Signed single-use form token page part; the layout's submit guard stamps
   *  it (plus a per-form suffix) into POST forms as `_cms_once`. */
  cmsOnce?: string;
  /** Only on pages without plugin HTML: see core/http/admin-form-token.ts. */
  adminFormToken?: string;
  uiLocale: string;
  uiDirection: 'ltr' | 'rtl';
  uiLocaleOptions: Array<{ code: string; label: string; selected: boolean }>;
  uiLocaleAction: string;
  uiLocaleReturnTo: string;
  catalogHref: string;
  /** IANA timezone used by client-side date/time localization. */
  systemTimezone: string;
  /** Core scripts plus every installed feature's; built by buildBaseProps. */
  clientAssets?: readonly string[];
  canManageUsers: boolean;
  canManageRoles: boolean;
  canManagePlugins: boolean;
  canManageMenu: boolean;
  sidebarNav: SidebarNavItem[];
  sidebarSettingsNav: SidebarNavItem[];
  showSidebarPages: boolean;
  showSidebarTags: boolean;
  showSidebarTaxonomies: boolean;
  showSidebarPageTypes: boolean;
  showSidebarBlockTypes: boolean;
  showSidebarUsers: boolean;
  showSidebarRoles: boolean;
  showSidebarPlugins: boolean;
  showSidebarMenu: boolean;
  showSidebarTrash: boolean;
}

/** Admin-approved plugin assets (see PluginManifest.assets), keyed by plugin id,
 *  forwarded into the client render payload so client-render.js can let a
 *  matching <script src> / <link> survive plugin-HTML sanitization. */
export interface ApprovedPluginAsset {
  path: string;
  integrity: string;
  revision: string;
}
export type ApprovedPluginAssets = Record<string, ApprovedPluginAsset[]>;

export interface LayoutOptions extends NavFlags {
  title: string;
  siteTitle: string;
  appIcon?: string;
  /** Saved admin accent colour (`#rrggbb`); falls back to the built-in one. */
  appPrimaryColor?: string;
  /** Saved interface font key (see APP_FONT_OPTIONS). */
  appFont?: string;
  body: RenderedView;
  /** Include the admin sidebar? */
  admin?: boolean;
  userName?: string;
  userRole?: string;
  userAvatar?: string;
  /** Optional feature-contributed balances shown in the sidebar footer. */
  sidebarWallets?: SidebarWallet[];
  /** Nav entries contributed by active plugins (already role-filtered). */
  pluginNav?: Array<{ label: string; href: string }>;
  /** Plugin nav entries for the Settings group (already role-filtered). */
  pluginSettingsNav?: Array<{ label: string; href: string }>;
  /** Cache-busting revision appended to browser-fetched view files. */
  viewRevision?: string;
  /** Signed single-use form token page part (see BaseTemplateProps.cmsOnce). */
  cmsOnce?: string;
  adminFormToken?: string;
  uiLocale?: string;
  uiDirection?: 'ltr' | 'rtl';
  uiLocaleOptions?: Array<{ code: string; label: string; selected: boolean }>;
  uiLocaleAction?: string;
  uiLocaleReturnTo?: string;
  catalogHref?: string;
  systemTimezone?: string;
  /** Core + installed features' browser scripts. Defaults to CORE_CLIENT_ASSETS
   *  for renders with no chrome behind them (the login page). */
  clientAssets?: readonly string[];
  /** Admin-approved plugin assets available to the current page's plugin (if any). */
  approvedPluginAssets?: ApprovedPluginAssets;
  /** Load CMS-owned Yjs and presence/sync assets in the rendered editor document. */
  editorSync?: boolean;
  /** Approved, hash-pinned scripts the page type's owner adds to the built-in editor. */
  editorScripts?: EditorScript[];
}
