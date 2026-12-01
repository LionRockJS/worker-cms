import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Env } from '../src/types';
import { publishPageToTargets, unpublishPageFromTargets } from '../src/features/publish';
import { sendPublicationDelivery } from '../src/features/publish/audit';
import {
  markInterruptedOperations, OPERATION_LEASE_SECONDS, recordOperationOutcome, recordOperationSent, type ExternalOperation,
} from '../src/core/compliance/operations/external-operations';

// W4b R5a: every publication effect leaves one external_operations row.
const testEnv = env as unknown as Env;
const uuid = 'f0f0f0f0-1111-4222-8333-444444444444';
const actor = { userId: '7', roles: 'admin', sessionSid: 'sid-1', via: 'test' };
type Delivery = Parameters<typeof sendPublicationDelivery>[1];
const delivery = (overrides: Partial<Delivery> = {}): Delivery => ({
  actor, destination: 'test-target', operation: 'page', id: crypto.randomUUID(),
  targetCount: 1, targets: [uuid], dataClass: 'none', ...overrides,
} as Delivery);
const row = (id: string) => env.DB.prepare('SELECT * FROM external_operations WHERE id = ?').bind(id)
  .first<{ kind: string; destination: string; targets: string; actor: string; state: string; attempts: number; lease_until: number }>();

async function cleanup() {
  await env.DB.prepare('DELETE FROM external_operations').run();
  await env.DB.prepare('DELETE FROM pages WHERE uuid = ?').bind(uuid).run();
  await env.PUBLISHED_DB!.prepare('DELETE FROM pages WHERE uuid = ?').bind(uuid).run();
}
beforeEach(cleanup);
afterEach(cleanup);

it('records a publication and its withdrawal as completed operations', async () => {
  const page = await env.DB.prepare("INSERT INTO pages (uuid, name, slug, page_type, lect) VALUES (?, 'Ops', 'ops', 'default', '{}') RETURNING id")
    .bind(uuid).first<{ id: number }>();
  const outcome = await publishPageToTargets(testEnv, page!.id, actor);
  expect(outcome?.failures).toEqual([]);
  await unpublishPageFromTargets(testEnv, uuid, false, actor);

  const { results } = await env.DB.prepare('SELECT kind, destination, targets, actor, state, attempts FROM external_operations ORDER BY rowid').all();
  expect(results).toEqual([
    { kind: 'publish.page', destination: 'd1', targets: JSON.stringify([uuid]), actor: JSON.stringify({ userId: '7', via: 'test' }), state: 'done', attempts: 1 },
    { kind: 'publish.unpublish', destination: 'd1', targets: JSON.stringify([uuid]), actor: JSON.stringify({ userId: '7', via: 'test' }), state: 'done', attempts: 1 },
  ]);
  // Metadata only: the row never carries content.
  expect(JSON.stringify(results)).not.toContain('Ops');
});

it('marks a destination failure uncertain and a refused dispatch withheld', async () => {
  const failed = delivery();
  await expect(sendPublicationDelivery(testEnv, failed, async () => { throw new Error('destination timed out'); })).rejects.toThrow();
  expect((await row(failed.id))?.state).toBe('uncertain');

  const refused = delivery();
  let sent = false;
  await expect(sendPublicationDelivery(testEnv, refused, async () => { sent = true; }, async () => { throw new Error('revoked'); })).rejects.toThrow();
  expect(sent).toBe(false);
  expect((await row(refused.id))?.state).toBe('withheld');
});

it('does not send an effect it cannot record, except an emergency withdrawal', async () => {
  await env.DB.prepare('ALTER TABLE external_operations RENAME TO external_operations_hidden').run();
  try {
    let sent = 0;
    await expect(sendPublicationDelivery(testEnv, delivery(), async () => { sent++; })).rejects.toThrow(/external_operations/);
    expect(sent).toBe(0);
    await sendPublicationDelivery(testEnv, delivery({ operation: 'unpublish', containment: true }), async () => { sent++; });
    expect(sent).toBe(1);
  } finally {
    await env.DB.prepare('ALTER TABLE external_operations_hidden RENAME TO external_operations').run();
  }
});

it('marks a send whose lease expired without an outcome as uncertain', async () => {
  const operation = (id: string): ExternalOperation => ({ id, kind: 'publish.page', destination: 'd1', targets: [uuid], actor: { userId: '7', via: 'test' }, dataClass: 'none' });
  const at = 1_800_000_000;
  await recordOperationSent(testEnv, operation('lost'), at);
  await recordOperationSent(testEnv, operation('in-flight'), at + OPERATION_LEASE_SECONDS);
  await recordOperationSent(testEnv, operation('finished'), at);
  await recordOperationOutcome(testEnv, operation('finished'), 'done', at);

  expect(await markInterruptedOperations(testEnv, at + OPERATION_LEASE_SECONDS + 1)).toBe(1);
  expect((await row('lost'))?.state).toBe('uncertain');
  expect((await row('in-flight'))?.state).toBe('sent');
  expect((await row('finished'))?.state).toBe('done');
});

it('counts a re-send as another attempt and never reopens a resolved operation', async () => {
  const operation: ExternalOperation = { id: 'retried', kind: 'publish.page', destination: 'd1', targets: [uuid], actor: { userId: null, via: 'system:publish' }, dataClass: 'none' };
  await recordOperationSent(testEnv, operation);
  await recordOperationOutcome(testEnv, operation, 'uncertain');
  await recordOperationSent(testEnv, operation);
  expect(await row('retried')).toMatchObject({ state: 'sent', attempts: 2 });

  await env.DB.prepare("UPDATE external_operations SET state = 'resolved', resolution = 'confirmed' WHERE id = 'retried'").run();
  await expect(recordOperationSent(testEnv, operation)).rejects.toThrow('External operation record unavailable');
  expect(await row('retried')).toMatchObject({ state: 'resolved', attempts: 2 });
});
