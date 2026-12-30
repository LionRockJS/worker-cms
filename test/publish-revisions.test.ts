import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reserveWithdrawals, dispatchReservedWithdrawals } from '../src/features/publish';
import { publishedCopies } from '../src/features/publish/submission-erasure';
import { retryWithdrawals } from '../src/features/publish/withdrawals';
import { pluginAdapter } from '../src/features/publish/plugin-adapter';
import { currentPageRevision } from '../src/features/publish/revisions';
import type { PublishPluginTarget, PublishSnapshot } from '../src/contracts/publish';

const PAGE_UUID = '0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d';

function snapshot(): PublishSnapshot {
  return {
    page: {
      id: 1,
      uuid: PAGE_UUID,
      name: 'Spring Gala',
      slug: 'spring-gala',
      page_type: 'event',
      lect: '{"title":{"en":"Gala"}}',
      weight: 0,
      page_id: null,
      parent_uuid: null,
      start: null,
      end: null,
      timezone: 'UTC',
      created_at: '2026-05-01T10:00:00Z',
      updated_at: '2026-05-01T10:00:00Z',
      deleted_at: null,
      submission_origin: null,
    } as PublishSnapshot['page'],
    tags: [],
    tagCatalogue: [],
    publishedAt: '2026-05-01T10:00:00Z',
  };
}

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM publish_recipients').run();
  await env.DB.prepare('DELETE FROM publish_withdrawals').run();
  await env.DB.prepare('DELETE FROM publish_page_revisions').run();
});

describe('Plugin §12 publish revisions (P11, P16, P18)', () => {
  it('P11/P18: refuses page delivery and does not confirm removal for an unversioned target', async () => {
    const calls: string[] = [];
    const target: PublishPluginTarget = {
      id: 'legacy',
      supportsRevisions: false,
      accepts: () => true,
      hidesContacts: false,
      async send(path) {
        calls.push(path);
        return new Response(null, { status: 204 });
      },
    };
    const adapter = pluginAdapter(target, env.DB);

    await expect(adapter.publish(snapshot(), { operationId: 'op-1' })).rejects.toThrow(/pageRevisions/);
    expect(calls).toEqual([]);

    // Removal IS still attempted, but 204 from an unversioned target leaves it pending.
    await expect(adapter.unpublish(PAGE_UUID, { operationId: 'op-2' })).rejects.toThrow(/unverified/);
    expect(calls).toEqual(['/publish/remove']);
  });

  it('sends monotonic x-cms-page-revision and reuses it on retry of the same operation', async () => {
    const seen: Array<{ path: string; op?: string; rev?: number }> = [];
    const target: PublishPluginTarget = {
      id: 'ipfs',
      supportsRevisions: true,
      accepts: () => true,
      hidesContacts: false,
      async send(path, _body, op, rev) {
        seen.push({ path, op, rev });
        return new Response('ok');
      },
    };
    const adapter = pluginAdapter(target, env.DB);

    await adapter.publish(snapshot(), { operationId: 'op-1' });
    await adapter.publish(snapshot(), { operationId: 'op-1' });
    await adapter.unpublish(PAGE_UUID, { operationId: 'op-2' });
    await adapter.publish(snapshot(), { operationId: 'op-3' });

    expect(seen).toEqual([
      { path: '/publish/page', op: 'op-1', rev: 1 },
      { path: '/publish/page', op: 'op-1', rev: 1 },
      { path: '/publish/remove', op: 'op-2', rev: 2 },
      { path: '/publish/page', op: 'op-3', rev: 3 },
    ]);
  });

  it('P16: raises revision floor on stale_revision without retrying publication, and re-issues withdrawal above latest', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: Array<{ path: string; op?: string; rev?: number }> = [];
    const target: PublishPluginTarget = {
      id: 'webhook',
      supportsRevisions: true,
      accepts: () => true,
      hidesContacts: false,
      async send(path, _body, op, rev) {
        seen.push({ path, op, rev });
        if ((rev ?? 0) <= 8) {
          return Response.json({ error: 'stale_revision', latest: 8 }, { status: 409 });
        }
        return new Response('ok');
      },
    };
    const adapter = pluginAdapter(target, env.DB);

    // Publication fails with stale_revision, raises floor to 8, and does NOT auto-retry.
    await expect(adapter.publish(snapshot(), { operationId: 'backup-op' })).rejects.toThrow(/stale_revision/);
    expect(seen).toEqual([{ path: '/publish/page', op: 'backup-op', rev: 1 }]);
    expect((await currentPageRevision(env.DB, 'plugin:webhook', PAGE_UUID))?.revision).toBe(8);

    // A fresh authorized publication now gets revision 9 and succeeds.
    await adapter.publish(snapshot(), { operationId: 'fresh-op' });
    expect(seen[1]).toEqual({ path: '/publish/page', op: 'fresh-op', rev: 9 });

    // For a withdrawal that hits stale_revision (simulate target at latest=12), host raises floor and re-issues at 13.
    const removeSeen: Array<{ op?: string; rev?: number }> = [];
    const removeTarget: PublishPluginTarget = {
      id: 'webhook-rm',
      supportsRevisions: true,
      accepts: () => true,
      hidesContacts: false,
      async send(_path, _body, op, rev) {
        removeSeen.push({ op, rev });
        if ((rev ?? 0) <= 12) return Response.json({ error: 'stale_revision', latest: 12 }, { status: 409 });
        return new Response('ok');
      },
    };
    await pluginAdapter(removeTarget, env.DB).unpublish(PAGE_UUID, { operationId: 'rm-1' });
    expect(removeSeen).toHaveLength(2);
    expect(removeSeen[0]).toEqual({ op: 'rm-1', rev: 1 });
    expect(removeSeen[1].rev).toBe(13);
    expect(removeSeen[1].op).not.toBe('rm-1');
    err.mockRestore();
  });
});

it('retries only the original recipient with the same revision after a restart and lost acknowledgement', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(new Response(null, { status: 204 }));
  const target = { id: 'mirror', approvalKey: 'original', supportsRevisions: true, accepts: () => true, hidesContacts: false, send };
  const op = crypto.randomUUID();
  await expect(pluginAdapter(target, env.DB).unpublish(PAGE_UUID, { operationId: op })).rejects.toThrow('lost');
  const restarted = pluginAdapter(target, env.DB);
  expect(await retryWithdrawals(env, [restarted])).toBe(0);
  const due = () => env.DB.prepare('UPDATE publish_withdrawals SET retry_at=0').run();
  await due();
  expect(await retryWithdrawals(env, [pluginAdapter({ ...target, approvalKey: 'replacement' }, env.DB)])).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  await due();
  const results = await Promise.all([retryWithdrawals(env, [restarted]), retryWithdrawals(env, [restarted])]);
  expect(results.sort()).toEqual([0, 1]);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(await env.DB.prepare('SELECT * FROM publish_withdrawals').first()).toBeNull();
});

it('a late stale_revision refusal cannot reissue a withdrawal over a newer publication', async () => {
  const send = vi.fn();
  const adapter = pluginAdapter({ id: 'mirror', supportsRevisions: true, accepts: () => true, hidesContacts: false, send }, env.DB);
  send.mockImplementationOnce(async () => {
    await adapter.publish(snapshot(), { operationId: 'restored' });
    return Response.json({ error: 'stale_revision', latest: 9 }, { status: 409 });
  }).mockResolvedValueOnce(new Response('ok'));
  await adapter.unpublish(PAGE_UUID, { operationId: 'old' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(await currentPageRevision(env.DB, adapter.id, PAGE_UUID)).toEqual({ revision: 2, last_operation_id: 'restored' });
  expect(await env.DB.prepare('SELECT * FROM publish_withdrawals').first()).toBeNull();
});

it('keeps an offline plugin-only copy visible until its original recipient confirms removal', async () => {
  const cfg = { ...env, PUBLISH_TARGETS: '' };
  const send = vi.fn(async () => new Response(null, { status: 204 }));
  const target = { id: 'mirror', approvalKey: 'original', supportsRevisions: true, accepts: () => true, hidesContacts: false, send };
  const original = pluginAdapter(target, cfg.DB);
  await original.publish(snapshot());
  expect(await publishedCopies(cfg, [PAGE_UUID], true)).toEqual([PAGE_UUID]);
  await cfg.DB.batch(await reserveWithdrawals(cfg, [PAGE_UUID]));
  const outcome = await dispatchReservedWithdrawals(cfg, [{ uuid: PAGE_UUID }]);
  expect(outcome.failures).toEqual(['plugin:mirror']);
  const replacement = pluginAdapter({ ...target, approvalKey: 'replacement' }, cfg.DB);
  await replacement.publish(snapshot());
  await cfg.DB.prepare('UPDATE publish_withdrawals SET retry_at=0').run();
  expect(await retryWithdrawals(cfg, [replacement, original])).toBe(1);
  expect(await cfg.DB.prepare('SELECT recipient FROM publish_recipients').all().then(r => r.results))
    .toEqual([{ recipient: 'replacement' }]);
  await replacement.unpublish(PAGE_UUID);
  expect(await publishedCopies(cfg, [PAGE_UUID], true)).toEqual([]);
});
