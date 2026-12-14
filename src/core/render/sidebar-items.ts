import { featureInstalled } from '../../features';
import type { Permission } from '../../types';
import { recordContributorReads } from '../compliance/audit/access-log';
import type { ContributedNavItem } from '../extensions';
import type { AppContext } from '../http/context';
import {
  SIDEBAR_MENU_ITEMS,
  defaultPluginNavWeight,
  menuItemFeature,
  pluginSidebarKey,
  type SidebarMenuItemKey,
} from '../settings/sidebar/catalog';
import type { SidebarChromeSettings } from '../settings/sidebar/preferences';
import { customIconHref } from './icon-sprite';
import type { SidebarNavItem } from './layout-types';
import { withActiveSidebarItems } from './sidebar';

interface SidebarInputs {
  request: AppContext['req'];
  sidebarSettings: SidebarChromeSettings;
  locale: string;
  navItems: ContributedNavItem[];
  userRoles: string[];
  permissions: Set<Permission>;
  canManageProfiles: boolean;
  showCredits?: boolean;
}

export function buildSidebarProps({
  request,
  sidebarSettings,
  locale,
  navItems,
  userRoles,
  permissions,
  canManageProfiles,
  showCredits,
}: SidebarInputs) {
  const menuSettings = sidebarSettings.items;
  const sidebarLabel = (key: string, label: string, translationKey?: string) => {
    const customLabel = sidebarSettings.labels[key]?.[locale];
    return customLabel ? { label: customLabel, translationKey: undefined } : { label, translationKey };
  };
  const isAdmin = userRoles.includes('admin');
  const visible = navItems
    .filter((item) => !item.roles?.length || item.roles.some((role) => userRoles.includes(role)))
    .filter((item) => isAdmin || (item.permissions?.some((permission) => permissions.has(permission as Permission)) ?? false));
  recordContributorReads('plugin.navigation-read', visible.map(item => item.pluginId));
  // Plugins that do not ship locale catalogs (manifest `i18n: true`) get no
  // translation key at all: the sidebar renders their manifest label directly
  // instead of asking the client for a key that can never resolve.
  const pluginTranslationKey = (item: { pluginId: string; href: string; i18n: boolean }): string | undefined => {
    if (!item.i18n) return undefined;
    const pluginPath = item.href.replace(`/admin/plugins/${item.pluginId}/`, '').replace(/[^a-z0-9]+/gi, '.').replace(/^\.|\.$/g, '');
    return `plugins.${item.pluginId}.nav.${pluginPath || 'index'}`;
  };
  const toLink = (item: { pluginId: string; label: string; href: string; i18n: boolean }) => {
    return {
      label: item.label,
      translationKey: pluginTranslationKey(item),
      href: item.href,
    };
  };
  // Plugins may target the Settings group (group: 'settings'); everything else
  // sits at the top level of the sidebar.
  const nav = visible.filter((item) => item.group !== 'settings').map(toLink);
  const settingsNav = visible.filter((item) => item.group === 'settings').map(toLink);
  const canSeeMenuItem = (key: SidebarMenuItemKey): boolean => {
    if (key === 'pages') return permissions.has('content:read');
    if (key === 'trash') return permissions.has('content:read') || permissions.has('trash:restore') || permissions.has('trash:purge');
    if (key === 'tags' || key === 'taxonomies') return permissions.has('content:read');
    if (key === 'pageTypes' || key === 'blockTypes') return permissions.has('content:read');
    if (key === 'users' || key === 'subAccountSetup') return permissions.has('users:manage');
    if (key === 'subAccounts') return canManageProfiles;
    if (key === 'roles') return permissions.has('roles:manage');
    if (key === 'plugins') return permissions.has('plugin:manage');
    // Credit summary is read-only and visible to content/plugin operators; only the
    // configure links inside it require plugin:manage.
    if (key === 'credits') return !!showCredits && (permissions.has('content:read') || permissions.has('plugin:manage'));
    if (key === 'languages') return permissions.has('menu:manage');
    if (key === 'system') return permissions.has('menu:manage');
    if (key === 'content') return permissions.has('content:read') || permissions.has('media:upload');
    if (key === 'audit') return permissions.has('audit:read');
    if (key === 'dataClasses') return permissions.has('audit:read');
    if (key === 'erasure') return permissions.has('pii:erase');
    return true;
  };
  const orderedSidebarItems = SIDEBAR_MENU_ITEMS
    .map((item, index) => ({ item, index, setting: menuSettings[item.key] }))
    // An entry owned by a feature disappears with that feature, whatever the
    // saved menu settings say.
    .filter((entry) => featureInstalled(menuItemFeature(entry.item))
      && entry.setting.visible
      && canSeeMenuItem(entry.item.key))
    .sort((a, b) => a.setting.weight - b.setting.weight || a.index - b.index);
  const sidebarSettingsNavEntries: Array<{ item: SidebarNavItem; weight: number; index: number }> = orderedSidebarItems
    .filter((entry) => entry.item.group === 'settings')
    .map((entry) => ({
      item: {
        ...sidebarLabel(entry.item.key,
          entry.item.key === 'users' && !showCredits ? 'Users' : entry.item.label,
          entry.item.key === 'users' && !showCredits ? 'nav.users_without_credits' : `nav.${entry.item.key}`),
        href: entry.item.href,
        icon: entry.item.icon,
      },
      weight: entry.setting.weight,
      index: entry.index,
    }));
  const sidebarNavEntries: Array<{ item: SidebarNavItem; weight: number; index: number }> = orderedSidebarItems
    .filter((entry) => entry.item.group === 'main')
    .map((entry) => ({
      item: {
        ...sidebarLabel(entry.item.key, entry.item.label, `nav.${entry.item.key}`),
        href: entry.item.href,
        icon: entry.item.icon,
      },
      weight: entry.setting.weight,
      index: entry.index,
    }));
  visible.forEach((item, index) => {
    const key = pluginSidebarKey(item);
    if (sidebarSettings.hiddenPluginKeys.has(key)) return;
    const icon = sidebarSettings.pluginIcons[key] ?? 'beaker';
    const entry = {
      item: {
        ...sidebarLabel(key, item.label, pluginTranslationKey(item)),
        href: item.href,
        icon,
        iconHref: customIconHref(icon) || undefined,
      },
      weight: sidebarSettings.pluginWeights[key] ?? defaultPluginNavWeight(item.group),
      index: SIDEBAR_MENU_ITEMS.length + index,
    };
    if (item.group === 'settings') sidebarSettingsNavEntries.push(entry);
    else sidebarNavEntries.push(entry);
  });
  const unorderedSidebarSettingsNav = sidebarSettingsNavEntries
    .sort((a, b) => a.weight - b.weight || a.index - b.index)
    .map((entry) => entry.item);
  if (unorderedSidebarSettingsNav.length > 0) {
    sidebarNavEntries.push({
      item: {
        ...sidebarLabel('settings', 'Settings', 'nav.settings'),
        href: '',
        icon: 'settings',
        isSettingsGroup: true,
      },
      weight: sidebarSettings.settingsGroupWeight,
      index: SIDEBAR_MENU_ITEMS.length,
    });
  }
  const unorderedSidebarNav = sidebarNavEntries
    .sort((a, b) => a.weight - b.weight || a.index - b.index)
    .map((entry) => entry.item);
  const { sidebarNav, sidebarSettingsNav } = withActiveSidebarItems(
    request.path,
    unorderedSidebarNav,
    unorderedSidebarSettingsNav,
    request.query('return_to'),
  );
  return {
    pluginNav: nav,
    pluginSettingsNav: settingsNav,
    sidebarNav,
    sidebarSettingsNav,
    showSidebarPages: menuSettings.pages.visible && permissions.has('content:read'),
    showSidebarTags: menuSettings.tags.visible && permissions.has('content:read'),
    showSidebarTaxonomies: menuSettings.taxonomies.visible && permissions.has('content:read'),
    showSidebarPageTypes: menuSettings.pageTypes.visible && permissions.has('content:read'),
    showSidebarBlockTypes: menuSettings.blockTypes.visible && permissions.has('content:read'),
    showSidebarUsers: menuSettings.users.visible,
    showSidebarRoles: menuSettings.roles.visible,
    showSidebarPlugins: menuSettings.plugins.visible,
    showSidebarMenu: menuSettings.system.visible,
    showSidebarTrash: menuSettings.trash.visible && featureInstalled('trash')
      && (permissions.has('content:read') || permissions.has('trash:restore') || permissions.has('trash:purge')),
  };
}
