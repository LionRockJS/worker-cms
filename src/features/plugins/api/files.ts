// Authenticated file storage for plugins that opt into declared prefixes.
//
// The host owns MEDIA_BUCKET, so a multi-tenant plugin must not bind that
// bucket directly. The plugin authenticates with its own /__cms credential and
// this Worker writes to the bucket belonging to the CMS that received the
// request. A plugin can only address prefixes declared in its manifest and
// explicitly approved by a CMS administrator; the API has no theme-specific
// behavior.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, Variables } from '../../../types';
import { authenticatePlugin } from './auth';
import { listFilePrefixApprovals } from '../file-prefixes';
import { includeClassification, labelFile } from '../../../core/compliance/classification/labels';
import { resolveDataClasses } from '../../../core/compliance/classification/resolve';
import { auditReads, auditUnavailable } from '../../../core/compliance/audit/access-log';
import type { PendingRead } from '../../../core/compliance/audit/types';
import { inventoried } from '../../../core/compliance/regulated/profile';
import { actingUserId } from './create';
import { serviceGrant } from '../service-grant';
import { currentActingUser } from '../acting-user';
import { beginFileDeletion, registrationScope } from '../operation-receipts';
import { timingSafeEqualStr } from '../../../core/http/crypto';
import { maxUploadBytes } from '../../../core/http/body-limit';
import { scanUpload } from '../../../core/security/upload-scan';
import { classFor, isDataClass, strongestClass } from '../../../core/compliance/classification/model';
import { classificationPolicyFailureSql } from '../../../core/compliance/classification/guards';
import { writeBackgroundAuditRows } from '../../../core/compliance/audit/writers';
import { mutationRow } from '../../../core/compliance/audit/envelope';
import { regulatedWritesBlocked } from '../../../core/compliance/regulated/writes';

export const filesApiRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

type FilesContext = Context<{ Bindings: Env; Variables: Variables }>;

const MAX_PATH_BYTES = 1024;
const MAX_LIST_LIMIT = 1000;
const NO_STORE = { 'cache-control': 'no-store' } as const;

function unavailable(c: FilesContext): Response {
  return c.json({ error: 'file_storage_unavailable' }, 501, NO_STORE);
}

function denied(c: FilesContext): Response {
  return c.json({ error: 'file_storage_not_enabled' }, 403, NO_STORE);
}

function notApproved(c: FilesContext): Response {
  return c.json({ error: 'file_storage_not_approved' }, 403, NO_STORE);
}

/** Null while another upload or deletion of the key is running. An interrupted
 * one gives the key back when its lease expires. */
async function leaseFile(env: Env, key: string): Promise<(() => Promise<void>) | null> {
  const owner = crypto.randomUUID();
  const claim = await env.DB.prepare(`INSERT INTO plugin_file_leases (file_key, owner, expires)
    VALUES (?, ?, unixepoch()+300) ON CONFLICT(file_key) DO UPDATE SET
    owner=excluded.owner, expires=excluded.expires WHERE expires<=unixepoch() RETURNING owner`).bind(key, owner).first();
  if (!claim) return null;
  return async () => {
    await env.DB.prepare('DELETE FROM plugin_file_leases WHERE file_key=? AND owner=?').bind(key, owner).run()
      .catch(() => console.error('A file lease was not released and will expire'));
  };
}

function normalizePath(raw: string, allowTrailingSlash = false): string | null {
  const path = raw.trim().replace(/^\/+/, '');
  if (!path || path.includes('\\') || path.includes('//') || (!allowTrailingSlash && path.endsWith('/'))) return null;
  const segments = path.split('/');
  if (segments.some((segment, index) => (
    segment === '.'
    || segment === '..'
    || (!segment && !(allowTrailingSlash && index === segments.length - 1))
  ))) return null;
  if (new TextEncoder().encode(path).byteLength > MAX_PATH_BYTES) return null;
  return path;
}

function isAllowedPath(path: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => path.startsWith(prefix));
}

function validateKey(raw: string, prefixes: string[]): string | null {
  const key = normalizePath(raw);
  return key && isAllowedPath(key, prefixes) ? key : null;
}

function validatePrefix(raw: string, prefixes: string[]): string | null {
  const prefix = normalizePath(raw, true);
  return prefix && isAllowedPath(prefix, prefixes) ? prefix : null;
}

function objectHeaders(object: R2Object): Headers {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('cache-control', 'no-store');
  headers.set('etag', object.httpEtag);
  const stored = object.customMetadata?.cmsClassification;
  if (isDataClass(stored)) includeClassification(stored);
  labelFile(headers, object.key);
  return headers;
}

function contentLength(request: Request): number | null {
  const value = request.headers.get('content-length');
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : -1;
}

async function authenticateFiles(c: FilesContext) {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;
  const declaredPrefixes = auth.plugin.manifest.filePrefixes ?? [];
  if (declaredPrefixes.length === 0) return denied(c);
  const approvals = await listFilePrefixApprovals(c.env.DB, auth.plugin.manifest.id);
  const approvedPrefixes = new Set(approvals.map((approval) => approval.prefix));
  const prefixes = declaredPrefixes.filter((prefix) => approvedPrefixes.has(prefix));
  if (prefixes.length === 0) return notApproved(c);
  if (!c.env.MEDIA_BUCKET) return unavailable(c);
  return { auth, prefixes, bucket: c.env.MEDIA_BUCKET };
}

function listOptions(
  c: FilesContext,
  prefixes: string[],
): { prefix: string; delimiter?: string; limit: number; cursor?: string } | Response {
  const prefix = validatePrefix(c.req.query('prefix') || prefixes[0], prefixes);
  if (!prefix) return c.json({ error: 'invalid_prefix' }, 400, NO_STORE);

  const delimiter = c.req.query('delimiter');
  if (delimiter && delimiter !== '/') return c.json({ error: 'invalid_delimiter' }, 400, NO_STORE);

  const rawLimit = c.req.query('limit');
  const parsedLimit = rawLimit ? Number(rawLimit) : MAX_LIST_LIMIT;
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_LIST_LIMIT) {
    return c.json({ error: 'invalid_limit' }, 400, NO_STORE);
  }

  const cursor = c.req.query('cursor') || undefined;
  return {
    prefix,
    ...(delimiter ? { delimiter } : {}),
    limit: parsedLimit,
    ...(cursor ? { cursor } : {}),
  };
}

async function signFileCursor(
  secret: string,
  binding: { pluginId: string; prefix: string; delimiter: string; limit: number; prefixes: string[] },
  rawCursor: string,
): Promise<string> {
  const payload = btoa(JSON.stringify({ c: rawCursor })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`files-cursor:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const input = JSON.stringify([binding.pluginId, binding.prefix, binding.delimiter, binding.limit, [...binding.prefixes].sort(), payload]);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  const sig = btoa(String.fromCharCode(...new Uint8Array(mac))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `v1.${payload}.${sig}`;
}

async function verifyFileCursor(
  secret: string,
  binding: { pluginId: string; prefix: string; delimiter: string; limit: number; prefixes: string[] },
  token: string,
): Promise<string | null> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return null;
  const [, payload, sig] = parts;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`files-cursor:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const input = JSON.stringify([binding.pluginId, binding.prefix, binding.delimiter, binding.limit, [...binding.prefixes].sort(), payload]);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (payload.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as { c?: unknown };
    return typeof parsed.c === 'string' && parsed.c ? parsed.c : null;
  } catch {
    return null;
  }
}

/** Classify every returned key (including nested delimiter prefixes), grouped
 * by policy prefix to keep a large listing's audit batch bounded. */
async function auditFiles(c: FilesContext, pluginId: string, action: string, keys: string[]): Promise<Response | null> {
  try {
    const classes = await resolveDataClasses(c.env);
    if (!classes.ok) return auditUnavailable(c);
    const userId = actingUserId(c);
    const actor = { userId: userId === null ? null : String(userId), roles: null, sessionSid: null, via: pluginId };
    const groups = new Map<string, string[]>();
    for (const key of keys) {
      if (!inventoried(c.env, 'media_prefix', key)) return auditUnavailable(c);
      const prefix = classes.prefixes.find((entry) => key.startsWith(entry.key));
      if (!prefix) continue;
      const ids = groups.get(prefix.key) ?? [];
      ids.push(key);
      groups.set(prefix.key, ids);
    }
    const reads: PendingRead[] = [...groups].map(([key, ids]) => ({
      action, kind: 'media_prefix', key, targetType: 'media',
      ids, count: ids.length, actor,
    }));
    // A contributor can itself be classified independently of its file paths.
    if (classes.exact.has(`plugin:${pluginId}`)) reads.push({
      action, kind: 'plugin', key: pluginId, targetType: 'media',
      ids: keys, count: keys.length, actor,
    });
    await auditReads(c, reads);
    return null;
  } catch (error) {
    console.error('private file audit unavailable', error);
    return auditUnavailable(c);
  }
}

async function headFile(c: FilesContext): Promise<Response> {
  const access = await authenticateFiles(c);
  if (access instanceof Response) return access;
  const key = validateKey(c.req.query('key') || '', access.prefixes);
  if (!key) return c.json({ error: 'invalid_key' }, 400, NO_STORE);
  const object = await access.bucket.head(key);
  if (!object) return c.notFound();
  const refused = await auditFiles(c, access.auth.pluginId, 'media.head', [key]);
  if (refused) return refused;
  return new Response(null, { headers: objectHeaders(object) });
}

filesApiRoutes.get('/files', async (c) => {
  // Hono dispatches HEAD through GET; keep metadata handling body-free.
  if (c.req.method === 'HEAD') return headFile(c);
  const access = await authenticateFiles(c);
  if (access instanceof Response) return access;


  const keyParam = c.req.query('key');
  if (keyParam !== undefined) {
    if (c.req.query('prefix') || c.req.query('delimiter') || c.req.query('cursor') || c.req.query('limit')) {
      return c.json({ error: 'conflicting_query' }, 400, NO_STORE);
    }
    const key = validateKey(keyParam, access.prefixes);
    if (!key) return c.json({ error: 'invalid_key' }, 400, NO_STORE);
    const object = await access.bucket.get(key);
    if (!object) return c.notFound();
    const refused = await auditFiles(c, access.auth.pluginId, 'media.read', [key]);
    if (refused) { await object.body.cancel(); return refused; }
    return new Response(object.body, { headers: objectHeaders(object) });
  }

  const options = listOptions(c, access.prefixes);
  if (options instanceof Response) return options;
  const cursorSecret = c.env.JWT_SECRET || access.auth.plugin.apiSecret || '';
  const cursorBinding = {
    pluginId: registrationScope(c.env, access.auth),
    prefix: options.prefix,
    delimiter: options.delimiter ?? '',
    limit: options.limit,
    prefixes: access.prefixes,
  };
  let resolvedCursor: string | undefined;
  if (options.cursor !== undefined) {
    const verified = await verifyFileCursor(cursorSecret, cursorBinding, options.cursor);
    if (!verified) return c.json({ error: 'invalid_cursor' }, 400, NO_STORE);
    resolvedCursor = verified;
  }
  const listed = await access.bucket.list({
    ...options,
    ...(resolvedCursor ? { cursor: resolvedCursor } : { cursor: undefined }),
  });
  const refused = await auditFiles(c, access.auth.pluginId, 'media.list', [
    ...listed.objects.map((object) => object.key), ...listed.delimitedPrefixes,
  ]);
  if (refused) return refused;
  const nextCursor = listed.truncated && listed.cursor
    ? await signFileCursor(cursorSecret, cursorBinding, listed.cursor)
    : null;
  return c.json({
    objects: listed.objects.map((object) => ({
      key: object.key,
      size: object.size,
      etag: object.etag,
      http_etag: object.httpEtag,
      uploaded: object.uploaded instanceof Date ? object.uploaded.toISOString() : String(object.uploaded),
      content_type: object.httpMetadata?.contentType ?? 'application/octet-stream',
    })),
    delimited_prefixes: listed.delimitedPrefixes,
    truncated: listed.truncated,
    cursor: nextCursor,
  }, 200, NO_STORE);
});

filesApiRoutes.on('HEAD', '/files', headFile);

filesApiRoutes.put('/files', async (c) => {
  if (regulatedWritesBlocked(c.env)) return c.json({ error: 'regulated_writes_unavailable' }, 503, NO_STORE);
  const access = await authenticateFiles(c);
  if (access instanceof Response) return access;

  const key = validateKey(c.req.query('key') || '', access.prefixes);
  if (!key) return c.json({ error: 'invalid_key' }, 400, NO_STORE);
  const maxBytes = maxUploadBytes(c.env);
  const declared = contentLength(c.req.raw);
  if (declared === -1 || (declared !== null && declared > maxBytes)) {
    return c.json({ error: 'file_too_large', max_bytes: maxBytes }, 413, NO_STORE);
  }
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength > maxBytes) {
    return c.json({ error: 'file_too_large', max_bytes: maxBytes }, 413, NO_STORE);
  }

  const policy = await resolveDataClasses(c.env, true);
  if (!policy.ok || !inventoried(c.env, 'media_prefix', key)) return auditUnavailable(c);
  const { pluginId } = access.auth;
  const dataClass = strongestClass([classFor(policy, 'media_prefix', key), classFor(policy, 'plugin', pluginId)]);
  const scan = await scanUpload(c.env, bytes);
  if (scan === 'unavailable') return c.json({ error: 'file_scan_unavailable' }, 503, NO_STORE);
  if (scan === 'rejected') return c.json({ error: 'file_scan_rejected' }, 422, NO_STORE);

  const acting = currentActingUser(c);
  const job = serviceGrant(c)?.job;
  const operationId = crypto.randomUUID();
  const record = (phase: 'intent' | 'outcome', outcome: 'success' | 'denied' | 'error', result: string) =>
    writeBackgroundAuditRows(c.env, [mutationRow({
      action: `media.plugin-upload-${phase}`, entityType: 'media', entityId: operationId, outcome,
      detail: { result, scan, size: bytes.byteLength, classification_policy_version: policy.version },
    }, dataClass)], { userId: acting?.verified ? String(acting.id) : null, roles: null, sessionSid: null,
      via: job ? `plugin:${pluginId}:job:${job}` : pluginId }, true);
  try {
    await record('intent', 'success', 'requested');
  } catch {
    return auditUnavailable(c);
  }
  try {
    const current = await authenticateFiles(c);
    const changed = await c.env.DB.prepare(`SELECT 1 WHERE ${classificationPolicyFailureSql(policy)}`).first();
    if (current instanceof Response || !isAllowedPath(key, current.prefixes) || changed || regulatedWritesBlocked(c.env)) {
      await record('outcome', 'denied', 'withheld');
      return current instanceof Response ? current : c.json({ error: 'file_upload_policy_changed' }, 409, NO_STORE);
    }
  } catch {
    return auditUnavailable(c);
  }
  const release = await leaseFile(c.env, key).catch(() => null);
  if (!release) {
    await record('outcome', 'error', 'busy').catch(() => {});
    return c.json({ error: 'file_busy' }, 503, { ...NO_STORE, 'retry-after': '5' });
  }
  try {
    await access.bucket.put(key, bytes, {
      customMetadata: { cmsPrivate: '1', cmsUploadId: operationId, ...(dataClass !== 'none' ? { cmsClassification: dataClass } : {}) },
      httpMetadata: { contentType: c.req.header('content-type') || 'application/octet-stream' },
    });
  } catch {
    await record('outcome', 'error', 'uncertain').catch(() => {});
    return c.json({ error: 'file_upload_unconfirmed', operation_id: operationId }, 503, NO_STORE);
  } finally {
    await release();
  }
  try {
    await record('outcome', 'success', 'stored');
  } catch {
    return c.json({ error: 'file_upload_unconfirmed', operation_id: operationId }, 503, NO_STORE);
  }
  return c.json({ ok: true, key, size: bytes.byteLength }, 200, NO_STORE);
});

filesApiRoutes.delete('/files', async (c) => {
  if (regulatedWritesBlocked(c.env)) return c.json({ error: 'regulated_writes_unavailable' }, 503, NO_STORE);
  const access = await authenticateFiles(c);
  if (access instanceof Response) return access;

  const acting = currentActingUser(c);
  const job = serviceGrant(c)?.job;
  if (!job && !acting?.verified) return c.json({ error: 'acting_token_required' }, 401, NO_STORE);

  const key = validateKey(c.req.query('key') || '', access.prefixes);
  if (!key) return c.json({ error: 'invalid_key' }, 400, NO_STORE);

  const policy = await resolveDataClasses(c.env, true);
  if (!policy.ok || !inventoried(c.env, 'media_prefix', key)) return auditUnavailable(c);
  const { pluginId } = access.auth;
  const dataClass = strongestClass([classFor(policy, 'media_prefix', key), classFor(policy, 'plugin', pluginId)]);
  const url = new URL(c.req.url);
  const receipt = await beginFileDeletion({
    env: c.env,
    auth: access.auth,
    operationId: c.req.header('x-cms-operation-id'),
    actorKey: job ? `job:${job}` : `user:${acting!.id}`,
    method: 'DELETE',
    path: url.pathname,
    query: url.search,
    bodyBytes: await c.req.arrayBuffer(),
  }, key, (await access.bucket.head(key))?.version ?? null);
  if (receipt.kind === 'response') return receipt.response;

  const record = (action: string, outcome: 'success' | 'error' | 'denied') =>
    writeBackgroundAuditRows(c.env, [mutationRow({
      action, entityType: 'media', entityId: receipt.operationId, outcome,
      detail: { key, classification_policy_version: policy.version },
    }, dataClass)], { userId: acting ? String(acting.id) : null, roles: null, sessionSid: null,
      via: job ? `plugin:${pluginId}:job:${job}` : pluginId }, true);
  // Only a finished deletion is final. Every other answer leaves the operation
  // open, so a retry with the same id resumes it against the same generation.
  const release = await leaseFile(c.env, key).catch(() => null);
  if (!release) return c.json({ error: 'operation_in_progress' }, 409, NO_STORE);
  try {
    try {
      await record('media.plugin-delete-intent', 'success');
      const current = await authenticateFiles(c);
      const changed = await c.env.DB.prepare(`SELECT 1 WHERE ${classificationPolicyFailureSql(policy)}`).first();
      if (current instanceof Response || !isAllowedPath(key, current.prefixes) || changed || regulatedWritesBlocked(c.env)) {
        await record('media.plugin-delete', 'denied');
        return c.json({ error: 'forbidden' }, 403, NO_STORE);
      }
    } catch {
      return c.json({ error: 'file_delete_withheld' }, 503, NO_STORE);
    }
    try {
      // A different version is a later upload: the bound object is already gone.
      if (receipt.generation !== null && (await access.bucket.head(key))?.version === receipt.generation) {
        await access.bucket.delete(key);
        if ((await access.bucket.head(key))?.version === receipt.generation) throw new Error('File deletion unconfirmed');
      }
      await record('media.plugin-delete', 'success');
      return await receipt.commit(200, { ok: true, key });
    } catch {
      return c.json({ error: 'file_delete_unconfirmed', operation_id: receipt.operationId }, 503, NO_STORE);
    }
  } finally {
    await release();
  }
});
