// ============================================================
// Blind search index for sealed lect fields (page_blind_tokens).
//
// A declared field with `search` other than 'none' is indexed as a set of
// tokens: HMAC-SHA256 of a normalized gram under a key derived per page type
// and field from PII_KEYRING's idx root, truncated to 16 bytes. The table
// holds no plaintext; the same gram in two fields or two page types gives
// unrelated tokens.
//
// Grams:
//   E|<value>  exact: the whole normalized value (phones: digits, and their
//              last 8 digits; ids: letters and digits only)
//   G|<abc>    trigrams of each Latin/digit word; a word of 1-2 characters
//   W|<ab>     is indexed whole instead
//   U|<c>      Han characters, folded Traditional/Simplified, as unigrams
//   G|<cd>     and bigrams, so a single-character surname is searchable
//
// A query is tokenized the same way and matches a page holding every one of
// its tokens (in one field). Gram sets ignore order, so an n-gram match can be
// a false positive; an exact match cannot.
//
// The index is derived data. It is rebuilt from the stored lect after a write
// commits (reindexPages), so a failed rebuild costs search recall, never data.
// ============================================================

import type { Env } from '../../types';
import type { SensitiveFieldRule } from '../../contracts/sensitive-fields';
import { base64urlEncode } from '../compliance/field-crypto/encoding';
import { indexKey, parseKeyring, type Keyring } from '../compliance/field-crypto/keyring';
import { LectFieldCrypto } from '../compliance/field-crypto/lect-fields';
import { dottedPath } from '../compliance/field-crypto/sensitive-fields';
import { foldChinese } from './chinese';

const HAN = /\p{Script=Han}/u;
const MAX_VALUE_GRAMS = 64;
const MAX_QUERY_GRAMS = 32;
const TOKEN_BYTES = 16;

/** Lowercased, width-folded, whitespace-collapsed; phones keep digits, ids alphanumerics. */
async function normalize(value: string | number | boolean, rule: SensitiveFieldRule): Promise<string> {
  let text = String(value).normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
  if (rule.kind === 'phone') text = text.replace(/\D/g, '');
  else if (rule.kind === 'id') text = text.replace(/[^\p{L}\p{N}]/gu, '');
  return foldChinese(text);
}

function wordGrams(text: string): string[] {
  const grams: string[] = [];
  for (const word of text.split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    // Split each word into Han and non-Han runs.
    for (const run of word.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? []) {
      const chars = [...run];
      if (HAN.test(run)) {
        for (let i = 0; i < chars.length; i++) {
          grams.push(`U|${chars[i]}`);
          if (i + 1 < chars.length) grams.push(`G|${chars[i]}${chars[i + 1]}`);
        }
      } else if (chars.length < 3) {
        grams.push(`W|${run}`);
      } else {
        for (let i = 0; i + 3 <= chars.length; i++) grams.push(`G|${chars.slice(i, i + 3).join('')}`);
      }
    }
  }
  return grams;
}

/** Grams stored for one value of a field. */
export async function valueGrams(value: string | number | boolean, rule: SensitiveFieldRule): Promise<string[]> {
  if (rule.search === 'none') return [];
  const text = await normalize(value, rule);
  if (!text) return [];
  const grams = new Set<string>();
  if (rule.search === 'exact' || rule.search === 'exact+ngram') {
    grams.add(`E|${text}`);
    if (rule.kind === 'phone' && text.length > 8) grams.add(`E|${text.slice(-8)}`);
  }
  if (rule.search === 'ngram' || rule.search === 'exact+ngram') {
    for (const gram of wordGrams(text)) {
      if (grams.size >= MAX_VALUE_GRAMS) break;
      grams.add(gram);
    }
  }
  return [...grams];
}

/** Grams a search term must all match, or [] when it cannot match this field. */
export async function queryGrams(term: string, rule: SensitiveFieldRule): Promise<string[]> {
  if (rule.search === 'none') return [];
  const text = await normalize(term, rule);
  if (!text) return [];
  if (rule.search === 'exact') return [`E|${text}`];
  const grams = [...new Set(wordGrams(text))];
  if (!grams.length) return rule.search === 'exact+ngram' ? [`E|${text}`] : [];
  if (grams.length <= MAX_QUERY_GRAMS) return grams;
  // Evenly spaced, keeping the first and last: still a superset of the matches.
  return Array.from({ length: MAX_QUERY_GRAMS }, (_, i) => grams[Math.round(i * (grams.length - 1) / (MAX_QUERY_GRAMS - 1))]);
}

/** Exact grams for an equality filter (plugin field_key filters). */
export async function exactGrams(value: string, rule: SensitiveFieldRule): Promise<string[]> {
  if (rule.search !== 'exact' && rule.search !== 'exact+ngram') return [];
  const text = await normalize(value, rule);
  return text ? [`E|${text}`] : [];
}

async function tokens(keyring: Keyring, pageType: string, field: string, grams: string[]): Promise<string[]> {
  if (!grams.length) return [];
  const key = await indexKey(keyring, keyring.idx.current, pageType, field);
  const encoder = new TextEncoder();
  return Promise.all(grams.map(async (gram) => base64urlEncode(
    new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(gram))).slice(0, TOKEN_BYTES),
  )));
}

/**
 * Rebuilds the index rows of these pages from their stored lect: one read,
 * one key preload, one write batch. Pages of undeclared types (including one
 * just retyped away from a declared type) end with no rows.
 */
export async function reindexPages(env: Env, pageUuids: string[], fields?: LectFieldCrypto): Promise<void> {
  const uuids = [...new Set(pageUuids)];
  if (!uuids.length) return;
  const lectFields = fields ?? await LectFieldCrypto.forEnv(env);
  if (!lectFields.hasDeclarations) return;
  const rows = await env.DB.prepare('SELECT uuid, page_type, lect FROM pages WHERE uuid IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(uuids)).all<{ uuid: string; page_type: string | null; lect: string | null }>();
  const declared = rows.results.filter((row) => lectFields.declaration(row.page_type));
  const statements: D1PreparedStatement[] = [
    env.DB.prepare('DELETE FROM page_blind_tokens WHERE page_uuid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(uuids)),
  ];
  if (declared.length) {
    const keyring = parseKeyring(env.PII_KEYRING);
    await lectFields.preload(declared);
    for (const row of declared) {
      const pageType = row.page_type ?? 'default';
      const rules = lectFields.declaration(row.page_type)!.fields;
      const entries = new Set<string>();
      for (const leaf of await lectFields.plainLeaves({ pageType: row.page_type, pageUuid: row.uuid, lect: row.lect })) {
        for (const token of await tokens(keyring, pageType, leaf.field, await valueGrams(leaf.value, rules[leaf.field]))) {
          entries.add(JSON.stringify([leaf.field, token]));
        }
      }
      if (!entries.size) continue;
      statements.push(env.DB.prepare(`INSERT INTO page_blind_tokens (page_uuid, field, idx_kid, token)
        SELECT ?, json_extract(value, '$[0]'), ?, json_extract(value, '$[1]') FROM json_each(?) WHERE true
        ON CONFLICT DO NOTHING`).bind(row.uuid, keyring.idx.current, `[${[...entries].join(',')}]`));
    }
  }
  await env.DB.batch(statements);
}

/** reindexPages after a committed write: a failure is logged, never thrown at a caller whose write succeeded. */
export async function reindexAfterWrite(env: Env, pageUuids: string[]): Promise<void> {
  try {
    await reindexPages(env, pageUuids);
  } catch (error) {
    console.error('blind index rebuild failed', error);
  }
}

/**
 * Turns search criteria on declared fields into index lookups. `allowed` is
 * whether the searcher may see the values: without it, a search on a
 * declared field matches nothing, so it cannot confirm that a value exists.
 */
export class BlindSearch {
  private constructor(
    private readonly fields: LectFieldCrypto,
    private readonly keyring: Keyring | null,
    readonly allowed: boolean,
  ) {}

  static async forEnv(env: Env, allowed: boolean): Promise<BlindSearch> {
    const fields = await LectFieldCrypto.forEnv(env);
    return new BlindSearch(fields, allowed && fields.hasDeclarations ? parseKeyring(env.PII_KEYRING) : null, allowed);
  }

  /** Page types among these that declare `path` (any searchable field when path is empty). */
  declaringTypes(pageTypes: string[], path: string): string[] {
    return pageTypes.filter((type) => {
      const fields = this.fields.declaration(type)?.fields ?? {};
      return path ? Object.keys(fields).some((field) => dottedPath(field) === dottedPath(path)) : Object.values(fields).some((rule) => rule.search !== 'none');
    });
  }

  /**
   * SQL matching pages of `pageTypes` whose declared `path` (every searchable
   * declared field when path is empty) holds `term`, or null when nothing can.
   * The token list binds as one JSON parameter, so long terms cost no extra
   * bound parameters.
   */
  async condition(pageTypes: string[], path: string, term: string, alias: string): Promise<{ sql: string; params: unknown[] } | null> {
    if (!this.allowed || !this.keyring) return null;
    const clauses: string[] = [];
    const params: unknown[] = [];
    for (const pageType of pageTypes) {
      const rules = this.fields.declaration(pageType)?.fields ?? {};
      for (const [field, rule] of Object.entries(rules)) {
        if (path ? dottedPath(field) !== dottedPath(path) : rule.search === 'none') continue;
        const found = await tokens(this.keyring, pageType, field, await queryGrams(term, rule));
        if (!found.length) continue;
        clauses.push(`(COALESCE(${alias}.page_type, 'default') = ? AND ${alias}.uuid IN (
          SELECT page_uuid FROM page_blind_tokens WHERE field = ? AND idx_kid = ? AND token IN (SELECT value FROM json_each(?))
          GROUP BY page_uuid HAVING COUNT(DISTINCT token) = ?))`);
        params.push(pageType, field, this.keyring.idx.current, JSON.stringify(found), new Set(found).size);
      }
    }
    return clauses.length ? { sql: `(${clauses.join(' OR ')})`, params } : null;
  }

  /** Equality on one top-level field of one page type, for plugin list filters. */
  async exactCondition(pageType: string, field: string, values: string[], alias: string): Promise<{ sql: string; params: unknown[] } | null> {
    const fields = this.fields.declaration(pageType)?.fields ?? {};
    const declared = Object.keys(fields).find((key) => dottedPath(key) === dottedPath(field));
    const rule = declared && fields[declared];
    if (!rule || !this.allowed || !this.keyring) return null;
    const found = new Set<string>();
    for (const value of values) for (const token of await tokens(this.keyring, pageType, declared, await exactGrams(value, rule))) found.add(token);
    if (!found.size) return null;
    return {
      sql: `${alias}uuid IN (SELECT page_uuid FROM page_blind_tokens WHERE field = ? AND idx_kid = ? AND token IN (SELECT value FROM json_each(?)))`,
      params: [field, this.keyring.idx.current, JSON.stringify([...found])],
    };
  }
}
