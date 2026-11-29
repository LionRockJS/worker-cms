import type { Env } from '../../types';
import { getSetting } from '../../core/settings/database/store';
import { SHOW_CREDITS_SETTING_KEY } from '../../core/settings/admin-preferences';

/** Display preference only; pricing and charging remain independent. */
export async function loadShowCredits(env: Env): Promise<boolean> {
  return await getSetting(env, SHOW_CREDITS_SETTING_KEY) !== 'false';
}
