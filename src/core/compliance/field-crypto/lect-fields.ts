// ============================================================
// Sealing and opening the declared fields of a whole lect.
//
// Writers call seal() with the lect they are about to store and the one it
// replaces; readers call open() before a lect reaches a person or a plugin.
// Both take and return lect JSON, and return it untouched for a page type with
// no declaration, so undeclared types cost nothing.
//
// A declared path names a scalar or a language map (`name` → name.en,
// name.zh-hant, each sealed with its language). `[*]` walks an item array;
// items are paired with their previous version by `_id`, else by position, so
// an unchanged item keeps its ciphertext.
//
// Make one instance per request or job: it shares one PageKeys cache.
// ============================================================

import type { Env } from '../../../types';
import type { SensitiveFieldClass, SensitiveFieldMap, SensitiveTypeDeclaration } from '../../../contracts/sensitive-fields';
import { classLevel } from '../classification/model';
import { FieldCryptoError, parseKeyring } from './keyring';
import { PageKeys } from './page-keys';
import { isSealed, openValue, sealValue, type FieldContext } from './seal';
import { dottedPath, fieldPublishMode, resolveSensitiveFields } from './sensitive-fields';

type Scalar = string | number | boolean | null;
type Record_ = Record<string, unknown>;
type Visit = (value: Scalar, previous: unknown, lang: string | undefined) => Promise<unknown>;

/** What a viewer without `pii:reveal` sees in place of a declared value. */
export const SEALED_MASK = '***';

export interface SealInput {
  pageType: string | null;
  pageUuid: string;
  lect: string | null;
  /** The stored lect this write replaces. */
  previous?: string | null;
  /** The page a copy was made from: its sealed values are re-sealed for this page. */
  sourceUuid?: string;
  /** A mask posted by a restricted writer preserves the previous value. */
  keepPrevious?: boolean;
}

export interface OpenInput {
  pageType: string | null;
  pageUuid: string;
  lect: string | null;
}

export interface Opened {
  lect: string | null;
  /** A declared field held a value, so this read touched sensitive data. */
  sensitive: boolean;
  /** The strictest class whose values were opened, not masked. */
  opened?: SensitiveFieldClass;
}

const isRecord = (value: unknown): value is Record_ => !!value && typeof value === 'object' && !Array.isArray(value);
const isScalar = (value: unknown): value is Scalar =>
  value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

function parse(json: string | null | undefined): Record_ | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The paths where a declared field can be stored: the last part of `a.b` is
 * also found as `a__b`, and the other way round. The declared spelling is what
 * a value is sealed for, so it opens in either place.
 */
function storedPaths(field: string): string[][] {
  const cut = field.lastIndexOf('[*].') < 0 ? 0 : field.lastIndexOf('[*].') + 4;
  const items = field.slice(0, cut).split('.').filter(Boolean);
  const nested = dottedPath(field.slice(cut)).split('.');
  return nested.length > 1 ? [[...items, nested.join('__')], [...items, ...nested]] : [[...items, ...nested]];
}

/** Copies the values of a field between its stored forms, so that a value that moved finds the one it replaces. */
function mirrorForms(node: unknown, [flat, nested]: string[][]): void {
  if (!nested || !isRecord(node)) return;
  if (flat.length > 1) {
    const inner = node[flat[0].replace('[*]', '')];
    for (const child of Array.isArray(inner) ? inner : [inner]) mirrorForms(child, [flat.slice(1), nested.slice(1)]);
    return;
  }
  const inside = nested.reduce<unknown>((value, key) => isRecord(value) ? value[key] : undefined, node);
  if (node[flat[0]] === undefined) {
    if (inside !== undefined) node[flat[0]] = inside;
  } else if (inside === undefined) {
    const value = node[flat[0]];
    const group = nested.slice(1).reduceRight<unknown>((child, key) => ({ [key]: child }), value) as Record_;
    const existing = node[nested[0]];
    node[nested[0]] = isRecord(existing) ? { ...group, ...existing } : group;
  }
}

function previousItem(item: unknown, previous: unknown[], index: number): unknown {
  if (isRecord(item) && item._id !== undefined && item._id !== null) {
    return previous.find((candidate) => isRecord(candidate) && candidate._id === item._id);
  }
  return previous[index];
}

/** Rebuilds `node` with every leaf under `path` passed through `visit`. */
async function mapPath(node: unknown, previous: unknown, path: string[], visit: Visit): Promise<unknown> {
  if (!isRecord(node)) return node;
  const [segment, ...rest] = path;
  const array = segment.endsWith('[*]');
  const key = array ? segment.slice(0, -3) : segment;
  if (!Object.hasOwn(node, key)) return node;
  const value = node[key];
  const before = isRecord(previous) ? previous[key] : undefined;
  let next: unknown = value;
  if (!rest.length) {
    if (isScalar(value)) next = await visit(value, before, undefined);
    else if (isRecord(value)) {
      const map: Record_ = {};
      for (const [lang, entry] of Object.entries(value)) {
        map[lang] = isScalar(entry) ? await visit(entry, isRecord(before) ? before[lang] : undefined, lang) : entry;
      }
      next = map;
    }
  } else if (array) {
    if (!Array.isArray(value)) return node;
    const items = Array.isArray(before) ? before : [];
    next = await Promise.all(value.map((item, index) => mapPath(item, previousItem(item, items, index), rest, visit)));
  } else {
    next = await mapPath(value, before, rest, visit);
  }
  return { ...node, [key]: next };
}

/** The non-empty scalar leaves under `path`, language maps flattened. */
function leavesAt(node: unknown, path: string[]): Scalar[] {
  if (!isRecord(node)) return [];
  const [segment, ...rest] = path;
  const array = segment.endsWith('[*]');
  const key = array ? segment.slice(0, -3) : segment;
  const value = node[key];
  if (!rest.length) {
    const found = isScalar(value) ? [value] : isRecord(value) ? Object.values(value).filter(isScalar) : [];
    return found.filter((leaf) => leaf !== null && leaf !== '');
  }
  if (array) return Array.isArray(value) ? value.flatMap((item) => leavesAt(item, rest)) : [];
  return leavesAt(value, rest);
}

const leavesOf = (node: unknown, field: string): Scalar[] => storedPaths(field).flatMap((path) => leavesAt(node, path));

/** Empties the non-empty scalar leaves under `path` in place; returns how many. */
function blankPath(node: unknown, path: string[]): number {
  if (!isRecord(node)) return 0;
  const [segment, ...rest] = path;
  const array = segment.endsWith('[*]');
  const key = array ? segment.slice(0, -3) : segment;
  if (!Object.hasOwn(node, key)) return 0;
  const value = node[key];
  if (!rest.length) {
    if (isScalar(value)) {
      if (value === null || value === '') return 0;
      node[key] = '';
      return 1;
    }
    if (!isRecord(value)) return 0;
    let count = 0;
    for (const [lang, entry] of Object.entries(value)) {
      if (isScalar(entry) && entry !== null && entry !== '') { value[lang] = ''; count++; }
    }
    return count;
  }
  if (array) return Array.isArray(value) ? value.reduce((sum: number, item) => sum + blankPath(item, rest), 0) : 0;
  return blankPath(value, rest);
}

/** Removes the leaves under `path` from `node` in place. */
function deletePath(node: unknown, path: string[]): void {
  if (!isRecord(node)) return;
  const [segment, ...rest] = path;
  const array = segment.endsWith('[*]');
  const key = array ? segment.slice(0, -3) : segment;
  if (!Object.hasOwn(node, key)) return;
  if (!rest.length) {
    delete node[key];
    return;
  }
  const value = node[key];
  if (array) {
    if (Array.isArray(value)) for (const item of value) deletePath(item, rest);
  } else {
    deletePath(value, rest);
  }
}

export class LectFieldCrypto {
  #keys: PageKeys | null = null;

  constructor(private readonly env: Env, private readonly declarations: SensitiveFieldMap) {}

  static async forEnv(env: Env): Promise<LectFieldCrypto> {
    return new LectFieldCrypto(env, await resolveSensitiveFields(env));
  }

  /** Whether any page type declares sealed fields at all. */
  get hasDeclarations(): boolean {
    return Object.keys(this.declarations).length > 0;
  }

  declaration(pageType: string | null): SensitiveTypeDeclaration | undefined {
    const type = pageType ?? 'default';
    return Object.hasOwn(this.declarations, type) ? this.declarations[type] : undefined;
  }

  /** Keys are needed only once a declared type is read or written. */
  get keys(): PageKeys {
    this.#keys ??= new PageKeys(this.env.DB, parseKeyring(this.env.PII_KEYRING));
    return this.#keys;
  }

  /** Reads the keys of many pages at once, before opening a list of them. */
  async preload(pages: Array<{ page_type: string | null; uuid: string }>): Promise<void> {
    const uuids = pages.filter((page) => this.declaration(page.page_type)).map((page) => page.uuid);
    if (uuids.length) await this.keys.preload(uuids);
  }

  /**
   * The lect as it may be published: declared fields of a `strip` type, and
   * SPI and PHI fields of any type, are removed; PII fields of a `ciphertext` type stay
   * sealed. Undeclared types are returned byte-identical, so their draft and
   * live copies keep comparing equal.
   */
  projectForPublish(pageType: string | null, lect: string | null): string | null {
    const declaration = this.declaration(pageType);
    const parsed = parse(lect);
    if (!declaration || !parsed) return lect;
    const stripped = Object.keys(declaration.fields).filter((field) => fieldPublishMode(declaration, field) === 'strip');
    if (!stripped.length) return lect;
    for (const path of stripped.flatMap(storedPaths)) deletePath(parsed, path);
    return JSON.stringify(parsed);
  }

  /** Page types that declare sealed fields. */
  declaredTypes(): string[] {
    return Object.keys(this.declarations);
  }

  /** A short digest of the declarations: sweeps restart when it changes. */
  async fingerprint(): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(this.declarations)));
    return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  /** Whether a declared field of this lect still holds a value in clear. */
  hasPlaintext(pageType: string | null, lect: string | null): boolean {
    const declaration = this.declaration(pageType);
    const parsed = parse(lect);
    if (!declaration || !parsed) return false;
    return Object.keys(declaration.fields).some((field) => leavesOf(parsed, field).some((leaf) => !isSealed(leaf)));
  }

  /** The values of one field that this lect still holds in clear. */
  clearValues(lect: string | null, field: string): Scalar[] {
    return leavesOf(parse(lect), field).filter((leaf) => !isSealed(leaf));
  }

  /**
   * Whether a published copy holds something publication would not put
   * there now: a value of a stripped field, or a value in clear.
   */
  needsPublishFix(pageType: string | null, lect: string | null): boolean {
    const declaration = this.declaration(pageType);
    const parsed = parse(lect);
    if (!declaration || !parsed) return false;
    return Object.keys(declaration.fields).some((field) => {
      const leaves = leavesOf(parsed, field);
      return fieldPublishMode(declaration, field) === 'strip' ? leaves.length > 0 : leaves.some((leaf) => !isSealed(leaf));
    });
  }

  /** The lect with every declared value emptied, for erasure; null when nothing was declared there. */
  blank(pageType: string | null, lect: string | null): { lect: string | null; cleared: number } {
    const declaration = this.declaration(pageType);
    const parsed = parse(lect);
    if (!declaration || !parsed) return { lect, cleared: 0 };
    let cleared = 0;
    for (const field of Object.keys(declaration.fields)) for (const path of storedPaths(field)) cleared += blankPath(parsed, path);
    return { lect: cleared ? JSON.stringify(parsed) : lect, cleared };
  }

  /** Whether published copies of this type carry sealed values, and so need keys. */
  publishesCiphertext(pageType: string | null): boolean {
    const declaration = this.declaration(pageType);
    return !!declaration && Object.keys(declaration.fields).some((field) => fieldPublishMode(declaration, field) === 'ciphertext');
  }

  /** Seals many pages: their keys are made in one batch first. */
  async sealMany(inputs: SealInput[]): Promise<Array<string | null>> {
    const declared = inputs.filter((input) => this.declaration(input.pageType));
    if (declared.length) {
      await this.keys.preload(declared.flatMap((input) => input.sourceUuid ? [input.sourceUuid] : []));
      await this.keys.ensure(declared.map((input) => input.pageUuid));
    }
    const sealed: Array<string | null> = [];
    for (const input of inputs) sealed.push(await this.seal(input));
    return sealed;
  }

  /** Seals every declared value of `lect` for storage. Throws FieldCryptoError. */
  async seal(input: SealInput): Promise<string | null> {
    const declaration = this.declaration(input.pageType);
    const lect = parse(input.lect);
    if (!declaration || !lect) return input.lect;
    const previous = parse(input.previous);
    let next: unknown = lect;
    for (const field of Object.keys(declaration.fields)) {
      const paths = storedPaths(field);
      mirrorForms(previous, paths);
      for (const path of paths) next = await mapPath(next, previous, path, async (value, before, lang) => {
        const context: FieldContext = { pageUuid: input.pageUuid, field, lang };
        if (input.keepPrevious && value === SEALED_MASK && before !== undefined) return before;
        if (isSealed(value) && input.sourceUuid && input.sourceUuid !== input.pageUuid) {
          const copied = await this.#tryOpen({ ...context, pageUuid: input.sourceUuid }, value);
          if (copied !== undefined) return sealValue(this.keys, context, copied);
        }
        return sealValue(this.keys, context, value, isScalar(before) ? before : undefined);
      });
    }
    return JSON.stringify(next);
  }

  /**
   * Opens declared values for a viewer who may see them, or replaces them with
   * SEALED_MASK for one who may not. Masking needs no key, and covers
   * plaintext a declared field still holds from before it was declared.
   * A value whose key was shredded opens as ''. A class
   * name opens fields up to that class.
   */
  async open(input: OpenInput, reveal: boolean | SensitiveFieldClass): Promise<Opened> {
    const declaration = this.declaration(input.pageType);
    const lect = parse(input.lect);
    if (!declaration || !lect) return { lect: input.lect, sensitive: false };
    let sensitive = false;
    let strictest: SensitiveFieldClass | undefined;
    let next: unknown = lect;
    for (const [field, rule] of Object.entries(declaration.fields)) {
      for (const path of storedPaths(field)) next = await mapPath(next, undefined, path, async (value, _before, lang) => {
        if (value === null || value === '') return value;
        sensitive = true;
        if (!reveal || (reveal !== true && classLevel(rule.class) > classLevel(reveal))) return SEALED_MASK;
        if (classLevel(rule.class) > classLevel(strictest)) strictest = rule.class;
        try {
          return await openValue(this.keys, { pageUuid: input.pageUuid, field, lang }, value);
        } catch (error) {
          if (error instanceof FieldCryptoError && error.code === 'key_shredded') return '';
          throw error;
        }
      });
    }
    return { lect: JSON.stringify(next), sensitive, opened: strictest };
  }

  /**
   * Every non-empty declared value of a stored lect, opened, with the field and
   * language it belongs to: what the blind index is built from. Values whose
   * key was shredded are left out.
   */
  async plainLeaves(input: OpenInput): Promise<Array<{ field: string; lang?: string; value: string | number | boolean }>> {
    const declaration = this.declaration(input.pageType);
    const lect = parse(input.lect);
    if (!declaration || !lect) return [];
    const leaves: Array<{ field: string; lang?: string; value: string | number | boolean }> = [];
    for (const field of Object.keys(declaration.fields)) {
      for (const path of storedPaths(field)) await mapPath(lect, undefined, path, async (value, _before, lang) => {
        if (value === null || value === '') return value;
        try {
          const opened = await openValue(this.keys, { pageUuid: input.pageUuid, field, lang }, value);
          if (opened !== null && opened !== '') leaves.push({ field, lang, value: opened });
        } catch (error) {
          if (!(error instanceof FieldCryptoError && error.code === 'key_shredded')) throw error;
        }
        return value;
      });
    }
    return leaves;
  }

  async #tryOpen(context: FieldContext, value: string): Promise<Scalar | undefined> {
    try {
      return await openValue(this.keys, context, value);
    } catch (error) {
      if (error instanceof FieldCryptoError) return undefined;
      throw error;
    }
  }
}
