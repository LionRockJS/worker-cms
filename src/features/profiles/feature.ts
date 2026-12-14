import type { CmsFeature } from '../../core/feature';
import './extensions';

/**
 * Sub-accounts (docs/sub-account-plan.md): several members share one
 * login account, choose themselves after the provider sign-in, and unlock
 * with their own PIN. Core owns login accounts and refuses a shared login
 * when this feature is absent; this feature owns the chooser, PINs, recovery
 * codes and sub-account management.
 */
export const profilesFeature: CmsFeature = {
  id: 'profiles',
  navKeys: ['subAccounts', 'subAccountSetup'],
};
