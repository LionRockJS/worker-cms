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
