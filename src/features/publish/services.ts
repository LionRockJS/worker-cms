import type { FeatureServiceEntry } from '../services';
import {
  liveMapForDraftPages,
  publishFlash,
  publishPageToTargets,
  publishPagesToTargets,
  publishTagToTargets,
  publishTagsToTargets,
  removeTagFromTargets,
  unpublishPageFromTargets,
  unpublishPagesFromTargets,
} from './index';
import { dashboardPublishedTags, dashboardStatusFilterLinks, filteredDashboardPages } from './dashboard';
import { annotateDraftPages, editorPublicationState, filterDraftIdsByStatus } from './status';
import { renderLiveVersionBadge } from './version-badge';
import { ingestSubmissions } from './submission-ingest';
import { eraseSubmissionSources, publishedCopies } from './submission-erasure';
import { submissionMirrorIds } from './submission-mirrors';
import { submissionTypes, submissionTypeSettings } from './submission-types';
import { reconcileOperations } from './operations';

export const publishServices: FeatureServiceEntry = {
  id: 'publish',
  publication: {
    liveMapForDraftPages,
    publishFlash,
    publishPageToTargets,
    publishPagesToTargets,
    publishTagToTargets,
    publishTagsToTargets,
    removeTagFromTargets,
    unpublishPageFromTargets,
    unpublishPagesFromTargets,
    dashboardPublishedTags,
    dashboardStatusFilterLinks,
    renderLiveVersionBadge,
    filteredDashboardPages,
    annotateDraftPages,
    editorPublicationState,
    filterDraftIdsByStatus,
    ingestSubmissions,
    eraseSubmissionSources,
    publishedCopies,
    submissionMirrorIds,
    submissionTypes,
    async isD1Live(env, uuid) {
      return !!await env.PUBLISHED_DB?.prepare('SELECT 1 FROM pages WHERE uuid = ?').bind(uuid).first();
    },
  },
  adminScreenProps: async (c, target) => target.screen === 'system-settings' ? submissionTypeSettings(c) : {},
  async scheduled(env) {
    const result = await ingestSubmissions(env);
    if (result.scanned) console.log('submission ingest:', JSON.stringify(result));
    const erased = await eraseSubmissionSources(env);
    if (erased) console.log('submission erasure:', erased);
    // W4b R5c: look up and reconcile uncertain publication operations. A
    // failure here must not hold up the rest of the tick.
    try {
      const reconciled = await reconcileOperations(env);
      if (Object.keys(reconciled).length) console.log('publication operations:', JSON.stringify(reconciled));
    } catch (error) {
      console.error('publication operation reconciliation failed', error);
    }
    return null;
  },
};
