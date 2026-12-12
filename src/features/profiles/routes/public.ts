// "Who's signing in?" — the member chooser a family login reaches after the
// provider sign-in (docs/sub-account-plan.md). Mounted at the Worker root,
// outside the admin stack: the visitor has no CMS session yet, only the
// chooser challenge cookie.

import { Hono } from 'hono';
import type { Env, Variables } from '../../../types';
import type { AppContext } from '../../../core/http/context';
import { layout } from '../../../core/render/layout';
import { escHtml } from '../../../core/render/html';
import { loadAppBrandingSettings } from '../../../core/settings/branding';
import { viewRevision } from '../../../core/http/view-revision';
import { resolveUiLocale, uiTranslator, type UiTranslator } from '../../../core/i18n';
import { clearAuthCookie, setAuthCookie, accessCookieName, refreshCookieName } from '../../../core/auth/sessions/cookies';
import { ACCESS_TOKEN_TTL, REFRESH_TOKEN_TTL } from '../../../core/compliance/regulated/session-idle';
import { recordAuthDenial } from '../../../core/compliance/audit/denials';
import { rateLimitByIP } from '../../../core/security/request/rate-limit';
import { challengeCookieName, currentChallenge, familyMembers, unlockMember, type FamilyMember, type UnlockFailure } from '../chooser';

export const profilesPublicRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

const EXPIRED = '/auth/login?error=profile_challenge_expired';

function waitText(t: UiTranslator, seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return seconds < 60
    ? t('profiles.wait_seconds', 'Try again in {n} seconds').replace('{n}', String(seconds))
    : t('profiles.wait_minutes', 'Try again in {n} minutes').replace('{n}', String(minutes));
}

function errorText(t: UiTranslator, reason: UnlockFailure, waitSeconds: number): string {
  if (reason === 'pin_incorrect') {
    const wrong = t('profiles.pin_incorrect', 'That PIN is not right.');
    return waitSeconds ? `${wrong} ${waitText(t, waitSeconds)}` : wrong;
  }
  if (reason === 'pin_delayed') return waitText(t, waitSeconds);
  if (reason === 'ip_not_allowed') return t('login.ip_not_allowed', 'Sign-in is not allowed from this network.');
  return t('profiles.member_unavailable', 'Choose a member and try again.');
}

async function chooserPage(c: AppContext, members: FamilyMember[], selected: number | null, error?: string): Promise<string> {
  const t = await uiTranslator(c);
  const [branding, uiLocale] = await Promise.all([loadAppBrandingSettings(c.env, c.env.SITE_TITLE ?? '0xCMS'), resolveUiLocale(c)]);
  const choices = members.map((member) => {
    const checked = member.id === selected || (selected === null && members.length === 1) ? ' checked' : '';
    const wait = member.wait_seconds > 0 ? `<span class="block text-xs text-gray-500">${escHtml(waitText(t, member.wait_seconds))}</span>` : '';
    return `<label class="flex items-center gap-3 rounded-xl border-2 border-gray-200 px-4 py-3 hover:border-indigo-400 hover:bg-indigo-50">
      <input type="radio" name="member" value="${member.id}" required${checked}>
      <span class="font-semibold text-gray-900">${escHtml(member.name || t('profiles.unnamed_member', 'Member'))}${wait}</span>
    </label>`;
  }).join('');
  const body = `<div class="min-h-screen flex items-center justify-center bg-gradient-to-br from-indigo-50 to-blue-100 px-4">
  <div class="w-full max-w-md">
    <div class="bg-white rounded-2xl shadow-xl p-6 sm:p-8">
      <h1 class="text-2xl font-bold text-gray-900">${escHtml(t('profiles.who_is_signing_in', "Who's signing in?"))}</h1>
      ${error ? `<div class="mt-4 rounded-md bg-red-50 border border-red-200 p-3 text-sm text-red-700" role="alert">${escHtml(error)}</div>` : ''}
      ${members.length ? `<form method="post" action="/auth/profiles" class="mt-6 flex flex-col gap-3">
        <fieldset class="flex flex-col gap-3"><legend class="sr-only">${escHtml(t('profiles.member', 'Member'))}</legend>${choices}</fieldset>
        <label class="flex flex-col gap-1 text-sm font-medium text-gray-700">${escHtml(t('profiles.pin', 'PIN'))}
          <input type="password" name="pin" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="off" required
            class="rounded-md border border-gray-300 px-3 py-2 text-gray-900">
        </label>
        <button type="submit" class="w-full px-4 py-3 rounded-xl border-2 border-indigo-500 bg-indigo-600 text-white hover:bg-indigo-700 font-semibold">${escHtml(t('profiles.continue', 'Continue'))}</button>
      </form>` : `<p class="mt-4 text-sm text-gray-600">${escHtml(t('profiles.no_members', 'No member of this account can sign in yet. Ask a site administrator.'))}</p>`}
    </div>
  </div>
</div>`;
  return layout(c.env.VIEWS, {
    title: t('profiles.who_is_signing_in', "Who's signing in?"),
    siteTitle: branding.appName,
    appIcon: branding.appIcon,
    appPrimaryColor: branding.primaryColor,
    appFont: branding.appFont,
    body,
    viewRevision: viewRevision(c.env),
    uiLocale: uiLocale.code,
    uiDirection: uiLocale.direction,
    catalogHref: `/auth/i18n/catalog/${encodeURIComponent(uiLocale.code)}`,
  });
}

profilesPublicRoutes.get('/auth/profiles', async (c) => {
  const challenge = await currentChallenge(c);
  if (!challenge) return c.redirect(EXPIRED);
  const members = await familyMembers(c.env, challenge.login_account_id);
  return c.html(await chooserPage(c, members, null), 200, { 'Cache-Control': 'no-store' });
});

// The same per-IP limit as the provider sign-in, on top of each member's own delay.
const chooserRateLimit = rateLimitByIP((env) => env.AUTH_RATE_LIMITER, (c) => recordAuthDenial(c, 'auth.profile', { reason: 'rate_limited' }));

profilesPublicRoutes.post('/auth/profiles', chooserRateLimit, async (c) => {
  const challenge = await currentChallenge(c);
  if (!challenge) {
    await recordAuthDenial(c, 'auth.profile', { reason: 'challenge_invalid' });
    return c.redirect(EXPIRED);
  }
  const form = await c.req.parseBody();
  const memberId = Number(form.member);
  const pin = typeof form.pin === 'string' ? form.pin : '';
  const result = Number.isSafeInteger(memberId) && memberId > 0
    ? await unlockMember(c, challenge, memberId, pin)
    : { ok: false as const, reason: 'member_unavailable' as const, waitSeconds: 0 };
  if (result.ok) {
    clearAuthCookie(c, challengeCookieName);
    setAuthCookie(c, accessCookieName, result.issued.accessToken, ACCESS_TOKEN_TTL);
    setAuthCookie(c, refreshCookieName, result.issued.refreshToken, REFRESH_TOKEN_TTL);
    return c.redirect('/admin');
  }
  await recordAuthDenial(c, 'auth.profile', { reason: result.reason });
  if (result.reason === 'challenge_invalid') return c.redirect(EXPIRED);
  const t = await uiTranslator(c);
  const members = await familyMembers(c.env, challenge.login_account_id);
  const status = result.reason === 'pin_delayed' ? 429 : result.reason === 'ip_not_allowed' ? 403 : 401;
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
  if (result.waitSeconds) headers['Retry-After'] = String(result.waitSeconds);
  return c.html(await chooserPage(c, members, memberId, errorText(t, result.reason, result.waitSeconds)), status, headers);
});
