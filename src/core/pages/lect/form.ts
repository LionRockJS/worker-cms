import { isSafeObjectKey, setLocalizedValue, setPointerValue, setScalarPath } from './fields';
import { defaultLect, defaultLectItem, type Lect, type LectItem, type LectScalar } from './model';
import { normalizeLect } from './storage';

type FormDataEntryValue = string | File;
type FormLike = FormData | Record<string, FormDataEntryValue>;

export function postToLect(form: FormLike, language: string): Lect {
  const lect = defaultLect();
  const blockPosts: Record<number, Record<string, FormDataEntryValue>> = {};

  for (const [name, value] of formEntries(form).sort(([left], [right]) => left.localeCompare(right))) {
    const scalar = formValueToScalar(value);

    let match = name.match(/^@(\w+)$/);
    if (match) {
      setScalarPath(lect, match[1], scalar);
      continue;
    }

    match = name.match(/^\*(\w+)$/);
    if (match) {
      setPointerValue(lect, match[1], scalar);
      continue;
    }

    match = name.match(/^\.(\w+)\|?([a-z-]+)?$/);
    if (match) {
      setLocalizedValue(lect, match[1], match[2] || language, scalar);
      continue;
    }

    match = name.match(/^\.(\w+)\[(\d+)]\.(\w+)\[(\d+)](@(\w+)$|\.(\w+)\|?([a-z-]+)?$|\*(\w+)$)/);
    if (match) {
      const item = ensureNestedItem(lect, match[1], Number(match[2]), match[3], Number(match[4]));
      if (match[6]) setScalarPath(item, match[6], scalar);
      if (match[7]) setLocalizedValue(item, match[7], match[8] || language, scalar);
      if (match[9]) setPointerValue(item, match[9], scalar);
      continue;
    }

    match = name.match(/^\.(\w+)\[(\d+)](@(\w+)$|\.(\w+)\|?([a-z-]+)?$|\*(\w+)$)/);
    if (match) {
      const item = ensureItem(lect, match[1], Number(match[2]));
      if (match[4]) setScalarPath(item, match[4], scalar);
      if (match[5]) setLocalizedValue(item, match[5], match[6] || language, scalar);
      if (match[7]) setPointerValue(item, match[7], scalar);
      continue;
    }

    match = name.match(/^#(\d+)([.@*][\w+\[\].@*|-]+)$/);
    if (match) {
      const index = Number(match[1]);
      blockPosts[index] ||= {};
      blockPosts[index][match[2]] = value;
    }
  }

  const blocks = Object.keys(blockPosts)
    .map((key) => Number(key))
    .sort((left, right) => left - right)
    .map((index) => postToLect(blockPosts[index], language));
  if (blocks.length) lect._blocks = blocks;

  return lect;
}

function ensureItem(lect: Lect, name: string, index: number): LectItem {
  if (!isSafeObjectKey(name)) return defaultLectItem();
  const items = Array.isArray(lect[name]) ? lect[name] as LectItem[] : [];
  lect[name] = items;
  items[index] = normalizeLect(items[index] ?? defaultLectItem());
  return items[index];
}

function ensureNestedItem(
  lect: Lect,
  parentName: string,
  parentIndex: number,
  nestedName: string,
  nestedIndex: number,
): LectItem {
  const parent = ensureItem(lect, parentName, parentIndex);
  return ensureItem(parent, nestedName, nestedIndex);
}

function formEntries(form: FormLike): Array<[string, FormDataEntryValue]> {
  if (form instanceof FormData) return Array.from(form.entries());
  return Object.entries(form);
}

function formValueToScalar(value: FormDataEntryValue): LectScalar {
  return typeof value === 'string' ? value.trim() : '';
}
