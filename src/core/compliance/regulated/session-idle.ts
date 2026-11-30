// Token lifetimes and the session idle-timeout parser.
//
// Lives below core/auth because the regulated profile has to validate
// SESSION_IDLE_TTL too; auth/sessions/sessions.ts re-exports all three.

export const ACCESS_TOKEN_TTL = 15 * 60;        // 15 minutes
export const REFRESH_TOKEN_TTL = 7 * 24 * 3600; // 7 days

/**
 * Inactivity is observed when the access token is refreshed, because that is
 * the only moment a request writes to the session row. Requests made inside an
 * access token's lifetime are invisible to the database, so the idle window
 * cannot be shorter than ACCESS_TOKEN_TTL without ending sessions that are
 * actively in use. The consequence at the floor is conservative rather than
 * permissive: a session can be refused up to ACCESS_TOKEN_TTL before its
 * nominal deadline, never after it.
 *
 * Only a refresh made on behalf of a person moves `last_activity_at`, and only
 * to when that person last acted (see activityAge). A refresh triggered by a
 * request carrying BACKGROUND_HEADER (the admin keepalive with no interaction
 * since its last report, presence polling) rotates the token but leaves the
 * idle deadline where it was.
 */
export function parseSessionIdleTtl(value: string | undefined): number | null {
  if (!/^\d{1,8}$/.test(value ?? '')) return null;
  const seconds = Number(value);
  return seconds >= ACCESS_TOKEN_TTL && seconds <= REFRESH_TOKEN_TTL ? seconds : null;
}
