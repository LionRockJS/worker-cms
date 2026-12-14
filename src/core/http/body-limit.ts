import type { Env } from '../../types';

const MIB = 1024 * 1024;
export const DEFAULT_UPLOAD_BYTES = 25 * MIB;
// Preserve the original 32 MiB request limit for 25 MiB multipart uploads.
export const MULTIPART_ALLOWANCE_BYTES = 7 * MIB;

export function maxUploadBytes(env: Pick<Env, 'MAX_UPLOAD_MB'>): number {
  const value = String(env.MAX_UPLOAD_MB ?? '').trim();
  const bytes = Number(value) * MIB;
  return /^\d+$/.test(value) && bytes > 0 && Number.isSafeInteger(bytes + MULTIPART_ALLOWANCE_BYTES)
    ? bytes : DEFAULT_UPLOAD_BYTES;
}

/** Largest custom icon sprite accepted; render/icon-sprite re-exports it. */
export const MAX_ICON_SPRITE_BYTES = 64 * 1024;

export class BodyTooLargeError extends Error {}

/** Count actual bytes, including requests without Content-Length. */
export function limitedStream(body: ReadableStream<Uint8Array>, maxBytes: number, onExceeded?: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let size = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        size += value.byteLength;
        if (size > maxBytes) {
          onExceeded?.();
          await reader.cancel('body limit exceeded');
          controller.error(new BodyTooLargeError('Body limit exceeded'));
          return;
        }
        controller.enqueue(value);
      } catch (error) { controller.error(error); }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

export async function limitedBytes(response: Response, maxBytes = 8 * 1024 * 1024): Promise<ArrayBuffer> {
  if (!response.body) return new ArrayBuffer(0);
  return new Response(limitedStream(response.body, maxBytes)).arrayBuffer();
}
