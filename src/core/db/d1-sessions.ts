import type { Env, WorkerEnv } from '../../types';

/**
 * Create one sequentially consistent D1 session per database binding for a
 * single Worker request or background job.
 *
 * Starting on the primary preserves the CMS's existing freshness semantics;
 * later queries in the same session may be served by a sufficiently current
 * replica while still observing earlier writes.
 *
 * `publishInstalled` comes from the caller so core/db never loads the feature
 * registry; without the publish feature PUBLISHED_DB stays hidden.
 */
export function withD1Sessions(env: WorkerEnv, publishInstalled: boolean): Env {
  return {
    ...env,
    DB: env.DB.withSession('first-primary'),
    PUBLISHED_DB: publishInstalled ? env.PUBLISHED_DB?.withSession('first-primary') : undefined,
  };
}
