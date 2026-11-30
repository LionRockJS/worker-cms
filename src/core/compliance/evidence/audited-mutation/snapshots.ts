import type { Env } from '../../../../types';
import { guard, snapshotRows, snapshotStatement } from '../../../db/bounded-mutation';
import type { AppContext } from '../../../http/context';
import { auditBackgroundReads, flushReadAudit, recordRead } from '../../audit/access-log';
import type { PendingRead } from '../../audit/types';
import type { AuditActor } from '../../audit/types';
import { classFor, strongestClass } from '../../classification/model';
import { classificationPolicyGuard } from '../../classification/guards';
import type {
  Binding,
  Containers,
  MutationAuthority,
  SnapshotMutationSpec,
  Snapshots,
  SnapshotSource,
  SnapshotSpec,
} from './contracts';

export async function loadMutationSnapshots<S extends Record<string, SnapshotSpec>>(
  env: Env,
  request: AppContext | undefined,
  spec: SnapshotMutationSpec<S>,
  { policy, session }: MutationAuthority,
  actor: AuditActor,
) {
  let containers: Containers = [];
  const classOf = (more: Containers = []) => strongestClass([...containers, ...more].map(item => typeof item === 'string' ? item : classFor(policy, item[0], item[1])));
  const guards: Array<() => D1PreparedStatement[]> = [];
  /** Classify, log and guard what was read; shared by table snapshots and sources. */
  const settle = async (classify: Containers, reads: PendingRead[], admit: () => D1PreparedStatement[], mode?: 'request') => {
    containers = [...containers, ...classify];
    if (mode === 'request') {
      reads.forEach(recordRead);
    } else if (reads.length) {
      const dataClass = classOf();
      const raised = reads.map(read => ({ minimumClass: dataClass === 'none' ? undefined : dataClass, ...read }));
      await auditBackgroundReads(env, raised, actor, { policy });
    }
    if (request && (reads.length || mode === 'request') && await flushReadAudit(request)) throw new Error('Mutation read evidence unavailable');
    guards.push(admit);
  };
  const read = async (specs: SnapshotSpec[], classify: (rows: Array<Array<Record<string, Binding>>>) => Containers) => {
    const results = specs.length ? await env.DB.batch<{ snapshot: string }>([
      classificationPolicyGuard(env, policy),
      ...specs.map(({ table, fields, where, args, order }) => snapshotStatement({ env }, table, fields, where, args, order)),
    ]) : [];
    const captured = specs.map((s, index) => snapshotRows<Record<string, Binding>>(s.fields, results[index + 1].results[0]));
    const reads: PendingRead[] = [];
    for (const [index, { read }] of specs.entries()) {
      if (!read) continue;
      const { id, ...pending } = read;
      reads.push({ ...pending, ids: await Promise.all(captured[index].map(id)), count: captured[index].length });
    }
    await settle(classify(captured), reads, () => specs.map(({ table, fields, where, args }, index) => guard({ env }, table, fields, captured[index], where, args)));
    return captured;
  };
  const load = async <T>(source: SnapshotSource<T>) => {
    if (!request || !session) throw new Error('Snapshot source requires session authority');
    const loaded = await source.load({ c: request, authority: session, policy, policyGuard: () => classificationPolicyGuard(env, policy) });
    await settle(loaded.classify, loaded.reads, loaded.guards, loaded.readMode);
    return loaded.value;
  };
  const names = Object.keys(spec.snapshot) as Array<keyof S>;
  const rows = {} as Snapshots<S>;
  await read(names.map(name => spec.snapshot[name]), captured => {
    names.forEach((name, index) => { rows[name] = captured[index]; });
    return typeof spec.classify === 'function' ? spec.classify(rows) : spec.classify;
  });

  return { rows, read, load, classOf, snapshotGuards: () => guards.flatMap(build => build()) };
}
