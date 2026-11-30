import type { Env } from '../../../types';
import { ipMatchesAllowlist, storedIpAllowlist } from '../../security/ip-allowlist';
import { splitRoles } from './roles';

/** Combine restricted roles. Empty lists contribute no addresses; when every
 * role is unrestricted the combined list is empty and access remains unrestricted.
 * Decode every stored list before matching, so one matching role cannot hide a
 * malformed policy. A role edit can supply its already-validated replacement
 * alongside the stored lists for the other roles.
 */
export function ipMatchesRoleAllowlists(
  ip: string | null,
  roles: readonly { ip_allowlist: string }[],
  proposedAllowlist: readonly string[] = [],
): boolean {
  const storedEntries = roles.flatMap(role => storedIpAllowlist(role.ip_allowlist));
  return ipMatchesAllowlist(ip, [...storedEntries, ...proposedAllowlist]);
}

export class IpAccessUnavailableError extends Error {
  constructor() { super('IP access policy unavailable'); }
}

/** Fresh policy on every protected request, including existing sessions.
 * Any restricted role may allow the IP; unrestricted roles cannot bypass restrictions.
 * Missing IPs fail closed for restricted accounts; malformed policies throw.
 */
export async function accountIpAllowed(env: Env, userId: string | number, ip: string | null): Promise<boolean> {
  try { return await readAccountIpAllowed(env, userId, ip); }
  catch { throw new IpAccessUnavailableError(); }
}

async function readAccountIpAllowed(env: Env, userId: string | number, ip: string | null): Promise<boolean> {
  const user = await env.DB.prepare('SELECT role, ip_unrestricted FROM users WHERE id = ?').bind(userId)
    .first<{ role: string; ip_unrestricted: number }>();
  if (!user) return false;
  if (user.ip_unrestricted === 1) return true;
  const roles = splitRoles(user.role);
  const rows = await env.DB.prepare('SELECT ip_allowlist FROM roles WHERE name IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(roles)).all<{ ip_allowlist: string }>();
  return ipMatchesRoleAllowlists(ip, rows.results);
}
