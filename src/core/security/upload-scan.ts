import type { Env } from '../../types';

export type UploadScan = 'disabled' | 'clean' | 'rejected' | 'unavailable';

async function uploadDigest(bytes: Blob | ArrayBuffer): Promise<string> {
  let digest: ArrayBuffer;
  if (bytes instanceof Blob) {
    const stream = new crypto.DigestStream('SHA-256');
    [digest] = await Promise.all([stream.digest, bytes.stream().pipeTo(stream)]);
  } else {
    digest = await crypto.subtle.digest('SHA-256', bytes);
  }
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The scanner receives only the exact bytes that would be stored. Files
 * waiting for a verdict stay in the request and have no bucket key. */
export async function scanUpload(env: Env, bytes: Blob | ArrayBuffer): Promise<UploadScan> {
  const scanner = env.MEDIA_SCANNER;
  const required = env.MEDIA_SCAN_REQUIRED;
  if (required !== undefined && required !== 'true' && required !== 'false') return 'unavailable';
  if (!scanner) return required === 'true' ? 'unavailable' : 'disabled';

  const scanId = crypto.randomUUID();
  const signal = AbortSignal.timeout(10_000);
  try {
    const response = await scanner.fetch('https://media-scanner.internal/scan', {
      method: 'POST',
      body: bytes,
      headers: { 'content-type': 'application/octet-stream', 'x-cms-scan-id': scanId },
      redirect: 'manual',
      signal,
    });
    // Only a bodyless 204 for this request and these bytes permits storage.
    const matched = !signal.aborted && response.headers.get('x-cms-scan-id') === scanId;
    if (response.body) await response.body.cancel();
    if (matched && response.status === 204 && response.body === null) {
      return response.headers.get('x-cms-scan-sha256') === await uploadDigest(bytes) ? 'clean' : 'unavailable';
    }
    if (matched && response.status === 422) return 'rejected';
  } catch {
    return 'unavailable';
  }
  return 'unavailable';
}
