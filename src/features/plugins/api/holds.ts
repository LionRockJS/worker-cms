// POST /holds — place or lengthen record holds on the calling plugin's own
// pages (owned or approved-write types). See ../hold-evidence.ts.

import { Hono } from 'hono';
import type { Env, Variables } from '../../../types';
import { isUuid, withPageIds } from '../../../core/db/uuid-refs';
import { authenticatePlugin } from './auth';
import { serviceDenied } from '../service-grant';
import { MAX_HOLDS, placePluginHolds, readHoldInputs } from '../hold-evidence';

export const holdsApiRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

holdsApiRoutes.post('/holds', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;
  const body = await c.req.json().catch(() => null);
  const holds = readHoldInputs(await withPageIds(c.env.DB, body, 'holds'));
  if (!holds) return c.json({ error: 'invalid_body', max: MAX_HOLDS }, 400);
  const results = await placePluginHolds(c, auth, holds);
  if (!results) return serviceDenied(c);
  // A page asked for by an unknown uuid has no id to answer with.
  return c.json({ holds: results.map((result, index) => {
    const asked = body.holds[index].page_id;
    return result.status === 'not_found' && isUuid(asked) ? { page_uuid: asked, status: result.status } : result;
  }) });
});
