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

interface Receipt {
  operationId: string;
  scope: string;
  /** Saves the final answer. A racing duplicate gets the one saved first. */
  commit(status: number, body: unknown): Promise<Response>;
}

type Answered = { kind: 'response'; response: Response };
export type OperationReceiptStart = Answered | ({ kind: 'proceed';
  /** Saves the id, a pending answer and the outgoing withdrawals together, so an
   * interruption leaves either all of them or no trace of this operation. Throws
   * when nothing was saved, unless a duplicate saved first: then its answer. */
  stageWithdrawal(body: unknown, reservations: D1PreparedStatement[]): Promise<Response | null>;
} & Receipt);
export type FileDeletionStart = Answered | ({ kind: 'proceed';
  /** The object this operation may delete, or null if there was none. */
  generation: string | null;
} & Receipt);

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

interface StoredReceipt {
  actor_key: string;
  request_hash: string;
  status: number | null;
  response_json: string | null;
}

const failed = (error: string, status: number): Answered =>
  ({ kind: 'response', response: Response.json({ error }, { status, headers: NO_STORE }) });

async function openReceipt(input: OperationReceiptInput) {
  const op = (input.operationId ?? '').trim().toLowerCase();
  if (!UUID_V4.test(op)) return failed('invalid_operation', 400);
  const db = input.env.DB;
  const requestHash = await hashRequest(input.method, input.path, input.query, input.bodyBytes);
  const scope = registrationScope(input.env, input.auth);

  const stored = () => db.prepare(
    `SELECT actor_key, request_hash, status, response_json
     FROM plugin_operation_receipts WHERE plugin_id = ? AND operation_id = ?`,
  ).bind(scope, op).first<StoredReceipt>();
  const answer = (row: StoredReceipt): Response => new Response(row.response_json, {
    status: row.status ?? 200,
    headers: { 'content-type': 'application/json', ...NO_STORE },
  });
  const mismatched = (row: StoredReceipt) => row.actor_key !== input.actorKey || row.request_hash !== requestHash;

  // Pre-upgrade receipts have only the manifest ID. Do not repeat their
  // effects or disclose their results to a potentially new registration.
  const insert = (status: number | null, response: string | null) => db.prepare(
    `INSERT INTO plugin_operation_receipts (plugin_id, operation_id, actor_key, request_hash, status, response_json, completed_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, CASE WHEN ?5 IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END
     WHERE NOT EXISTS (SELECT 1 FROM plugin_operation_receipts WHERE plugin_id IN (?1, ?7) AND operation_id = ?2)`,
  ).bind(scope, op, input.actorKey, requestHash, status, response, input.auth.pluginId);

  /** Waits briefly for the request that saved this id first. `unfinished` means
   * it has not answered: it is still working, or it was interrupted. */
  const existing = async (): Promise<Answered | 'none' | 'unfinished'> => {
    const delays = [0, 10, 25, 50, 100, 200, 400, 800];
    for (const delay of delays) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const row = await stored();
      if (!row) {
        const old = await db.prepare('SELECT 1 FROM plugin_operation_receipts WHERE plugin_id = ? AND operation_id = ?')
          .bind(input.auth.pluginId, op).first();
        return old ? failed('operation_conflict', 409) : 'none';
      }
      if (mismatched(row)) return failed('operation_conflict', 409);
      // A staged withdrawal and all target obligations committed together.
      // After a crash we can replay pending without sending another removal.
      if (row.response_json !== null && (row.status !== null || delay === delays.at(-1))) {
        return { kind: 'response', response: answer(row) };
      }
    }
    return 'unfinished';
  };

  const receipt: Receipt = {
    operationId: op,
    scope,
    async commit(status, body) {
      const text = JSON.stringify(body);
      await db.batch([
        insert(null, null),
        db.prepare(
          `UPDATE plugin_operation_receipts
           SET status = ?, response_json = ?, completed_at = CURRENT_TIMESTAMP
           WHERE plugin_id = ? AND operation_id = ? AND status IS NULL AND actor_key = ? AND request_hash = ?`,
        ).bind(status, text, scope, op, input.actorKey, requestHash),
      ]);
      const row = await stored();
      if (!row || row.status === null || mismatched(row)) throw new Error('Operation receipt was not committed');
      return answer(row);
    },
  };
  return { kind: 'open' as const, receipt, insert, existing };
}

/** POST /pages/unpublish. Nothing is saved until the withdrawal is staged or refused. */
export async function beginOperationReceipt(input: OperationReceiptInput): Promise<OperationReceiptStart> {
  const opened = await openReceipt(input);
  if (opened.kind === 'response') return opened;
  const { receipt, insert, existing } = opened;
  const found = await existing();
  if (found === 'unfinished') return failed('operation_in_progress', 409);
  if (found !== 'none') return found;
  return {
    kind: 'proceed',
    ...receipt,
    async stageWithdrawal(body, reservations) {
      try {
        await input.env.DB.batch([insert(null, JSON.stringify(body)), abortIf(input.env, 'changes()<>1'), ...reservations]);
        return null;
      } catch (error) {
        const winner = await existing();
        if (typeof winner === 'object') return winner.response;
        throw error;
      }
    },
  };
}

/** DELETE /files. R2 and D1 commit separately, so the id is saved first, with
 * the object generation it may delete. A retry after an interruption resumes
 * against that generation and never touches a replacement. */
export async function beginFileDeletion(
  input: OperationReceiptInput, key: string, generation: string | null,
): Promise<FileDeletionStart> {
  const opened = await openReceipt(input);
  if (opened.kind === 'response') return opened;
  const { receipt, insert, existing } = opened;
  const db = input.env.DB;
  try {
    await db.batch([
      insert(null, null),
      abortIf(input.env, 'changes()<>1'),
      db.prepare('INSERT INTO plugin_file_deletions (plugin_id, operation_id, file_key, generation) VALUES (?, ?, ?, ?)')
        .bind(receipt.scope, receipt.operationId, key, generation),
    ]);
    return { kind: 'proceed', ...receipt, generation };
  } catch (error) {
    const found = await existing();
    if (found === 'none') throw error;
    if (found !== 'unfinished') return found;
    const bound = await db.prepare('SELECT generation FROM plugin_file_deletions WHERE plugin_id = ? AND operation_id = ? AND file_key = ?')
      .bind(receipt.scope, receipt.operationId, key).first<{ generation: string | null }>();
    // Reserved before generations were recorded: what it meant to delete is unknown.
    if (!bound) return failed('operation_in_progress', 409);
    return { kind: 'proceed', ...receipt, generation: bound.generation };
  }
}
