import type { Env } from '../../../types';
import type { InitialRoleIdentity } from './initial-user-roles';

export interface ProvisioningIdentity extends InitialRoleIdentity {
  tenantId?: string;
  objectId?: string;
}
export interface PendingUser {
  id: number;
  email: string;
  name: string;
  roles: string;
  provider: string;
  provider_user_id: string;
  tenant_id: string;
  expires_at: string | null;
}

export const GUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export class PendingMismatch extends Error {}

export function matchesPending(env: Env, row: PendingUser, identity: ProvisioningIdentity): boolean {
  if (row.email.toLowerCase() !== identity.email.trim().toLowerCase()) return false;
  if (row.provider !== 'any' && row.provider !== identity.provider) return false;
  if (identity.provider === 'microsoft') {
    if (row.provider !== 'microsoft' || !identity.tenantId || !GUID.test(identity.tenantId)) return false;
    if (row.tenant_id && row.tenant_id !== identity.tenantId) return false;
    if (row.provider_user_id) return GUID.test(row.provider_user_id) && row.provider_user_id === identity.objectId;
    // Never grant roles from a cross-tenant email match alone.
    return !!row.tenant_id && env.MICROSOFT_PENDING_EMAIL === 'true' && !row.roles.split(',').includes('admin');
  }
  if (!['google', 'github', 'apple'].includes(identity.provider)) return false;
  if (row.provider_user_id) return row.provider === identity.provider && row.provider_user_id === identity.providerUserId;
  return identity.emailVerified === true && !row.roles.split(',').includes('admin');
}

export const OPEN_GRANT = 'claimed_at IS NULL AND revoked_at IS NULL';
export const SELECTOR = `(email = ? OR (provider = ? AND (tenant_id = '' OR tenant_id = ?) AND provider_user_id <> '' AND provider_user_id = ?))`;

export async function pendingGrant(env: Env, identity: ProvisioningIdentity) {
  const selector = [identity.email.trim(), identity.provider, identity.tenantId ?? '',
    identity.provider === 'microsoft' ? identity.objectId ?? '' : identity.providerUserId];
  const { results } = await env.DB.prepare(`SELECT *, expires_at <= CURRENT_TIMESTAMP AS expired
    FROM pending_users WHERE ${OPEN_GRANT} AND ${SELECTOR} LIMIT 2`).bind(...selector).all<PendingUser & { expired: number }>();
  const grant = results[0];
  if (grant && (results.length !== 1 || grant.expired || !matchesPending(env, grant, identity))) throw new PendingMismatch();
  return { grant, selector };
}
