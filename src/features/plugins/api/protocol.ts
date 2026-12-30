// GET /protocol — the plugin protocol version this host speaks and the optional
// modules it can serve right now (docs/plugin-protocol.md, section 16).

import { Hono } from 'hono';
import type { Env, Variables } from '../../../types';
import { featureInstalled, publication } from '../../services';
import { pluginTenantId } from '../proxy';
import { securityCapabilities } from '../registry';
import { enforcesActorProof } from '../service-grant';
import { PROTOCOL_VERSION } from '../types';
import { authenticatePlugin } from './auth';

export const protocolApiRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

protocolApiRoutes.get('/protocol', async (c) => {
  const auth = await authenticatePlugin(c);
  if (auth instanceof Response) return auth;
  return c.json({
    version: PROTOCOL_VERSION,
    draft: 1,
    security: { version: 1, capabilities: securityCapabilities(c.env, enforcesActorProof(c, auth.plugin)) },
    modules: [
      'core',
      ...(pluginTenantId(c.env) ? ['enrollment'] : []),
      'hooks',
      ...(publication() ? ['publishing'] : []),
      'admin-ui',
      'editor-views',
      'state',
      'sequences',
      ...(c.env.MEDIA_BUCKET ? ['files'] : []),
      'limits',
      ...(featureInstalled('credits') ? ['credits'] : []),
      'audit-holds',
      'uuids',
    ],
  });
});
