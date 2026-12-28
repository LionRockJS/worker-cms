// A blueprint field named `link__label` is stored as one key, as LECT does.
// Earlier CMS versions stored it inside a group (`link: { label }`), and old
// versions, trash and plugins can still hold that form. Every reader accepts
// both; canonicalLect() turns a lect into the form the CMS writes. Run it before
// empty fields are seeded, or an empty seed hides a value in the old form.

import type { BlueprintEntry, CmsConfig } from '../../../cms-config';
import { dottedPath } from '../../compliance/field-crypto/sensitive-fields';
import { isPlainObject, isSafeObjectKey, isScalarRecord, valueAt } from './fields';
import type { Lect, LectValue } from './model';

/** What the link and date-range controls save beside the value of their own field (views/snippets/pagefield). */
function controlParts(control = ''): string[] {
  if (/^link(\/|$)/.test(control)) return ['label', 'url'];
  return /^date\/range/.test(control) ? ['start', 'end', 'timezone'] : [];
}

/** The names with a group among the attributes and localized fields of a blueprint. Pointers are always flat. */
export function groupedNames(entries: BlueprintEntry[]): string[] {
  const names = entries.flatMap((entry) => {
    if (typeof entry !== 'string' || entry.startsWith('*')) return [];
    const [name, control] = entry.replace(/^@/, '').split(':');
    return [name, ...(entry.startsWith('@') ? [] : controlParts(control)).map((part) => `${name}__${part}`)];
  });
  // Longest first, so that `a.b.c` has left `a.b` before `a__b` is looked at.
  return [...new Set(names)].filter((name) => {
    const path = name.split('__');
    return path.length > 1 && path.every((key) => key && isSafeObjectKey(key));
  }).sort((left, right) => right.length - left.length);
}

/** The grouped names of every page and block type, at any depth. */
export function groupedNamesDeep(config: Pick<CmsConfig, 'blueprint' | 'blocks'>): string[] {
  const collect = (entries: BlueprintEntry[]): string[] => [
    ...groupedNames(entries),
    ...entries.flatMap((entry) => typeof entry === 'string' ? [] : Object.values(entry).flatMap(collect)),
  ];
  return [...new Set([...Object.values(config.blueprint), ...Object.values(config.blocks)].flatMap(collect))].sort();
}

/** A page's lect with every declared group field in the form the CMS writes. Other values stay as they are. */
export function canonicalLect(config: Pick<CmsConfig, 'blueprint' | 'blocks'>, pageType: string, lect: Lect): Lect {
  return convert(lect, config.blueprint[pageType] ?? config.blueprint.default ?? [], config.blocks);
}

function convert(lect: Lect, entries: BlueprintEntry[], blocks: CmsConfig['blocks']): Lect {
  const next: Lect = { ...lect };
  for (const name of groupedNames(entries)) moveOutOfGroup(next, name);
  for (const entry of entries) {
    if (typeof entry === 'string') continue;
    for (const [name, definitions] of Object.entries(entry)) {
      const items = next[name];
      if (Array.isArray(items)) next[name] = items.map((item) => isPlainObject(item) ? convert(item as Lect, definitions, blocks) : item);
    }
  }
  if (Array.isArray(next._blocks)) {
    next._blocks = next._blocks.map((block) => isPlainObject(block)
      ? convert(block, blocks[String(block._type || 'default')] ?? blocks.default ?? [], blocks) : block);
  }
  return next;
}

/** `link.label` → `link__label`. A flat value wins unless it is empty and the group has one. */
function moveOutOfGroup(lect: Lect, name: string): void {
  const path = name.split('__');
  const value = valueAt(lect, path);
  if (value === undefined) return;
  if (!Object.hasOwn(lect, name) || (isEmpty(lect[name]) && !isEmpty(value))) lect[name] = value as LectValue;
  removeAt(lect, path);
}

/** Removes a nested value and the groups that it leaves empty. The groups are copied first, as they belong to the input. */
function removeAt(lect: Lect, [key, ...rest]: string[]): void {
  if (rest.length) {
    const group = { ...lect[key] as Lect };
    removeAt(group, rest);
    if (Object.keys(group).length) { lect[key] = group; return; }
  }
  delete lect[key];
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === ''
    || (isScalarRecord(value) && Object.values(value).every((entry) => entry === null || entry === ''));
}

/** Removes a top-level field in either form, or a whole group by its name. */
export function dropField(lect: Lect, name: string): void {
  for (const key of Object.keys(lect)) if (key === name || key.startsWith(`${name}__`)) delete lect[key];
  const path = name.split('__');
  const parent = valueAt(lect, path.slice(0, -1));
  if (path.length > 1 && isPlainObject(parent)) delete parent[path[path.length - 1]];
}

/** The paths where a value can be stored: both forms when `path` is, or leads into, a declared group field. */
export function storedPathForms(path: string, entries: BlueprintEntry[]): string[] {
  const cut = path.lastIndexOf('].') < 0 ? 0 : path.lastIndexOf('].') + 2;
  const [items, field] = [path.slice(0, cut), dottedPath(path.slice(cut))];
  let definitions = entries;
  for (const [, name] of items.matchAll(/([^.[\]]+)\[[^\]]*\]/g)) {
    definitions = definitions.flatMap((entry) => typeof entry === 'string' ? [] : entry[name] ?? []);
  }
  const name = groupedNames(definitions).find((candidate) => `${field}.`.startsWith(`${dottedPath(candidate)}.`));
  return name ? [items + field, items + name + field.slice(dottedPath(name).length)] : [path];
}
