import type { Env } from '../../types';
import { isCustomIconId, type CustomIconId, type CustomIconSprite } from '../render/icon-sprite';
import { getSetting } from './database/store';

export const CUSTOM_ICON_SPRITE_SETTING_KEY = 'admin.custom_icon_sprite';

export const APP_ICON_OPTIONS = [
  { value: 'arrow-left', label: 'Arrow left' },
  { value: 'beaker', label: 'Beaker' },
  { value: 'blocks', label: 'Blocks' },
  { value: 'calendar', label: 'Calendar' },
  { value: 'contact-card', label: 'Contact card' },
  { value: 'chevron-down', label: 'Chevron down' },
  { value: 'chevron-double-left', label: 'Double chevron left' },
  { value: 'chevron-double-right', label: 'Double chevron right' },
  { value: 'chevron-right', label: 'Chevron right' },
  { value: 'clock', label: 'Clock' },
  { value: 'cloud-upload', label: 'Cloud upload' },
  { value: 'code', label: 'Code' },
  { value: 'copy', label: 'Copy' },
  { value: 'paste', label: 'Paste' },
  { value: 'duplicate', label: 'Duplicate' },
  { value: 'document', label: 'Document' },
  { value: 'coins', label: 'Coins' },
  { value: 'diamond', label: 'Diamond' },
  { value: 'document-plus', label: 'Document plus' },
  { value: 'download', label: 'Download' },
  { value: 'edit-square', label: 'Edit square' },
  { value: 'eye', label: 'Eye' },
  { value: 'eye-off', label: 'Eye off' },
  { value: 'folder', label: 'Folder' },
  { value: 'globe', label: 'Globe' },
  { value: 'github', label: 'GitHub' },
  { value: 'google', label: 'Google' },
  { value: 'microsoft', label: 'Microsoft' },
  { value: 'apple', label: 'Apple' },
  { value: 'trash-can', label: 'Trash can' },
  { value: 'settings', label: 'Settings' },
  { value: 'info-circle', label: 'Info circle' },
  { value: 'sidebar', label: 'Sidebar' },
  { value: 'check-circle', label: 'Check circle' },
  { value: 'key', label: 'Key' },
  { value: 'list', label: 'List' },
  { value: 'list-filter', label: 'Filtered list' },
  { value: 'link', label: 'Link' },
  { value: 'lock-closed', label: 'Closed lock' },
  { value: 'logout', label: 'Log out' },
  { value: 'menu', label: 'Menu' },
  { value: 'mail-check', label: 'Email checked' },
  { value: 'moon', label: 'Moon' },
  { value: 'pencil-square', label: 'Pencil square' },
  { value: 'plus', label: 'Plus' },
  { value: 'search', label: 'Search' },
  { value: 'save', label: 'Save' },
  { value: 'shield-check', label: 'Shield' },
  { value: 'sun', label: 'Sun' },
  { value: 'sync', label: 'Sync' },
  { value: 'tag', label: 'Tag' },
  { value: 'trash', label: 'Trash' },
  { value: 'upload', label: 'Upload' },
  { value: 'user', label: 'User' },
  { value: 'user-group', label: 'User group' },
  { value: 'users', label: 'Users' },
  { value: 'warning', label: 'Warning' },
  { value: 'x', label: 'Close' },
] as const;

export type AppIcon = typeof APP_ICON_OPTIONS[number]['value'] | CustomIconId;

const APP_ICON_VALUES = new Set<string>(APP_ICON_OPTIONS.map((option) => option.value));

export function isAppIcon(value: unknown, customIcons?: ReadonlySet<string>): value is AppIcon {
  return typeof value === 'string'
    && (APP_ICON_VALUES.has(value) || (isCustomIconId(value) && customIcons?.has(value) === true));
}

export function customIconSpriteFromRaw(raw: string | null): CustomIconSprite | null {
  if (!raw) return null;
  try {
    const sprite = JSON.parse(raw);
    if (typeof sprite?.svg === 'string' && Array.isArray(sprite.icons)
      && sprite.icons.every((id: unknown) => typeof id === 'string' && isCustomIconId(id))) return sprite;
  } catch {
    // Invalid saved values behave like an empty sprite.
  }
  return null;
}

export async function loadCustomIconSprite(env: Env): Promise<CustomIconSprite | null> {
  return customIconSpriteFromRaw(await getSetting(env, CUSTOM_ICON_SPRITE_SETTING_KEY));
}
