// Idempotent operation receipts for POST /__cms/pages/unpublish and
// DELETE /__cms/files (Plugin §15.3, Conformance H42/H43/H56).

import { abortIf } from '../../core/db/transaction-guard';
import { pluginTenantId } from './proxy';
import type { PluginAuth } from './api/types';
import type { Env } from '../../types';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { 'cache-control': 'no-store' } as const;

export interface OperationReceiptInput {
  env: Env;
  auth: PluginAuth;
  operationId: string | undefined;
  actorKey: string;
  method: string;
  path: string;
  query: string;
  bodyBytes: ArrayBuffer;
}

export type OperationReceiptStart =
  | { kind: 'proceed'; operationId: string;
      stageWithdrawal(body: unknown, reservations: D1PreparedStatement[]): Promise<void>;
      commit(status: number, body: unknown): Promise<Response> }
  | { kind: 'response'; response: Response };

async function hashRequest(method: string, path: string, query: string, bodyBytes: ArrayBuffer): Promise<string> {
  const enc = new TextEncoder();
  const bodyBuf = new Uint8Array(bodyBytes);
  const prefix = enc.encode(`${method.toUpperCase()}\n${path}\n${query}\n`);
  const combined = new Uint8Array(prefix.byteLength + bodyBuf.byteLength);
  combined.set(prefix, 0);
  combined.set(bodyBuf, prefix.byteLength);
  const digest = await crypto.subtle.digest('SHA-256', combined);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// The same manifest name may be registered again after removal. Bind
// cursors and operation IDs to the durable registration, never to its key.
export function registrationScope(env: Env, auth: PluginAuth): string {
  const uuid = auth.plugin.registration?.uuid;
  if (!uuid) throw new Error('Missing registration identity');
  return JSON.stringify([pluginTenantId(env), uuid, auth.pluginId]);
}

export async function beginOperationReceipt(input: OperationReceiptInput): Promise<OperationReceiptStart> {
  const op = (input.operationId ?? '').trim().toLowerCase();
  if (!UUID_V4.test(op)) {
    return { kind: 'response', response: Response.json({ error: 'invalid_operation' }, { status: 400, headers: NO_STORE }) };
  }

  const requestHash = await hashRequest(input.method, input.path, input.query, input.bodyBytes);
  const scope = registrationScope(input.env, input.auth);
  // Pre-upgrade receipts have only the manifest ID. Do not repeat their
  // effects or disclose their results to a potentially new registration.
  const reserved = await input.env.DB.prepare(
    `INSERT OR IGNORE INTO plugin_operation_receipts (plugin_id, operation_id, actor_key, request_hash)
     SELECT ?, ?, ?, ? WHERE NOT EXISTS (
       SELECT 1 FROM plugin_operation_receipts WHERE plugin_id = ? AND operation_id = ?
     )`,
  ).bind(scope, op, input.actorKey, requestHash, input.auth.pluginId, op).run();

  if (!reserved.meta.changes) {
    const read = input.env.DB.prepare(
      `SELECT actor_key, request_hash, status, response_json
       FROM plugin_operation_receipts WHERE plugin_id = ? AND operation_id = ?`,
    ).bind(scope, op);
    // Wait briefly for the winning request. A slow or interrupted owner
    // keeps its reservation. A retry must never take over its effect.
    const delays = [0, 10, 25, 50, 100, 200, 400, 800];
    for (const delay of delays) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const existing = await read.first<{
        actor_key: string;
        request_hash: string;
        status: number | null;
        response_json: string | null;
      }>();
      if (!existing || existing.actor_key !== input.actorKey || existing.request_hash !== requestHash) {
        return { kind: 'response', response: Response.json({ error: 'operation_conflict' }, { status: 409, headers: NO_STORE }) };
      }
      // A staged withdrawal and all target obligations committed together.
      // After a crash we can replay pending without sending another removal.
      if (existing.response_json !== null && (existing.status !== null || delay === delays.at(-1))) {
        return {
          kind: 'response',
          response: new Response(existing.response_json, {
            status: existing.status ?? 200,
            headers: { 'content-type': 'application/json', ...NO_STORE },
          }),
        };
      }
    }
    return { kind: 'response', response: Response.json({ error: 'operation_in_progress' }, { status: 409, headers: NO_STORE }) };
  }

  return {
    kind: 'proceed',
    operationId: op,
    async stageWithdrawal(body, reservations) {
      await input.env.DB.batch([
        input.env.DB.prepare(`UPDATE plugin_operation_receipts SET response_json=?
          WHERE plugin_id=? AND operation_id=? AND actor_key=? AND request_hash=?
          AND status IS NULL AND response_json IS NULL`)
          .bind(JSON.stringify(body), scope, op, input.actorKey, requestHash),
        abortIf(input.env, 'changes()<>1'),
        ...reservations,
      ]);
    },
    async commit(status: number, body: unknown): Promise<Response> {
      const text = JSON.stringify(body);
      const completed = await input.env.DB.prepare(
        `UPDATE plugin_operation_receipts
         SET status = ?, response_json = ?, completed_at = CURRENT_TIMESTAMP
         WHERE plugin_id = ? AND operation_id = ? AND status IS NULL
           AND actor_key = ? AND request_hash = ?`,
      ).bind(status, text, scope, op, input.actorKey, requestHash).run();
      if (completed.meta.changes !== 1) throw new Error('Operation receipt was not committed');
      return new Response(text, {
        status,
        headers: { 'content-type': 'application/json', ...NO_STORE },
      });
    },
  };
}
