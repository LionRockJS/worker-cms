import type { Env } from '../../../types';

/**
 * G6 (A.8.6): backlog metrics for the queues the CMS drains itself. Each is a
 * count of work waiting; a growing one means the drain is not keeping up or
 * a dependency is down. Budgets are PROPOSED (docs/compliance/capacity-budgets.json,
 * kept equal by test/capacity.test.ts) until the capacity review approves them.
 */
export const BACKLOG_BUDGETS = {
  auditOutboxPending: 50,
  externalOperationsOpen: 100,
  jobsQueued: 100,
  submissionErasuresPending: 500,
} as const;

export type BacklogMetrics = Record<keyof typeof BACKLOG_BUDGETS, number | null>;

const QUERIES: Record<keyof typeof BACKLOG_BUDGETS, string> = {
  auditOutboxPending: 'SELECT COUNT(*) AS n FROM audit_mutation_outbox',
  externalOperationsOpen: "SELECT COUNT(*) AS n FROM external_operations WHERE state IN ('sent', 'uncertain')",
  jobsQueued: "SELECT COUNT(*) AS n FROM admin_jobs WHERE status = 'queued'",
  submissionErasuresPending: 'SELECT COUNT(*) AS n FROM submission_erasures WHERE erased_at IS NULL',
};

/** Current backlog per queue; null where the table is not installed (an optional feature) or unreadable. */
export async function backlogMetrics(env: Env): Promise<BacklogMetrics> {
  const entries = await Promise.all(Object.entries(QUERIES).map(async ([name, sql]) => {
    try {
      return [name, (await env.DB.prepare(sql).first<{ n: number }>())?.n ?? 0] as const;
    } catch {
      return [name, null] as const;
    }
  }));
  return Object.fromEntries(entries) as BacklogMetrics;
}

/** The queues over budget, by name. */
export function overBudget(metrics: BacklogMetrics): string[] {
  return (Object.keys(BACKLOG_BUDGETS) as Array<keyof typeof BACKLOG_BUDGETS>)
    .filter((name) => (metrics[name] ?? 0) > BACKLOG_BUDGETS[name]);
}
