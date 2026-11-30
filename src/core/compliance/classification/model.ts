// Container kinds and the rules for interpreting an effective classification.

export type ContainerKind = 'page_type' | 'taxonomy' | 'media_prefix' | 'plugin' | 'table';
export type DataClass = 'pii' | 'phi';

export const CONTAINER_KINDS: readonly ContainerKind[] = [
  'page_type', 'taxonomy', 'media_prefix', 'plugin', 'table',
];
export const DATA_CLASSES: readonly DataClass[] = ['pii', 'phi'];

export interface DataClassRow {
  id: number;
  container_kind: string;
  container_key: string;
  class: string;
  note: string | null;
  created_at: string;
}

/** Exact matches keyed `kind:key`, plus retained media prefixes. */
export interface DataClassMap {
  exact: Map<string, DataClass>;
  prefixes: Array<{ key: string; class: DataClass }>;
  size: number;
  /**
   * False when the lookup could not be answered or contains invalid policy.
   * Consumers must withhold sensitive reads/publication rather than treating
   * unknown policy as unclassified.
   */
  ok: boolean;
  /** Persistent generation read in the same statement as the classification. */
  version?: number;
}

/** The class of one container, or null when it is not classified. */
export function classFor(map: DataClassMap, kind: ContainerKind, key: string): DataClass | null {
  if (kind === 'media_prefix') {
    const matches = map.prefixes.filter(entry => key.startsWith(entry.key));
    return matches.some(entry => entry.class === 'phi') ? 'phi' : matches.length ? 'pii' : null;
  }
  return map.exact.get(`${kind}:${key}`) ?? null;
}

/** The strictest of several classes: phi over pii over none. */
export function strongestClass(classes: ReadonlyArray<DataClass | 'none' | null | undefined>): DataClass | 'none' {
  return classes.includes('phi') ? 'phi' : classes.includes('pii') ? 'pii' : 'none';
}

/** Retention bucket a recorded read belongs to. */
export function retentionClassFor(dataClass: DataClass): string {
  return dataClass === 'phi' ? 'phi_access' : 'pii_access';
}

/**
 * True when a failed audit write has to fail the request. For ePHI it does:
 * serving a record we could not account for is the failure mode the audit
 * control exists to prevent (NIST AU-5). Ordinary PII keeps the cheaper
 * after-response write.
 */
export function failsClosed(dataClass: DataClass): boolean {
  return dataClass === 'phi';
}
