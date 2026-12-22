// Which page types a plugin may be sent with their real names, emails and phones.
//
// Plugins are sent *** in their place. Some cannot work that way: a plugin that
// emails guests needs their addresses. It asks for `reveal:<type>` in its
// manifest and an administrator approves each type.
//
// The approval is the plugin's, not its users'. When a request names a user,
// that user must hold pii:reveal too, proven by the host-signed token, so staff
// who may not see personal data do not see it through the plugin. Without a
// user (a scheduled send, a public page) the approval alone decides.

import type { AppContext } from '../../../core/http/context';
import { approvedCapabilities, capabilityRequested, REVEAL } from '../capabilities';
import { userMayReveal } from './sensitive-search';
import type { PluginAuth } from './types';

export async function revealedTypes(c: AppContext, auth: PluginAuth, pageTypes: Iterable<string | null>): Promise<Set<string>> {
  const manifest = auth.plugin.requestedManifest ?? auth.plugin.manifest;
  const asked = [...new Set(pageTypes)].filter((type): type is string => !!type && capabilityRequested(manifest, REVEAL + type));
  if (!asked.length) return new Set();
  const acting = c.get('actingUser');
  if (acting && !(acting.verified && await userMayReveal(c, acting.id))) return new Set();
  const approved = await approvedCapabilities(c.env, auth.pluginId);
  return new Set(asked.filter((type) => approved.has(REVEAL + type)));
}
