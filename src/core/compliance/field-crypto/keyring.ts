// ============================================================
// Field-encryption keyring.
//
// PII_KEYRING (a Worker secret) holds two versioned sets of 32-byte roots:
//
//   {"kek":{"current":2,"keys":{"1":"<base64url>","2":"<base64url>"}},
//    "idx":{"current":1,"keys":{"1":"<base64url>"}}}
//
// `kek` roots never encrypt content. Every page has its own data key
// (page-keys.ts), wrapped under the kek version current when it was made, so
// rotating `kek` re-wraps page_keys rows and leaves every sealed value alone.
// `idx` roots derive HMAC keys for the blind index, sub-account PINs and recovery codes.
//
// PII_PUBLISH_KEK is one 32-byte root, held also by the published-side Workers
// that may decrypt, for page types that publish ciphertext.
//
// Roots go through HKDF with a purpose label, so one root never feeds two
// algorithms and a published-side key never unwraps a CMS-side one.
// ============================================================

import { base64urlDecode } from './encoding';

export class FieldCryptoError extends Error {
  constructor(readonly code: string, message: string = code) {
    super(message);
    this.name = 'FieldCryptoError';
  }
}

export interface KeySet {
  current: number;
  keys: ReadonlyMap<number, Uint8Array>;
}

export interface Keyring {
  kek: KeySet;
  idx: KeySet;
}

const KEY_BYTES = 32;
const MAX_VERSIONS = 32;
const VERSION = /^[1-9]\d{0,8}$/;
const EMPTY_SALT = new Uint8Array(0);

const derived = new WeakMap<object, Map<string, Promise<CryptoKey>>>();
let lastParsed: { raw: string; keyring: Keyring } | undefined;

function rootKey(value: unknown, what: string): Uint8Array {
  if (typeof value !== 'string') throw new FieldCryptoError('keyring_invalid', `${what} is not a string`);
  let bytes: Uint8Array;
  try { bytes = base64urlDecode(value); } catch { throw new FieldCryptoError('keyring_invalid', `${what} is not base64url`); }
  if (bytes.length !== KEY_BYTES) throw new FieldCryptoError('keyring_invalid', `${what} must be ${KEY_BYTES} bytes`);
  return bytes;
}

function keySet(value: unknown, name: string): KeySet {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FieldCryptoError('keyring_invalid', `${name} missing`);
  const { current, keys } = value as { current?: unknown; keys?: unknown };
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new FieldCryptoError('keyring_invalid', `${name}.keys missing`);
  const entries = Object.entries(keys);
  if (!entries.length || entries.length > MAX_VERSIONS) throw new FieldCryptoError('keyring_invalid', `${name}.keys must hold 1-${MAX_VERSIONS} versions`);
  const parsed = new Map<number, Uint8Array>();
  for (const [version, key] of entries) {
    if (!VERSION.test(version)) throw new FieldCryptoError('keyring_invalid', `${name} version ${version} invalid`);
    parsed.set(Number(version), rootKey(key, `${name}.keys.${version}`));
  }
  if (typeof current !== 'number' || !parsed.has(current)) throw new FieldCryptoError('keyring_invalid', `${name}.current names no key`);
  return { current, keys: parsed };
}

/** Parses PII_KEYRING. Throws rather than returning a partial keyring. */
export function parseKeyring(raw: string | undefined): Keyring {
  if (!raw) throw new FieldCryptoError('keyring_missing', 'PII_KEYRING is not set');
  if (lastParsed?.raw === raw) return lastParsed.keyring;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new FieldCryptoError('keyring_invalid', 'PII_KEYRING is not JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FieldCryptoError('keyring_invalid', 'PII_KEYRING is not an object');
  const { kek, idx } = value as { kek?: unknown; idx?: unknown };
  const keyring = { kek: keySet(kek, 'kek'), idx: keySet(idx, 'idx') };
  lastParsed = { raw, keyring };
  return keyring;
}

/** Parses PII_PUBLISH_KEK: one base64url 32-byte root. */
export function parsePublishKek(raw: string | undefined): Uint8Array {
  if (!raw) throw new FieldCryptoError('publish_kek_missing', 'PII_PUBLISH_KEK is not set');
  try { return rootKey(raw, 'PII_PUBLISH_KEK'); } catch { throw new FieldCryptoError('publish_kek_invalid', 'PII_PUBLISH_KEK must be 32 bytes of base64url'); }
}

function cached(owner: object, label: string, make: () => Promise<CryptoKey>): Promise<CryptoKey> {
  let keys = derived.get(owner);
  if (!keys) derived.set(owner, keys = new Map());
  let key = keys.get(label);
  if (!key) {
    key = make();
    keys.set(label, key);
    key.catch(() => keys.delete(label));
  }
  return key;
}

async function hkdf(root: Uint8Array, info: string, algorithm: SubtleCryptoImportKeyAlgorithm, usages: string[]): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: EMPTY_SALT, info: new TextEncoder().encode(info) },
    base, algorithm, false, usages,
  );
}

function versionRoot(set: KeySet, version: number, name: string): Uint8Array {
  const root = set.keys.get(version);
  if (!root) throw new FieldCryptoError(`${name}_unknown`, `${name} version ${version} is not in PII_KEYRING`);
  return root;
}

/** AES-KW key that wraps page data keys under one kek version. */
export function wrappingKey(keyring: Keyring, version: number): Promise<CryptoKey> {
  const root = versionRoot(keyring.kek, version, 'kek');
  return cached(root, 'wrap', () => hkdf(root, '0xcms/page-key-wrap/v1', { name: 'AES-KW', length: 256 }, ['wrapKey', 'unwrapKey']));
}

/** AES-KW key that wraps page data keys for the published database. */
export function publishWrappingKey(root: Uint8Array): Promise<CryptoKey> {
  return cached(root, 'publish', () => hkdf(root, '0xcms/publish-key-wrap/v1', { name: 'AES-KW', length: 256 }, ['wrapKey', 'unwrapKey']));
}

/**
 * HMAC key for sub-account PINs and recovery codes under one idx version
 * (docs/sub-account-plan.md). A 4-6 digit PIN has at most a million values,
 * so this server-side key, never stored in the database, is what keeps a
 * copied database from being searched for PINs.
 */
export function memberPinKey(keyring: Keyring, version: number): Promise<CryptoKey> {
  const root = versionRoot(keyring.idx, version, 'idx');
  return cached(root, 'member-pin', () => hkdf(root, '0xcms/member-pin/v1', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']));
}

/**
 * HMAC key for one field's blind index under one idx version. Keys differ per
 * page type and field, so the same gram in two fields gives unrelated tokens.
 */
export function indexKey(keyring: Keyring, version: number, pageType: string, field: string): Promise<CryptoKey> {
  const root = versionRoot(keyring.idx, version, 'idx');
  const info = `0xcms/blind-index/v1|${pageType}|${field}`;
  return cached(root, info, () => hkdf(root, info, { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']));
}
