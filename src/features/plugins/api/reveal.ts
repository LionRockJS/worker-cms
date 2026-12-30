// Which page types a plugin may be sent with their real names, emails and phones.
//
// Plugins are sent *** in their place. Some cannot work that way: a plugin that
// emails guests needs their addresses. It asks for `reveal:<type>` in its
// manifest and an administrator approves each type.
//
// The approval is the plugin's, not its users'. When a request names a user,
// that user must hold pii:reveal too, proven by the host-signed token, so staff
// who may not see personal data do not see it through the plugin. Without a
// user, only legacy registrations outside strict mode may rely on approval alone for
// `pii` fields: `spi` also needs the user to be signed in now, so a background
// job's token is not enough, and `phi` is never sent. An unattended job sees
// `pii` fields only through a `page-read` grant that names the type and where
// the values go (service-grant.ts).

import type { AppContext } from '../../../core/http/context';
import { approvedCapabilities, capabilityRequested, REVEAL } from '../capabilities';
import { enforcesActorProof, serviceGrant, serviceReveals } from '../service-grant';
import { userMayReveal } from './sensitive-search';
import type { SensitiveFieldClass } from '../../../contracts/sensitive-fields';
import type { PluginAuth } from './types';

/** The approved types, and the strictest field class this request may open in them. */
export async function revealedTypes(
  c: AppContext, auth: PluginAuth, pageTypes: Iterable<string | null>, asRead = false,
): Promise<{ types: Set<string>; upTo: SensitiveFieldClass }> {
  const job = serviceGrant(c);
  if (!job && !c.get('actingUser')?.verified && enforcesActorProof(c, auth.plugin)) {
    return { types: new Set(), upTo: 'pii' };
  }
  const manifest = auth.plugin.requestedManifest ?? auth.plugin.manifest;
  const asked = [...new Set(pageTypes)].filter((type): type is string => !!type && capabilityRequested(manifest, REVEAL + type)
    && (!job || serviceReveals(c, type, asRead)));
  if (!asked.length) return { types: new Set(), upTo: 'pii' };
  const acting = c.get('actingUser');
  if (acting && !(acting.verified && await userMayReveal(c, acting.id))) return { types: new Set(), upTo: 'pii' };
  const approved = await approvedCapabilities(c.env, auth.pluginId);
  return { types: new Set(asked.filter((type) => approved.has(REVEAL + type))), upTo: acting?.session ? 'spi' : 'pii' };
}
