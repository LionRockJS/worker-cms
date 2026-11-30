import { isPlainObject, isSafeObjectKey, isScalar, isScalarRecord } from './fields';
import type { Lect, LectItem, LectScalar } from './model';
import { getLectBlocks, normalizeLect, normalizePlainLect } from './storage';

export type PrintToken = LectScalar | Record<string, unknown> | PrintItem[];

export interface PrintItem {
  tokens: Record<string, PrintToken>;
  raw: LectItem;
  _key: number;
  _weight: number;
}

export interface PrintLect {
  tokens: Record<string, PrintToken>;
  blocks: PrintLect[];
  raw: Lect;
}

export function lectToPrint(
  lect: Lect,
  language: string,
  defaultLanguage: string,
): PrintLect {
  const normalized = normalizeLect(lect);
  return {
    tokens: lectTokens(normalized, language, defaultLanguage),
    blocks: sortByWeight(getLectBlocks(normalized)).map((block) => lectToPrint(block, language, defaultLanguage)),
    raw: normalized,
  };
}

function lectTokens(lect: Lect, language: string, defaultLanguage: string): Record<string, PrintToken> {
  const tokens: Record<string, PrintToken> = {};

  for (const [key, value] of Object.entries(lect)) {
    if (!isSafeObjectKey(key)) continue;
    if (key === '_blocks' || key === '_tags') continue;

    if (key === '_pointers') {
      Object.assign(tokens, value);
      continue;
    }

    if (Array.isArray(value)) {
      tokens[key] = sortByWeight(value.filter(isPlainObject).map((item) => normalizePlainLect(item)))
        .map((item, index) => ({
          tokens: lectTokens(item, language, defaultLanguage),
          raw: item,
          _key: index,
          _weight: weightOf(item),
        }));
      continue;
    }

    if (isScalar(value)) {
      tokens[key] = value;
      continue;
    }

    if (isScalarRecord(value)) {
      tokens[key] = value[language] ?? value[defaultLanguage] ?? '';
      continue;
    }

    if (isPlainObject(value)) {
      tokens[key] = localizedObject(value, language, defaultLanguage);
    }
  }

  return tokens;
}

function localizedObject(value: Record<string, unknown>, language: string, defaultLanguage: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isSafeObjectKey(key)) continue;
    if (isScalar(entry)) {
      result[key] = entry;
    } else if (isScalarRecord(entry)) {
      result[key] = entry[language] ?? entry[defaultLanguage] ?? '';
    } else if (Array.isArray(entry)) {
      result[key] = sortByWeight(entry.filter(isPlainObject).map((item) => normalizePlainLect(item)))
        .map((item, index) => ({
          tokens: lectTokens(item, language, defaultLanguage),
          raw: item,
          _key: index,
          _weight: weightOf(item),
        }));
    } else if (isPlainObject(entry)) {
      result[key] = localizedObject(entry, language, defaultLanguage);
    }
  }
  return result;
}

function sortByWeight<T extends Lect>(items: T[]): T[] {
  return [...items].sort((left, right) => weightOf(left) - weightOf(right));
}

function weightOf(item: Lect): number {
  const weight = Number(item._weight ?? 0);
  return Number.isFinite(weight) ? weight : 0;
}
