import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Env } from '../src/types';
import { OPERATION_RETENTION_DAYS, pruneFinishedOperations } from '../src/core/compliance/evidence/operation-retention';

// W12: finished external operation records are kept 365 days, then pruned with a receipt.
const testEnv = env as unknown as Env;
const DAY = 86_400_000;
const stamp = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 19).replace('T', ' ');

async function add(id: string, state: string, daysAgo: number, { destination = 'd1', finished = daysAgo } = {}) {
  await env.DB.prepare(`INSERT INTO external_operations (id, kind, destination, targets, actor, data_class, state, lease_until, created_at, updated_at)
    VALUES (?, 'publish.page', ?, '[]', '{}', 'none', ?, ?, ?, ?)`)
    .bind(id, destination, state, Math.floor((Date.now() - daysAgo * DAY) / 1000), stamp(daysAgo), stamp(finished)).run();
}
const remaining = async () => (await env.DB.prepare('SELECT id FROM external_operations ORDER BY id').all<{ id: string }>()).results.map(({ id }) => id);
const receipts = async () => (await env.DB.prepare("SELECT actor_user_id, acting_via, detail FROM audit_events WHERE action = 'operation.retention-prune'")
  .all<{ actor_user_id: string | null; acting_via: string; detail: string }>()).results;

async function cleanup() {
  await env.DB.prepare('DELETE FROM external_operations').run();
  await env.DB.prepare("DELETE FROM audit_events WHERE action = 'operation.retention-prune'").run();
}
beforeEach(cleanup);
afterEach(cleanup);

it('prunes only finished records past retention and names them in one receipt', async () => {
  const old = OPERATION_RETENTION_DAYS + 5;
  await add('old-done', 'done', old);
  await add('old-resolved', 'resolved', old);
  await add('old-resolved-recently', 'resolved', old, { finished: 10 });
  await add('old-withheld', 'withheld', old);
  await add('recent-done', 'done', OPERATION_RETENTION_DAYS - 5);
  await add('old-uncertain', 'uncertain', old, { destination: 'plugin:other' });

  expect(await pruneFinishedOperations(testEnv)).toBe(2);
  expect(await remaining()).toEqual(['old-resolved-recently', 'old-uncertain', 'old-withheld', 'recent-done']);
  const [receipt, ...others] = await receipts();
  expect(others).toEqual([]);
  expect(receipt).toMatchObject({ actor_user_id: null, acting_via: 'system:operation-retention' });
  expect(JSON.parse(receipt.detail)).toMatchObject({ count: 2, operations: ['old-done', 'old-resolved'] });
  expect(await pruneFinishedOperations(testEnv)).toBe(0);
  expect(await receipts()).toHaveLength(1);
});

it('keeps a later record while an older operation at the same destination is open', async () => {
  await add('a-open', 'uncertain', 400);
  await add('b-later', 'done', 399);
  expect(await pruneFinishedOperations(testEnv)).toBe(0);
  await env.DB.prepare("UPDATE external_operations SET state = 'resolved' WHERE id = 'a-open'").run();
  expect(await pruneFinishedOperations(testEnv)).toBe(2);
});

it('deletes nothing when the receipt cannot be written', async () => {
  await add('old-done', 'done', 400);
  await env.DB.prepare(`CREATE TRIGGER operation_retention_fault BEFORE INSERT ON audit_events
    WHEN NEW.action = 'operation.retention-prune' BEGIN SELECT RAISE(IGNORE); END`).run();
  try {
    await expect(pruneFinishedOperations(testEnv)).rejects.toThrow();
  } finally {
    await env.DB.prepare('DROP TRIGGER operation_retention_fault').run();
  }
  expect(await remaining()).toEqual(['old-done']);
});

it('finds nothing to prune through the open-operations index', async () => {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT id FROM external_operations
    WHERE state IN ('done', 'resolved') AND lease_until < unixepoch('2026-01-01') AND updated_at < '2026-01-01'`).all<{ detail: string }>();
  expect(results.map(({ detail }) => detail).join()).toContain('idx_external_operations_open (state=? AND lease_until<?)');
});
