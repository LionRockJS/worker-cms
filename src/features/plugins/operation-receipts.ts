// Idempotent operation receipts for POST /__cms/pages/unpublish and
// DELETE /__cms/files (Plugin §15.3, Conformance H42/H43/H56).

import type { Env } from '../../types';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { 'cache-control': 'no-store' } as const;

export interface OperationReceiptInput {
  env: Env;
  pluginId: string;
  operationId: string | undefined;
  actorKey: string;
  method: string;
  path: string;
  query: string;
  bodyBytes: ArrayBuffer | string;
}

export type OperationReceiptStart =
  | { kind: 'proceed'; operationId: string; commit: (status: number, body: unknown) => Promise<Response> }
  | { kind: 'response'; response: Response };

async function hashRequest(method: string, path: string, query: string, bodyBytes: ArrayBuffer | string): Promise<string> {
  const enc = new TextEncoder();
  const bodyBuf = typeof bodyBytes === 'string' ? enc.encode(bodyBytes) : new Uint8Array(bodyBytes);
  const prefix = enc.encode(`${method.toUpperCase()}\n${path}\n${query}\n`);
  const combined = new Uint8Array(prefix.byteLength + bodyBuf.byteLength);
  combined.set(prefix, 0);
  combined.set(bodyBuf, prefix.byteLength);
  const digest = await crypto.subtle.digest('SHA-256', combined);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function beginOperationReceipt(input: OperationReceiptInput): Promise<OperationReceiptStart> {
  const op = (input.operationId ?? '').trim().toLowerCase();
  if (!UUID_V4.test(op)) {
    return { kind: 'response', response: Response.json({ error: 'invalid_operation' }, { status: 400, headers: NO_STORE }) };
  }

  const requestHash = await hashRequest(input.method, input.path, input.query, input.bodyBytes);
  const reserved = await input.env.DB.prepare(
    `INSERT OR IGNORE INTO plugin_operation_receipts (plugin_id, operation_id, actor_key, request_hash)
     VALUES (?, ?, ?, ?)`,
  ).bind(input.pluginId, op, input.actorKey, requestHash).run();

  if (!reserved.meta.changes) {
    const existing = await input.env.DB.prepare(
      `SELECT actor_key, request_hash, status, response_json
       FROM plugin_operation_receipts
       WHERE plugin_id = ? AND operation_id = ?`,
    ).bind(input.pluginId, op).first<{
      actor_key: string;
      request_hash: string;
      status: number | null;
      response_json: string | null;
    }>();

    if (!existing || existing.actor_key !== input.actorKey || existing.request_hash !== requestHash) {
      return { kind: 'response', response: Response.json({ error: 'operation_conflict' }, { status: 409, headers: NO_STORE }) };
    }
    if (existing.status !== null && existing.response_json !== null) {
      return {
        kind: 'response',
        response: new Response(existing.response_json, {
          status: existing.status,
          headers: { 'content-type': 'application/json', ...NO_STORE },
        }),
      };
    }
    return { kind: 'response', response: Response.json({ error: 'operation_in_progress' }, { status: 409, headers: NO_STORE }) };
  }

  return {
    kind: 'proceed',
    operationId: op,
    async commit(status: number, body: unknown): Promise<Response> {
      const text = JSON.stringify(body);
      await input.env.DB.prepare(
        `UPDATE plugin_operation_receipts
         SET status = ?, response_json = ?, completed_at = CURRENT_TIMESTAMP
         WHERE plugin_id = ? AND operation_id = ?`,
      ).bind(status, text, input.pluginId, op).run();
      return new Response(text, {
        status,
        headers: { 'content-type': 'application/json', ...NO_STORE },
      });
    },
  };
}
