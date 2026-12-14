import { createMiddleware } from 'hono/factory';
import type { Env, Variables } from '../../types';
import { limitedStream, MAX_ICON_SPRITE_BYTES, maxUploadBytes, MULTIPART_ALLOWANCE_BYTES } from './body-limit';

export const limitRequestBody = createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
  if (!c.req.raw.body) return next();
  const path = c.req.path;
  const max = path === '/admin/upload' ? maxUploadBytes(c.env) + MULTIPART_ALLOWANCE_BYTES
    : path === '/admin/settings/system/icon-sprite' ? MAX_ICON_SPRITE_BYTES + 8 * 1024
    : path === '/__cms/files' ? maxUploadBytes(c.env)
    : path.startsWith('/__cms/state/') ? 72 * 1024
    : path === '/__cms/tenant/claim' ? 4096
    : path.startsWith('/auth/') ? 64 * 1024
    : 25 * 1024 * 1024;
  const length = c.req.header('content-length');
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > max)) {
    return c.json({ error: 'body_too_large', max_bytes: max }, 413);
  }
  let exceeded = false;
  c.req.raw = new Request(c.req.raw, { body: limitedStream(c.req.raw.body, max, () => { exceeded = true; }) });
  await next();
  if (exceeded) c.res = c.json({ error: 'body_too_large', max_bytes: max }, 413);
});
