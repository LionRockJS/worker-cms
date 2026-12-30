import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { signActingToken } from '../src/features/plugins/acting-user';
import { clearManifestCache, __clearInjectedFetchers, __injectPluginFetcher } from '../src/features/plugins/registry';
import { pluginTenantId } from '../src/features/plugins/proxy';
import { signedFetch } from './signed-fetch';

const worker = (exports as unknown as { default: Fetcher }).default;
const PLUGIN = 'conformance';
const SECRET = 'conformance-plugin-secret-0123456789';

async function seedPlugin(manifest: Record<string, unknown>, capabilities: string[] = [], filePrefixes: string[] = []) {
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  const row = await env.DB.prepare('INSERT INTO plugins (label, url, enabled, secret) VALUES (?, ?, 1, ?) RETURNING id')
    .bind(PLUGIN, url, SECRET).first<{ id: number }>();
  await env.DB.prepare('INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id, approved_by) VALUES (?, ?, ?)')
    .bind(row!.id, PLUGIN, 'admin@example.test').run();
  for (const cap of capabilities) {
    await env.DB.prepare('INSERT INTO plugin_capability_approvals (plugin_id, capability, approved_by) VALUES (?, ?, ?)')
      .bind(PLUGIN, cap, 'admin@example.test').run();
  }
  for (const prefix of filePrefixes) {
    await env.DB.prepare('INSERT INTO plugin_file_prefix_approvals (plugin_id, prefix, approved_by) VALUES (?, ?, ?)')
      .bind(PLUGIN, prefix, 'admin@example.test').run();
  }
  __injectPluginFetcher(url, {
    fetch: async () => Response.json({
      id: PLUGIN,
      name: 'Conformance',
      version: '1.0.0',
      protocolVersion: 1,
      trustLevel: 'server-only',
      ...manifest,
    }),
  } as unknown as Fetcher);
}

async function seedUser(role: string): Promise<{ id: number; token: string }> {
  const user = await env.DB.prepare(
    'INSERT INTO users (oauth_id, email, name, role) VALUES (?, ?, ?, ?) RETURNING id',
  ).bind(`oauth-${crypto.randomUUID()}`, `${role}-${crypto.randomUUID()}@example.test`, role, role).first<{ id: number }>();
  const token = await signActingToken(env, { tenantId: pluginTenantId(env), pluginId: PLUGIN, userId: user!.id });
  return { id: user!.id, token: token! };
}

beforeEach(async () => {
  clearManifestCache();
  __clearInjectedFetchers();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM publish_withdrawals'),
    env.DB.prepare('DELETE FROM publish_recipients'),
    env.DB.prepare('DELETE FROM plugin_page_type_approvals'),
    env.DB.prepare('DELETE FROM plugin_operation_receipts'),
    env.DB.prepare('DELETE FROM plugin_refund_receipts'),
    env.DB.prepare('DELETE FROM plugin_charge_receipts'),
    env.DB.prepare('DELETE FROM credit_wallets'),
    env.DB.prepare('DELETE FROM credit_ledger'),
    env.DB.prepare('DELETE FROM plugin_file_prefix_approvals'),
    env.DB.prepare('DELETE FROM plugin_capability_approvals'),
    env.DB.prepare('DELETE FROM plugin_identity_approvals'),
    env.DB.prepare('DELETE FROM plugins'),
    env.DB.prepare('DELETE FROM pages'),
  ]);
  await env.PUBLISHED_DB.prepare('DELETE FROM pages').run();
});

describe('Files DELETE & cursor binding (H34, H42, H43, H55, H56)', () => {
  it('H43 serializes duplicates and binds the original bytes and registration', async () => {
    await seedPlugin({ filePrefixes: ['reports/'] }, [], ['reports/']);
    const admin = await seedUser('admin');
    const operationId = crypto.randomUUID();
    const key = 'reports/race.txt';
    const remove = (byte: number) => signedFetch(worker, new Request('http://localhost/__cms/files?key=' + key, {
      method: 'DELETE',
      headers: {
        'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET,
        'x-acting-user-token': admin.token, 'x-cms-operation-id': operationId,
      },
      body: new Uint8Array([byte]),
    }));
    await env.MEDIA_BUCKET.put(key, 'original');
    const [first, second] = await Promise.all([remove(255), remove(255)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await first.json()).toEqual(await second.json());
    expect(await env.MEDIA_BUCKET.head(key)).toBeNull();
    await env.MEDIA_BUCKET.put(key, 'replacement');
    await env.DB.prepare("UPDATE plugin_operation_receipts SET created_at=datetime('now','-23 hours'), completed_at=datetime('now','-23 hours') WHERE operation_id=?").bind(operationId).run();
    expect((await remove(254)).status).toBe(409);
    expect((await remove(255)).status).toBe(200);
    expect(await (await env.MEDIA_BUCKET.get(key))?.text()).toBe('replacement');
    await env.DB.prepare('UPDATE plugins SET uuid = ? WHERE label = ?').bind(crypto.randomUUID(), PLUGIN).run();
    clearManifestCache();
    expect((await remove(255)).status).toBe(200);
    expect(await env.MEDIA_BUCKET.head(key)).toBeNull();
    expect(await env.DB.prepare('SELECT count(*) FROM plugin_operation_receipts WHERE operation_id = ?')
      .bind(operationId).first('count(*)')).toBe(2);
  });

  it('enforces bound cursors (H55) and idempotent file deletion with operation receipts (H34, H42, H56)', async () => {
    await seedPlugin({ filePrefixes: ['reports/', 'other/'] }, [], ['reports/', 'other/']);
    const admin = await seedUser('admin');
    const authHeaders = {
      'x-plugin-id': PLUGIN,
      'x-plugin-secret': SECRET,
      'x-acting-user-id': String(admin.id),
      'x-acting-user-token': admin.token,
    };

    // Put 3 files under reports/ and 1 under other/
    for (const key of ['reports/a.txt', 'reports/b.txt', 'reports/c.txt', 'other/z.txt']) {
      const put = await signedFetch(worker, new Request(`http://localhost/__cms/files?key=${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: { ...authHeaders, 'content-type': 'text/plain' },
        body: `body:${key}`,
      }));
      expect(put.status).toBe(200);
    }

    // H55: Paginate limit=1 and verify cursor binding
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let step = 0; step < 5; step++) {
      const qs = new URLSearchParams({ prefix: 'reports/', limit: '1', ...(cursor ? { cursor } : {}) });
      const res = await signedFetch(worker, new Request(`http://localhost/__cms/files?${qs}`, { headers: authHeaders }));
      expect(res.status).toBe(200);
      const body = await res.json() as { objects: Array<{ key: string }>; truncated: boolean; cursor: string | null };
      seen.push(...body.objects.map((o) => o.key));
      if (step === 0) {
        expect(body.truncated).toBe(true);
        expect(typeof body.cursor).toBe('string');
        // Tampered cursor -> 400 invalid_cursor
        const tampered = await signedFetch(worker, new Request(`http://localhost/__cms/files?prefix=reports/&limit=1&cursor=${encodeURIComponent(body.cursor + 'x')}`, { headers: authHeaders }));
        expect(tampered.status).toBe(400);
        await expect(tampered.json()).resolves.toMatchObject({ error: 'invalid_cursor' });
        // Reused on another prefix -> 400 invalid_cursor
        const wrongPrefix = await signedFetch(worker, new Request(`http://localhost/__cms/files?prefix=other/&limit=1&cursor=${encodeURIComponent(body.cursor!)}`, { headers: authHeaders }));
        expect(wrongPrefix.status).toBe(400);
        await expect(wrongPrefix.json()).resolves.toMatchObject({ error: 'invalid_cursor' });
      }
      cursor = body.cursor;
      if (!body.truncated) {
        expect(body.cursor).toBeNull();
        break;
      }
    }
    expect(seen).toEqual(['reports/a.txt', 'reports/b.txt', 'reports/c.txt']);

    // H34: DELETE without acting token -> 401 acting_token_required
    const unauthed = await signedFetch(worker, new Request('http://localhost/__cms/files?key=reports/a.txt', {
      method: 'DELETE',
      headers: { 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET, 'x-cms-operation-id': crypto.randomUUID() },
    }));
    expect(unauthed.status).toBe(401);
    await expect(unauthed.json()).resolves.toMatchObject({ error: 'acting_token_required' });

    // H56: malformed operation id -> 400 invalid_operation
    const badOp = await signedFetch(worker, new Request('http://localhost/__cms/files?key=reports/a.txt', {
      method: 'DELETE',
      headers: { ...authHeaders, 'x-cms-operation-id': 'not-a-uuid' },
    }));
    expect(badOp.status).toBe(400);
    await expect(badOp.json()).resolves.toMatchObject({ error: 'invalid_operation' });

    // H42/H56: valid DELETE, replace file, retry same operation id (must NOT delete replacement!), reuse id for another key -> 409
    const opId = crypto.randomUUID();
    const del1 = await signedFetch(worker, new Request('http://localhost/__cms/files?key=reports/a.txt', {
      method: 'DELETE',
      headers: { ...authHeaders, 'x-cms-operation-id': opId },
    }));
    expect(del1.status).toBe(200);
    await expect(del1.json()).resolves.toEqual({ ok: true, key: 'reports/a.txt' });

    // Re-upload replacement at same key
    await signedFetch(worker, new Request('http://localhost/__cms/files?key=reports/a.txt', {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'text/plain' },
      body: 'replacement',
    }));
    // Exact retry with same operation id returns cached 200 and leaves replacement intact
    const delRetry = await signedFetch(worker, new Request('http://localhost/__cms/files?key=reports/a.txt', {
      method: 'DELETE',
      headers: { ...authHeaders, 'x-cms-operation-id': opId },
    }));
    expect(delRetry.status).toBe(200);
    const stillThere = await signedFetch(worker, new Request('http://localhost/__cms/files?key=reports/a.txt', { headers: authHeaders }));
    expect(stillThere.status).toBe(200);
    expect(await stillThere.text()).toBe('replacement');

    // Reusing opId for a different key -> 409 operation_conflict
    const conflict = await signedFetch(worker, new Request('http://localhost/__cms/files?key=reports/b.txt', {
      method: 'DELETE',
      headers: { ...authHeaders, 'x-cms-operation-id': opId },
    }));
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toMatchObject({ error: 'operation_conflict' });
  });
});

describe('POST /__cms/pages/unpublish (H36, H42, H43)', () => {
  it('reports a pending withdrawal again without starting another operation or removing a replacement', async () => {
    await seedPlugin({ capabilities: ['publish:trigger'], contentTypes: {
      blueprint: { conformance_event: ['title'] }, writeTypes: ['conformance_event'],
    } }, ['publish:trigger']);
    await env.DB.prepare("INSERT INTO plugin_page_type_approvals (plugin_id,page_type,access,approved_by) VALUES (?,'conformance_event','write','admin')")
      .bind(PLUGIN).run();
    const publisher = await seedUser('admin');
    const uuid = crypto.randomUUID();
    const page = await env.DB.prepare("INSERT INTO pages (uuid,name,slug,page_type) VALUES (?,'Pending','pending','conformance_event') RETURNING id")
      .bind(uuid).first<{ id: number }>();
    await env.DB.prepare("INSERT INTO publish_recipients VALUES (?, 'absent-recipient', 'plugin:offline')").bind(uuid).run();
    const request = (operation: string) => signedFetch(worker, new Request('http://localhost/__cms/pages/unpublish', {
      method: 'POST', headers: {
        'content-type': 'application/json', 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET,
        'x-acting-user-id': String(publisher.id), 'x-acting-user-token': publisher.token, 'x-cms-operation-id': operation,
      }, body: JSON.stringify({ ids: [page!.id] }),
    }));
    const op = crypto.randomUUID();
    const first = await (await request(op)).json();
    expect(first).toMatchObject({ unpublished: [page!.id], withdrawal: 'pending' });
    const pending = () => env.DB.prepare("SELECT operation_id,revision FROM publish_withdrawals WHERE recipient='absent-recipient'").first();
    const original = await pending();
    expect(original).not.toBeNull();
    await env.PUBLISHED_DB.prepare("INSERT INTO pages (uuid,name,slug) VALUES (?,'Replacement','replacement')").bind(uuid).run();
    expect(await (await request(crypto.randomUUID())).json()).toEqual(first);
    expect(await pending()).toEqual(original);
    // Simulate loss of the final response after the pending receipt was saved.
    await env.DB.prepare('UPDATE plugin_operation_receipts SET status=NULL,completed_at=NULL WHERE operation_id=?').bind(op).run();
    expect(await (await request(op)).json()).toEqual(first);
    expect(await pending()).toEqual(original);
    expect(await env.PUBLISHED_DB.prepare('SELECT name FROM pages WHERE uuid=?').bind(uuid).first()).toEqual({ name: 'Replacement' });
  });

  it('enforces content:publish, withdraws live pages, leaves drafts intact, and honors operation receipts', async () => {
    await seedPlugin(
      { capabilities: ['publish:trigger'], contentTypes: { blueprint: { conformance_event: ['title'] }, writeTypes: ['conformance_event'] } },
      ['publish:trigger'],
    );
    await env.DB.prepare('INSERT INTO plugin_page_type_approvals (plugin_id, page_type, access, approved_by) VALUES (?, ?, ?, ?)')
      .bind(PLUGIN, 'conformance_event', 'write', 'admin@example.test').run();
    const writer = await seedUser('viewer');
    const publisher = await seedUser('admin');

    const uuid = crypto.randomUUID();
    const page = await env.DB.prepare(
      'INSERT INTO pages (uuid, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?) RETURNING id',
    ).bind(uuid, 'Spring Gala', 'spring-gala', 'conformance_event', '{"title":{"en":"Gala"}}').first<{ id: number }>();
    await env.PUBLISHED_DB.prepare(
      'INSERT INTO pages (uuid, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?)',
    ).bind(uuid, 'Spring Gala', 'spring-gala', 'conformance_event', '{"title":{"en":"Gala"}}').run();

    // User without content:publish -> 403 forbidden_user_action
    const refused = await signedFetch(worker, new Request('http://localhost/__cms/pages/unpublish', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-plugin-id': PLUGIN,
        'x-plugin-secret': SECRET,
        'x-acting-user-id': String(writer.id),
        'x-acting-user-token': writer.token,
        'x-cms-operation-id': crypto.randomUUID(),
      },
      body: JSON.stringify({ ids: [page!.id] }),
    }));
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({ error: 'forbidden_user_action' });

    // Publisher withdraws with op1 -> 200, live row removed, draft unchanged
    const op1 = crypto.randomUUID();
    const ok = await signedFetch(worker, new Request('http://localhost/__cms/pages/unpublish', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-plugin-id': PLUGIN,
        'x-plugin-secret': SECRET,
        'x-acting-user-id': String(publisher.id),
        'x-acting-user-token': publisher.token,
        'x-cms-operation-id': op1,
      },
      body: JSON.stringify({ ids: [page!.id] }),
    }));
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      unpublished: [page!.id],
      errors: [],
      count: 1,
      withdrawal: 'complete',
    });
    expect(await env.PUBLISHED_DB.prepare('SELECT 1 FROM pages WHERE uuid = ?').bind(uuid).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM pages WHERE uuid = ?').bind(uuid).first()).not.toBeNull();

    // Exact retry with op1 returns original 200 receipt
    const retry = await signedFetch(worker, new Request('http://localhost/__cms/pages/unpublish', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-plugin-id': PLUGIN,
        'x-plugin-secret': SECRET,
        'x-acting-user-id': String(publisher.id),
        'x-acting-user-token': publisher.token,
        'x-cms-operation-id': op1,
      },
      body: JSON.stringify({ ids: [page!.id] }),
    }));
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toMatchObject({ unpublished: [page!.id], count: 1 });

    // Fresh op2 sees page is no longer published -> not_published
    const second = await signedFetch(worker, new Request('http://localhost/__cms/pages/unpublish', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-plugin-id': PLUGIN,
        'x-plugin-secret': SECRET,
        'x-acting-user-id': String(publisher.id),
        'x-acting-user-token': publisher.token,
        'x-cms-operation-id': crypto.randomUUID(),
      },
      body: JSON.stringify({ ids: [page!.id] }),
    }));
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      unpublished: [],
      count: 0,
      errors: [expect.objectContaining({ id: page!.id, error: 'not_published' })],
    });
  });
});

describe('POST /__cms/credits/refund (F09, F12)', () => {
  it('supports idempotent partial refunds and rejects excess or conflicting refunds', async () => {
    await seedPlugin({
      credits: [{ key: 'send_email', label: 'Send email', charge: 'metered', unit: 'email', default: 1, per: 1 }],
    });
    const payer = await seedUser('admin');
    await env.DB.prepare('INSERT INTO credit_wallets (user_id, currency, balance) VALUES (?, ?, ?)').bind(payer.id, 'credit', 10).run();

    const chargeRes = await signedFetch(worker, new Request('http://localhost/__cms/credits/charge', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-plugin-id': PLUGIN,
        'x-plugin-secret': SECRET,
        'x-acting-user-id': String(payer.id),
        'x-acting-user-token': payer.token,
      },
      body: JSON.stringify({ key: 'send_email', quantity: 5, charge_id: 'chg-f09-1' }),
    }));
    expect(chargeRes.status).toBe(200);
    await expect(chargeRes.json()).resolves.toMatchObject({ ok: true, charged: 5, balance: 5 });

    // Refund 2 units
    const r1 = await signedFetch(worker, new Request('http://localhost/__cms/credits/refund', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET },
      body: JSON.stringify({ charge_id: 'chg-f09-1', refund_id: 'ref-1', quantity: 2 }),
    }));
    expect(r1.status).toBe(200);
    await expect(r1.json()).resolves.toEqual({ ok: true, duplicate: false, refunded: 2, currency: 'credit' });

    // Repeat same refund -> duplicate: true, balance still 7
    const r1Dup = await signedFetch(worker, new Request('http://localhost/__cms/credits/refund', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET },
      body: JSON.stringify({ charge_id: 'chg-f09-1', refund_id: 'ref-1', quantity: 2 }),
    }));
    expect(r1Dup.status).toBe(200);
    await expect(r1Dup.json()).resolves.toEqual({ ok: true, duplicate: true, refunded: 2, currency: 'credit' });

    const bal = await env.DB.prepare('SELECT balance FROM credit_wallets WHERE user_id = ? AND currency = ?')
      .bind(payer.id, 'credit').first<{ balance: number }>();
    expect(bal?.balance).toBe(7);

    // Conflict on ref-1 with different quantity -> 409 refund_id_conflict
    const conflict = await signedFetch(worker, new Request('http://localhost/__cms/credits/refund', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET },
      body: JSON.stringify({ charge_id: 'chg-f09-1', refund_id: 'ref-1', quantity: 1 }),
    }));
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toMatchObject({ error: 'refund_id_conflict' });

    // Refund 4 more (exceeds remaining 3) -> 409 refund_exceeds_charge
    const exceed = await signedFetch(worker, new Request('http://localhost/__cms/credits/refund', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET },
      body: JSON.stringify({ charge_id: 'chg-f09-1', refund_id: 'ref-2', quantity: 4 }),
    }));
    expect(exceed.status).toBe(409);
    await expect(exceed.json()).resolves.toMatchObject({ error: 'refund_exceeds_charge' });

    // Unknown charge -> 404 unknown_charge
    const missing = await signedFetch(worker, new Request('http://localhost/__cms/credits/refund', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-id': PLUGIN, 'x-plugin-secret': SECRET },
      body: JSON.stringify({ charge_id: 'chg-missing', refund_id: 'ref-3' }),
    }));
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ error: 'unknown_charge' });
  });
});
