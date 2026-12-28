import type { Env } from '../../types';
import { submissionTypes } from './submission-types';

/**
 * Which of `pageIds` are submissions: drafts of a submission type, or drafts
 * whose version history says that they were imported or pulled. They are never
 * published or withdrawn, since the original is already in the published
 * database under the same uuid.
 */
export async function submissionMirrorIds(env: Env, pageIds: number[]): Promise<Set<number>> {
  if (!pageIds.length) return new Set();
  const types = await submissionTypes(env);
  const { results } = await env.DB.prepare(
    `SELECT p.id FROM pages p WHERE p.id IN (SELECT value FROM json_each(?))
       AND (p.page_type IN (SELECT value FROM json_each(?)) OR EXISTS (
         SELECT 1 FROM page_versions v WHERE v.page_id = p.id AND v.action IN ('ingest-submission', 'pull-published')))`,
  ).bind(JSON.stringify(pageIds), JSON.stringify([...types])).all<{ id: number }>();
  return new Set(results.map((row) => row.id));
}

export const isSubmissionMirror = async (env: Env, pageId: number): Promise<boolean> =>
  (await submissionMirrorIds(env, [pageId])).has(pageId);
