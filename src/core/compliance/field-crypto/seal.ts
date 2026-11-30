// ============================================================
// Sealed lect values.
//
// A sealed value replaces one lect scalar in place, as a string:
//
//   enc:1:<page key version>:<base64url(iv ‖ ciphertext ‖ tag)>
//
// Being a string, it passes through normalizeLect, JSON paths, forms and copy
// logic untouched. AES-256-GCM under the page's data key, with the page UUID,
// field spec path (e.g. `items[*].email`) and language as associated data, so
// a value moved to another page, field or language fails to open.
//
// The plaintext is the JSON of the scalar, so numbers and booleans come back
// as what they were. null and '' are not sealed: there is nothing to protect,
// and an empty field stays visibly empty.
//
// The `enc:` prefix is reserved in sensitive fields. Input that starts with it
// is refused unless it opens for this page and field: a value passed back
// unchanged, or one restored from the page's own history.
// ============================================================

import { base64urlDecode, base64urlEncode } from './encoding';
import { FieldCryptoError } from './keyring';
import type { PageKeys } from './page-keys';

/** A lect scalar (pages/lect/model.ts), restated here to keep this layer below pages. */
type LectScalar = string | number | boolean | null;

export interface FieldContext {
  pageUuid: string;
  /** Spec path of the declared field, e.g. `email` or `items[*].email`. */
  field: string;
  /** Language of a localized value; omitted for scalar fields. */
  lang?: string;
}

const RESERVED_PREFIX = 'enc:';
const SEALED = /^enc:1:([1-9]\d{0,8}):([A-Za-z0-9_-]{38,})$/;
const IV_BYTES = 12;

export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && SEALED.test(value);
}

/** Key version a sealed value names, or null for anything else. */
export function sealedKeyVersion(value: unknown): number | null {
  const match = typeof value === 'string' ? SEALED.exec(value) : null;
  return match ? Number(match[1]) : null;
}

function associatedData(context: FieldContext): Uint8Array {
  return new TextEncoder().encode(`0xcms/lect-field/v1|${context.pageUuid}|${context.field}|${context.lang ?? ''}`);
}

/**
 * Seals one value of a sensitive field. When `previous` (the stored value)
 * already seals the same plaintext it is returned unchanged, so a save that
 * changes nothing does not rewrite the ciphertext.
 */
export async function sealValue(keys: PageKeys, context: FieldContext, value: LectScalar, previous?: LectScalar): Promise<LectScalar> {
  if (value === null || value === '') return value;
  if (typeof value === 'string' && value.startsWith(RESERVED_PREFIX)) {
    if (isSealed(value)) {
      try {
        await openValue(keys, context, value);
        return value;
      } catch (error) {
        if (!(error instanceof FieldCryptoError)) throw error;
      }
    }
    throw new FieldCryptoError('sealed_literal', 'A sensitive field cannot start with "enc:"');
  }
  if (isSealed(previous)) {
    try {
      if (await openValue(keys, context, previous) === value) return previous;
    } catch (error) {
      // A previous value that no longer opens (shredded key, foreign copy) is
      // simply replaced by the new one.
      if (!(error instanceof FieldCryptoError)) throw error;
    }
  }
  const { version, key } = await keys.current(context.pageUuid);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(context) },
    key, new TextEncoder().encode(JSON.stringify(value)),
  ));
  const payload = new Uint8Array(IV_BYTES + ciphertext.length);
  payload.set(iv);
  payload.set(ciphertext, IV_BYTES);
  return `enc:1:${version}:${base64urlEncode(payload)}`;
}

/**
 * Opens a sealed value. Anything not sealed is returned as it is, so plaintext
 * written before a field was declared still reads until it is backfilled.
 * Throws key_missing, key_shredded or seal_invalid.
 */
export async function openValue(keys: PageKeys, context: FieldContext, value: LectScalar): Promise<LectScalar> {
  if (!isSealed(value)) return value;
  const match = SEALED.exec(value)!;
  const key = await keys.version(context.pageUuid, Number(match[1]));
  let plaintext: string;
  try {
    const payload = base64urlDecode(match[2]);
    plaintext = new TextDecoder().decode(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: payload.slice(0, IV_BYTES), additionalData: associatedData(context) },
      key, payload.slice(IV_BYTES),
    ));
  } catch {
    throw new FieldCryptoError('seal_invalid', 'Sealed value does not open for this page and field');
  }
  let opened: unknown;
  try { opened = JSON.parse(plaintext); } catch { throw new FieldCryptoError('seal_invalid', 'Sealed value is not a scalar'); }
  if (typeof opened !== 'string' && typeof opened !== 'number' && typeof opened !== 'boolean') {
    throw new FieldCryptoError('seal_invalid', 'Sealed value is not a scalar');
  }
  return opened;
}
