// Service grants issued from the Edit Plugin screen (Security §5).
//
// A plugin's manifest lists its unattended jobs and what each one needs. An
// administrator allows a job; the CMS then makes its token, keeps only the
// digest and the approved scope, and sends the token to the plugin over the
// signed tenant settings route. Nobody sees or copies it.
//
// The digest is stored before the token is sent. If the plugin's answer is
// lost it may already hold the new token, so both the new and the previous one
// keep working until a delivery is confirmed.
//
// Cron renews a grant whose scope has not changed, well before it expires. It
// never widens one: a changed job, plugin address or origin waits for an
// administrator, as does a revoked or expired grant.
import type { AppContext } from '../../core/http/context';
import type { Env } from '../../types';
import { userCan } from '../../core/auth/access/permissions';
import { contextActor } from '../../core/compliance/audit/envelope';
import { recordPolicyDenial } from '../../core/compliance/audit/denials';
import { flushReadAudit, recordTableReads } from '../../core/compliance/audit/access-log';
import { attributedMutationAuditEvidence } from '../../core/compliance/audit/receipts';
import { abortIf } from '../../core/db/transaction-guard';
import { fingerprint, guard, snapshot, type Row } from '../../core/db/bounded-mutation';
import { approvedCapabilities, REVEAL } from './capabilities';
import { auditPluginManagement } from './disclosure-audit';
import { pluginTenantId } from './proxy';
import { clearManifestCache, getPlugins, PLUGIN_ORIGIN, PLUGIN_PREFIX } from './registry';
import { beginPluginRegistryMutation, beginSystemPluginRegistryMutation, capturePluginMutationContext } from './registration-evidence';
import { configuredGrants } from './service-grant';
import { pluginHeaders } from './transport';
import type { AuditActor } from '../../core/compliance/audit/types';
import type { MutationPlan, DecideTools } from '../../core/compliance/evidence/audited-mutation/contracts';
import type { PluginManifest, PluginRecord, PluginServiceJob, ResolvedPlugin } from './types';

const TABLE = 'plugin_service_grants';
const FIELDS = ['id', 'plugin_row_id', 'plugin_id', 'url', 'tenant', 'job', 'sha256', 'policy', 'expires', 'confirmed', 'approved_by', 'created_at'];
const DAY = 86_400;
const LIFETIME = 90 * DAY;
const WARNING = 14 * DAY;
/** Cron renews this long before expiry, so the warning only shows when that keeps failing. */
const RENEW = 30 * DAY;
const ACTOR: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'system:service-renewal' };
/** How long the previous token works after a renewal: a plugin may cache its settings for five minutes. */
const OVERLAP = 600;

interface GrantRow { id: number; plugin_id: string; url: string; tenant: string; job: string; policy: string; expires: number; confirmed: number; approved_by: string }
const now = () => Math.floor(Date.now() / 1000);
const jobsOf = (manifest: PluginManifest | undefined) => manifest?.serviceJobs ?? [];

/** The part of a grant the job decides. Order in the manifest does not matter. */
function policyOf(job: PluginServiceJob): string {
  const sorted = (values: string[] | undefined) => values?.length ? [...values].sort() : undefined;
  const types = sorted(job.types);
  return JSON.stringify({ actions: sorted(job.actions), types, wholeTypes: types, prefixes: sorted(job.prefixes),
    reveal: sorted(job.reveal), destination: job.destination });
}

/** The job and a digest of what was shown, so approving it cannot approve what the plugin serves a moment later. */
async function jobKey(job: PluginServiceJob): Promise<string> {
  return `${job.job}#${(await fingerprint(JSON.stringify([job.token, policyOf(job)]))).slice(0, 32)}`;
}

const current = (row: GrantRow, plugin: ResolvedPlugin, tenant: string) =>
  row.plugin_id === plugin.manifest.id && row.url === plugin.binding && row.tenant === tenant && row.expires > now();

/** Sets or clears one token at the plugin. True only when the plugin confirms it. */
async function deliver(env: Env, plugin: ResolvedPlugin, name: string, token: string | null): Promise<boolean> {
  try {
    const headers = pluginHeaders(plugin.apiSecret || plugin.secret, pluginTenantId(env), new Headers({ 'content-type': 'application/json' }));
    const response = await plugin.fetcher.fetch(`${PLUGIN_ORIGIN}${PLUGIN_PREFIX}/tenants/config`, {
      method: 'PUT', headers, body: JSON.stringify({ vars: { [name]: token }, clear: token === null ? [name] : [] }),
    });
    const body = await response.json<{ configured?: unknown }>().catch(() => null);
    return response.ok && Array.isArray(body?.configured) && body.configured.includes(name) === (token !== null);
  } catch {
    console.error('Plugin service token delivery failed', { plugin: plugin.manifest.id });
    return false;
  }
}

export type ServiceGrantResult = 'missing' | 'unreachable' | 'invalid' | 'denied' | 'fetch-failed' | 'approved';

/** Allows a job, or renews a grant whose scope has not changed. */
export async function issueServiceGrant(c: AppContext, id: number, key: string, renew = false): Promise<ServiceGrantResult> {
  clearManifestCache();
  const plugin = (await getPlugins(c.env)).find((candidate) => candidate.registration?.id === id);
  if (!plugin) return 'unreachable';
  const tenant = pluginTenantId(c.env);
  let job: PluginServiceJob | undefined;
  for (const candidate of jobsOf(plugin.manifest)) if (await jobKey(candidate) === key) job = candidate;
  if (!job || !tenant || !(plugin.apiSecret || plugin.secret)) return 'invalid';
  if (job.reveal?.length && !await userCan(c, 'pii:reveal')) {
    await recordPolicyDenial(c, 'grant_exceeds_authority');
    return 'denied';
  }
  return send(c.env, plugin, job, { renew, actor: contextActor(c), approver: c.get('user').email,
    begin: () => beginPluginRegistryMutation(c, () => new Error('Service grant change unavailable')) });
}

/** Renews one grant that is due. Returns a line for the log when it tried. */
export async function renewServiceGrants(env: Env): Promise<string | null> {
  const { results } = await env.DB.prepare(`SELECT plugin_row_id, job FROM ${TABLE} GROUP BY plugin_row_id, job
    HAVING MAX(CASE WHEN confirmed=1 THEN expires END) BETWEEN unixepoch()+1 AND unixepoch()+? AND MAX(created_at) <= datetime('now','-1 day')
    ORDER BY MAX(CASE WHEN confirmed=1 THEN expires END)`).bind(RENEW).all<{ plugin_row_id: number; job: string }>();
  if (!results.length || !pluginTenantId(env)) return null;
  const plugins = await getPlugins(env);
  for (const due of results) {
    const plugin = plugins.find((candidate) => candidate.registration?.id === due.plugin_row_id);
    const job = jobsOf(plugin?.manifest).find((candidate) => candidate.job === due.job);
    if (!plugin || !job || !(plugin.apiSecret || plugin.secret)) continue;
    const result = await send(env, plugin, job, { renew: true, actor: ACTOR, begin: () => beginSystemPluginRegistryMutation(env, ACTOR) });
    // `invalid`: the scope or address changed. An administrator has to look at it.
    if (result !== 'invalid') return `service token of ${plugin.manifest.id}/${job.job}: ${result === 'approved' ? 'renewed' : 'the plugin did not confirm the new one, next try in a day'}`;
  }
  return null;
}

interface Issuer {
  renew: boolean;
  actor: AuditActor;
  /** Who allows it. Absent when cron renews: the earlier approval still stands. */
  approver?: string;
  begin(): Promise<{ rows: { plugins: Row[] }; commit(decide: (rows: unknown, tools: DecideTools) => Promise<MutationPlan | null>): Promise<unknown> }>;
}

async function send(env: Env, plugin: ResolvedPlugin, job: PluginServiceJob, issuer: Issuer): Promise<ServiceGrantResult> {
  const { renew } = issuer;
  const id = plugin.registration!.id;
  const tenant = pluginTenantId(env);
  const policy = policyOf(job);
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  const sha256 = await fingerprint(token);
  const expires = now() + LIFETIME;
  const begin = async () => {
    const mutation = await issuer.begin();
    const row = (mutation.rows.plugins as unknown as PluginRecord[]).find((candidate) => candidate.id === id);
    if (row?.uuid !== plugin.registration?.uuid || row?.url !== plugin.binding || !row?.enabled) throw new Error('Plugin registration changed');
    return mutation;
  };
  const jobRows = { table: TABLE, fields: FIELDS, where: 'plugin_row_id=? AND job=?', args: [id, job.job],
    read: { action: 'plugin.service-grant-read', kind: 'table' as const, key: TABLE, targetType: TABLE, id: (row: Row) => String(row.id) } };
  const evidence = (action: string, detail: object) => ({ entry: { action, entityType: 'plugin', entityId: plugin.registration!.uuid,
    detail: { id, job: job.job, expires, ...detail } } });

  await auditPluginManagement(env, plugin.manifest.id, 'service-token-write', issuer.actor);
  let allowed = true;
  await (await begin()).commit(async (_rows, tools) => {
    const [rows] = await tools.snapshot([jobRows], [['table', TABLE]]);
    const saved = rows as unknown as GrantRow[];
    const kept = saved.filter((row) => row.confirmed && row.policy === policy && current(row, plugin, tenant)).at(-1);
    allowed = !renew || !!kept;
    if (!allowed) return null;
    const cutoff = now();
    return {
      writes: [
        { sql: `DELETE FROM ${TABLE} WHERE plugin_row_id=? AND job=? AND expires<=?`, args: [id, job.job, cutoff], changes: saved.filter((row) => row.expires <= cutoff).length },
        { sql: `INSERT INTO ${TABLE}(plugin_row_id,plugin_id,url,tenant,job,sha256,policy,expires,approved_by) VALUES (?,?,?,?,?,?,?,?,?)`,
          args: [id, plugin.manifest.id, plugin.binding, tenant, job.job, sha256, policy, expires, issuer.approver ?? kept!.approved_by] },
      ],
      evidence: evidence(renew ? 'plugin.service_job.renew' : 'plugin.service_job.approve', { scope: JSON.parse(policy) }),
      expect: [abortIf(env, `NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE sha256=? AND policy=? AND expires=? AND confirmed=0)`, [sha256, policy, expires])],
    };
  });
  if (!allowed) return 'invalid';
  if (!await deliver(env, plugin, job.token, token)) return 'fetch-failed';

  await (await begin()).commit(async (_rows, tools) => {
    const [rows] = await tools.snapshot([jobRows], [['table', TABLE]]);
    // Revoked while the token was on its way.
    if (!rows.some((row) => row.sha256 === sha256)) return null;
    const until = now() + OVERLAP;
    return {
      writes: [
        { sql: `UPDATE ${TABLE} SET confirmed=1 WHERE sha256=?`, args: [sha256] },
        { sql: `UPDATE ${TABLE} SET expires=? WHERE plugin_row_id=? AND job=? AND sha256<>? AND expires>?`, args: [until, id, job.job, sha256, until],
          changes: rows.filter((row) => row.sha256 !== sha256 && Number(row.expires) > until).length },
      ],
      evidence: evidence('plugin.service_job.deliver', {}),
      expect: [abortIf(env, `NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE sha256=? AND confirmed=1)`, [sha256])],
    };
  });
  return 'approved';
}

/** Ends every token issued here for a job at once, even while the plugin is
 * offline or other host changes are held back. */
export async function revokeServiceGrants(c: AppContext, id: number, job: string): Promise<'missing' | 'revoked'> {
  const base = await capturePluginMutationContext(c);
  const row = base.plugins.find((candidate) => candidate.id === id);
  if (!row) return 'missing';
  const where = 'plugin_row_id=? AND job=?', args = [id, job];
  const rows = await snapshot<Row>(c, TABLE, FIELDS, where, args);
  recordTableReads('plugin.service-grant-read', TABLE, rows.map((grant) => Number(grant.id)));
  if (rows.length) {
    const receipt = attributedMutationAuditEvidence(c.env, c.get('user'), { action: 'plugin.service_job.revoke', entityType: 'plugin', entityId: row.uuid,
      detail: { operation_id: crypto.randomUUID(), id, job, removed: rows.map((grant) => grant.id) } }, base.dataClass([TABLE]), base.policy, { context: c });
    if (await flushReadAudit(c)) throw new Error('Service grant read evidence unavailable');
    await c.env.DB.batch([...base.admission(), guard(c, TABLE, FIELDS, rows, where, args),
      c.env.DB.prepare(`DELETE FROM ${TABLE} WHERE ${where}`).bind(...args), abortIf(c.env, 'changes()<>?', [rows.length]),
      receipt.write, receipt.guard, ...base.finish()]);
  }
  // The token is already refused. Removing the plugin's copy is housekeeping.
  const plugin = (await getPlugins(c.env)).find((candidate) => candidate.registration?.id === id);
  const token = jobsOf(plugin?.manifest).find((candidate) => candidate.job === job)?.token;
  if (plugin && token && (plugin.apiSecret || plugin.secret)) {
    try {
      await auditPluginManagement(c.env, plugin.manifest.id, 'service-token-clear', contextActor(c), true);
      await deliver(c.env, plugin, token, null);
    } catch { console.error('Plugin service token could not be cleared', { plugin: plugin.manifest.id }); }
  }
  return 'revoked';
}

export interface ServiceJobView {
  job: string;
  label: string;
  /** `server`: allowed by the deployment secret PLUGIN_SERVICE_GRANTS instead. */
  status: 'none' | 'active' | 'expiring' | 'expired' | 'unconfirmed' | 'changed' | 'missing' | 'server' | 'removed';
  expires: string;
  key: string;
  canRenew: boolean;
  canRevoke: boolean;
  actions: string[];
  types: string[];
  prefixes: string[];
  reveal: string[];
  destination: string;
  /** Types it needs real details of that still wait for a `reveal:` approval. */
  revealPending: string[];
}

/** What the Edit Plugin screen shows. `configured` is null when the plugin did not say which settings it holds. */
export async function serviceJobViews(c: AppContext, row: PluginRecord, plugin: ResolvedPlugin | undefined, configured: string[] | null): Promise<ServiceJobView[]> {
  const { results } = await c.env.DB.prepare(`SELECT id,plugin_id,url,tenant,job,policy,expires,confirmed,approved_by FROM ${TABLE} WHERE plugin_row_id=? ORDER BY id DESC`)
    .bind(row.id).all<GrantRow>();
  recordTableReads('plugin.service-grant-read', TABLE, results.map((grant) => grant.id));
  const tenant = pluginTenantId(c.env);
  const revealed = plugin ? await approvedCapabilities(c.env, plugin.manifest.id) : new Set<string>();
  const iso = (seconds: number | undefined) => seconds ? new Date(seconds * 1000).toISOString() : '';
  const jobs = jobsOf(plugin?.manifest);
  const views = await Promise.all(jobs.map(async (job): Promise<ServiceJobView> => {
    const saved = results.filter((grant) => grant.job === job.job);
    const latest = saved[0];
    const held = configured === null || configured.includes(job.token);
    let status: ServiceJobView['status'] = 'none';
    let expires = latest?.expires;
    if (!latest) {
      const server = configured?.includes(job.token) ? configuredGrants(c.env).find((grant) => grant.job === job.job && grant.plugin === plugin!.manifest.id
        && grant.registration === row.uuid && grant.tenant === tenant && !grant.revoked && grant.expires > now()) : undefined;
      if (server) { status = 'server'; expires = server.expires; }
    } else if (latest.expires <= now()) status = 'expired';
    else if (!latest.confirmed) status = 'unconfirmed';
    else if (latest.policy !== policyOf(job) || !current(latest, plugin!, tenant)) status = 'changed';
    else if (!held) status = 'missing';
    else status = latest.expires <= now() + WARNING ? 'expiring' : 'active';
    return {
      job: job.job, label: job.label, status, expires: iso(expires), key: await jobKey(job),
      canRenew: status === 'active' || status === 'expiring', canRevoke: !!latest,
      actions: job.actions, types: job.types ?? [], prefixes: job.prefixes ?? [], reveal: job.reveal ?? [], destination: job.destination ?? '',
      revealPending: (job.reveal ?? []).filter((type) => !revealed.has(REVEAL + type)),
    };
  }));
  // Grants whose job the plugin no longer lists, or whose plugin is unreachable, can still be revoked.
  const names = new Set(jobs.map((job) => job.job));
  for (const grant of results) {
    if (names.has(grant.job) || grant.expires <= now()) continue;
    names.add(grant.job);
    views.push({ job: grant.job, label: grant.job, status: plugin ? 'removed' : 'active', expires: iso(grant.expires), key: '',
      canRenew: false, canRevoke: true, actions: [], types: [], prefixes: [], reveal: [], destination: '', revealPending: [] });
  }
  return views;
}

const PAGE_ACTIONS = ['page-read', 'page-create', 'page-update', 'page-delete', 'page-publish', 'place-hold'];
const FILE_ACTIONS = ['file-upload', 'file-delete'];

/** Manifest check for `serviceJobs`. `validToken` also refuses reserved and administrator-set names. */
export function validServiceJobs(value: unknown, validToken: (name: string) => boolean): value is PluginServiceJob[] {
  if (!Array.isArray(value) || value.length > 32) return false;
  const list = (items: unknown, test: (item: string) => boolean): items is string[] => Array.isArray(items) && items.length > 0 && items.length <= 64
    && new Set(items).size === items.length && items.every((item) => typeof item === 'string' && test(item));
  const text = (item: unknown) => typeof item === 'string' && !!item.trim() && item.length <= 200;
  const unique = (key: string) => new Set(value.map((job) => job?.[key])).size === value.length;
  return unique('job') && unique('token') && value.every((job) => {
    if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
    const { actions, types, prefixes, reveal, destination } = job;
    if (typeof job.job !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(job.job) || !text(job.label)) return false;
    if (typeof job.token !== 'string' || !validToken(job.token)) return false;
    if (!list(actions, (action) => [...PAGE_ACTIONS, ...FILE_ACTIONS].includes(action))) return false;
    const pages = actions.some((action) => PAGE_ACTIONS.includes(action)), files = actions.some((action) => FILE_ACTIONS.includes(action));
    if (pages ? !list(types, (type) => /^[\w.-]{1,128}$/.test(type)) : types !== undefined) return false;
    if (files ? !list(prefixes, (prefix) => prefix.endsWith('/') && prefix.length <= 1024) : prefixes !== undefined) return false;
    return actions.includes('page-read')
      ? list(reveal, (type) => types.includes(type)) && text(destination)
      : reveal === undefined && destination === undefined;
  });
}

/** The stored grant behind a token digest, for service-grant.ts. */
export type StoredGrant = { id: number; tenant: string; url: string; plugin_id: string; job: string; policy: string; expires: number };
export async function storedServiceGrant(env: Env, registrationId: number, sha256: string): Promise<StoredGrant | null> {
  return env.DB.prepare(`SELECT id,tenant,url,plugin_id,job,policy,expires FROM ${TABLE} WHERE sha256=? AND plugin_row_id=?`)
    .bind(sha256, registrationId).first<StoredGrant>();
}
