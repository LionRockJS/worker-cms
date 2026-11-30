import type { Env } from '../../../types';
import { getSetting } from '../database/store';
import { isAppIcon, loadCustomIconSprite, type AppIcon } from '../icons';
import { SIDEBAR_MENU_SETTING_KEY } from '../keys';
import {
  DEFAULT_SETTINGS_GROUP_WEIGHT,
  SIDEBAR_MENU_ITEMS,
  defaultPluginNavWeight,
  type SidebarMenuItemKey,
} from './catalog';

export type SidebarMenuSettings = Record<SidebarMenuItemKey, { visible: boolean; weight: number }>;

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

function legacySidebarMenuKey(value: unknown): SidebarMenuItemKey | null {
  if (value === 'menu') return 'system';
  return typeof value === 'string' && SIDEBAR_MENU_KEYS.has(value) ? value as SidebarMenuItemKey : null;
}

function finiteWeight(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}
