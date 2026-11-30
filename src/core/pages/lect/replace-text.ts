import type { Lect } from './model';
import { sealedKeyVersion } from '../../compliance/field-crypto/seal';

export interface LectTextReplacementPreview {
  path: string;
  currentValue: string;
  futureValue: string;
}

/**
 * Literal, case-sensitive replacement in user-authored Lect values. Structural
 * metadata, pointer values and sealed (encrypted) values are left intact, while blocks/items are walked
 * recursively. JSON keys are never modified.
 */
export function replaceLectText(lect: Lect, searchText: string, replacementText: string): { lect: Lect; changed: boolean } {
  const result = transformLectText(lect, searchText, replacementText);
  return { lect: result.lect, changed: result.changes.length > 0 };
}

/** Literal, case-sensitive replacement for a single text value. */
export function replaceLiteralText(value: string, searchText: string, replacementText: string): string {
  return searchText && value.includes(searchText)
    ? value.split(searchText).join(replacementText)
    : value;
}

/** Builds the field-level before/after rows used by the confirmation preview. */
export function previewLectTextReplacement(
  lect: Lect,
  searchText: string,
  replacementText: string,
): { lect: Lect; changes: LectTextReplacementPreview[] } {
  return transformLectText(lect, searchText, replacementText);
}

function transformLectText(
  lect: Lect,
  searchText: string,
  replacementText: string,
): { lect: Lect; changes: LectTextReplacementPreview[] } {
  if (!searchText) return { lect, changes: [] };
  const changes: LectTextReplacementPreview[] = [];

  const visit = (value: unknown, path: string[], key = ''): unknown => {
    if (typeof value === 'string') {
      // A sealed value is ciphertext: a match inside it is noise, and editing it
      // would destroy the value.
      if (key.startsWith('_') || sealedKeyVersion(value) !== null || !value.includes(searchText)) return value;
      const futureValue = replaceLiteralText(value, searchText, replacementText);
      changes.push({ path: path.join('.'), currentValue: value, futureValue });
      return futureValue;
    }
    if (Array.isArray(value)) {
      return value.map((entry, index) => visit(entry, [
        ...path.slice(0, -1),
        `${path.at(-1) ?? 'item'}[${index + 1}]`,
      ]));
    }
    if (!value || typeof value !== 'object') return value;

    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      const displayKey = childKey === '_blocks' ? 'blocks' : childKey === '_tags' ? 'tags' : childKey;
      result[childKey] = childKey === '_pointers'
        ? childValue
        : visit(childValue, [...path, displayKey], childKey);
    }
    return result;
  };

  return { lect: visit(lect, []) as Lect, changes };
}
