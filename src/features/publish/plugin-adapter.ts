// ============================================================
// Plugin publish target — forwards publish traffic to a plugin
// Worker that declared `publishTarget: true` in its manifest.
// This is how external destinations (IPFS, search indexes,
// webhooks, …) plug in without any CMS code changes.
//
// Contract (all POST, JSON body, x-plugin-secret header):
//   /__plugin/publish/page        full PublishSnapshot
//   /__plugin/publish/remove      { uuid }
//   /__plugin/publish/tags        { tags: PublishedTag[] }
//   /__plugin/publish/remove-tag  { tagId, uuid }
//
// Each call carries x-cms-operation-id (W4b R5): the same id on a retry of the
// same operation, so a plugin can treat it as idempotent.
//
// Unlike lifecycle hooks (fire-and-forget), publish calls are
// awaited and a non-2xx response counts as a target failure.
// ============================================================

import type { PublishAdapter, PublishContext, PublishPluginTarget, PublishSnapshot, PublishedTag } from '../../contracts/publish';

async function post(plugin: PublishPluginTarget, path: string, body: unknown, context?: PublishContext, optional = false): Promise<void> {
  const response = await plugin.send(`/publish/${path}`, body, context?.operationId);
  await response.body?.cancel();
  // Optional endpoints (tags, remove-tag) may simply not exist in a plugin.
  if (optional && response.status === 404) return;
  if (!response.ok) {
    throw new Error(`plugin ${plugin.id} publish/${path} returned ${response.status}`);
  }
}

export function pluginAdapter(plugin: PublishPluginTarget): PublishAdapter {
  return {
    id: `plugin:${plugin.id}`,
    contributorId: plugin.id,
    approvalKey: plugin.approvalKey,
    accepts: (pageType) => plugin.accepts(pageType),
    hidesContacts: plugin.hidesContacts,

    async publish(snapshot: PublishSnapshot, context?: PublishContext): Promise<void> {
      await post(plugin, 'page', snapshot, context);
    },

    async unpublish(uuid: string, context?: PublishContext): Promise<void> {
      await post(plugin, 'remove', { uuid }, context);
    },

    async publishTags(tags: PublishedTag[], context?: PublishContext): Promise<void> {
      await post(plugin, 'tags', { tags }, context, true);
    },

    async removeTag(tagId: number | null, context?: PublishContext, uuid?: string): Promise<void> {
      await post(plugin, 'remove-tag', { tagId, uuid }, context, true);
    },
  };
}
