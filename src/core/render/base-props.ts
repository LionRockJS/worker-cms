import { featureInstalled, features } from '../../features';
import { fetchUserChrome } from '../auth/accounts/database/user-display';
import { userPermissions } from '../auth/access/permissions';
import { recordTableReads } from '../compliance/audit/access-log';
import { coreExtensions } from '../extensions';
import { userIdFromContext, type AppContext } from '../http/context';
import { adminFormTokenFor } from '../http/admin-form-token';
import { mintFormOnceToken } from '../http/form-once/token';
import { viewRevision } from '../http/view-revision';
import { localeRegistry, resolveUiLocale } from '../i18n';
import { loadSystemTimezone } from '../settings/system-timezone';
import { loadAppBrandingSettings } from '../settings/branding';
import { loadCustomIconSprite } from '../settings/icons';
import { loadSidebarChromeSettings } from '../settings/sidebar/preferences';
import { CORE_CLIENT_ASSETS } from './layout';
import type { BaseTemplateProps } from './layout-types';
import { buildSidebarProps } from './sidebar-items';

/**
 * Builds the template props shared by every authenticated admin page:
 * site title, signed-in user's name/role, avatar, and plugin nav. Handlers
 * spread the result and add page-specific fields (and may override siteTitle).
 */
export async function buildBaseProps(c: AppContext): Promise<BaseTemplateProps> {
  const user = c.get('user');
  recordTableReads('user.chrome-read', 'users', [user.sub]);
  const userRoles = user.role.split(',').map((role) => role.trim()).filter(Boolean);
  const fallbackSiteTitle = c.env.SITE_TITLE ?? '0xCMS';
  const requestUrl = new URL(c.req.url);
  const customIcons = loadCustomIconSprite(c.env).then((sprite) => new Set(sprite?.icons));
  const [userChrome, navItems, permissions, branding, cmsOnce, adminFormToken, uiLocale, systemTimezone, localeState, contributed, sidebarSettings] = await Promise.all([
    fetchUserChrome(c.env.DB, userIdFromContext(c)),
    coreExtensions().sidebarNav?.(c.env) ?? [],
    userPermissions(c),
    loadAppBrandingSettings(c.env, fallbackSiteTitle, customIcons),
    mintFormOnceToken(c.env.JWT_SECRET),
    adminFormTokenFor(c),
    resolveUiLocale(c),
    loadSystemTimezone(c.env),
    localeRegistry(c.env),
    // Feature contributions run alongside the chrome's own queries so an
    // installed feature costs no extra round trip.
    Promise.all(features.map((feature) => feature.baseProps?.(c) ?? {}))
      .then((parts) => Object.assign({}, ...parts) as Partial<BaseTemplateProps>),
    loadSidebarChromeSettings(c.env, customIcons),
  ]);
  const { pluginNav, pluginSettingsNav, ...sidebar } = buildSidebarProps({
    request: c.req,
    sidebarSettings,
    locale: uiLocale.code,
    navItems,
    userRoles,
    permissions,
    canManageProfiles: userChrome?.can_manage_profiles === 1,
    showCredits: contributed.showCredits,
  });
  return {
    siteTitle: branding.appName,
    appIcon: branding.appIcon,
    appPrimaryColor: branding.primaryColor,
    appFont: branding.appFont,
    userName: user.name,
    userRole: user.role,
    userAvatar: userChrome?.avatar_url ?? '',
    currentUserId: String(user.sub),
    pluginNav,
    pluginSettingsNav,
    viewRevision: viewRevision(c.env),
    cmsOnce,
    adminFormToken,
    uiLocale: uiLocale.code,
    uiDirection: uiLocale.direction,
    uiLocaleOptions: localeState.uiLocales.map((locale) => ({
      code: locale.code,
      label: locale.label,
      selected: locale.code === uiLocale.code,
    })),
    uiLocaleAction: '/admin/profile/locale',
    uiLocaleReturnTo: `${requestUrl.pathname}${requestUrl.search}`,
    catalogHref: `/admin/i18n/catalog/${encodeURIComponent(uiLocale.code)}`,
    systemTimezone,
    clientAssets: [...CORE_CLIENT_ASSETS, ...features.flatMap((feature) => feature.clientAssets ?? [])],
    publishEnabled: featureInstalled('publish'),
    canManageUsers: permissions.has('users:manage'),
    canManageRoles: permissions.has('roles:manage'),
    canManagePlugins: permissions.has('plugin:manage'),
    canManageMenu: permissions.has('menu:manage'),
    ...sidebar,
    ...contributed,
  };
}
