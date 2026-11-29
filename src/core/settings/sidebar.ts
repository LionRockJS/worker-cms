import type { Env } from '../../types';
import { getSetting, saveSetting } from './database/store';
import { isAppIcon, loadCustomIconSprite, type AppIcon } from './icons';

export const SIDEBAR_MENU_SETTING_KEY = 'admin.sidebar_menu.hidden_items';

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
  { key: 'roles', label: 'Roles', description: 'Role and permission management link.', href: '/admin/roles', icon: 'shield-check', group: 'settings', defaultWeight: 50, feature: 'users-roles' },
  { key: 'plugins', label: 'Plugins', description: 'Plugin registry settings link.', href: '/admin/plugins-manage', icon: 'beaker', group: 'settings', defaultWeight: 60, feature: 'plugins' },
  { key: 'credits', label: 'Credit Summary', description: 'Chargeable actions and effective prices across plugins.', href: '/admin/settings/credits', icon: 'coins', group: 'settings', defaultWeight: 65, feature: 'credits' },
  { key: 'languages', label: 'Languages', description: 'Content languages and CMS interface translations.', href: '/admin/settings/languages', icon: 'globe', group: 'settings', defaultWeight: 67, feature: 'i18n' },
  { key: 'system', label: 'System', description: 'App branding, menu visibility, and menu order.', href: '/admin/settings/system', icon: 'settings', group: 'settings', defaultWeight: 70 },
  { key: 'content', label: 'Files', description: 'Media files in the bucket and the pages that reference them.', href: '/admin/settings/content', icon: 'folder', group: 'settings', defaultWeight: 80, feature: 'media' },
  { key: 'trash', label: 'Trash', description: 'Deleted content review link.', href: '/admin/trash', icon: 'trash', group: 'main', defaultWeight: 40, feature: 'trash' },
  { key: 'audit', label: 'Audit Log', description: 'Who did what, when — admin mutations, sign-ins and refused access.', href: '/admin/audit', icon: 'clock', group: 'settings', defaultWeight: 75, feature: 'audit' },
] as const;

export type SidebarMenuItemKey = typeof SIDEBAR_MENU_ITEMS[number]['key'];
export type SidebarMenuSettings = Record<SidebarMenuItemKey, { visible: boolean; weight: number }>;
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

export type SidebarLabels = Record<string, Record<string, string>>;

export interface SidebarChromeSettings {
  labels: SidebarLabels;
  items: SidebarMenuSettings;
  settingsGroupWeight: number;
  pluginWeights: Record<string, number>;
  pluginIcons: Record<string, AppIcon>;
  hiddenPluginKeys: Set<string>;
}

const SIDEBAR_MENU_KEYS = new Set<string>(SIDEBAR_MENU_ITEMS.map((item) => item.key));

export function defaultSidebarMenuSettings(): SidebarMenuSettings {
  return Object.fromEntries(SIDEBAR_MENU_ITEMS.map((item) => [item.key, {
    visible: true,
    weight: item.defaultWeight,
  }])) as SidebarMenuSettings;
}

export async function loadSidebarChromeSettings(env: Env, customIcons?: Promise<ReadonlySet<string>>): Promise<SidebarChromeSettings> {
  const [raw, uploaded] = await Promise.all([
    getSetting(env, SIDEBAR_MENU_SETTING_KEY),
    customIcons ?? loadCustomIconSprite(env).then((sprite) => new Set(sprite?.icons)),
  ]);
  return sidebarChromeSettingsFromRaw(raw, uploaded);
}

export function sidebarChromeSettingsFromRaw(raw: string | null, customIcons?: ReadonlySet<string>): SidebarChromeSettings {
  const settings = defaultSidebarMenuSettings();
  let settingsGroupWeight = DEFAULT_SETTINGS_GROUP_WEIGHT;
  let pluginWeights: Record<string, number> = {};
  let pluginIcons: Record<string, AppIcon> = {};
  let hiddenPluginKeys = new Set<string>();
  let labels: SidebarLabels = {};
  if (!raw) return { items: settings, settingsGroupWeight, pluginWeights, pluginIcons, hiddenPluginKeys, labels };

  try {
    const saved = JSON.parse(raw);
    const hidden = Array.isArray(saved)
      ? saved
      : Array.isArray(saved?.hidden)
        ? saved.hidden
        : [];
    for (const key of hidden) {
      const normalizedKey = legacySidebarMenuKey(key);
      if (normalizedKey) {
        settings[normalizedKey].visible = false;
      }
    }
    if (saved && typeof saved === 'object' && !Array.isArray(saved) && saved.weights && typeof saved.weights === 'object') {
      for (const item of SIDEBAR_MENU_ITEMS) {
        const legacyWeight = item.key === 'system' ? saved.weights.menu : undefined;
        const weight = finiteWeight(saved.weights[item.key] ?? legacyWeight, item.defaultWeight);
        settings[item.key].weight = weight;
      }
    }
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      labels = normalizeSidebarLabels(saved.labels);
      settingsGroupWeight = finiteWeight(saved.groupWeights?.settings, DEFAULT_SETTINGS_GROUP_WEIGHT);
      if (saved.pluginWeights && typeof saved.pluginWeights === 'object') {
        pluginWeights = Object.fromEntries(Object.entries(saved.pluginWeights)
          .map(([key, value]) => [key, finiteWeight(value, defaultPluginNavWeight(key))]));
      }
      if (saved.pluginIcons && typeof saved.pluginIcons === 'object') {
        pluginIcons = Object.fromEntries(Object.entries(saved.pluginIcons)
          .filter((entry): entry is [string, AppIcon] => isAppIcon(entry[1], customIcons)));
      }
      if (Array.isArray(saved.hiddenPlugins)) {
        hiddenPluginKeys = new Set(saved.hiddenPlugins.filter((key: unknown): key is string => typeof key === 'string'));
      }
    }
    settings.system.visible = true;
  } catch (error) {
    return { items: settings, settingsGroupWeight, pluginWeights, pluginIcons, hiddenPluginKeys, labels };
  }

  return { items: settings, settingsGroupWeight, pluginWeights, pluginIcons, hiddenPluginKeys, labels };
}

export async function saveSidebarMenuSettings(
  env: Env,
  visibleKeys: string[],
  weights: Record<string, unknown> = {},
  options: { labels?: SidebarLabels; settingsGroupWeight?: unknown; pluginWeights?: Record<string, unknown>; pluginIcons?: Record<string, unknown>; pluginVisibleKeys?: string[] } = {},
): Promise<SidebarChromeSettings> {
  const customIcons = loadCustomIconSprite(env).then((sprite) => new Set(sprite?.icons));
  const built = buildSidebarMenuSettings(visibleKeys, weights, {
    ...options, labels: options.labels ?? (await loadSidebarChromeSettings(env, customIcons)).labels,
    customIcons: await customIcons,
  });
  await saveSetting(env, SIDEBAR_MENU_SETTING_KEY, built.value);
  return built.settings;
}

export function buildSidebarMenuSettings(
  visibleKeys: string[], weights: Record<string, unknown> = {},
  options: {
    labels?: SidebarLabels;
    settingsGroupWeight?: unknown;
    pluginWeights?: Record<string, unknown>;
    pluginIcons?: Record<string, unknown>;
    pluginVisibleKeys?: string[];
    savedPluginMenu?: Pick<SidebarChromeSettings, 'pluginWeights' | 'pluginIcons' | 'hiddenPluginKeys'>;
    customIcons?: ReadonlySet<string>;
  } = {},
): { value: string; settings: SidebarChromeSettings } {
  const labels = normalizeSidebarLabels(options.labels ?? {});
  const visible = new Set(visibleKeys.map(legacySidebarMenuKey).filter((key): key is SidebarMenuItemKey => !!key));
  visible.add('system');
  const settings = defaultSidebarMenuSettings();
  const hidden: SidebarMenuItemKey[] = [];
  const savedWeights: Record<string, number> = {};
  // The form only edits contributed links. Preserve settings for absent links,
  // including hidden links whose weight and icon both use their defaults.
  const pluginWeights = { ...options.savedPluginMenu?.pluginWeights };
  const pluginIcons = { ...options.savedPluginMenu?.pluginIcons };
  const hiddenPluginKeys = new Set(options.savedPluginMenu?.hiddenPluginKeys);
  const visiblePluginKeys = new Set(options.pluginVisibleKeys ?? []);
  const settingsGroupWeight = finiteWeight(options.settingsGroupWeight, DEFAULT_SETTINGS_GROUP_WEIGHT);

  for (const item of SIDEBAR_MENU_ITEMS) {
    const isVisible = visible.has(item.key);
    const weight = finiteWeight(weights[item.key], item.defaultWeight);
    settings[item.key] = { visible: isVisible, weight };
    if (!isVisible && item.key !== 'system') hidden.push(item.key);
    if (weight !== item.defaultWeight) savedWeights[item.key] = weight;
  }

  for (const [key, value] of Object.entries(options.pluginWeights ?? {})) {
    const weight = finiteWeight(value, defaultPluginNavWeight(key));
    if (weight === defaultPluginNavWeight(key)) delete pluginWeights[key];
    else pluginWeights[key] = weight;
    if (visiblePluginKeys.has(key)) hiddenPluginKeys.delete(key);
    else hiddenPluginKeys.add(key);
  }
  for (const [key, value] of Object.entries(options.pluginIcons ?? {})) {
    if (isAppIcon(value, options.customIcons) && value !== 'beaker') {
      pluginIcons[key] = value;
    } else {
      delete pluginIcons[key];
    }
  }

  const groupWeights = settingsGroupWeight === DEFAULT_SETTINGS_GROUP_WEIGHT
    ? {}
    : { settings: settingsGroupWeight };
  const value = JSON.stringify({
    hidden,
    weights: savedWeights,
    groupWeights,
    pluginWeights,
    pluginIcons,
    hiddenPlugins: [...hiddenPluginKeys],
    labels,
  });
  return { value, settings: { items: settings, settingsGroupWeight, pluginWeights, pluginIcons, hiddenPluginKeys, labels } };
}

function normalizeSidebarLabels(value: unknown): SidebarLabels {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([key, translations]) => {
    if (!translations || typeof translations !== 'object' || Array.isArray(translations)) return [];
    const labels = Object.fromEntries(Object.entries(translations).flatMap(([code, label]) => {
      if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(code) || typeof label !== 'string') return [];
      const text = label.trim().slice(0, 120);
      return text ? [[code, text]] : [];
    }));
    return Object.keys(labels).length ? [[key, labels]] : [];
  }));
}

export function pluginSidebarKey(item: { pluginId: string; href: string; group?: 'settings' }): string {
  return `plugin:${item.pluginId}:${item.group === 'settings' ? 'settings' : 'main'}:${item.href}`;
}

export function defaultPluginNavWeight(keyOrGroup?: string): number {
  return keyOrGroup?.includes(':settings:') || keyOrGroup === 'settings'
    ? DEFAULT_PLUGIN_SETTINGS_NAV_WEIGHT
    : DEFAULT_PLUGIN_NAV_WEIGHT;
}

function legacySidebarMenuKey(value: unknown): SidebarMenuItemKey | null {
  if (value === 'menu') return 'system';
  return typeof value === 'string' && SIDEBAR_MENU_KEYS.has(value) ? value as SidebarMenuItemKey : null;
}

function finiteWeight(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}
