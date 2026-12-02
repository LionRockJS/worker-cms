import type { Env, JWTPayload } from '../../../../types';
import { json } from '../../../db/bounded-mutation';
import { abortIf } from '../../../db/transaction-guard';
import type { AppContext } from '../../../http/context';
import { flushReadAudit } from '../../audit/access-log';
import { attributedMutationAuditEvidence, serviceMutationAuditEvidence } from '../../audit/receipts';
import { contextActor } from '../../audit/envelope';
import type { AuditActor, AuditEntry } from '../../audit/types';
import { recordAuditOutage } from '../../audit/audit-outages';
import { classificationPolicyGuard } from '../../classification/guards';
import type { DataClass } from '../../classification/model';
import { assertRegulatedWritesAllowed } from '../../regulated/writes';
import { captureMutationAuthority } from '../mutation-authority';
import type {
  AuditedMutation,
  Binding,
  Decide,
  DecideTools,
  GroupedMutationPlan,
  MutationAuthority,
  MutationPlan,
  MutationSpec,
  PlannedWrite,
  Row,
  SnapshotMutationSpec,
  SnapshotSpec,
} from './contracts';
import { loadMutationSnapshots } from './snapshots';

/**
 * The standard recipe for one audited request, job or system mutation. A writer declares:
 *
 *   permission  who may make the change: a capability of the session user,
 *               or 'self' for the user acting on their own account. A service
 *               writer supplies its captured principal and authority checks.
 *   classify    which containers decide the evidence's data class (fixed,
 *               or from the snapshot rows; a plan may add more)
 *   snapshot    the rows the decision depends on, plus how their read is logged
 *   decide      a pure plan: writes, the evidence entry, the expected final state
 *
 * The runner owns everything else and always runs it in this order:
 *
 *   1. gate       regulated-writes check
 *   2. authorize  fresh authority; its classification policy is read once
 *                 and reused for every later step
 *   3. snapshot   bounded reads batched behind a policy guard, so the read
 *                 evidence uses the policy in force at the read. Background
 *                 evidence is raised to the change's class. Request reads
 *                 use the request audit buffer and keep their own class.
 *   4. decide     writer's plan; its only database access goes through the
 *                 runner: the transaction clock (with trusted extra columns,
 *                 such as a next ID, reused as the timestamp baseline) and
 *                 follow-up snapshots that depend on the first rows, read
 *                 and guarded exactly like step 3. A follow-up may also be a
 *                 source: an aggregate (such as a page) that reads its own
 *                 rows and states how they are classified, logged and guarded
 *   5. commit     one D1 batch:
 *                   admission  authority, policy, every snapshot unchanged,
 *                              plus the plan's own pre-write checks
 *                   writes     each followed by its exact changes() check
 *                   evidence   audit write + exact receipt guard
 *                   expect     writer's postconditions
 *                   re-admit   authority and policy again, so business
 *                              triggers inside the batch cannot slip past
 *                   returning  optional final SELECT, returned by commit
 *   A policy-changing plan admits against the captured generation and checks
 *   its exact expected final generation in the receipt and re-admission.
 *   Grouped plans pair writes with individually classified receipts, run any
 *   checkpoint, and verify final state and every receipt before returning.
 *   A job may verify a lost acknowledgment without replaying the mutation.
 *   6. fail       record the writer's own failure outcome if needed, report
 *                 the coarse outage incident, then throw the writer's error.
 *                 Validation and policy refusals marked for passthrough
 *                 escape unchanged, with no incident.
 *
 * A null plan or a session plan without writes commits only the admission
 * guards. A service plan can also verify an empty result.
 */

type ReceiptAttribution = { actor: AuditActor } | { user: JWTPayload; via?: string };

export async function beginAuditedMutation<S extends Record<string, SnapshotSpec>>(c: AppContext, spec: MutationSpec<S>): Promise<AuditedMutation<S>> {
  const mutation = await prepareAuditedMutation(c.env, c, spec, async () => {
    const { authority, policy } = await captureMutationAuthority(c, spec.permission, spec.onDenied);
    return { policy, check: version => [authority.guard(version)], session: authority };
  }, { user: c.get('user') });
  return {
    rows: mutation.rows,
    async commit(decide) {
      const result = await mutation.commit(decide);
      if (result && !result[0]) return mutation.fail(new Error('Mutation result unavailable'));
      return result?.[0];
    },
  };
}

/** The service writer captures and validates its credential before reading
 *  the request body. Use that same authority throughout the transaction. */
export async function beginServiceAuditedMutation<S extends Record<string, SnapshotSpec>>(c: AppContext, spec: SnapshotMutationSpec<S>,
  authority: MutationAuthority & { actor: AuditActor }) {
  return beginGroupedAuditedMutation(c.env, c, spec, authority, { actor: authority.actor });
}

/** System writers supply their service principal with no required HTTP context. */
export async function beginSystemAuditedMutation<S extends Record<string, SnapshotSpec>>(env: Env, spec: SnapshotMutationSpec<S>,
  authority: MutationAuthority & { actor: AuditActor }) {
  return beginGroupedAuditedMutation(env, undefined, spec, authority, { actor: authority.actor });
}

/** Jobs supply existing subject and lease guards without constructing an HTTP request. */
export async function beginAttributedAuditedMutation<S extends Record<string, SnapshotSpec>>(env: Env, spec: SnapshotMutationSpec<S>, authority: MutationAuthority,
  attribution: { user: JWTPayload; via?: string; request?: AppContext }) {
  return beginGroupedAuditedMutation(env, attribution.request, spec, authority, attribution);
}

async function beginGroupedAuditedMutation<S extends Record<string, SnapshotSpec>>(env: Env, request: AppContext | undefined,
  spec: SnapshotMutationSpec<S>, authority: MutationAuthority, attribution: ReceiptAttribution) {
  const mutation = await prepareAuditedMutation(env, request, spec, async () => authority, attribution);
  return {
    rows: mutation.rows,
    async commit(decide: Decide<S, MutationPlan | GroupedMutationPlan>): Promise<Row[]> {
      return await mutation.commit(decide) ?? [];
    },
  };
}

async function prepareAuditedMutation<S extends Record<string, SnapshotSpec>>(env: Env, request: AppContext | undefined, spec: SnapshotMutationSpec<S>,
  authorize: () => Promise<MutationAuthority>, attribution: ReceiptAttribution) {
  const actor: AuditActor = 'actor' in attribution ? attribution.actor : request && !attribution.via ? contextActor(request) : {
    userId: attribution.user.sub, roles: attribution.user.role, sessionSid: attribution.user.sid ?? null, via: attribution.via ?? null,
  };
  const fail = async (error: unknown, batchSubmitted = false): Promise<never> => {
    if (!spec.unavailable || spec.passthrough?.(error)) throw error;
    const unavailable = await spec.unavailable(error, batchSubmitted);
    await recordAuditOutage(env, 'health', [], actor, undefined, { captureIncomplete: true });
    throw unavailable;
  };

  // 1. gate (outside the try: a refusal here is reported by the caller's route)
  assertRegulatedWritesAllowed(env);

  let prepared;
  try {
    // 2. authorize
    const authority = await authorize();
    const { policy } = authority;

    // 3. snapshot
    const { rows, read, load, classOf, snapshotGuards } = await loadMutationSnapshots(env, request, spec, authority, actor);
    const recheck = (expectedPolicy = policy) => [...authority.check(expectedPolicy.version), classificationPolicyGuard(env, expectedPolicy)];
    const admission = () => [...recheck(), ...snapshotGuards()];
    prepared = { policy, classOf, rows, admission, read, load, recheck };
  } catch (error) {
    return fail(error);
  }
  const { policy, classOf, rows, admission, read, load, recheck } = prepared;

  return {
    rows,
    fail,
    async commit(decide: Decide<S, MutationPlan | GroupedMutationPlan>): Promise<Row[] | undefined> {
      let batchSubmitted = false;
      try {
        assertRegulatedWritesAllowed(env);

        // 4. decide
        let clock: ({ now: string } & Record<string, Binding>) | undefined;
        const tools: DecideTools = {
          async clock(columns) {
            if (clock) throw new Error('Mutation clock already read');
            clock = await env.DB.prepare(`SELECT CURRENT_TIMESTAMP AS now${columns ? `, ${columns}` : ''}`).first() ?? undefined;
            if (!clock) throw new Error('Mutation clock unavailable');
            return clock;
          },
          snapshot: (specs, classify = []) => read(specs, rows => typeof classify === 'function' ? classify(rows) : classify),
          source: load,
          dataClass: () => classOf(),
          policy,
        };
        const plan = await decide(rows, tools);
        if (plan && 'writes' in plan) {
          json(plan.writes.map(write => ({
            ...write,
            args: write.args.map(value => value === null || typeof value !== 'object' ? value : null),
          })));
        }
        if (request && await flushReadAudit(request)) throw new Error('Mutation read evidence unavailable');
        if (!plan || (!('groups' in plan) && !plan.writes.length)) {
          const statements = admission();
          batchSubmitted = true;
          await env.DB.batch(statements);
          return undefined;
        }

        // 5. commit
        const advance = 'writes' in plan ? plan.policyVersionAdvance ?? 0 : 0;
        if (!Number.isSafeInteger(advance) || advance < 0) throw new Error('Invalid policy generation advance');
        const finalPolicy = advance ? { ...policy, version: policy.version! + advance } : policy;
        const expected = typeof plan.expect === 'function' ? plan.expect((clock ?? await tools.clock()).now) : plan.expect;
        const operationId = crypto.randomUUID();
        const withOperation = (entry: AuditEntry) => ({ ...entry, detail: { operation_id: operationId, ...entry.detail } });
        const prepareReceipt = (entry: AuditEntry, dataClass: DataClass | 'none', targetIds?: string[]) => 'actor' in attribution
          ? serviceMutationAuditEvidence(env, withOperation(entry), attribution.actor, dataClass, finalPolicy, request)
          : attributedMutationAuditEvidence(env, attribution.user, withOperation(entry), dataClass, finalPolicy, {
            context: request, via: attribution.via, targetIds,
          });
        const prepareWrites = (writes: PlannedWrite[]) => writes.flatMap(({ sql, args, changes = 1 }) => [
          env.DB.prepare(sql).bind(...args.map(value => value !== null && typeof value === 'object' ? value.document : value)),
          changes === 'zero-or-one' ? abortIf(env, 'changes() > 1') : abortIf(env, 'changes() <> ?', [changes]),
        ]);
        const statements = [...admission(), ...plan.admit ?? []];
        const receiptChecks: D1PreparedStatement[] = [];
        if ('groups' in plan) {
          statements.push(...prepareWrites(plan.leadingWrites ?? []));
          for (const { check, writes, evidence } of plan.groups) {
            const receipt = prepareReceipt(evidence.entry, evidence.dataClass, evidence.targetIds);
            statements.push(...check ?? [], ...prepareWrites(writes ?? []), receipt.write, receipt.guard);
            receiptChecks.push(receipt.verify());
          }
          statements.push(...plan.tail ?? []);
        } else {
          const { entry, targetIds } = plan.evidence;
          const receipt = prepareReceipt(entry, classOf(plan.classify), targetIds);
          statements.push(...prepareWrites(plan.writes), receipt.write, receipt.guard);
        }
        const batch = [
          ...statements,
          ...expected,
          ...receiptChecks,
          ...recheck(finalPolicy),
          ...(plan.returning ? [env.DB.prepare(plan.returning.sql).bind(...plan.returning.args)] : []),
        ];
        batchSubmitted = true;
        let results;
        try {
          results = await env.DB.batch(batch);
        } catch (error) {
          if (!('groups' in plan) || !plan.reconcile) throw error;
          await env.DB.batch(plan.reconcile(receiptChecks));
          return undefined;
        }
        if (!plan.returning) return undefined;
        return results.at(-1)!.results as Row[];
      } catch (error) {
        return fail(error, batchSubmitted);
      }
    },
  };
}
