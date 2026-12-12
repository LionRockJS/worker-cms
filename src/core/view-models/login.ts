import { adminReturnTo } from '../auth/sessions/return-to';
import { assetRevisionQuery, layout } from '../render/layout';
import { renderView } from '../render/client-view';
import { BUILD_VERSION } from '../../generated/build-info';

/** Every reason a redirect to /auth/login?error= may carry. The page shows the
 *  code itself, so anything else in the query is dropped rather than shown. */
export const LOGIN_ERRORS: ReadonlySet<string> = new Set([
  'account_disabled', 'db_error', 'email_not_allowed', 'forbidden', 'identity_already_linked', 'identity_not_linked',
  'invalid_id_token', 'invalid_state', 'invalid_userinfo', 'ip_not_allowed', 'link_session_expired',
  'link_session_mismatch', 'missing_params', 'missing_state', 'no_access_token', 'no_id_token', 'profile_challenge_expired', 'profiles_unavailable',
  'provider_error', 'provider_not_configured', 'state_mismatch', 'token_exchange_failed',
  'unsupported_provider', 'userinfo_failed', 'userinfo_not_configured',
]);

function providerLabel(provider: string): string {
  if (provider === 'google') return 'Google';
  if (provider === 'microsoft') return 'Microsoft';
  if (provider === 'apple') return 'Apple';
  if (provider === 'eventuai') return 'Eventuai';
  return 'GitHub';
}

function providerIcon(provider: string, revisionQuery: string): string {
  const sprite = `/assets/icons.svg${revisionQuery}`;
  if (provider === 'google') {
    return `<svg class="w-5 h-5" viewBox="0 0 24 24"><use href="${sprite}#google"></use></svg>`;
  }
  if (provider === 'microsoft') {
    return `<svg class="w-5 h-5" viewBox="0 0 24 24"><use href="${sprite}#microsoft"></use></svg>`;
  }
  if (provider === 'apple') {
    return `<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><use href="${sprite}#apple"></use></svg>`;
  }
  if (provider === 'eventuai') {
    return `<svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><use href="${sprite}#key"></use></svg>`;
  }
  return `<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><use href="${sprite}#github"></use></svg>`;
}

export async function loginPage(views: Fetcher, opts: {
  siteTitle: string;
  appIcon: string;
  appPrimaryColor: string;
  appFont: string;
  providers: string[];
  error?: string;
  returnTo?: string;
  viewRevision?: string;
  uiLocale: string;
  uiDirection: 'ltr' | 'rtl';
  catalogHref: string;
}): Promise<string> {
  const { siteTitle, providers, error } = opts;
  const revisionQuery = assetRevisionQuery(opts.viewRevision);

  const body = await renderView(views, '/templates/login.json', {
    siteTitle,
    appIcon: opts.appIcon,
    buildVersion: BUILD_VERSION,
    error,
    isForbidden: error === 'forbidden',
    isIpDenied: error === 'ip_not_allowed',
    providers: providers.map((provider) => {
      const isPrimary = provider === 'eventuai';
      return {
        name: provider,
        href: `/auth/start?provider=${encodeURIComponent(provider)}&returnTo=${encodeURIComponent(adminReturnTo(opts.returnTo))}`,
        label: providerLabel(provider),
        icon: providerIcon(provider, revisionQuery),
        buttonClass: isPrimary
          ? 'border-indigo-500 bg-indigo-600 text-white hover:bg-indigo-700'
          : 'border-gray-200 text-gray-700 hover:border-indigo-400 hover:bg-indigo-50',
        iconClass: isPrimary ? 'text-white' : 'text-gray-600 group-hover:text-indigo-600',
      };
    }),
  });

  return layout(views, {
    title: 'Sign In',
    siteTitle,
    appIcon: opts.appIcon,
    appPrimaryColor: opts.appPrimaryColor,
    appFont: opts.appFont,
    body,
    viewRevision: opts.viewRevision,
    uiLocale: opts.uiLocale,
    uiDirection: opts.uiDirection,
    catalogHref: opts.catalogHref,
  });
}
