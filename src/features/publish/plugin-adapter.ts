// ============================================================
// Plugin publish target — forwards publish traffic to a plugin
// Worker that declared `publishTarget: true` in its manifest.
// This is how external destinations (IPFS, search indexes,
// webhooks, …) plug in without any CMS code changes.
//
// Contract (all POST, JSON body, signed request):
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

import type { Env } from '../../types';
import type { PublishAdapter, PublishContext, PublishPluginTarget, PublishSnapshot, PublishedTag } from '../../contracts/publish';
import { confirmWithdrawal, recoverRevision, allocatePageRevision, currentPageRevision } from './revisions';

interface ConflictBody {
  error?: string;
  latest?: number;
}

async function parseConflict(response: Response): Promise<ConflictBody | null> {
  if (response.status !== 409) return null;
  try {
    const parsed = await response.json() as ConflictBody;
    if ((parsed.error === 'stale_revision' || parsed.error === 'revision_conflict')
        && typeof parsed.latest === 'number' && Number.isSafeInteger(parsed.latest) && parsed.latest >= 1) {
      return parsed;
    }
  } catch { /* ignore non-JSON */ }
  return null;
}

async function post(
  plugin: PublishPluginTarget,
  path: string,
  body: unknown,
  context?: PublishContext,
  optional = false,
): Promise<void> {
  const response = await plugin.send(`/publish/${path}`, body, context?.operationId);
  await response.body?.cancel();
  // Optional endpoints (tags, remove-tag) may simply not exist in a plugin.
  if (optional && response.status === 404) return;
  if (!response.ok) {
    throw new Error(`plugin ${plugin.id} publish/${path} returned ${response.status}`);
  }
}

async function postVersioned(
  plugin: PublishPluginTarget,
  db: Env['DB'] | undefined,
  route: 'page' | 'remove',
  uuid: string,
  body: unknown,
  context?: PublishContext,
): Promise<void> {
  const targetId = `plugin:${plugin.id}`;
  const recipient = plugin.approvalKey ?? targetId;
  const operationId = context?.operationId ?? crypto.randomUUID();
  const removal = route === 'remove';
  let revision = context?.withdrawalRevision;
  if (revision !== undefined) {
    if (!db || !removal) throw new Error('Invalid withdrawal retry');
    const current = await currentPageRevision(db, recipient, uuid);
    if (current?.last_operation_id !== operationId || current.revision !== revision) {
      throw new Error('Withdrawal revision is no longer current');
    }
  } else if (db) {
    revision = await allocatePageRevision(db, targetId, uuid, operationId, recipient, removal);
  }
  const confirm = async (id: string, rev: number | undefined) => {
    if (!removal) return;
    if (plugin.supportsRevisions === false) {
      throw new Error(`plugin ${plugin.id} publish/remove unverified: missing pageRevisions/staleRevisionErrors`);
    }
    if (db && rev !== undefined) await confirmWithdrawal(db, recipient, uuid, id, rev);
  };
  const response = await plugin.send(`/publish/${route}`, body, operationId, revision);
  if (response.ok) {
    await response.body?.cancel();
    return confirm(operationId, revision);
  }

  const conflict = await parseConflict(response);
  if (!conflict) {
    await response.body?.cancel();
    throw new Error(`plugin ${plugin.id} publish/${route} returned ${response.status}`);
  }

  const latest = conflict.latest!;
  if (db && revision !== undefined) {
    const recovered = await recoverRevision(db, recipient, uuid, operationId, revision, latest, removal);
    if (!recovered) return;
    console.error(`Publish target ${plugin.id} reported ${conflict.error} (latest=${latest}); revision floor raised`);
    if (removal) {
      const retry = await plugin.send('/publish/remove', body, recovered.id, recovered.revision);
      await retry.body?.cancel();
      if (retry.ok) return confirm(recovered.id, recovered.revision);
      throw new Error(`plugin ${plugin.id} publish/remove retry returned ${retry.status}`);
    }
  }
  throw new Error(`plugin ${plugin.id} publish/${route} returned 409 ${conflict.error} (latest=${latest})`);
}

export function pluginAdapter(plugin: PublishPluginTarget, db?: Env['DB']): PublishAdapter {
  return {
    id: `plugin:${plugin.id}`,
    contributorId: plugin.id,
    approvalKey: plugin.approvalKey,
    accepts: (pageType) => plugin.accepts(pageType),
    hidesContacts: plugin.hidesContacts,

    async publish(snapshot: PublishSnapshot, context?: PublishContext): Promise<void> {
      if (plugin.supportsRevisions === false) {
        throw new Error(`plugin ${plugin.id} unavailable for page delivery: missing pageRevisions/staleRevisionErrors`);
      }
      await postVersioned(plugin, db, 'page', snapshot.page.uuid, snapshot, context);
    },

    async unpublish(uuid: string, context?: PublishContext): Promise<void> {
      await postVersioned(plugin, db, 'remove', uuid, { uuid }, context);
    },

    async publishTags(tags: PublishedTag[], context?: PublishContext): Promise<void> {
      await post(plugin, 'tags', { tags }, context, true);
    },

    async removeTag(tagId: number | null, context?: PublishContext, uuid?: string): Promise<void> {
      await post(plugin, 'remove-tag', { tagId, uuid }, context, true);
    },
  };
}
