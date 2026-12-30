import type { Env } from '../../types';
import { mirrorSnapshot } from './submission-types';

/**
 * Which of `pageIds` are submissions: drafts of a submission type, or drafts
 * whose version history says that they were imported or pulled. They are never
 * published or withdrawn, since the original is already in the published
 * database under the same uuid.
 */
export async function submissionMirrorIds(env: Env, pageIds: number[]): Promise<Set<number>> {
  if (!pageIds.length) return new Set();
  return mirrorSnapshot(env, pageIds);
}

export const isSubmissionMirror = async (env: Env, pageId: number): Promise<boolean> =>
  (await submissionMirrorIds(env, [pageId])).has(pageId);
