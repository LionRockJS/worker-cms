import type { BlueprintEntry } from '../../cms-config';
// ============================================================

import type { Lect } from '../pages/lect/model';
// Server-side masking of personal data.
//
// The client toggle in assets/privacy-table.js masks a rendered cell, which
// hides a value from someone looking over a shoulder. It cannot withhold one:
// the cleartext is in the response body, and in the DOM, for anyone who
// received the page. Confidentiality has to be decided before the value is
// serialized, which is what this module is for.
//
// A viewer without `pii:reveal` is served the mask instead of the value, so
// the data never leaves the Worker. A viewer holding it is served the value
// and keeps the client toggle, which then masks by default as a convenience
// rather than as a control.
//
// The output deliberately matches the client's own mask, so a withheld value
// and a client-masked one are indistinguishable on screen; the difference is
// whether anything can reveal it.
// ============================================================

export type PrivateFieldKind = 'name' | 'email' | 'phone' | 'contact';

export const MASK = '***';

/** Keeps enough shape to tell two rows apart without disclosing the value. */
function maskToken(value: string): string {
  const chars = [...String(value ?? '')];
  if (!chars.length) return '';
  if (chars.length <= 4) return chars[0] + MASK;
  if (/[A-Za-z]/.test(value)) return chars.slice(0, 2).join('') + MASK + chars[chars.length - 1];
  return chars[0] + MASK + chars[chars.length - 1];
}

/** The domain's registrable part stays legible; the local part and host do not. */
function maskEmail(value: string): string {
  const at = value.indexOf('@');
  if (at <= 0) return maskToken(value);
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const parts = domain.split('.');
  if (parts.length < 2) return `${maskToken(local)}@${maskToken(domain)}`;
  return `${maskToken(local)}@${maskToken(parts[0])}.${parts.slice(1).join('.')}`;
}

export function maskPrivateValue(value: string | null | undefined, kind: PrivateFieldKind): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (kind === 'email' || text.includes('@')) return maskEmail(text);
  if (kind === 'phone') return maskToken(text.replace(/\s+/g, ''));
  // A display name may hold several tokens; separators are kept so the shape
  // of the original reads the same.
  return text.split(/([\s·]+)/).map(part => (/^[\s·]+$/.test(part) ? part : maskToken(part))).join('');
}

/** Masks recognizable contact fields in a lect, including language
 * maps, nested items, blocks and pointers. Free text has no field-level policy. */
export function maskLectContactFields(lect: Lect): { lect: Lect; hasContactFields: boolean } {
  let hasContactFields = false;
  function visit(value: unknown, privateField = false): unknown {
    if (Array.isArray(value)) return value.map(item => visit(item, privateField));
    if (value && typeof value === 'object') {
      const contactRecord = Object.keys(value).some(isContactKey);
      return Object.fromEntries(Object.entries(value).map(([key, item]) => {
        const contact = isContactKey(key) || (contactRecord && isNameKey(key));
        return [key, visit(item, privateField || contact)];
      }));
    }
    if (!privateField || value === null || value === '' || value === undefined) return value;
    hasContactFields = true;
    return MASK;
  }
  return { lect: visit(lect) as Lect, hasContactFields };
}

export function pageTypeHasPrivacyFields(entries: BlueprintEntry[] | undefined): boolean {
  return (entries ?? []).some((entry) => {
    if (typeof entry === 'string') {
      const name = entry.replace(/^[*@]/, '').split(':')[0].toLowerCase();
      return name.includes('email') || name.includes('phone') || name === 'mobile' || name === 'fax';
    }
    return Object.values(entry).some(pageTypeHasPrivacyFields);
  });
}

function isNameKey(key: string): boolean {
  return /(^|_)name$/i.test(key);
}

function isContactKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return /email|phone/.test(name) || /^(mobile|fax|firstname|lastname|fullname|contactname)$/.test(name);
}

/** Resolve contact masks against the same record before applying structural edits. */
export function retainMaskedContacts(next: Lect, previous: Lect): Lect {
  function visit(value: unknown, before: unknown, contact: boolean): unknown {
    if (Array.isArray(value)) {
      const items = Array.isArray(before) ? before : [];
      return value.map((item, i) => visit(item, item?._id
        ? items.find(old => old?._id === item._id) : items[i], contact));
    }
    if (value && typeof value === 'object') {
      const stored = before && typeof before === 'object' ? before as Record<string, unknown> : {};
      const contactRecord = Object.keys(stored).some(isContactKey);
      return Object.fromEntries(Object.entries(value).map(([key, child]) =>
        [key, visit(child, Object.hasOwn(stored, key) ? stored[key] : undefined, contact || isContactKey(key) || (contactRecord && isNameKey(key)))]));
    }
    return contact && value === MASK ? before : value;
  }
  return visit(next, previous, false) as Lect;
}
