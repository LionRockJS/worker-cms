import {
  isPlainObject,
  isSafeObjectKey,
  isScalar,
  isScalarRecord,
  normalizeScalarRecord,
  setLocalizedValue,
  setScalarPath,
  unknownToScalar,
} from './fields';
import { defaultLect, type Lect, type LectItem } from './model';

interface LegacyStructuredLike {
  attributes?: Record<string, unknown>;
  pointers?: Record<string, unknown>;
  values?: Record<string, Record<string, unknown>>;
  items?: Record<string, LegacyStructuredLike[]>;
  blocks?: LegacyStructuredLike[];
  tags?: LegacyStructuredLike[];
}

const LEGACY_STRUCTURED_KEYS = new Set(['attributes', 'pointers', 'values', 'items', 'blocks', 'tags']);

// Legacy original JSON has only these keys; a flat lect may merely share one
// (a plugin's `values` field) and must not be converted, which drops the rest.
function isLegacyStructuredLike(value: unknown): value is LegacyStructuredLike {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.some((key) => key !== 'items' && LEGACY_STRUCTURED_KEYS.has(key))
    && keys.every((key) => LEGACY_STRUCTURED_KEYS.has(key));
}

export function safeParseLect(value: string | null | undefined): Lect {
  if (!value) return defaultLect();
  try {
    return normalizeLect(JSON.parse(value));
  } catch {
    return defaultLect();
  }
}

export function normalizeLect(value: unknown): Lect {
  if (isLegacyStructuredLike(value)) return legacyStructuredToLect(value);
  if (!isPlainObject(value)) return defaultLect();
  return normalizePlainLect(value);
}

export function mergeLects(target: Lect, source: Lect): Lect {
  const merged = deepMergeLect(normalizeLect(target), normalizeLect(source));
  // Normalizing drops an empty _blocks, but a sender means "remove every block".
  if (Array.isArray(source._blocks) && !source._blocks.length) delete merged._blocks;
  return merged;
}

export function stringifyLect(lect: Lect): string {
  return JSON.stringify(normalizeLect(lect));
}

export function getLectItems(lect: Lect, name: string): LectItem[] {
  if (!isSafeObjectKey(name)) return [];
  const value = lect[name];
  return Array.isArray(value) ? value.filter(isPlainObject).map((item) => normalizePlainLect(item)) : [];
}

export function getLectBlocks(lect: Lect): Lect[] {
  return Array.isArray(lect._blocks) ? lect._blocks.map((block) => normalizeLect(block)) : [];
}

function legacyStructuredToLect(value: LegacyStructuredLike): Lect {
  const lect = defaultLect();

  for (const [key, entry] of Object.entries(value.attributes ?? {})) {
    setScalarPath(lect, key, unknownToScalar(entry));
  }

  const pointers = normalizeScalarRecord(value.pointers);
  if (Object.keys(pointers).length) lect._pointers = pointers;

  for (const [language, values] of Object.entries(value.values ?? {})) {
    for (const [key, entry] of Object.entries(values ?? {})) {
      setLocalizedValue(lect, key, language, unknownToScalar(entry));
    }
  }

  for (const [key, items] of Object.entries(value.items ?? {})) {
    if (!isSafeObjectKey(key)) continue;
    lect[key] = Array.isArray(items) ? items.map((item) => legacyStructuredToLect(item)) : [];
  }

  if (Array.isArray(value.blocks) && value.blocks.length) {
    lect._blocks = value.blocks.map((block, index) => normalizeBlockLect(legacyStructuredToLect(block), index));
  }
  if (Array.isArray(value.tags)) lect._tags = value.tags.map((tag) => legacyStructuredToLect(tag));

  return lect;
}

export function normalizePlainLect(value: Record<string, unknown>): Lect {
  const lect: Lect = {};

  for (const [key, entry] of Object.entries(value)) {
    if (!isSafeObjectKey(key)) continue;
    if (key === '_pointers') {
      const pointers = normalizeScalarRecord(entry);
      if (Object.keys(pointers).length) lect._pointers = pointers;
      continue;
    }

    if (key === '_blocks') {
      const blocks = Array.isArray(entry) ? entry.filter(isPlainObject).map(block => normalizePlainLect(block)) : [];
      if (blocks.length) lect._blocks = blocks;
      continue;
    }

    if (key === '_tags') {
      lect._tags = Array.isArray(entry) ? entry.map((tag) => normalizeLect(tag)) : [];
      continue;
    }

    if (isScalar(entry)) {
      lect[key] = entry;
      continue;
    }

    if (Array.isArray(entry)) {
      lect[key] = entry.filter(isPlainObject).map((item) => normalizePlainLect(item));
      continue;
    }

    if (isScalarRecord(entry)) {
      lect[key] = normalizeScalarRecord(entry);
      continue;
    }

    if (isPlainObject(entry)) {
      lect[key] = normalizePlainLect(entry);
    }
  }

  return lect;
}

function deepMergeLect(target: Lect, source: Lect): Lect {
  const result: Lect = { ...target };
  for (const [key, sourceValue] of Object.entries(source)) {
    if (!isSafeObjectKey(key)) continue;
    const targetValue = result[key];

    if (Array.isArray(sourceValue)) {
      const targetArray = Array.isArray(targetValue) ? targetValue : [];
      // One id switches the entire incoming array to identity matching.
      // Never copy unrelated stored fields onto a new or repeated item.
      const keyed = sourceValue.some(item => validItemId(item._id));
      const byId = new Map(targetArray.map(item => [item._id, item]));
      const seen = new Set<string>();
      result[key] = sourceValue.map((item, index) => {
        const id = item._id;
        const unique = validItemId(id) && !seen.has(id);
        const prior = keyed ? (unique ? byId.get(id) : undefined) : targetArray[index];
        if (unique) seen.add(id);
        else delete item._id;
        if (!prior || (key === '_blocks' && item._type && item._type !== (prior._type || 'default'))) {
          return deepMergeLect({}, item);
        }
        return deepMergeLect(prior, item);
      });
      continue;
    }

    if (isPlainObject(sourceValue) && isPlainObject(targetValue)) {
      result[key] = deepMergeLect(normalizePlainLect(targetValue), normalizePlainLect(sourceValue));
      continue;
    }

    result[key] = sourceValue;
  }
  return normalizeLect(result);
}

function normalizeBlockLect(value: unknown, fallbackWeight: number): Lect {
  const block = normalizeLect(value);
  const type = String(block._type || 'default');
  block._type = type;
  block._name = block._name ?? '';
  block._weight = block._weight ?? fallbackWeight;
  return block;
}

function validItemId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

/** Assign identities only after mask recovery, before writing the page and its version. */
export function identifyDraftItems(raw: string, pageType: string): string {
  const lect = JSON.parse(raw) as Lect;
  const visit = (node: Lect) => {
    for (const [key, value] of Object.entries(node)) {
      if (key === '_tags' || key === '_pointers') continue;
      if (Array.isArray(value)) {
        const seen = new Set<string>();
        for (const item of value) {
          if (!isPlainObject(item)) continue;
          if (!validItemId(item._id) || seen.has(item._id)) item._id = crypto.randomUUID();
          seen.add(item._id);
          visit(item);
        }
      } else if (isPlainObject(value)) visit(value as Lect);
    }
  };
  lect._type = pageType;
  visit(lect);
  return JSON.stringify(lect);
}
