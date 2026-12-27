// ============================================================
// Recurring credit billing — plugin-reported usage, cron-swept charges.
//
// A plugin declares a 'recurring' cost in its manifest (price per `per` units
// per month, billed in 'advance' or 'arrears') and reports each user's usage
// via POST /__cms/credits/usage. The host keeps one subscription row per
// (user, plugin, cost) and the cron sweep bills due rows monthly through
// spendCredits(), so recurring charges get the same ledger rows and
// shared-pool fallback as every other spend.
//
// Billing modes:
//   - advance  → bill ceil(quantity / per) * price for the COMING month; the
//                first charge lands on the sweep right after the subscription
//                is created (next_charge_at starts at now).
//   - arrears  → bill ceil(peak_quantity / per) * price for the ELAPSED
//                month; the high-water mark since the last charge, so usage
//                can't dodge the bill by shrinking just before the boundary.
//                First charge lands one month after creation.
//
// The debit, ledger entry, and period advance share one transaction. The
// wallet writes require the subscription snapshot to still match, so a
// concurrent sweep or a new usage report invalidates the old calculation.
//
// Mode switches (manifest changed between charges) use last_mode:
//   - advance → arrears: the elapsed period was pre-paid, so the first
//     arrears boundary charges nothing.
//   - arrears → advance: the boundary owes both the elapsed month (arrears,
//     on peak) and the coming month (advance, on quantity); they are billed
//     as ONE combined spend so a partial failure can't half-bill the switch.
//
// Failure handling: insufficient credits flips the row to 'past_due' and
// retries daily while preserving the billing state; an unreachable plugin
// defers the row an hour without changing
// status; a manifest that no longer declares the cost cancels the row. When
// usage drops to zero the sweep settles any arrears at the boundary and then
// cancels; a later usage report reactivates the row as a fresh subscription.
// ============================================================

import type { Env } from '../../types';
import { ServiceMutationUnavailableError } from '../../core/compliance/audit/receipts';
import { recordAuditOutage } from '../../core/compliance/audit/audit-outages';
import { classFor, strongestClass } from '../../core/compliance/classification/model';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import { abortIf } from '../../core/db/transaction-guard';
import { beginServiceAuditedMutation, beginSystemAuditedMutation } from '../../core/compliance/evidence/audited-mutation/runner';
import type { ApiCallerIdentity } from '../../core/extensions';
import { auditBackgroundReads } from '../../core/compliance/audit/access-log';
import type { AppContext } from '../../core/http/context';
import { assertRegulatedWritesAllowed } from '../../core/compliance/regulated/writes';
import type { CreditBillingMode } from './contracts';
import { type EffectiveCredit, creditContributors, currencyLabel, effectiveCreditsFor, spendCredits } from './service';

/** Rows swept per cron tick — bounds sweep time and subrequests. */
const SWEEP_BATCH = 25;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type CreditSubscriptionStatus = 'active' | 'past_due' | 'canceled';

export interface CreditSubscriptionRow {
  id: number;
  user_id: number;
  plugin_id: string;
  credit_key: string;
  /** Latest reported usage (units, e.g. records). */
  quantity: number;
  /** High-water mark since the last successful charge (arrears bills this). */
  peak_quantity: number;
  status: CreditSubscriptionStatus;
  next_charge_at: string;
  last_charged_at: string | null;
  /** Billing mode of the last successful charge — drives mode-switch rules. */
  last_mode: CreditBillingMode | null;
  created_at: string;
  updated_at: string;
}

/** Formats a Date as the SQLite CURRENT_TIMESTAMP format (UTC), so string
 *  comparisons against stored timestamps stay consistent. */
export function sqliteDate(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function parseSqliteDate(value: string): Date {
  return new Date(`${value.replace(' ', 'T')}Z`);
}

/** UTC month arithmetic with day-of-month clamping (Jan 31 + 1mo → Feb 28). */
export function addMonthsUTC(date: Date, months: number): Date {
  const target = new Date(Date.UTC(
    date.getUTCFullYear(), date.getUTCMonth() + months, 1,
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(),
  ));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
}

/** Credits owed for `units` at `price` per started block of `per` units. */
export function blockCost(units: number, per: number, price: number): number {
  if (units <= 0 || price <= 0) return 0;
  return Math.ceil(units / Math.max(per, 1)) * price;
}

export type UsageReportResult =
  | { ok: true; subscription: CreditSubscriptionRow | null }
  | { ok: false; error: 'unknown_user' | 'acting_token_required' };

/**
 * Upserts the subscription row for a plugin-reported usage snapshot. The
 * caller (the /__cms/credits/usage endpoint) has already resolved `credit` to
 * a recurring cost the plugin's manifest declares.
 *
 * A positive quantity creates the row (advance bills on the next sweep,
 * arrears one month out) or updates it — quantity is replaced, the peak only
 * ratchets up. A canceled row is reactivated as if newly created. Reporting
 * zero never creates a row; on an existing one it lets the sweep settle and
 * cancel at the boundary. Creating or reactivating a row commits the user to
 * monthly charges, so it needs `proven`: a host-signed token named the user.
 */
export async function reportSubscriptionUsage(
  c: AppContext, caller: ApiCallerIdentity,
  input: { userId: number; proven: boolean; credit: EffectiveCredit; quantity: number; now?: Date },
): Promise<UsageReportResult> {
  assertRegulatedWritesAllowed(c.env);
  try {
    return await writeSubscriptionUsage(c, caller, input);
  } catch {
    await recordAuditOutage(c.env, 'health', [], undefined, undefined, { captureIncomplete: true });
    throw new ServiceMutationUnavailableError();
  }
}

async function writeSubscriptionUsage(
  c: AppContext, caller: ApiCallerIdentity,
  input: { userId: number; proven: boolean; credit: EffectiveCredit; quantity: number; now?: Date },
): Promise<UsageReportResult> {
  const { env } = c;
  const db = env.DB;
  const now = input.now ?? new Date();
  const updatedAt = sqliteDate(now);
  const quantity = Math.trunc(input.quantity);
  const { pluginId, def } = input.credit;
  if (pluginId !== caller.callerId || def.charge !== 'recurring' || !caller.captureMutationAuthority ||
    !Number.isSafeInteger(input.userId) || input.userId <= 0 || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1_000_000_000) {
    throw new Error('Subscription authority unavailable');
  }
  const authority = await caller.captureMutationAuthority();
  const policy = await resolveDataClasses(env, true);
  const dataClass = strongestClass([classFor(policy, 'plugin', pluginId),
    ...['credit_subscriptions', 'users', 'plugins', 'plugin_identity_approvals'].map(table => classFor(policy, 'table', table))]);
  const key = [input.userId, pluginId, def.key];
  const lookup = 'user_id = ? AND plugin_id = ? AND credit_key = ?';
  const select = () => db.prepare(`SELECT * FROM credit_subscriptions WHERE ${lookup}`).bind(...key);
  const before = await select().first<CreditSubscriptionRow>();
  const reset = !before || before.status === 'canceled';
  if (quantity === 0 && reset) return { ok: true, subscription: null };
  if (reset && !input.proven) return { ok: false, error: 'acting_token_required' };
  if (quantity > 0 && !await db.prepare('SELECT id FROM users WHERE id = ?').bind(input.userId).first()) {
    return { ok: false, error: 'unknown_user' };
  }

  if (before) await auditBackgroundReads(env, [{
    action: 'credit.subscription-usage-source', kind: 'table', key: 'credit_subscriptions', targetType: 'credit_subscription',
    ids: [String(before.id)], count: 1, minimumClass: dataClass === 'none' ? undefined : dataClass,
  }], authority.actor, { exact: true });

  const next = {
    quantity,
    peak_quantity: reset ? quantity : quantity === 0 ? before.peak_quantity : Math.max(before.peak_quantity, quantity),
    status: reset ? 'active' : before.status,
    next_charge_at: reset ? sqliteDate(def.billing === 'arrears' ? addMonthsUTC(now, 1) : now) : before.next_charge_at,
    last_charged_at: before?.last_charged_at ?? null,
    last_mode: reset ? null : before.last_mode,
    created_at: before?.created_at ?? updatedAt,
    updated_at: updatedAt,
  };
  // Use the entire observed billing state for the CAS. A concurrent settlement
  // or report can change the peak or next charge while this item is being planned.
  const fields = ['quantity', 'peak_quantity', 'status', 'next_charge_at', 'last_charged_at',
    'last_mode', 'created_at', 'updated_at'] as const;
  const matches = fields.map(field => `${field} IS ?`).join(' AND ');
  const snapshotGuard = before
    ? abortIf(env, `NOT EXISTS (SELECT 1 FROM credit_subscriptions WHERE ${lookup} AND id = ? AND ${matches})`,
      [...key, before.id, ...fields.map(field => before[field])])
    : abortIf(env, `EXISTS (SELECT 1 FROM credit_subscriptions WHERE ${lookup})`, key);
  const values = fields.map(field => next[field]);
  const write = before
    ? { sql: `UPDATE credit_subscriptions SET ${fields.map(field => `${field} = ?`).join(', ')} WHERE ${lookup}`,
        args: [...values, ...key] }
    : { sql: `INSERT INTO credit_subscriptions (user_id, plugin_id, credit_key, ${fields.join(', ')})
        VALUES (?, ?, ?, ${fields.map(() => '?').join(', ')})`, args: [...key, ...values] };
  const entry = {
    action: 'credit.subscription-usage', entityType: 'credit_subscription', entityId: JSON.stringify(key),
    detail: { plugin_id: pluginId, credit_key: def.key, billed_user_id: input.userId,
      operation: !before ? 'create' : reset ? 'reactivate' : 'update',
      quantity_before: before?.quantity ?? null, quantity_after: next.quantity,
      peak_before: before?.peak_quantity ?? null, peak_after: next.peak_quantity,
      status_before: before?.status ?? null, status_after: next.status,
      due_before: before?.next_charge_at ?? null, due_after: next.next_charge_at,
      last_mode_before: before?.last_mode ?? null, last_mode_after: next.last_mode },
  };
  const mutation = await beginServiceAuditedMutation(c, { classify: [], snapshot: {} }, { ...authority, policy });
  const [subscription] = await mutation.commit(() => ({
    admit: [snapshotGuard],
    groups: [{ writes: [write], evidence: { entry, dataClass } }],
    expect: [abortIf(env, `NOT EXISTS (SELECT 1 FROM credit_subscriptions WHERE ${lookup} AND ${matches}
      AND id BETWEEN 1 AND 9007199254740991 AND (? IS NULL OR id = ?))`,
    [...key, ...values, before?.id ?? null, before?.id ?? null])],
    returning: { sql: `SELECT * FROM credit_subscriptions WHERE ${lookup}`, args: key },
  }));
  return { ok: true, subscription: subscription as unknown as CreditSubscriptionRow };
}

export async function listSubscriptionsForPlugin(
  env: Env,
  pluginId: string,
  userId?: number,
): Promise<CreditSubscriptionRow[]> {
  const rows = userId === undefined
    ? await env.DB.prepare('SELECT * FROM credit_subscriptions WHERE plugin_id = ? ORDER BY id LIMIT 500')
      .bind(pluginId).all<CreditSubscriptionRow>()
    : await env.DB.prepare('SELECT * FROM credit_subscriptions WHERE plugin_id = ? AND user_id = ? ORDER BY id LIMIT 500')
      .bind(pluginId, userId).all<CreditSubscriptionRow>();
  return rows.results;
}

export interface SweepResult {
  processed: number;
  charged: number;
  pastDue: number;
  canceled: number;
  deferred: number;
  failed: number;
}

type ScheduleOutcome = 'deferred' | 'canceled' | 'past_due' | 'settled_without_debit';
const scheduleFields = ['id', 'user_id', 'plugin_id', 'credit_key', 'quantity', 'peak_quantity', 'status', 'next_charge_at',
  'last_charged_at', 'last_mode', 'created_at', 'updated_at'] as const;
const scheduleMatch = scheduleFields.map(field => `${field} IS ?`).join(' AND ');
const scheduleValues = (row: CreditSubscriptionRow) => scheduleFields.map(field => row[field]);
const sweepActor = { userId: null, roles: null, sessionSid: null, via: 'system:credit-subscriptions' };

function scheduleGuard(env: Env, row: CreditSubscriptionRow) {
  return abortIf(env, `NOT EXISTS (SELECT 1 FROM credit_subscriptions WHERE ${scheduleMatch})`, scheduleValues(row));
}

async function auditScheduleOutcome(env: Env, before: CreditSubscriptionRow,
  changes: Partial<Pick<CreditSubscriptionRow, 'status' | 'next_charge_at' | 'updated_at' | 'last_charged_at' | 'last_mode' | 'peak_quantity'>>,
  outcome: ScheduleOutcome): Promise<boolean> {
  const db = env.DB;
  const next = { ...before, ...changes };
  const policy = await resolveDataClasses(env, true);
  if (!policy.ok) throw new Error('Subscription classification unavailable');
  const mutation = await beginSystemAuditedMutation(env, {
    snapshot: {}, classify: [['table', 'credit_subscriptions'], ['plugin', before.plugin_id]],
  }, { actor: sweepActor, policy, check: () => [] });
  const entry = {
    action: 'credit.subscription-schedule', entityType: 'credit_subscription', entityId: before.id,
    detail: { outcome, previous_status: before.status, status: next.status,
      due_before: before.next_charge_at, due_after: next.next_charge_at, last_mode: next.last_mode },
  };
  const fields = Object.keys(changes) as Array<keyof typeof changes>;
  const expected = () => scheduleGuard(env, next);
  try {
    await mutation.commit((_rows, tools) => ({
      groups: [{
        writes: [{
          sql: `UPDATE credit_subscriptions SET ${fields.map(field => `${field} = ?`).join(', ')} WHERE ${scheduleMatch}`,
          args: [...fields.map(field => next[field]), ...scheduleValues(before)],
        }],
        evidence: { entry, dataClass: tools.dataClass() },
      }],
      expect: [expected()],
      reconcile: receipts => [expected(), ...receipts],
    }));
    return true;
  } catch (error) {
    const stored = await db.prepare('SELECT * FROM credit_subscriptions WHERE id = ?').bind(before.id).first<CreditSubscriptionRow>();
    if (!stored || scheduleFields.some(field => stored[field] !== before[field])) return false;
    throw error;
  }
}

/**
 * Bills every due subscription (one bounded batch per call — the cron runs
 * every 5 minutes, so backlogs drain quickly). See the module header for the
 * billing/idempotency/mode-switch rules this implements.
 */
export async function sweepCreditSubscriptions(env: Env, opts: { now?: Date } = {}): Promise<SweepResult> {
  assertRegulatedWritesAllowed(env);
  const now = opts.now ?? new Date();
  const result: SweepResult = { processed: 0, charged: 0, pastDue: 0, canceled: 0, deferred: 0, failed: 0 };

  const due = await env.DB.prepare(
    `SELECT * FROM credit_subscriptions
      WHERE status IN ('active', 'past_due') AND next_charge_at <= ?
      ORDER BY next_charge_at, id LIMIT ?`,
  ).bind(sqliteDate(now), SWEEP_BATCH).all<CreditSubscriptionRow>();
  if (!due.results.length) return result;

  const contributors = new Map((await creditContributors(env)).map((entry) => [entry.id, entry]));
  // Effective prices are per-contributor, not per-row — resolve each once.
  const creditCache = new Map<string, EffectiveCredit[]>();

  for (const row of due.results) {
    result.processed += 1;

    try {
      // Amount and mode were calculated from this snapshot. A report or another
      // sweep can change billing fields between the due query and the write.
      const bindings = scheduleValues(row);
      const updated_at = sqliteDate(now);

      const contributor = contributors.get(row.plugin_id);
      if (!contributor) {
        // Unreachable or disabled — likely transient, so defer without touching
        // status; a permanently removed plugin keeps deferring hourly until an
        // admin clears it or it comes back.
        if (await auditScheduleOutcome(env, row, {
          next_charge_at: sqliteDate(new Date(now.getTime() + HOUR_MS)), updated_at,
        }, 'deferred')) result.deferred += 1;
        continue;
      }

      let credits = creditCache.get(row.plugin_id);
      if (!credits) {
        credits = await effectiveCreditsFor(env, contributor);
        creditCache.set(row.plugin_id, credits);
      }
      const credit = credits.find((entry) => entry.def.key === row.credit_key);
      if (!credit || credit.def.charge !== 'recurring') {
        // The manifest is authoritative: the cost no longer exists, so the
        // subscription ends. A future usage report recreates it.
        if (await auditScheduleOutcome(env, row, { status: 'canceled', updated_at }, 'canceled')) result.canceled += 1;
        continue;
      }

      const mode = credit.def.billing ?? 'advance';
      const { per, unit } = credit.def;
      const money = currencyLabel(credit.def.currency);
      const price = credit.value;

      // What this boundary owes (see module header for the mode-switch rules).
      let amount = 0;
      let note: string;
      if (mode === 'advance') {
        amount = blockCost(row.quantity, per, price);
        note = `advance: ${row.quantity} ${unit} @ ${price} ${money}/${per}/month`;
        if (row.last_mode === 'arrears') {
          const owed = blockCost(row.peak_quantity, per, price);
          amount += owed;
          note = `billing switch: arrears peak ${row.peak_quantity} (${owed}) + ${note}`;
        }
      } else if (row.last_mode === 'advance') {
        // advance → arrears: the elapsed month was pre-paid; charge nothing.
        note = 'billing switch: advance → arrears, period pre-paid';
      } else {
        amount = blockCost(row.peak_quantity, per, price);
        note = `arrears: peak ${row.peak_quantity} ${unit} @ ${price} ${money}/${per}/month`;
      }

      // Advance from the due date to keep the anniversary. Skip missed periods
      // when the resulting date is still past due.
      let nextAt = addMonthsUTC(parseSqliteDate(row.next_charge_at), 1);
      if (nextAt.getTime() <= now.getTime()) nextAt = addMonthsUTC(now, 1);
      const next = {
        next_charge_at: sqliteDate(nextAt), last_charged_at: updated_at, last_mode: mode, updated_at,
        peak_quantity: row.quantity, status: row.quantity === 0 ? 'canceled' as const : 'active' as const,
      };
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid settlement amount');
      if (amount > 0) {
        const policy = await resolveDataClasses(env, true);
        const charge = await spendCredits(env, {
          userId: row.user_id,
          amount,
          // The wallet comes from the cost as declared NOW, so re-denominating a
          // recurring cost takes effect from the next period.
          currency: credit.def.currency,
          action: `${row.plugin_id}:${row.credit_key}`,
          entityType: 'subscription',
          entityId: String(row.id),
          pluginId: row.plugin_id,
          // The plugin's own wallet pays its subscription first.
          scopePluginId: row.plugin_id,
          pluginOnly: credit.def.pluginOnly,
          note,
          createdBy: 'system:cron',
          settlement: {
            eligible: `EXISTS (SELECT 1 FROM credit_subscriptions WHERE ${scheduleMatch})`,
            bindings,
            advance: env.DB.prepare(`UPDATE credit_subscriptions SET next_charge_at = ?, last_charged_at = ?,
              last_mode = ?, updated_at = ?, peak_quantity = ?, status = ? WHERE ${scheduleMatch} AND changes() = 1`)
              .bind(next.next_charge_at, next.last_charged_at, next.last_mode, next.updated_at, next.peak_quantity, next.status, ...bindings),
            verify: scheduleGuard(env, { ...row, ...next }),
          },
          evidence: { actor: sweepActor, policy, action: 'credit.subscription-settlement', target: String(row.id),
            detail: { plugin_id: row.plugin_id, credit_key: row.credit_key, due_before: row.next_charge_at,
              due_after: next.next_charge_at, mode, status: next.status } },
        });
        if (!charge.ok) {
          // A stale snapshot cannot debit any wallet or change the schedule.
          // A genuine decline keeps the billing state and schedules a retry.
          const status = charge.error === 'unknown_user' ? 'canceled' : 'past_due';
          const retryAt = status === 'canceled' ? row.next_charge_at : sqliteDate(new Date(now.getTime() + DAY_MS));
          if (await auditScheduleOutcome(env, row, { status, next_charge_at: retryAt, updated_at }, status)) {
            if (status === 'canceled') result.canceled += 1;
            else result.pastDue += 1;
          }
          continue;
        }
        result.charged += 1;
      } else if (!await auditScheduleOutcome(env, row, next, 'settled_without_debit')) {
        continue;
      }

      if (row.quantity === 0) result.canceled += 1;
    } catch (error) {
      result.failed += 1;
      console.error('[credits] Subscription sweep failed', { subscriptionId: row.id, error });
    }
  }

  return result;
}
