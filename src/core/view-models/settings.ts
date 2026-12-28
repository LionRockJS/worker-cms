import { adminLayout } from '../render/admin-layout';
import type { BaseTemplateProps } from '../render/layout-types';
import { renderView } from '../render/client-view';
import { MAX_ICON_SPRITE_BYTES } from '../render/icon-sprite';

export interface SystemSettingsMenuOption {
  value: string;
  label: string;
  description: string;
  labelKey: string;
  descriptionKey: string;
  checked: boolean;
  locked: boolean;
  weight: number;
}

export interface SystemSettingsPluginOption {
  label: string;
  groupLabel: string;
  groupKey: string;
  group: 'main' | 'settings';
  href: string;
  key: string;
  formKey: string;
  checked: boolean;
  weight: number;
  icon: string;
}

export interface SystemSettingsSidebarOption {
  labelFields: Array<{ name: string; label: string; code: string; direction: string; value: string }>;
  label: string;
  labelKey: string;
  description: string;
  descriptionKey: string;
  visibleName: string;
  visibleValue: string;
  checked: boolean;
  locked: boolean;
  weightName: string;
  weight: number;
  icon: string;
  iconName: string;
  iconHref?: string;
}

export interface SystemSettingsFontOption {
  value: string;
  labelKey: string;
  /** The font stack itself, so each <option> previews in its own face. */
  stack: string;
  selected: boolean;
}

export interface SystemSettingsIconOption {
  value: string;
  label: string;
  labelKey: string;
  href: string;
  selected: boolean;
}

export async function systemSettingsPage(views: Fetcher, opts: BaseTemplateProps & {
  hasI18nFeature?: boolean;
  /** Props for the sections that features add to this screen. */
  featureProps?: Record<string, unknown>;
  appName: string;
  appIcon: string;
  primaryColor: string;
  fontOptions: SystemSettingsFontOption[];
  adminHomePath: string;
  hasCreditsFeature: boolean;
  showCredits: boolean;
  systemTimezone: string;
  timezoneOptions: Array<{ value: string; label: string; selected: boolean }>;
  iconOptions: SystemSettingsIconOption[];
  uploadedIcons: Array<Omit<SystemSettingsIconOption, 'selected'>>;
  settingsGroupWeight: number;
  mainOptions: SystemSettingsMenuOption[];
  settingsOptions: SystemSettingsMenuOption[];
  options: SystemSettingsMenuOption[];
  pluginOptions: SystemSettingsPluginOption[];
  mainSidebarOptions: SystemSettingsSidebarOption[];
  settingsSidebarOptions: SystemSettingsSidebarOption[];
  flashKey?: string;
  errorKey?: string;
}): Promise<string> {
  const body = await renderView(views, '/templates/menu-settings.json', {
    ...opts.featureProps,
    hasI18nFeature: !!opts.hasI18nFeature,
    appName: opts.appName,
    appIcon: opts.appIcon,
    primaryColor: opts.primaryColor,
    fontOptions: opts.fontOptions,
    adminHomePath: opts.adminHomePath,
    hasCreditsFeature: opts.hasCreditsFeature,
    showCredits: opts.showCredits,
    systemTimezone: opts.systemTimezone,
    timezoneOptions: opts.timezoneOptions,
    iconOptions: opts.iconOptions,
    uploadedIcons: opts.uploadedIcons,
    iconSpriteMaxBytes: MAX_ICON_SPRITE_BYTES,
    settingsGroupWeight: opts.settingsGroupWeight,
    mainOptions: opts.mainOptions,
    hasMainOptions: opts.mainOptions.length > 0,
    settingsOptions: opts.settingsOptions,
    hasSettingsOptions: opts.settingsOptions.length > 0,
    options: opts.options,
    pluginOptions: opts.pluginOptions,
    hasPluginOptions: opts.pluginOptions.length > 0,
    mainSidebarOptions: opts.mainSidebarOptions,
    settingsSidebarOptions: opts.settingsSidebarOptions,
    hasFlash: !!opts.flashKey,
    flashKey: opts.flashKey ?? '',
    hasError: !!opts.errorKey,
    errorKey: opts.errorKey ?? '',
  });
  return adminLayout(views, opts, { title: 'System Settings', body });
}
