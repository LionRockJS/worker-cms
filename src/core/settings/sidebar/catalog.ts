export const DEFAULT_SETTINGS_GROUP_WEIGHT = 30;
export const DEFAULT_PLUGIN_NAV_WEIGHT = 35;
export const DEFAULT_PLUGIN_SETTINGS_NAV_WEIGHT = 80;

// `feature` marks an entry owned by an optional feature: the chrome hides it
// when that feature is absent from src/features/index.ts. The definitions stay
// here rather than in the features because SidebarMenuItemKey is a literal
// union woven through the persisted menu settings; moving them out means
// making that key type dynamic.
export const SIDEBAR_MENU_ITEMS = [
  { key: 'pages', label: 'Pages', description: 'Draft content dashboard and page lists.', href: '/admin/pages/list', icon: 'document', group: 'main', defaultWeight: 10 },
  { key: 'tags', label: 'Tags', description: 'Tag terms shown in the main sidebar.', href: '/admin/tags', icon: 'tag', group: 'main', defaultWeight: 20 },
  { key: 'taxonomies', label: 'Taxonomies', description: 'Taxonomy settings link.', href: '/admin/taxonomies', icon: 'list-filter', group: 'settings', defaultWeight: 10 },
  { key: 'pageTypes', label: 'Page Types', description: 'Database-defined page type settings link.', href: '/admin/page_types', icon: 'list', group: 'settings', defaultWeight: 20, feature: 'runtime-content-types' },
  { key: 'blockTypes', label: 'Block Types', description: 'Database-defined block settings link.', href: '/admin/block_types', icon: 'blocks', group: 'settings', defaultWeight: 30, feature: 'runtime-content-types' },
  { key: 'users', label: 'Users & Credits', description: 'User and credit management link for permitted roles.', href: '/admin/users', icon: 'users', group: 'settings', defaultWeight: 40, feature: 'users-roles' },
  { key: 'subAccounts', label: 'Sub-accounts', description: 'Manage members, PINs and recovery codes for your shared login.', href: '/admin/sub-accounts', icon: 'contact-card', group: 'settings', defaultWeight: 42, feature: 'profiles' },
  { key: 'subAccountSetup', label: 'Sub-account setup', description: 'Enrol managers and activate shared logins.', href: '/admin/sub-accounts/setup', icon: 'settings', group: 'settings', defaultWeight: 44, feature: 'profiles' },
  { key: 'roles', label: 'Roles', description: 'Role and permission management link.', href: '/admin/roles', icon: 'shield-check', group: 'settings', defaultWeight: 50, feature: 'users-roles' },
  { key: 'plugins', label: 'Plugins', description: 'Plugin registry settings link.', href: '/admin/plugins-manage', icon: 'beaker', group: 'settings', defaultWeight: 60, feature: 'plugins' },
  { key: 'credits', label: 'Credit Summary', description: 'Chargeable actions and effective prices across plugins.', href: '/admin/settings/credits', icon: 'coins', group: 'settings', defaultWeight: 65, feature: 'credits' },
  { key: 'languages', label: 'Languages', description: 'Content languages and CMS interface translations.', href: '/admin/settings/languages', icon: 'globe', group: 'settings', defaultWeight: 67, feature: 'i18n' },
  { key: 'system', label: 'System', description: 'App branding, menu visibility, and menu order.', href: '/admin/settings/system', icon: 'settings', group: 'settings', defaultWeight: 70 },
  { key: 'content', label: 'Files', description: 'Media files in the bucket and the pages that reference them.', href: '/admin/settings/content', icon: 'folder', group: 'settings', defaultWeight: 80, feature: 'media' },
  { key: 'trash', label: 'Trash', description: 'Deleted content review link.', href: '/admin/trash', icon: 'trash', group: 'main', defaultWeight: 40, feature: 'trash' },
  { key: 'audit', label: 'Audit Log', description: 'Who did what, when — admin mutations, sign-ins and refused access.', href: '/admin/audit', icon: 'clock', group: 'settings', defaultWeight: 75, feature: 'audit' },
  { key: 'dataClasses', label: 'Data Classification', description: 'Which containers record reads, and which refuse requests when the audit write fails.', href: '/admin/audit/classes', icon: 'lock-closed', group: 'settings', defaultWeight: 76, feature: 'audit' },
  // G7 (A.6.8): open to everyone signed in, so anyone can report a concern.
  { key: 'securityReport', label: 'Report a concern', description: 'Report a suspected security event to the people who respond to it.', href: '/admin/profile/security-report', icon: 'warning', group: 'main', defaultWeight: 90, feature: 'audit' },
  { key: 'erasure', label: 'Data Erasure', description: "Erase a person's encrypted fields by destroying their pages' keys.", href: '/admin/erasure', icon: 'eye-off', group: 'settings', defaultWeight: 77 },
] as const;

export type SidebarMenuItemKey = typeof SIDEBAR_MENU_ITEMS[number]['key'];
export type SidebarMenuItem = typeof SIDEBAR_MENU_ITEMS[number];

/** The optional feature owning a sidebar entry, if any. */
export function menuItemFeature(item: SidebarMenuItem): string | undefined {
  return 'feature' in item ? item.feature : undefined;
}

/**
 * The entries this build can show: an entry owned by a feature goes with that
 * feature. Takes the predicate rather than reaching for the feature registry
 * itself, so core stays independent of it — callers pass featureInstalled().
 *
 * Every screen that lists menu entries must go through here. The System
 * Settings screen listed SIDEBAR_MENU_ITEMS directly and so offered visibility
 * and weight controls for features that were not installed.
 */
export function installedMenuItems(
  isInstalled: (feature?: string) => boolean,
): readonly SidebarMenuItem[] {
  return SIDEBAR_MENU_ITEMS.filter((item) => isInstalled(menuItemFeature(item)));
}

export function pluginSidebarKey(item: { pluginId: string; href: string; group?: 'settings' }): string {
  return `plugin:${item.pluginId}:${item.group === 'settings' ? 'settings' : 'main'}:${item.href}`;
}

export function defaultPluginNavWeight(keyOrGroup?: string): number {
  return keyOrGroup?.includes(':settings:') || keyOrGroup === 'settings'
    ? DEFAULT_PLUGIN_SETTINGS_NAV_WEIGHT
    : DEFAULT_PLUGIN_NAV_WEIGHT;
}
