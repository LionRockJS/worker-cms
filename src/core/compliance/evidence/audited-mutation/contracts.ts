import type { AccessAuthorization } from '../../../auth/access/access-authorization';
import type { AppContext } from '../../../http/context';
import type { PendingRead } from '../../audit/access-log';
import type { AuditEntry } from '../../audit/audit';
import type { ContainerKind, DataClass, DataClassMap } from '../../data-classes';

export type Binding = string | number | null;
type WriteBinding = Binding | { document: string };

export interface SnapshotSpec {
  table: string;
  fields: string[];
  /** Fixed trusted SQL; values go in args. */
  where: string;
  args: Binding[];
  /** Fixed trusted SQL; defaults to the first field. */
  order?: string;
  /** How reading these rows is logged before the change; null when another
   *  read (such as the page they belong to) is the logged one. */
  read: (Omit<PendingRead, 'ids' | 'count'> & { id: (row: Record<string, Binding>) => string | Promise<string> }) | null;
}

/** What a source hands back: its rows, the containers that classify them,
 *  the reads to log and its admission guards. Request reads keep the usual
 *  page-read classification and attribution from the request buffer. */
export interface LoadedSource<T> {
  value: T;
  classify: Containers;
  reads: PendingRead[];
  readMode?: 'request';
  guards: () => D1PreparedStatement[];
}

/** An aggregate that loads its own consistent snapshot. Its reads should share
 *  a batch with `policyGuard()` so they happened under the guarded policy. */
export interface SnapshotSource<T> {
  load(context: { c: AppContext; authority: AccessAuthorization; policy: DataClassMap; policyGuard: () => D1PreparedStatement }): Promise<LoadedSource<T>>;
}

export interface PlannedWrite {
  /** Fixed trusted SQL; values go in args. */
  sql: string;
  /** A document payload is bound directly without counting its
   *  contents against the row manifest budget. */
  args: WriteBinding[];
  /** Expected rows changed. Optional single-row cleanup may affect zero or one. */
  changes?: number | 'zero-or-one';
}

/** A container to classify, or a class the writer derived from `tools.policy`
 *  (for example every page type a wildcard grant covers). */
export type Containers = Array<[ContainerKind, string] | DataClass>;

interface MutationChecks {
  /** Checks run after admission and before the writes, such as an ID
   *  allocator still matching what decide read. */
  admit?: D1PreparedStatement[];
  /** Postconditions after the writes. `since` is the database clock read just
   *  before the batch, for rows whose timestamps the transaction sets. Plans
   *  with static checks can supply those statements directly. */
  expect: D1PreparedStatement[] | ((since: string) => D1PreparedStatement[]);
  /** Fixed trusted SQL run last in the batch. */
  returning?: { sql: string; args: Binding[] };
}

export interface MutationPlan extends MutationChecks {
  writes: PlannedWrite[];
  evidence: { entry: AuditEntry; targetIds?: string[] };
  /** Exact generation increase caused by this plan's own policy writes. */
  policyVersionAdvance?: number;
  /** Containers the change itself touches, raising the evidence class. */
  classify?: Containers;
}

export interface MutationGroup {
  check?: D1PreparedStatement[];
  writes?: PlannedWrite[];
  evidence: { entry: AuditEntry; dataClass: DataClass | 'none'; targetIds?: string[] };
}

export interface GroupedMutationPlan extends MutationChecks {
  /** Writes shared by the groups, such as inserting all pages before history. */
  leadingWrites?: PlannedWrite[];
  /** The writer bounds its business manifests before submitting the groups. */
  groups: MutationGroup[];
  /** Job checkpoint or other statements that precede the final guards. */
  tail?: D1PreparedStatement[];
  /** Read-only guards proving the outcome of the submitted batch. */
  reconcile?: (receipts: D1PreparedStatement[]) => D1PreparedStatement[];
}

export interface SnapshotMutationSpec<S extends Record<string, SnapshotSpec>> {
  classify: Containers | ((rows: Snapshots<S>) => Containers);
  snapshot: S;
  /** Omit when the caller owns failure reporting. The writer can record its
   *  known or uncertain outcome before the runner reports the outage. */
  unavailable?: (error: unknown, batchSubmitted: boolean) => Error | Promise<Error>;
  /** Errors that are the writer's own answer, such as invalid input. */
  passthrough?: (error: unknown) => boolean;
}

export interface MutationSpec<S extends Record<string, SnapshotSpec>> extends SnapshotMutationSpec<S> {
  permission: Exclude<AccessAuthorization['capability'], 'authenticated'> | 'self';
  /** Record a writer's existing policy denial when fresh authority refuses it. */
  onDenied?: () => Promise<void>;
}

export type Row = Record<string, Binding>;
export type Snapshots<S> = { [K in keyof S]: Row[] };

export interface DecideTools {
  /** Transaction clock, read once; `columns` is fixed trusted SQL. */
  clock(columns?: string): Promise<{ now: string } & Record<string, Binding>>;
  /** Snapshots that depend on the first rows. `classify` (fixed, or from the
   *  rows just read) adds containers to both these reads and the change's
   *  evidence. Guarded at admission. */
  snapshot(specs: SnapshotSpec[], classify?: Containers | ((rows: Array<Array<Record<string, Binding>>>) => Containers)): Promise<Array<Array<Record<string, Binding>>>>;
  /** Load a source as a follow-up snapshot. */
  source<T>(source: SnapshotSource<T>): Promise<T>;
  /** The change's evidence class from everything classified so far. */
  dataClass(): DataClass | 'none';
  /** The classification policy this change is guarded by. Read only. */
  policy: DataClassMap;
}

export interface AuditedMutation<S> {
  rows: Snapshots<S>;
  commit(decide: Decide<S, MutationPlan>): Promise<Row | undefined>;
}

export type Decide<S, P> = (rows: Snapshots<S>, tools: DecideTools) => P | null | Promise<P | null>;

export interface MutationAuthority {
  policy: DataClassMap;
  check(policyVersion?: number): D1PreparedStatement[];
  session?: AccessAuthorization;
}
