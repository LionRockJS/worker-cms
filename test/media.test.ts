import { putPublicMedia } from './media-fixtures';
// Security tests for media upload validation and /media/* serving headers.

import { env, exports } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { signJWT } from './auth-fixtures';
import { DEFAULT_UPLOAD_BYTES, maxUploadBytes } from '../src/core/http/body-limit';
import type { Env, JWTPayload } from '../src/types';
import app from '../src/index';

const worker = (exports as unknown as { default: Fetcher }).default;

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

describe('upload screening and durable registration', () => {
  it.each(['rejected', 'mismatched', 'wrong-digest', 'missing', 'clean'] as const)('handles a %s scanner verdict before storage', async outcome => {
    const directory = `scan-${crypto.randomUUID()}`;
    const body = new FormData();
    body.append('dir', directory);
    body.append('file', new File([PNG_BYTES], 'private.png', { type: 'image/png' }));
    const scanner: Env['MEDIA_SCANNER'] = outcome === 'missing' ? undefined : {
      fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(url, init);
        const scanned = await request.arrayBuffer();
        expect([...new Uint8Array(scanned)]).toEqual([...PNG_BYTES]);
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', scanned))]
          .map(byte => byte.toString(16).padStart(2, '0')).join('');
        const scanId = request.headers.get('x-cms-scan-id')!;
        return new Response(null, {
          status: outcome === 'rejected' ? 422 : 204,
          headers: { 'x-cms-scan-id': outcome === 'mismatched' ? 'wrong' : scanId,
            'x-cms-scan-sha256': outcome === 'wrong-digest' ? 'wrong' : digest },
        });
      },
    } as Fetcher;
    const response = await app.fetch(new Request('http://localhost/admin/upload', {
      method: 'POST', body, headers: { Cookie: await authCookie(), 'Sec-Fetch-Site': 'same-origin' },
    }), { ...env, MEDIA_SCAN_REQUIRED: 'true', MEDIA_SCANNER: scanner }, createExecutionContext());
    expect(response.status).toBe(outcome === 'clean' ? 200 : outcome === 'rejected' ? 422 : 503);
    const objects = await env.MEDIA_BUCKET.list({ prefix: `${directory}/` });
    expect(objects.objects).toHaveLength(outcome === 'clean' ? 1 : 0);
    const rows = await env.DB.prepare('SELECT key FROM media_files WHERE key LIKE ?').bind(`${directory}/%`).all();
    expect(rows.results).toHaveLength(outcome === 'clean' ? 1 : 0);
  });

  it('does not register an upload when its audit insert is ignored', async () => {
    const directory = `audit-${crypto.randomUUID()}`;
    await env.DB.prepare("CREATE TRIGGER deny_media_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'media.upload' BEGIN SELECT RAISE(IGNORE); END").run();
    try {
      const body = new FormData();
      body.append('dir', directory);
      body.append('file', new File([PNG_BYTES], 'private.png', { type: 'image/png' }));
      const response = await worker.fetch(new Request('http://localhost/admin/upload', {
        method: 'POST', body, headers: { Cookie: await authCookie(), 'Sec-Fetch-Site': 'same-origin' },
      }));
      expect(response.status).toBe(503);
      expect(await env.DB.prepare('SELECT key FROM media_files WHERE key LIKE ?').bind(`${directory}/%`).first()).toBeNull();
      const [object] = (await env.MEDIA_BUCKET.list({ prefix: `${directory}/` })).objects;
      expect(object).toBeDefined();
      expect((await worker.fetch(new Request(`http://localhost/media/${object.key}`))).status).toBe(404);
    } finally {
      await env.DB.prepare('DROP TRIGGER deny_media_audit').run();
    }
  });
});

async function authCookie(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT({
    sub: '1',
    email: 'admin@example.com',
    name: 'Admin User',
    role: 'admin',
    type: 'access',
    exp: now + 900,
    iat: now,
  } as JWTPayload, env.JWT_SECRET);
  return `access_token=${token}`;
}

async function upload(file: File): Promise<Response> {
  const body = new FormData();
  body.append('dir', 'uploads');
  body.append('file', file);
  return worker.fetch(new Request('http://localhost/admin/upload', {
    method: 'POST',
    body,
    headers: { Cookie: await authCookie(), 'Sec-Fetch-Site': 'same-origin' },
  }));
}

describe('upload validation', () => {
  it('accepts a valid PNG and stores the canonical content type', async () => {
    const response = await upload(new File([PNG_BYTES], 'photo.png', { type: 'image/png' }));
    const payload = await response.json<{ success: boolean; files: string[]; errors: unknown[] }>();

    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(payload.errors).toEqual([]);

    const key = payload.files[0].replace(/^\/media\//, '');
    const object = await env.MEDIA_BUCKET.get(key);
    expect(object?.httpMetadata?.contentType).toBe('image/png');
  });

  it('rejects html uploads', async () => {
    const response = await upload(new File(['<script>alert(1)</script>'], 'evil.html', { type: 'text/html' }));
    const payload = await response.json<{ success: boolean; errors: Array<{ error: string }> }>();

    expect(response.status).toBe(415);
    expect(payload.success).toBe(false);
    expect(payload.errors[0].error).toBe('file_type_not_allowed');
  });

  it('rejects svg uploads', async () => {
    const response = await upload(new File(['<svg onload="alert(1)"/>'], 'evil.svg', { type: 'image/svg+xml' }));

    expect(response.status).toBe(415);
  });

  it('rejects a png extension whose content is not a png', async () => {
    const response = await upload(new File(['<html>not a png</html>'], 'fake.png', { type: 'image/png' }));
    const payload = await response.json<{ success: boolean; errors: Array<{ error: string }> }>();

    expect(response.status).toBe(415);
    expect(payload.errors[0].error).toBe('file_content_mismatch');
  });

  it('rejects a declared MIME that does not match the extension', async () => {
    const response = await upload(new File([PNG_BYTES], 'photo.png', { type: 'text/html' }));
    const payload = await response.json<{ success: boolean; errors: Array<{ error: string }> }>();

    expect(response.status).toBe(415);
    expect(payload.errors[0].error).toBe('content_type_mismatch');
  });

  it('uses whole MiB and falls back to 25 MiB for invalid settings', () => {
    for (const value of [undefined, '', '0', '-2', '1.5', '50MB', '999999999999999']) {
      expect(maxUploadBytes({ MAX_UPLOAD_MB: value })).toBe(25 * 1024 * 1024);
    }
    expect(maxUploadBytes({ MAX_UPLOAD_MB: ' 50 ' })).toBe(50 * 1024 * 1024);
    expect(maxUploadBytes({ MAX_UPLOAD_MB: 40 })).toBe(40 * 1024 * 1024);
  });

  it.each([0, 1])('enforces the configured per-file limit with %i extra bytes', async extra => {
    const body = new FormData();
    body.append('file', new File([new Uint8Array(1024 * 1024 + extra)], 'limit.txt', { type: 'text/plain' }));
    const response = await app.fetch(new Request('http://localhost/admin/upload', {
      method: 'POST', body, headers: { Cookie: await authCookie(), 'Sec-Fetch-Site': 'same-origin' },
    }), { ...env, MAX_UPLOAD_MB: '1' }, createExecutionContext());
    expect(response.status).toBe(extra ? 413 : 200);
  });

  it('rejects oversize files', async () => {
    const big = new Uint8Array(DEFAULT_UPLOAD_BYTES + 1);
    big.set(PNG_BYTES);
    const response = await upload(new File([big], 'huge.png', { type: 'image/png' }));
    const payload = await response.json<{ success: boolean; errors: Array<{ error: string }> }>();

    expect(response.status).toBe(413);
    expect(payload.errors[0].error).toBe('file_too_large');
  });
});

describe('media serving headers', () => {
  it('serves every media object with a sandboxing CSP', async () => {
    await putPublicMedia('test/safe.png', PNG_BYTES, {
      httpMetadata: { contentType: 'image/png' },
    });

    const response = await worker.fetch(new Request('http://localhost/media/test/safe.png'));

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Content-Disposition')).toBeNull();
  });

  it('forces download for objects that are not inline-safe media', async () => {
    // Simulate a legacy object uploaded before validation existed.
    await putPublicMedia('test/legacy.svg', '<svg onload="alert(1)"/>', {
      httpMetadata: { contentType: 'image/svg+xml' },
    });
    await putPublicMedia('test/legacy.html', '<script>alert(1)</script>', {
      httpMetadata: { contentType: 'text/html' },
    });

    const svg = await worker.fetch(new Request('http://localhost/media/test/legacy.svg'));
    const html = await worker.fetch(new Request('http://localhost/media/test/legacy.html'));

    expect(svg.headers.get('Content-Disposition')).toMatch(/^attachment/);
    expect(svg.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(html.headers.get('Content-Disposition')).toMatch(/^attachment/);
    expect(html.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
  });

  it('sends the part of a file that a player asks for', async () => {
    const key = `test/${crypto.randomUUID()}.mp4`;
    await putPublicMedia(key, '0123456789', { httpMetadata: { contentType: 'video/mp4' } });
    const get = (headers: Record<string, string>, method = 'GET') =>
      worker.fetch(new Request(`http://localhost/media/${key}`, { method, headers }));
    const etag = (await get({})).headers.get('ETag')!;

    for (const [range, part, sent] of [
      ['bytes=0-1', '01', '0-1'], ['bytes=4-', '456789', '4-9'], ['bytes=-3', '789', '7-9'],
      ['bytes=8-99', '89', '8-9'], ['bytes=-99', '0123456789', '0-9'],
    ]) {
      const response = await get({ Range: range });
      expect(response.status, range).toBe(206);
      expect(response.headers.get('Content-Range'), range).toBe(`bytes ${sent}/10`);
      expect(response.headers.get('Content-Type')).toBe('video/mp4');
      expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
      expect(await response.text(), range).toBe(part);
    }
    expect(await (await get({ Range: 'bytes=0-1', 'If-Range': etag })).text()).toBe('01');

    // Anything else gets the whole file.
    for (const headers of [{}, { Range: 'bytes=0-1,4-5' }, { Range: 'bytes=5-2' }, { Range: 'bytes=-' }, { Range: 'items=0-1' },
      { Range: 'bytes=0-1', 'If-Range': '"older"' }]) {
      const response = await get(headers as Record<string, string>);
      expect(response.status, JSON.stringify(headers)).toBe(200);
      expect(response.headers.get('Accept-Ranges')).toBe('bytes');
      expect(response.headers.get('Content-Range')).toBeNull();
      expect(await response.text()).toBe('0123456789');
    }
    expect((await get({ Range: 'bytes=0-1' }, 'HEAD')).status).toBe(200);

    for (const range of ['bytes=10-', 'bytes=-0']) {
      const response = await get({ Range: range });
      expect(response.status, range).toBe(416);
      expect(response.headers.get('Content-Range'), range).toBe('bytes */10');
    }
  });

  it('does not tell a range request that a file is private', async () => {
    const key = `test/${crypto.randomUUID()}.mp4`;
    await putPublicMedia(key, '0123456789', { httpMetadata: { contentType: 'video/mp4' }, customMetadata: { cmsPrivate: '1' } });
    for (const Range of ['bytes=0-1', 'bytes=99-']) {
      const response = await worker.fetch(new Request(`http://localhost/media/${key}`, { headers: { Range } }));
      expect(response.status).toBe(404);
      expect(response.headers.get('Content-Range')).toBeNull();
    }
  });
});
