import { env } from 'cloudflare:workers';
import { beforeEach, expect, it } from 'vitest';
import type { Env } from '../src/types';
import budgets from '../docs/compliance/capacity-budgets.json';
import { BACKLOG_BUDGETS, backlogMetrics, overBudget } from '../src/core/compliance/operations/backlog';

// G6 (A.8.6): backlog metrics and their budgets.
const testEnv = env as unknown as Env;

beforeEach(async () => {
  for (const table of ['audit_mutation_outbox', 'external_operations', 'admin_jobs', 'submission_erasures']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

it('keeps the code budgets equal to the reviewed budgets file', () => {
  expect(BACKLOG_BUDGETS).toEqual(budgets.backlog);
});

it('counts each backlog and names the queues over budget', async () => {
  expect(await backlogMetrics(testEnv)).toEqual({ auditOutboxPending: 0, externalOperationsOpen: 0, jobsQueued: 0, submissionErasuresPending: 0 });
  const rows = Array.from({ length: BACKLOG_BUDGETS.externalOperationsOpen + 1 }, (_, index) =>
    env.DB.prepare(`INSERT INTO external_operations (id, kind, destination, targets, actor, data_class, state, lease_until)
      VALUES (?, 'publish.page', 'd1', '[]', '{}', 'none', ?, 0)`).bind(`op-${index}`, index % 2 ? 'sent' : 'uncertain'));
  await env.DB.batch(rows);
  await env.DB.prepare("INSERT INTO external_operations (id, kind, destination, targets, actor, data_class, state, lease_until) VALUES ('closed', 'publish.page', 'd1', '[]', '{}', 'none', 'done', 0)").run();
  const metrics = await backlogMetrics(testEnv);
  expect(metrics.externalOperationsOpen).toBe(BACKLOG_BUDGETS.externalOperationsOpen + 1);
  expect(overBudget(metrics)).toEqual(['externalOperationsOpen']);
});

it('reports a queue whose table is not installed as unknown, not as empty', async () => {
  await env.DB.prepare('ALTER TABLE submission_erasures RENAME TO submission_erasures_hidden').run();
  try {
    expect((await backlogMetrics(testEnv)).submissionErasuresPending).toBeNull();
  } finally {
    await env.DB.prepare('ALTER TABLE submission_erasures_hidden RENAME TO submission_erasures').run();
  }
});
