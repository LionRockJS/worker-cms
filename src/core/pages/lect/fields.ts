import type { Lect, LectScalar, LectValue } from './model';

// These names have special behaviour on ordinary JavaScript objects. Lect keys
// can originate in stored JSON and plugin blueprints, so never copy them into
// application-owned records where they could mutate or shadow prototypes.
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function getLectScalar(lect: Lect, rawName: string): string {
  const value = getValue(lect, rawName);
  // A scalar field can hold a localized record when the stored lect drifted from
  // the blueprint (e.g. a page saved with a localized `name` is later viewed under
  // a blueprint that declares `@name`). Coerce to the first language value so the
  // field renders its text instead of "[object Object]".
  if (isScalarRecord(value)) {
    const values = Object.values(value);
    return values.length ? scalarToString(values[0]) : '';
  }
  return scalarToString(value);
}

export function getLectPointer(lect: Lect, rawName: string): string {
  if (!isSafeObjectKey(rawName)) return '';
  return scalarToString(lect._pointers?.[rawName] ?? '');
}

export function getLectLocalizedValue(
  lect: Lect,
  rawName: string,
  language: string,
  defaultLanguage?: string,
): string {
  const value = getValue(lect, rawName);
  if (isScalar(value)) return scalarToString(value);
  if (isScalarRecord(value)) {
    return scalarToString(value[language] ?? (defaultLanguage ? value[defaultLanguage] : undefined) ?? '');
  }
  return '';
}

export function setPointerValue(lect: Lect, rawName: string, value: LectScalar): void {
  if (!isSafeObjectKey(rawName)) return;
  lect._pointers ||= {};
  lect._pointers[rawName] = value;
}

export function setLocalizedValue(lect: Lect, rawName: string, language: string, value: LectScalar): void {
  if (!rawName || !isSafeObjectKey(rawName) || !isSafeObjectKey(language)) return;
  const current = lect[rawName];
  const map = isScalarRecord(current) ? normalizeScalarRecord(current) : {};
  map[language] = value;
  lect[rawName] = map;
}

export function setScalarPath(lect: Lect, rawName: string, value: LectScalar): void {
  if (rawName && isSafeObjectKey(rawName)) lect[rawName] = value;
}

/** `link__label` is one key. Earlier CMS versions stored it as `link.label` (see groups.ts). */
function getValue(lect: Lect, rawName: string): LectValue | undefined {
  if (!isSafeObjectKey(rawName)) return undefined;
  if (Object.hasOwn(lect, rawName) || !rawName.includes('__')) return lect[rawName];
  return valueAt(lect, rawName.split('__')) as LectValue | undefined;
}

/** The value inside nested objects, by own keys only. */
export function valueAt(lect: Lect, path: string[]): unknown {
  return path.reduce<unknown>((value, key) => isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined, lect);
}

export function unknownToScalar(value: unknown): LectScalar {
  if (isScalar(value)) return value;
  return String(value ?? '');
}

export function normalizeScalarRecord(value: unknown): Record<string, LectScalar> {
  if (!isPlainObject(value)) return {};
  const result: Record<string, LectScalar> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!isSafeObjectKey(key)) continue;
    result[key] = unknownToScalar(item);
  }
  return result;
}

function scalarToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  // Never stringify objects/arrays into "[object Object]"; callers that can hold a
  // structured value (e.g. getLectScalar) unwrap it first, so anything left here
  // that is non-scalar has no meaningful text form.
  if (typeof value === 'object') return '';
  return String(value);
}

export function isScalar(value: unknown): value is LectScalar {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export function isScalarRecord(value: unknown): value is Record<string, LectScalar> {
  return isPlainObject(value) && Object.values(value).every(isScalar);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isSafeObjectKey(key: string): boolean {
  return !UNSAFE_OBJECT_KEYS.has(key);
}
