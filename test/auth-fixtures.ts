// Signed-in route fixtures include a real account and revocable session.
import { env } from 'cloudflare:workers';
import { signJWT as signRawJWT } from '../src/core/auth/sessions/jwt';
import { hashToken } from '../src/core/auth/sessions/jwt';
import { ADMIN_FORM_HEADER, formToken } from '../src/core/http/admin-form-token';
import { signActingToken } from '../src/features/plugins/acting-user';
import { pluginTenantId } from '../src/features/plugins/proxy';
export { hashToken } from '../src/core/auth/sessions/jwt';

export async function signJWT(payload: Parameters<typeof signRawJWT>[0], secret: string): Promise<string> {
  if (payload.type !== 'access' || payload.sid) return signRawJWT(payload, secret);
  const id = Number(payload.sub);
  await env.DB.prepare(
    `INSERT INTO users (id, oauth_id, email, name, role) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET role=excluded.role, name=excluded.name`,
  ).bind(id, `fixture:${id}`, payload.email, payload.name, payload.role).run();
  const row = await env.DB.prepare("INSERT INTO sessions (user_id, refresh_token_hash, expires_at) VALUES (?, ?, datetime('now', '+7 days')) RETURNING id")
    .bind(id, await hashToken(crypto.randomUUID())).first<{ id: number }>();
  if (!row) throw new Error('Fixture session creation failed');
  const sid = row.id;
  return signRawJWT({ ...payload, sid: String(sid) }, secret);
}

/** Request headers of an approval form submitted from the CMS's own page. */
export async function formAuth(cookie: string): Promise<Record<string, string>> {
  const claims = JSON.parse(atob(/access_token=[^.;]+\.([^.;]+)/.exec(cookie)![1].replace(/-/g, '+').replace(/_/g, '/'))) as { sub: string; sid?: string };
  return { Cookie: cookie, [ADMIN_FORM_HEADER]: await formToken(env, claims) };
}

/** Headers of a plugin that forwards the signed user it was given. */
export async function actingAs(pluginId: string, userId: string | number): Promise<Record<string, string>> {
  const token = await signActingToken(env, { tenantId: pluginTenantId(env), pluginId, userId });
  return { 'x-acting-user-id': String(userId), 'x-acting-user-token': token! };
}
