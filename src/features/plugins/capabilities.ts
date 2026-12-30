// Host operations a plugin may use only after an administrator approves them
// for it, one row per grant in plugin_capability_approvals.
//
//   taxonomy:create          create taxonomies (requested in the manifest)
//   publish:trigger          call POST /__cms/pages/publish (requested)
//   publish:receive:<type>   be sent published pages of a type, or `*` for all
//   publish:contacts         be sent their emails and phone numbers unmasked
//   lookup:<type>            find pages of a type by an exact email address (requested)
//   reveal:<type>            be sent pages of a type with real names, emails and phones (requested,
//                            or offered for each type when the manifest asks for `reveal:*`)
//   identity:email           be told the signed-in user's own email address (requested)
//   permit:own-pages         let its own permissions stand in for the user's content and media
//                            permissions, on the page types and files it owns (requested)
//   permit:approved-reads    with permit:own-pages, also for reading the types it is approved
//                            to read (requested)
//
// A plugin that declares `publishTarget` asks to receive; it does not say which
// types, so the administrator picks them. Receiving is separate from read
// access, which would also open drafts.

import type { Env } from '../../types';
import { recordMetadataReads } from '../../core/compliance/audit/access-log';
import type { PluginManifest } from './types';

export const PUBLISH_TRIGGER = 'publish:trigger';
export const PUBLISH_CONTACTS = 'publish:contacts';
export const PUBLISH_RECEIVE = 'publish:receive:';
export const LOOKUP = 'lookup:';
export const REVEAL = 'reveal:';
/** Asks for any page type. Never grantable itself: an administrator still approves each type. */
export const REVEAL_ANY = `${REVEAL}*`;
export const IDENTITY = 'identity:';
export const IDENTITY_EMAIL = 'identity:email';
export const PERMIT = 'permit:';
export const PERMIT_OWN_PAGES = 'permit:own-pages';
export const PERMIT_APPROVED_READS = 'permit:approved-reads';

/** Whether the plugin asks for this, so that an administrator can grant it. */
export function capabilityRequested(manifest: PluginManifest | undefined, capability: string): boolean {
  if (capability === PUBLISH_CONTACTS || capability.startsWith(PUBLISH_RECEIVE)) return !!manifest?.publishTarget;
  if (capability.startsWith(REVEAL) && manifest?.capabilities?.includes(REVEAL_ANY)) return true;
  return !!manifest?.capabilities?.includes(capability);
}

export function isGrantableCapability(capability: string): boolean {
  return ['taxonomy:create', PUBLISH_TRIGGER, PUBLISH_CONTACTS, IDENTITY_EMAIL, PERMIT_OWN_PAGES, PERMIT_APPROVED_READS].includes(capability)
    || [LOOKUP, REVEAL].some((prefix) => capability.startsWith(prefix) && /^[\w.-]{1,128}$/.test(capability.slice(prefix.length)))
    || (capability.startsWith(PUBLISH_RECEIVE) && /^(?:\*|[\w.-]{1,128})$/.test(capability.slice(PUBLISH_RECEIVE.length)));
}

/** The capabilities approved for one plugin. */
export async function approvedCapabilities(env: Env, pluginId: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare('SELECT id, capability FROM plugin_capability_approvals WHERE plugin_id = ?')
    .bind(pluginId).all<{ id: number; capability: string }>();
  recordMetadataReads('plugin.capability-read', 'plugin_capability_approvals', results.map((row) => row.id));
  return new Set(results.map((row) => row.capability));
}

/** Whether a publish target may be sent this page type, or the tag catalogue (null). */
export function receives(approved: ReadonlySet<string>, pageType: string | null): boolean {
  if (pageType === null) return [...approved].some((capability) => capability.startsWith(PUBLISH_RECEIVE));
  return approved.has(`${PUBLISH_RECEIVE}*`) || approved.has(PUBLISH_RECEIVE + pageType);
}
