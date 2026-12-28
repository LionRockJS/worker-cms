// POST /admin/upload — the editor's file/picture upload endpoint.
//
// Extracted from routes/admin/api.ts so the media feature owns every route
// that writes to the bucket and the media_files table.

import { Hono } from 'hono';
import type { Env, Variables } from '../../../types';
import { requirePermission } from '../../../core/auth/access/guards';
import { rateLimitByIP } from '../../../core/security/request/rate-limit';
import { mutationAuditEvidence } from '../../../core/compliance/audit/receipts';
import { resolveDataClasses } from '../../../core/compliance/classification/resolve';
import { classFor, publishable } from '../../../core/compliance/classification/model';
import { inventoried } from '../../../core/compliance/regulated/profile';
import { scanUpload } from '../../../core/security/upload-scan';
import { regulatedWritesBlocked } from '../../../core/compliance/regulated/writes';
import { maxUploadBytes } from '../../../core/http/body-limit';
import { slugify } from '../../../core/http/slugs';
import { str } from '../../../core/http/forms';
import { validateUpload } from '../security';

export const mediaUploadRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

// ── Upload ───────────────────────────────────────────────────────────────────

mediaUploadRoutes.use('/upload', rateLimitByIP((env) => env.UPLOAD_RATE_LIMITER));
mediaUploadRoutes.use('/upload', requirePermission('media:upload'));

mediaUploadRoutes.post('/upload', async (c) => {
  if (regulatedWritesBlocked(c.env)) return c.json({ success: false, error: 'regulated_writes_unavailable' }, 503);
  if (!c.env.MEDIA_BUCKET) {
    return c.json({ success: false, error: 'MEDIA_BUCKET binding is not configured' }, 501);
  }

  // Private-by-default for regulated destinations: the object marker is written
  // here, so it protects the object afterwards whatever the classification
  // table says. An upload that cannot be classified is refused rather than
  // guessed — mis-marking is durable, while a refusal costs a retry.
  const policy = await resolveDataClasses(c.env, true);
  if (!policy.ok) return c.json({ success: false, error: 'classification_unavailable' }, 503);

  const maxBytes = maxUploadBytes(c.env);
  const form = await c.req.formData();
  const uploadedFiles = [...form.values()].filter((value) => typeof value !== 'string');
  if (uploadedFiles.length > 10) return c.json({ success: false, error: 'too_many_files' }, 413);
  const uploadDirectory = slugify(str(form.get('dir')) || 'upload') || 'upload';
  const now = new Date();
  const datePath = `${now.getUTCFullYear()}/${now.getUTCMonth() + 1}/${now.getUTCDate()}`;
  const files: string[] = [];
  const errors: Array<{ file: string; error: string }> = [];
  let errorStatus: 413 | 415 | 422 | 503 | undefined;

  for (const [, value] of form.entries()) {
    if (typeof value === 'string') continue;
    const file = value as File;
    if (!file.name) continue;

    const headerBytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const validation = validateUpload(file, headerBytes, maxBytes);
    if (!validation.ok) {
      errors.push({ file: file.name, error: validation.error });
      errorStatus = errorStatus ?? validation.status;
      continue;
    }

    const safeName = file.name.replace(/[^a-z0-9-_.]/gi, '');
    const uploadId = crypto.randomUUID();
    const key = `${uploadDirectory}/${datePath}/${uploadId}-${safeName}`;
    if (!inventoried(c.env, 'media_prefix', key)) {
      return c.json({ success: false, error: 'classification_unavailable' }, 503);
    }
    const dataClass = classFor(policy, 'media_prefix', key);
    const scan = await scanUpload(c.env, file);
    if (scan === 'rejected' || scan === 'unavailable') {
      errors.push({ file: file.name, error: scan === 'rejected' ? 'file_scan_rejected' : 'file_scan_unavailable' });
      errorStatus = scan === 'unavailable' ? 503 : errorStatus ?? 422;
      continue;
    }
    const url = `/media/${key}`;
    const detail = { size: file.size, scan };
    try {
      const intent = mutationAuditEvidence(c, {
        action: 'media.upload-intent', entityType: 'media', entityId: uploadId, detail,
      }, dataClass ?? 'none', { policy });
      const evidence = mutationAuditEvidence(c, {
        action: 'media.upload', entityType: 'media', entityId: uploadId, detail,
      }, dataClass ?? 'none', { requirePreviousChange: true, policy });
      await c.env.DB.batch([intent.write, intent.guard]);
      if (regulatedWritesBlocked(c.env)) throw new Error('Media upload contained');
      await c.env.MEDIA_BUCKET.put(key, file.stream(), {
        httpMetadata: { contentType: validation.contentType },
        customMetadata: { cmsUploadId: uploadId, ...(dataClass ? { cmsClassification: dataClass } : {}), ...(!publishable(dataClass) ? { cmsPrivate: '1' } : {}) },
      });
      await c.env.DB.batch([
        c.env.DB.prepare('INSERT INTO media_files (key, url, filename, content_type, size) VALUES (?, ?, ?, ?, ?)')
          .bind(key, url, file.name, validation.contentType, file.size),
        evidence.write,
        evidence.guard,
      ]);
    } catch {
      // The commit acknowledgement may have been lost. Public delivery
      // requires registration, so leave uncertain objects for reconciliation.
      errors.push({ file: file.name, error: 'file_upload_unavailable' });
      errorStatus = 503;
      continue;
    }
    files.push(url);
  }

  if (errors.length > 0 && files.length === 0) {
    return c.json({ success: false, files, errors }, errorStatus ?? 415);
  }
  return c.json({ success: true, files, errors });
});
