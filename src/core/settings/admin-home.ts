import type { Env } from '../../types';
import { getSetting } from './database/store';
import { ADMIN_HOME_SETTING_KEY } from './keys';

export interface AdminHomeSettings {
  href: string;
}

export async function loadAdminHomeSettings(env: Env): Promise<AdminHomeSettings> {
  const raw = await getSetting(env, ADMIN_HOME_SETTING_KEY);
  if (!raw) return defaultAdminHomeSettings();

  try {
    const saved = JSON.parse(raw);
    return { href: adminHomePath(saved?.href) };
  } catch (error) {
    return defaultAdminHomeSettings();
  }
}

export function normalizeAdminHomeSettings(input: { href: unknown }): AdminHomeSettings {
  return { href: adminHomePath(input.href) };
}

function defaultAdminHomeSettings(): AdminHomeSettings {
  return { href: '/admin' };
}

function adminHomePath(value: unknown): string {
  if (typeof value !== 'string') return '/admin';
  const href = value.trim().slice(0, 300);
  if (href === '/admin' || href.startsWith('/admin/') || href.startsWith('/admin?')) return href;
  return '/admin';
}
