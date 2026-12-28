// Container kinds and the rules for interpreting an effective classification.

import type { ContainerKind, DataClass, DataClassMap } from '../../../types';

export type { ContainerKind, DataClass, DataClassMap };

export const CONTAINER_KINDS: readonly ContainerKind[] = [
  'page_type', 'taxonomy', 'media_prefix', 'plugin', 'table',
];

interface ClassRules {
  /** Stored in data_class_floors and page_sensitivity_floors. */
  level: number;
  /** Whether content of this class may leave through publishing or a public URL. */
  publishable: boolean;
  /**
   * True when a failed audit write has to fail the request: serving a record we
   * could not account for is the failure mode the audit control exists to
   * prevent (NIST AU-5). The others keep the cheaper after-response write.
   */
  failsClosed: boolean;
}

/**
 * What each class changes, strictest last. A page that falls under several
 * classes gets only the strictest, so a class must never be looser than the one
 * before it. `confidential` is business content and `spi` is sensitive personal
 * information; only personal classes can be declared on a field.
 *
 * The levels and names are repeated in schema.sql, in the CHECK constraints and
 * the sensitivity_class_* triggers.
 */
const CLASS_RULES: Record<DataClass, ClassRules> = {
  pii: { level: 10, publishable: true, failsClosed: false },
  confidential: { level: 20, publishable: false, failsClosed: false },
  spi: { level: 30, publishable: false, failsClosed: true },
  phi: { level: 40, publishable: false, failsClosed: true },
};
export const DATA_CLASSES = Object.keys(CLASS_RULES) as readonly DataClass[];

export function isDataClass(value: unknown): value is DataClass {
  return DATA_CLASSES.includes(value as DataClass);
}

/** The stored level of a class; 0 when unclassified. */
export function classLevel(dataClass: DataClass | 'none' | null | undefined): number {
  return dataClass && dataClass !== 'none' ? CLASS_RULES[dataClass].level : 0;
}

/** True for a level a floor table may hold. */
export function isClassLevel(level: unknown): level is number {
  return DATA_CLASSES.some(dataClass => CLASS_RULES[dataClass].level === level);
}

/** The class stored as `level`, or undefined for none. An unknown level throws
 *  rather than reading as unclassified. */
export function classAtLevel(level: number | null | undefined): DataClass | undefined {
  if (!level) return undefined;
  const found = DATA_CLASSES.find(dataClass => CLASS_RULES[dataClass].level === level);
  if (!found) throw new Error('Unknown sensitivity level');
  return found;
}

/** SQL for the class stored in a level column; 'invalid' for an unknown level. */
export function classAtLevelSql(column: string): string {
  return `CASE ${column} ${DATA_CLASSES.map(name => `WHEN ${CLASS_RULES[name].level} THEN '${name}'`).join(' ')} ELSE 'invalid' END`;
}

/** SQL for the strictest class in a group of rows, or NULL. */
export function strongestClassSql(column: string): string {
  return `CASE ${[...DATA_CLASSES].reverse().map(name => `WHEN MAX(${column} = '${name}') = 1 THEN '${name}'`).join(' ')} END`;
}

export const CLASSES_SQL = `(${DATA_CLASSES.map(name => `'${name}'`).join(', ')})`;

export interface DataClassRow {
  id: number;
  container_kind: string;
  container_key: string;
  class: string;
  note: string | null;
  created_at: string;
}

/** The class of one container, or null when it is not classified. */
export function classFor(map: DataClassMap, kind: ContainerKind, key: string): DataClass | null {
  if (kind === 'media_prefix') {
    const strongest = strongestClass(map.prefixes.filter(entry => key.startsWith(entry.key)).map(entry => entry.class));
    return strongest === 'none' ? null : strongest;
  }
  return map.exact.get(`${kind}:${key}`) ?? null;
}

/** The strictest of several classes. */
export function strongestClass(classes: ReadonlyArray<DataClass | 'none' | null | undefined>): DataClass | 'none' {
  let strongest: DataClass | 'none' = 'none';
  for (const dataClass of classes) if (dataClass && classLevel(dataClass) > classLevel(strongest)) strongest = dataClass;
  return strongest;
}

/** Retention bucket a recorded read belongs to. */
export function retentionClassFor(dataClass: DataClass): string {
  return `${dataClass}_access`;
}

export function failsClosed(dataClass: DataClass): boolean {
  return CLASS_RULES[dataClass].failsClosed;
}

export function publishable(dataClass: DataClass | 'none' | null | undefined): boolean {
  return !dataClass || dataClass === 'none' || CLASS_RULES[dataClass].publishable;
}
