import type { AppContext } from '../../../core/http/context';
import type { Env } from '../../../types';
import { GUID, OPEN_GRANT } from '../../../core/auth/accounts/pending-users';
import { allRoleOptions } from '../../../core/auth/access/role-options';
import { auditUnavailable, flushReadAudit, recordTableReads } from '../../../core/compliance/audit/access-log';
import { mutationAuditEvidence } from '../../../core/compliance/audit/receipts';
import { safeRoleAuditValue } from '../../../core/compliance/audit/role-mutation-sql';
import { abortIf } from '../../../core/db/transaction-guard';
import { notice } from '../../../core/http/notice';
import { accessMutationClass, accessMutationUnavailable, authorizeAccessMutation } from '../mutation-audit';

const columns = ['email', 'name', 'roles', 'provider', 'provider_user_id', 'tenant_id', 'expires_at'];
const providers = ['any', 'google', 'github', 'apple', 'microsoft'];
class InvalidImport extends Error {}

// One physical line per record. Accept quoted commas and doubled quotes.
function fields(line: string): string[] {
  const values: string[] = [];
  const field = /(?:"((?:[^"]|"")*)"|([^",]*)),/y;
  const input = line + ',';
  while (field.lastIndex < input.length) {
    const match = field.exec(input);
    if (!match || values.length >= columns.length) throw new InvalidImport('Invalid CSV fields or quoting.');
    values.push((match[1]?.replace(/""/g, '"') ?? match[2]).trim());
  }
  return values;
}

function csvRows(csv: string) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const keys = fields(header);
  if (!keys.includes('email') || !keys.includes('roles') || keys.some(k => !columns.includes(k))
      || new Set(keys).size !== keys.length || !lines.length || lines.length > 500) {
    throw new InvalidImport('Use email and roles headers and 1–500 records.');
  }
  return lines.map((line, i) => {
    const values = fields(line);
    if (values.length !== keys.length) throw new InvalidImport(`Check CSV row ${i + 2}.`);
    return Object.fromEntries(keys.map((key, index) => [key, values[index]]));
  });
}

async function importRows(form: FormData, env: Env, allowed: Set<string>) {
  const file = form.get('csv');
  if (file && typeof file !== 'string' && file.name && !file.size) throw new InvalidImport('The CSV is empty.');
  if (file && typeof file !== 'string' && file.size > 512000) throw new InvalidImport('CSV exceeds 500 KiB.');
  const rows = file && typeof file !== 'string' && file.size ? csvRows(await file.text())
    : [Object.fromEntries(columns.map(key => [key, String(form.get(key) ?? '').trim()]))];
  const emails = new Set<string>();
  const ids = new Set<string>();
  return rows.map((row, i) => {
    const fail = (reason: string): never => { throw new InvalidImport(`Record ${i + 1}. ${reason}`); };
    const email = row.email.toLowerCase();
    const name = row.name ?? '';
    const provider = (row.provider || String(form.get('provider') || 'any')).toLowerCase();
    const roles = [...new Set(row.roles.split(',').map((s: string) => s.trim()))].join(',');
    let id = row.provider_user_id ?? '';
    let tenant = (row.tenant_id ?? '').toLowerCase();
    if (!/^[^@\s*,]+@[^@\s*,]+$/.test(email) || email.length > 254 || name.length > 200 || emails.has(email)) fail('Invalid or repeated email or oversized name.');
    if (!providers.includes(provider) || !safeRoleAuditValue(roles) || roles.split(',').some(r => !allowed.has(r))) fail('Unknown provider or role.');
    if (!id && roles.split(',').includes('admin')) fail('Administrator requires a provider ID.');
    if (id && (provider === 'any' || id.length > 255 || /\s/.test(id) || (provider === 'github' && !/^\d+$/.test(id)))) fail('Check provider and ID.');
    if (tenant && provider !== 'microsoft') fail('Tenant ID is only for Microsoft.');
    if (provider === 'microsoft') {
      if (!tenant) tenant = String(form.get('tenant_id') ?? '').trim().toLowerCase();
      const configured = env.MICROSOFT_TENANT?.trim().toLowerCase() ?? '';
      if (GUID.test(configured)) {
        if (tenant && tenant !== configured) fail('Tenant differs from the configured Microsoft tenant.');
        tenant = configured;
      }
      id = id.toLowerCase();
      if ((tenant && !GUID.test(tenant)) || (id && !GUID.test(id))) fail('Microsoft IDs must be GUIDs.');
      if (!id && (!tenant || env.MICROSOFT_PENDING_EMAIL !== 'true')) {
        fail('Provide an Entra object ID or a tenant GUID with tenant-scoped email matching enabled.');
      }
    }
    if (id && ids.has(provider + ':' + id)) fail('Repeated provider ID.');
    emails.add(email);
    ids.add(provider + ':' + id);
    const expires = row.expires_at || null;
    if (expires && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || !(Date.parse(expires) > Date.now())
      || new Date(expires).toISOString().slice(0, 10) !== expires)) fail('Use a future expiry date (YYYY-MM-DD UTC).');
    return { email, name, provider, roles, id, tenant, expires };
  });
}

export async function pendingPanel(c: AppContext) {
  const rows = await c.env.DB.prepare(`SELECT id, email, provider, roles, expires_at,
    tenant_id <> '' AS tenantPinned, provider_user_id <> '' AS pinned, expires_at <= CURRENT_TIMESTAMP AS expired
    FROM pending_users WHERE ${OPEN_GRANT} ORDER BY email`).all<{ id: number }>();
  recordTableReads('user.pending-list', 'pending_users', rows.results.map(r => r.id));
  return { provision: true, pending: rows.results };
}

export async function changePending(c: AppContext) {
  const { authorization, refused } = await authorizeAccessMutation(c, 'users:manage');
  if (refused) return refused;
  if (!authorization.admin) return c.text('Forbidden', 403);
  const classification = await accessMutationClass(c.env, ['pending_users', 'users', 'login_accounts', 'roles', 'role_permissions']);
  if (!classification) return auditUnavailable(c);
  const db = c.env.DB;
  const back = async (message: string, error = false) =>
    c.redirect('/admin/users?' + await notice(c, message, error ? 'error' : 'flash') + '#pending');
  const form = await c.req.formData();
  const revoke = Number(form.get('revoke'));
  const batch = crypto.randomUUID();
  const writes = [authorization.guard()];
  let count = 1;
  if (revoke) {
    if (!Number.isSafeInteger(revoke) || !await db.prepare(`SELECT id FROM pending_users WHERE id = ? AND ${OPEN_GRANT}`).bind(revoke).first()) {
      return back('Pending entry unavailable.', true);
    }
    writes.push(db.prepare(`UPDATE pending_users SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND ${OPEN_GRANT}`).bind(revoke));
  } else {
    let rows;
    try {
      rows = await importRows(form, c.env, new Set((await allRoleOptions(c.env)).map(r => r.name)));
    } catch (error) {
      if (error instanceof InvalidImport) return back(error.message, true);
      throw error;
    }
    count = rows.length;
    const input = JSON.stringify(rows);
    const conflict = `SELECT 1 FROM json_each(?) j WHERE
      EXISTS (SELECT 1 FROM users WHERE email = j.value ->> '$.email' COLLATE NOCASE)
      OR EXISTS (SELECT 1 FROM login_accounts WHERE email = j.value ->> '$.email' COLLATE NOCASE
        AND (login_mode <> 'individual' OR disabled_at IS NOT NULL))
      OR EXISTS (SELECT 1 FROM pending_users WHERE ${OPEN_GRANT} AND
        (email = j.value ->> '$.email' OR (provider_user_id <> '' AND provider_user_id = j.value ->> '$.id'
          AND provider = j.value ->> '$.provider' AND (tenant_id = '' OR j.value ->> '$.tenant' = '' OR tenant_id = j.value ->> '$.tenant'))))`;
    if (await db.prepare(conflict).bind(input).first()) return back('Existing account or pending grant. No records imported.', true);
    writes.push(abortIf(c.env, `EXISTS (${conflict})`, [input]),
      db.prepare(`INSERT INTO pending_users (batch_id, email, name, provider, provider_user_id, tenant_id, roles, expires_at)
        SELECT ?, value ->> '$.email', value ->> '$.name', value ->> '$.provider', value ->> '$.id',
          value ->> '$.tenant', value ->> '$.roles', value ->> '$.expires' FROM json_each(?)`).bind(batch, input));
  }
  const blocked = await flushReadAudit(c);
  if (blocked) return blocked;
  const evidence = mutationAuditEvidence(c, { action: revoke ? 'user.pending-revoke' : 'user.pending-import',
    entityType: 'pending_users', entityId: revoke || batch, detail: { count } },
  classification.dataClass, { policy: classification.policy });
  try {
    await db.batch([...writes, abortIf(c.env, 'changes() <> ?', [count]), evidence.write, evidence.guard]);
  } catch {
    return accessMutationUnavailable(c);
  }
  return back(revoke ? 'Pending grant revoked.' : `Added ${count} pending user(s).`);
}
