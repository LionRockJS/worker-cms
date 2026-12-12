import type { CmsFeature } from '../../core/feature';
import './extensions';

/**
 * Family sub-accounts (docs/sub-account-plan.md): several members share one
 * login account, choose themselves after the provider sign-in, and unlock
 * with their own PIN. Core owns login accounts and refuses a family login
 * when this feature is absent; this feature owns the chooser, PINs, recovery
 * codes and family management.
 */
export const profilesFeature: CmsFeature = {
  id: 'profiles',
};
