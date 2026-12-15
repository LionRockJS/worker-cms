import { GUID, PendingMismatch, OPEN_GRANT } from '../core/auth/accounts/pending-users';
import { adminReturnTo } from '../core/auth/sessions/return-to';
import { accountIpAllowed } from '../core/auth/access/ip-policy';
import { connectingIp } from '../core/http/client-ip';
// ============================================================
// OAuth 2.1 routes
//   GET  /auth/login    – show the login page (HTML)
//   GET  /auth/start    – initiate OAuth flow (redirect to provider)
//   GET  /auth/callback – handle provider callback
//   GET  /auth/logout   – clear session
//   POST /auth/refresh  – programmatic token refresh (JSON API)
// ============================================================

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { signJWT, verifyJWT } from '../core/auth/sessions/jwt';
import { generateCodeVerifier, generateCodeChallenge, generateState } from '../core/auth/accounts/pkce';
import { rateLimitByIP } from '../core/security/request/rate-limit';
import {
  accessCookieName,
  clearAuthCookie,
  isSecureRequest,
  oauthStateCookieName,
  readAuthCookie,
  refreshCookieName,
  setAuthCookie,
} from '../core/auth/sessions/cookies';
import { recordAuthDenial } from '../core/compliance/audit/denials';
import { registerOAuthUser } from '../core/auth/accounts/registration';
import { linkOAuthIdentity, OAuthIdentityConflictError, updateOAuthProfile } from '../core/auth/accounts/oauth-account';
import { currentOAuthLinkSession } from '../core/auth/accounts/oauth-link-session';
import { recordAuditOutage } from '../core/compliance/audit/audit-outages';
import { loadAppBrandingSettings } from '../core/settings/branding';
import { viewRevision } from '../core/http/view-revision';
import { buildTranslationCatalog, resolveUiLocale } from '../core/i18n';
import { LOGIN_ERRORS, loginPage } from '../core/view-models/login';
import type { Env, Variables, JWTPayload } from '../types';
import { coreExtensions } from '../core/extensions';
import type { LoginMode } from '../core/auth/accounts/login-account';
import type { AppContext } from '../core/http/context';
import {
  ACCESS_TOKEN_TTL,
  REFRESH_TOKEN_TTL,
  sessionIdleTtl,
  createAuthSession,
  revokeAuthSessions,
  maintainSessionHygiene,
  rotateAuthSession,
} from '../core/auth/sessions/sessions';

// ── OAuth provider config ─────────────────────────────────────────────────────

interface OAuthProvider {
  authUrl: string;
  tokenUrl: string;
  userUrl?: string;
  scope: string;
  responseMode?: 'query' | 'form_post';
  userInfoSource?: 'userinfo' | 'id_token';
  idTokenIssuer?: string;
}

const PROVIDERS: Record<string, OAuthProvider> = {
  github: {
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userUrl: 'https://api.github.com/user',
    scope: 'read:user user:email',
  },
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userUrl: 'https://www.googleapis.com/oauth2/v3/userinfo',
    scope: 'openid email profile',
  },
  microsoft: {
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    userUrl: 'https://graph.microsoft.com/oidc/userinfo',
    scope: 'openid email profile',
  },
  apple: {
    authUrl: 'https://appleid.apple.com/auth/authorize',
    tokenUrl: 'https://appleid.apple.com/auth/token',
    scope: 'name email',
    responseMode: 'form_post',
    userInfoSource: 'id_token',
    idTokenIssuer: 'https://appleid.apple.com',
  },
  eventuai: {
    authUrl: 'https://id.eventuai.com/oauth/authorize',
    tokenUrl: 'https://id.eventuai.com/oauth/token',
    userUrl: 'https://id.eventuai.com/oauth/userinfo',
    scope: 'openid profile email roles',
  },
};

interface NormalizedUser {
  tenantId?: string;
  objectId?: string;
  provider: string;
  providerUserId: string;
  oauthId: string;
  email: string;
  emailVerified: boolean;
  name: string;
  avatarUrl: string;
}

interface OAuthStatePayload extends JWTPayload {
  return_to?: string;
  state?: string;
  code_verifier?: string;
  provider?: string;
  link_user_id?: string;
}

interface AuthDbUser {
  id: number;
  email: string;
  name: string;
  role: string;
}

/** True when no allowlist is configured or the email's domain is listed. */
function isEmailAllowed(env: Env, email: string): boolean {
  const allowed = (env.ALLOWED_EMAIL_DOMAINS ?? '')
    .split(',')
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  const domain = email.split('@').pop()?.toLowerCase() ?? '';
  return allowed.includes(domain);
}

/** Returns the enabled providers in declaration order. */
function getEnabledProviders(env: Env): string[] {
  return (env.ENABLED_PROVIDERS ?? '')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p in PROVIDERS);
}

const PROVIDER_CREDENTIAL_VARS = {
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  microsoft: ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'],
  apple: ['APPLE_CLIENT_ID', 'APPLE_CLIENT_SECRET'],
  eventuai: ['EVENTUAI_CLIENT_ID', 'EVENTUAI_CLIENT_SECRET'],
} as const satisfies Record<string, readonly [keyof Env, keyof Env]>;

/** Returns the client ID and secret for the given provider. */
function getProviderCredentials(
  env: Env,
  provider: string,
): { clientId: string; clientSecret: string } | null {
  const vars = PROVIDER_CREDENTIAL_VARS[provider as keyof typeof PROVIDER_CREDENTIAL_VARS];
  if (!vars) return null;
  const [clientId, clientSecret] = [env[vars[0]], env[vars[1]]];
  if (typeof clientId !== 'string' || !clientId) return null;
  if (typeof clientSecret !== 'string' || !clientSecret) return null;
  return { clientId, clientSecret };
}

function getProviderConfig(env: Env, provider: string): OAuthProvider | null {
  if (provider === 'microsoft') {
    const tenant = encodeURIComponent((env.MICROSOFT_TENANT ?? 'common').trim() || 'common');
    return {
      ...PROVIDERS.microsoft,
      authUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
      tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    };
  }
  return PROVIDERS[provider] ?? null;
}

function decodeBase64UrlJson(value: string): Record<string, unknown> | null {
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + (4 - (base64.length % 4)) % 4, '=');
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function decodeBase64UrlBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(base64.length + (4 - (base64.length % 4)) % 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

interface SigningKey extends JsonWebKey { kid?: string; alg?: string; use?: string }
let appleKeyCache: { keys: SigningKey[]; expires: number } | null = null;

async function appleSigningKeys(): Promise<SigningKey[]> {
  if (appleKeyCache && appleKeyCache.expires > Date.now()) return appleKeyCache.keys;
  const response = await fetch('https://appleid.apple.com/auth/keys', {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) return [];
  const body = await response.json<{ keys?: unknown }>();
  const keys = Array.isArray(body.keys)
    ? body.keys.filter((key): key is SigningKey => !!key && typeof key === 'object')
    : [];
  appleKeyCache = { keys, expires: Date.now() + 60 * 60 * 1000 };
  return keys;
}

async function verifiedIdToken(
  idToken: string,
  opts: { issuer: string; audience: string; nonce: string },
  signingKeys: () => Promise<SigningKey[]>,
): Promise<Record<string, unknown> | null> {
  try {
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedClaims, encodedSignature] = parts;
    const header = decodeBase64UrlJson(encodedHeader);
    if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return null;

    const jwk = (await signingKeys()).find((key) => key.kid === header.kid && (!key.alg || key.alg === 'RS256'));
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
    );
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      decodeBase64UrlBytes(encodedSignature),
      new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`),
    );
    if (!valid) return null;

    const claims = idTokenClaims(idToken, opts);
    if (!claims || claims.nonce !== opts.nonce) return null;
    return claims;
  } catch {
    return null;
  }
}

/** G6 (A.8.17): how far an identity provider's clock may run ahead of ours. */
export const ID_TOKEN_CLOCK_SKEW_SECONDS = 60;

export function idTokenClaims(
  idToken: string,
  opts: { issuer?: string; audience: string },
): Record<string, unknown> | null {
  const [, payload] = idToken.split('.');
  if (!payload) return null;
  const claims = decodeBase64UrlJson(payload);
  if (!claims) return null;

  if (opts.issuer && claims['iss'] !== opts.issuer) return null;
  const aud = claims['aud'];
  if (Array.isArray(aud)) {
    if (!aud.includes(opts.audience)) return null;
  } else if (aud !== opts.audience) {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  const exp = claims['exp'];
  if (typeof exp !== 'number' || exp <= now) return null;
  // A token not valid yet, or issued "in the future" beyond the allowed skew,
  // comes from a provider clock we cannot trust or is being replayed early.
  for (const claim of ['nbf', 'iat'] as const) {
    const value = claims[claim];
    if (value !== undefined && (typeof value !== 'number' || value > now + ID_TOKEN_CLOCK_SKEW_SECONDS)) return null;
  }
  return claims;
}

function normalizeUser(provider: string, data: Record<string, unknown>): NormalizedUser | null {
  if (provider === 'eventuai') {
    const sub = typeof data['sub'] === 'string' ? data['sub'] : '';
    const email = typeof data['email'] === 'string' ? data['email'] : '';
    if (!sub || !email) return null;

    return {
      provider,
      providerUserId: sub,
      oauthId: `eventuai:${sub}`,
      email,
      emailVerified: data['email_verified'] === true,
      name: String(data['preferred_username'] ?? sub),
      avatarUrl: '',
    };
  }
  if (provider === 'google') {
    const sub = typeof data['sub'] === 'string' ? data['sub'] : '';
    const email = typeof data['email'] === 'string' ? data['email'] : '';
    if (!sub || !email) return null;

    return {
      provider,
      providerUserId: sub,
      oauthId: `google:${sub}`,
      email,
      emailVerified: data['email_verified'] === true,
      name: String(data['name'] ?? ''),
      avatarUrl: String(data['picture'] ?? ''),
    };
  }
  if (provider === 'microsoft') {
    const sub = typeof data['sub'] === 'string' ? data['sub'] : '';
    const email = typeof data['email'] === 'string'
      ? data['email']
      : typeof data['preferred_username'] === 'string'
        ? data['preferred_username']
        : '';
    if (!sub || !email) return null;

    return {
      provider,
      providerUserId: sub,
      oauthId: `microsoft:${sub}`,
      email,
      // Microsoft email/preferred_username are mutable profile claims.
      emailVerified: false,
      name: String(data['name'] ?? ''),
      avatarUrl: '',
    };
  }
  if (provider === 'apple') {
    const sub = typeof data['sub'] === 'string' ? data['sub'] : '';
    const email = typeof data['email'] === 'string' ? data['email'] : '';
    if (!sub || !email) return null;

    return {
      provider,
      providerUserId: sub,
      oauthId: `apple:${sub}`,
      email,
      emailVerified: data['email_verified'] === true || data['email_verified'] === 'true',
      name: String(data['name'] ?? email),
      avatarUrl: '',
    };
  }
  const id = data['id'];
  if (typeof id !== 'string' && typeof id !== 'number') return null;

  // GitHub (default)
  return {
    provider,
    providerUserId: String(id),
    oauthId: `github:${id}`,
    email: String(data['email'] ?? `${data['login']}@github.noreply`),
    // /user does not attest email verification. Use providerUserId grants.
    emailVerified: false,
    name: String(data['name'] ?? data['login'] ?? ''),
    avatarUrl: String(data['avatar_url'] ?? ''),
  };
}

interface SignInAccount { id: number; email: string; login_mode: LoginMode; disabled: number }

/** The login account a provider identity signs in to, found through the user
 * the identity is linked to. A family account is resolved even when that
 * user is disabled: the family, not the linking member, owns the login. */
async function findAccountByOAuthIdentity(db: D1DatabaseClient, oauthId: string): Promise<SignInAccount | null> {
  return db.prepare(
    `SELECT a.id, a.email, a.login_mode, a.disabled_at IS NOT NULL AS disabled
       FROM users u JOIN login_accounts a ON a.id = u.login_account_id
      WHERE u.id = COALESCE((SELECT user_id FROM user_oauth_identities WHERE oauth_id = ?1),
                            (SELECT id FROM users WHERE oauth_id = ?1))`,
  ).bind(oauthId).first<SignInAccount>();
}

async function findUserByOAuthIdentity(db: D1DatabaseClient, oauthId: string): Promise<AuthDbUser | null> {
  const linked = await db.prepare(
    `SELECT u.id, u.email, u.name, u.role
       FROM user_oauth_identities i
       JOIN users u ON u.id = i.user_id
      WHERE u.disabled_at IS NULL AND i.oauth_id = ?`,
  )
    .bind(oauthId)
    .first<AuthDbUser>();
  if (linked) return linked;

  // Legacy fallback for databases that have not backfilled identities yet.
  return db.prepare('SELECT id, email, name, role FROM users WHERE disabled_at IS NULL AND oauth_id = ?')
    .bind(oauthId)
    .first<AuthDbUser>();
}

// ── Route handlers ─────────────────────────────────────────────────────────────

export const authRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

// Throttle the endpoints involved in credential issuance.
const authRateLimit = rateLimitByIP((env) => env.AUTH_RATE_LIMITER, (c) =>
  recordAuthDenial(c, c.req.path === '/auth/start' ? 'auth.start' : c.req.path === '/auth/refresh' ? 'auth.refresh' : 'auth.login', { reason: 'rate_limited' }));
authRoutes.use('/start', authRateLimit);
authRoutes.use('/callback', authRateLimit);
authRoutes.use('/refresh', authRateLimit);

// The login page is public, so it cannot use the authenticated admin catalog
// endpoint. Translation catalogs contain UI copy only and are safe to expose.
authRoutes.get('/i18n/catalog/:locale', async (c) => {
  try {
    return c.json(await buildTranslationCatalog(c.env, c.req.param('locale')), 200, {
      'Cache-Control': 'private, no-cache',
    });
  } catch {
    return c.json({ error: 'Locale not found' }, 404);
  }
});

// GET /auth/login – show the login page (HTML)
authRoutes.get('/login', async (c) => {
  const providers = getEnabledProviders(c.env);
  const requestedError = c.req.query('error') ?? '';
  const error = LOGIN_ERRORS.has(requestedError) ? requestedError : undefined;
  const [branding, uiLocale] = await Promise.all([
    loadAppBrandingSettings(c.env, c.env.SITE_TITLE ?? '0xCMS'),
    resolveUiLocale(c),
  ]);
  return c.html(
    await loginPage(c.env.VIEWS, {
      siteTitle: branding.appName,
      appIcon: branding.appIcon,
      appPrimaryColor: branding.primaryColor,
      appFont: branding.appFont,
      providers: providers.length > 0 ? providers : ['github'],
      error,
      returnTo: adminReturnTo(c.req.query('returnTo')),
      viewRevision: viewRevision(c.env),
      uiLocale: uiLocale.code,
      uiDirection: uiLocale.direction,
      catalogHref: `/auth/i18n/catalog/${encodeURIComponent(uiLocale.code)}`,
    }),
  );
});

// GET /auth/start?provider=<name> – initiate OAuth 2.1 flow with PKCE
authRoutes.get('/start', async (c) => {
  const enabledProviders = getEnabledProviders(c.env);
  // Accept the provider from the query string; fall back to the first enabled one.
  const requested = c.req.query('provider')?.toLowerCase() ?? '';
  const providerName = enabledProviders.includes(requested)
    ? requested
    : enabledProviders[0] ?? 'github';

  const providerConfig = getProviderConfig(c.env, providerName);
  if (!providerConfig) {
    return c.text(`Unsupported OAuth provider: ${providerName}`, 500);
  }

  const credentials = getProviderCredentials(c.env, providerName);
  if (!credentials) {
    return c.text(`OAuth credentials not configured for provider: ${providerName}`, 500);
  }

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await generateCodeChallenge(codeVerifier);
  const state = generateState();
  const linkRequested = c.req.query('link') === '1';
  const linkUserId = linkRequested ? (await currentOAuthLinkSession(c))?.userId : null;
  if (linkRequested && !linkUserId) {
    await recordAuthDenial(c, 'auth.start', { reason: 'link_session_expired' });
    return c.redirect('/auth/login?error=link_session_expired');
  }

  // Store PKCE state (including the chosen provider) in a signed short-lived
  // JWT cookie so we have no server-side storage dependency.
  const statePayload = {
    sub: 'pkce',
    email: '',
    name: '',
    role: 'viewer',
    // Dedicated type so this cookie can never be accepted as an access token:
    // the auth middleware only honors type === 'access'.
    type: 'oauth_state' as const,
    state,
    code_verifier: codeVerifier,
    provider: providerName,
    return_to: adminReturnTo(c.req.query('returnTo')),
    ...(linkUserId ? { link_user_id: String(linkUserId) } : {}),
    exp: Math.floor(Date.now() / 1000) + 600, // 10 minutes
  };
  const stateCookie = await signJWT(statePayload, c.env.JWT_SECRET);
  const secureCookie = isSecureRequest(c.req.raw);
  // __Host- requires Path=/; SameSite=None so the cookie is sent on the
  // cross-site top-level redirect back from the OAuth provider.
  setCookie(c, oauthStateCookieName(secureCookie), stateCookie, {
    httpOnly: true,
    secure: secureCookie,
    sameSite: secureCookie ? 'None' : 'Lax',
    path: '/',
    maxAge: 600,
  });

  const params = new URLSearchParams({
    client_id: credentials.clientId,
    redirect_uri: c.env.OAUTH_REDIRECT_URI,
    response_type: 'code',
    scope: providerConfig.scope,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  if (providerConfig.responseMode) {
    params.set('response_mode', providerConfig.responseMode);
  }
  if (providerConfig.userInfoSource === 'id_token') {
    params.set('nonce', state);
  }
  // Logout only clears CMS cookies; without this, an existing Microsoft
  // session signs the user straight back in.
  if (providerName === 'microsoft') {
    params.set('nonce', state);
    params.set('prompt', 'login');
  }
  // Google and GitHub cannot force re-entering credentials; the account
  // picker at least stops a silent sign-in as whoever is signed in.
  if (providerName === 'google' || providerName === 'github') {
    params.set('prompt', 'select_account');
  }

  return c.redirect(`${providerConfig.authUrl}?${params.toString()}`);
});

type OAuthCallbackParams = { code?: string; state?: string; error?: string };

async function handleOAuthCallback(c: AppContext, params: OAuthCallbackParams): Promise<Response> {
  const { code, state, error } = params;

  if (error) {
    return c.redirect('/auth/login?error=provider_error');
  }
  if (!code || !state) {
    return c.redirect('/auth/login?error=missing_params');
  }

  // Verify PKCE state cookie (legacy unprefixed name accepted for one release)
  const secureCookie = isSecureRequest(c.req.raw);
  const stateCookie = getCookie(c, oauthStateCookieName(secureCookie))
    ?? (secureCookie ? getCookie(c, oauthStateCookieName(false)) : undefined)
    ?? getCookie(c, 'oauth_state');
  deleteCookie(c, oauthStateCookieName(secureCookie), {
    secure: secureCookie,
    sameSite: secureCookie ? 'None' : 'Lax',
    path: '/',
  });
  deleteCookie(c, 'oauth_state', { path: '/auth' });
  if (!stateCookie) {
    return c.redirect('/auth/login?error=missing_state');
  }

  const statePayload = await verifyJWT(stateCookie, c.env.JWT_SECRET) as OAuthStatePayload | null;
  if (!statePayload) {
    return c.redirect('/auth/login?error=invalid_state');
  }

  const storedState = statePayload.state;
  const codeVerifier = statePayload.code_verifier;

  if (!storedState || !codeVerifier || storedState !== state) {
    return c.redirect('/auth/login?error=state_mismatch');
  }

  const providerName = statePayload.provider ?? '';
  const providerConfig = getProviderConfig(c.env, providerName);
  if (!providerConfig) {
    return c.redirect('/auth/login?error=unsupported_provider');
  }

  const credentials = getProviderCredentials(c.env, providerName);
  if (!credentials) {
    return c.redirect('/auth/login?error=provider_not_configured');
  }

  // Exchange code for provider access token
  const tokenRes = await fetch(providerConfig.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      code,
      redirect_uri: c.env.OAUTH_REDIRECT_URI,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
  });

  if (!tokenRes.ok) {
    return c.redirect('/auth/login?error=token_exchange_failed');
  }

  const tokenData = await tokenRes.json<Record<string, string>>();
  let rawUser: Record<string, unknown> | null = null;
  if (providerConfig.userInfoSource === 'id_token') {
    const idToken = tokenData['id_token'];
    if (!idToken) {
      return c.redirect('/auth/login?error=no_id_token');
    }
    rawUser = providerName === 'apple' && providerConfig.idTokenIssuer
      ? await verifiedIdToken(idToken, {
        issuer: providerConfig.idTokenIssuer,
        audience: credentials.clientId,
        nonce: storedState,
      }, appleSigningKeys)
      : idTokenClaims(idToken, {
        issuer: providerConfig.idTokenIssuer,
        audience: credentials.clientId,
      });
    if (!rawUser) {
      return c.redirect('/auth/login?error=invalid_id_token');
    }
  } else {
    const providerAccessToken = tokenData['access_token'];
    if (!providerAccessToken) {
      return c.redirect('/auth/login?error=no_access_token');
    }
    if (!providerConfig.userUrl) {
      return c.redirect('/auth/login?error=userinfo_not_configured');
    }

    // Fetch user info from provider
    const userRes = await fetch(providerConfig.userUrl, {
      headers: {
        Authorization: 'Bearer ' + providerAccessToken,
        Accept: 'application/json',
        'User-Agent': 'worker-cms/1.0',
      },
    });
    if (!userRes.ok) {
      return c.redirect('/auth/login?error=userinfo_failed');
    }

    rawUser = await userRes.json<Record<string, unknown>>();
  }
  const normalized = normalizeUser(providerName, rawUser);
  if (!normalized) {
    return c.redirect('/auth/login?error=invalid_userinfo');
  }

  const linkUserId = Number(statePayload.link_user_id ?? NaN);
  const linking = Number.isInteger(linkUserId) && linkUserId > 0;
  // A family login reaches only the member chooser; it never signs a member
  // in directly. Without the family feature it does not sign in at all.
  const account = await findAccountByOAuthIdentity(c.env.DB, normalized.oauthId);
  if (account?.disabled) return c.redirect('/auth/login?error=account_disabled');
  if (account?.login_mode === 'profiles') {
    const profileSignIn = coreExtensions().profileSignIn;
    if (linking || !profileSignIn) return c.redirect('/auth/login?error=profiles_unavailable');
    return profileSignIn(c, { id: account.id, email: account.email });
  }

  const linkedUser = await findUserByOAuthIdentity(c.env.DB, normalized.oauthId);
  let dbUser: AuthDbUser | null = null;

  if (linking) {
    const linkSession = await currentOAuthLinkSession(c);
    if (linkSession?.userId !== linkUserId) {
      return c.redirect('/auth/login?error=link_session_mismatch');
    }
    if (linkedUser && linkedUser.id !== linkUserId) {
      return c.redirect('/auth/login?error=identity_already_linked');
    }
    // Family logins change only through family management (a manager with a
    // fresh PIN), never through a member's own link flow.
    if (await c.env.DB.prepare(`SELECT 1 FROM users u JOIN login_accounts a ON a.id = u.login_account_id
      WHERE u.id = ? AND a.login_mode <> 'individual'`).bind(linkUserId).first()) {
      return c.redirect('/auth/login?error=profiles_unavailable');
    }
    try {
      dbUser = await linkOAuthIdentity(c, normalized, linkSession);
    } catch (error) {
      if (error instanceof OAuthIdentityConflictError) return c.redirect('/auth/login?error=identity_already_linked');
      await recordAuditOutage(c.env, 'health', [], undefined, undefined, { captureIncomplete: true });
      return c.json({ error: 'OAuth account change unavailable' }, 503, { 'Cache-Control': 'no-store' });
    }
  } else if (linkedUser) {
    try {
      if (providerName === 'github' && !rawUser.email) normalized.email = linkedUser.email;
      dbUser = await updateOAuthProfile(c, linkedUser.id, normalized);
    } catch {
      await recordAuditOutage(c.env, 'health', [], undefined, undefined, { captureIncomplete: true });
      return c.json({ error: 'OAuth account change unavailable' }, 503, { 'Cache-Control': 'no-store' });
    }
  } else {
    // An unverified GUID can only select a key set on Microsoft's fixed host.
    // Verify signature, issuer, audience, nonce and UserInfo subject before
    // comparing the tenant and object ID with the individual reservation.
    if (providerName === 'microsoft' && await c.env.DB.prepare(
      `SELECT 1 FROM pending_users WHERE ${OPEN_GRANT} AND provider = 'microsoft'
        AND email = ? LIMIT 1`).bind(normalized.email.trim()).first()) {
      const idToken = tokenData.id_token ?? '';
      const tenant = decodeBase64UrlJson(idToken.split('.')[1] ?? '')?.tid;
      if (typeof tenant !== 'string' || !GUID.test(tenant)) return c.redirect('/auth/login?error=invalid_id_token');
      const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
      const claims = await verifiedIdToken(idToken, {
        issuer, audience: credentials.clientId, nonce: storedState,
      }, async () => {
        const keys = await fetch(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`);
        if (!keys.ok) return [];
        return (await keys.json<{ keys: SigningKey[] }>()).keys;
      });
      if (!claims || claims.tid !== tenant || claims.sub !== normalized.providerUserId
        || typeof claims.oid !== 'string' || !GUID.test(claims.oid)) {
        return c.redirect('/auth/login?error=invalid_id_token');
      }
      normalized.tenantId = tenant.toLowerCase();
      normalized.objectId = claims.oid.toLowerCase();
    }
    // GitHub /user may omit private addresses. Only its authenticated email
    // endpoint attests verification. Keep the existing profile on later logins.
    if (providerName === 'github' && await c.env.DB.prepare(
      `SELECT 1 FROM pending_users WHERE ${OPEN_GRANT} AND provider IN ('github','any') LIMIT 1`).first()) {
      try {
        const response = await fetch('https://api.github.com/user/emails?per_page=100', {
          headers: { Authorization: 'Bearer ' + tokenData.access_token, Accept: 'application/json', 'User-Agent': 'worker-cms/1.0' },
        });
        if (!response.ok) throw new Error();
        const emails = await response.json<Array<{ primary: boolean; verified: boolean; email: string }>>();
        const primary = emails.find(item => item.primary === true && item.verified === true);
        if (primary && typeof primary.email === 'string' && primary.email) {
          normalized.email = primary.email;
          normalized.emailVerified = true;
        }
      } catch {
        return c.redirect('/auth/login?error=userinfo_failed');
      }
    }
    // Optional registration allowlist: when ALLOWED_EMAIL_DOMAINS is set, only
    // matching emails may create a new account. Existing linked users always
    // pass so a config change can never lock out current accounts.
    if (!isEmailAllowed(c.env, normalized.email)) {
      return c.redirect('/auth/login?error=email_not_allowed');
    }

    // The email may belong to a user, or to a family or disabled login account.
    // Only a login account left without users is free to register again.
    const existingEmail = await c.env.DB.prepare(`SELECT 1 AS taken WHERE EXISTS (SELECT 1 FROM users WHERE email = ?1)
      OR EXISTS (SELECT 1 FROM login_accounts a WHERE a.email = ?1 AND (a.login_mode <> 'individual'
        OR a.disabled_at IS NOT NULL OR EXISTS (SELECT 1 FROM users u WHERE u.login_account_id = a.id)))`)
      .bind(normalized.email)
      .first<{ taken: number }>();
    if (existingEmail) {
      return c.redirect('/auth/login?error=identity_not_linked');
    }

    // Initial role configuration applies only to new accounts. Later logins
    // refresh profile fields, so role changes made in the Users admin stick.
    try {
      dbUser = await registerOAuthUser(c, normalized);
    } catch (error) {
      if (error instanceof PendingMismatch) return c.redirect('/auth/login?error=identity_not_linked');
      // A transport error can obscure a successful commit. Preserve only a
      // coarse incomplete incident; issue no session and do not replay here.
      await recordAuditOutage(c.env, 'health', [], undefined, undefined, { captureIncomplete: true });
      return c.json({ error: 'Account registration unavailable' }, 503, { 'Cache-Control': 'no-store' });
    }
  }

  if (!dbUser) {
    return c.redirect('/auth/login?error=db_error');
  }

  if (!await accountIpAllowed(c.env, dbUser.id, connectingIp(c.req.raw.headers))) return c.redirect('/auth/login?error=ip_not_allowed');
  const issued = await createAuthSession(c.env, dbUser, c, normalized);

  c.executionCtx.waitUntil(maintainSessionHygiene(c.env, dbUser.id));
  setAuthCookie(c, accessCookieName, issued.accessToken, ACCESS_TOKEN_TTL);
  setAuthCookie(c, refreshCookieName, issued.refreshToken, REFRESH_TOKEN_TTL);
  return c.redirect(adminReturnTo(statePayload.return_to));
}

/**
 * Records the sign-in attempt around handleOAuthCallback. Every failure exit
 * from it is a redirect to /auth/login?error=<reason>, so the reason is read
 * off the response rather than by instrumenting twenty branches — and a branch
 * added later is recorded without touching this wrapper. Success is logged
 * inside the handler, where the account it resolved is in scope.
 */
async function auditedOAuthCallback(c: AppContext, params: OAuthCallbackParams): Promise<Response> {
  const response = await handleOAuthCallback(c, params);
  const location = response.headers.get('Location') ?? '';
  if (location.startsWith('/auth/login?error=')) {
    const reason = new URLSearchParams(location.slice(location.indexOf('?') + 1)).get('error');
    await recordAuthDenial(c, 'auth.login', { reason: reason ?? 'unknown' });
  }
  return response;
}

// GET /auth/callback – handle provider redirects that return query params
authRoutes.get('/callback', (c) => auditedOAuthCallback(c, c.req.query() as OAuthCallbackParams));

// POST /auth/callback – Apple commonly returns form_post responses.
authRoutes.post('/callback', async (c) => {
  const body = await c.req.parseBody();
  return auditedOAuthCallback(c, {
    code: typeof body['code'] === 'string' ? body['code'] : undefined,
    state: typeof body['state'] === 'string' ? body['state'] : undefined,
    error: typeof body['error'] === 'string' ? body['error'] : undefined,
  });
});

// POST /auth/logout – revoke session and clear cookies.
// Logout is a state change: POST only, protected by the global
// cross-site mutation check in index.ts.
authRoutes.post('/logout', async (c) => {
  const accessToken = readAuthCookie(c, accessCookieName);
  const refreshToken = readAuthCookie(c, refreshCookieName);
  // Clear this browser even if database/outbox availability prevents a safe
  // server-side revocation. The unavailable response must not claim success.
  clearAuthCookie(c, accessCookieName);
  clearAuthCookie(c, refreshCookieName);
  await revokeAuthSessions(c.env, { accessToken, refreshToken }, c);
  return c.redirect('/auth/login');
});

authRoutes.get('/logout', (c) => c.text('Method Not Allowed', 405));

// POST /auth/refresh – programmatic silent refresh (JSON)
authRoutes.post('/refresh', async (c) => {
  const refreshToken = readAuthCookie(c, refreshCookieName);
  if (!refreshToken) {
    await recordAuthDenial(c, 'auth.refresh', { reason: 'no_refresh_token' });
    return c.json({ error: 'no_refresh_token' }, 401);
  }

  const rotated = await rotateAuthSession(c.env, refreshToken, sessionIdleTtl(c.env), c);
  if (!rotated.ok) {
    // Denials remain supplementary authentication events. Successful rotation
    // and grace access already have durable evidence in the session service.
    await recordAuthDenial(c, 'auth.refresh', { reason: rotated.error });
    return c.json({ error: rotated.error }, 401);
  }

  // Opportunistic hygiene: purge expired sessions without blocking the response.
  c.executionCtx.waitUntil(maintainSessionHygiene(c.env, Number(rotated.accessPayload.sub)));

  setAuthCookie(c, accessCookieName, rotated.accessToken, ACCESS_TOKEN_TTL);
  if (rotated.refreshToken) {
    setAuthCookie(c, refreshCookieName, rotated.refreshToken, REFRESH_TOKEN_TTL);
  }

  return c.json({ ok: true, expires_in: ACCESS_TOKEN_TTL });
});
