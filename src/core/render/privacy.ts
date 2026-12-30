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

/** The partial mask of one contact value, or MASK for anything that is not itself an address, name or number. */
function maskContactValue(value: unknown, kind: PrivateFieldKind): string {
  const text = String(value).trim();
  if (text === MASK) return MASK;
  if (/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(text)) return maskPrivateValue(text, 'email');
  return kind === 'name' || kind === 'phone' ? maskPrivateValue(text, kind) : MASK;
}

function contactKind(key: string): PrivateFieldKind {
  if (isNameKey(key) || /(^|__)(first|last|full|contact)name$/i.test(key)) return 'name';
  return /phone|mobile|fax/i.test(key) ? 'phone' : 'contact';
}

/** Masks recognizable contact fields in a lect, including language
 * maps, nested items, blocks and pointers. Free text has no field-level policy.
 * `partial` keeps enough of an address, name or number to tell people apart
 * (`co***n@ou***k.com`). It reads as an address, so only use it where nothing
 * takes the result for a real one; the default is MASK. */
export function maskLectContactFields(lect: Lect, partial = false): { lect: Lect; hasContactFields: boolean } {
  let hasContactFields = false;
  function visit(value: unknown, privateField: PrivateFieldKind | null = null): unknown {
    if (Array.isArray(value)) return value.map(item => visit(item, privateField));
    if (value && typeof value === 'object') {
      const contactRecord = Object.keys(value).some(isContactField);
      return Object.fromEntries(Object.entries(value).map(([key, item]) => {
        const contact = isContactField(key) || (contactRecord && isNameKey(key) && !isFormSettingKey(key.split('__').pop()!));
        return [key, visit(item, contact ? contactKind(key) : privateField)];
      }));
    }
    if (!privateField || value === null || value === '' || value === undefined) return value;
    hasContactFields = true;
    return partial ? maskContactValue(value, privateField) : MASK;
  }
  return { lect: visit(lect) as Lect, hasContactFields };
}

export function pageTypeHasPrivacyFields(entries: BlueprintEntry[] | undefined): boolean {
  return (entries ?? []).some((entry) => {
    if (typeof entry === 'string') {
      return entry.replace(/^[*@]/, '').split(':')[0].toLowerCase().split('__').some((name) =>
        !isFormSettingKey(name) && (name.includes('email') || name.includes('phone') || name === 'mobile' || name === 'fax'));
    }
    return Object.values(entry).some(pageTypeHasPrivacyFields);
  });
}

/** Any part of a grouped name can say it: `contact__mobile`, `phone__number`. */
function isContactField(key: string): boolean {
  return key.split('__').some(part => isContactKey(part) && !isFormSettingKey(part));
}

function isNameKey(key: string): boolean {
  return /(^|_)name$/i.test(key);
}

/** `label_email` holds the wording of a form label and `require_email` whether a
 * form asks for one. Neither is anyone's address. */
function isFormSettingKey(key: string): boolean {
  return /^(label_|require_email$)/i.test(key);
}

function isContactKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return /email|phone/.test(name) || /^(mobile|fax|firstname|lastname|fullname|contactname)$/.test(name);
}

/** Whether a submitted value is a mask, in full or in part, and so stands for the stored one. */
export function isMasked(value: unknown): boolean {
  return typeof value === 'string' && value.includes(MASK);
}

/** The stored entry each submitted list entry came from. Plugins remove, add,
 * reorder and edit entries, and may blank a masked field they cannot read, so
 * the list is matched as a whole and no stored entry stands for two others:
 * by id, then entries unchanged in place, then unchanged but moved, and last
 * the unclaimed entry sharing most readable values, or the one in its place. */
function storedItems(items: unknown[], stored: unknown[]): unknown[] {
  const masks = new Map<unknown, string[]>();
  const masksOf = (old: unknown) => {
    let known = masks.get(old);
    if (!known) masks.set(old, known = (['name', 'phone', 'contact'] as const).map(kind => maskContactValue(old, kind)));
    return known;
  };
  /** Whether a submitted value could be `old` read back: the same, or a mask of it. Nested values are not compared. */
  const readsAs = (value: unknown, old: unknown) => value === old || value === MASK || (!!value && typeof value === 'object')
    || (isMasked(value) && masksOf(old).includes(value as string));
  const record = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const unchanged = (item: unknown, old: unknown) => item && typeof item === 'object'
    ? !!old && typeof old === 'object' && Object.entries(item).every(([key, value]) => readsAs(value, record(old)[key]))
    : readsAs(item, old);

  const found = new Map<number, number>();
  const free = new Set(stored.keys());
  const claim = (index: number, from: number | undefined) => {
    if (from !== undefined) { found.set(index, from); free.delete(from); }
  };
  // An entry without a mask has nothing to restore, and must not claim another's.
  const open = new Set([...items.keys()].filter(index => JSON.stringify(items[index])?.includes(MASK)));
  const settle = (match: (item: unknown, index: number) => number | undefined) => {
    for (const index of open) {
      claim(index, match(items[index], index));
      if (found.has(index)) open.delete(index);
    }
  };
  for (const index of [...open]) {
    const id = record(items[index])._id;
    if (!id || isMasked(id)) continue;
    const from = stored.findIndex(old => record(old)._id === id);
    claim(index, from < 0 ? undefined : from);
    open.delete(index);
  }
  settle((item, index) => free.has(index) && unchanged(item, stored[index]) ? index : undefined);
  settle(item => {
    for (const from of free) if (unchanged(item, stored[from])) return from;
    return undefined;
  });
  settle((item, index) => {
    const readable = Object.entries(record(item)).filter(([, value]) =>
      value !== '' && value !== null && value !== MASK && typeof value !== 'object');
    const shared = (from: number) => {
      const old = record(stored[from]);
      let count = 0;
      for (const [key, value] of readable) if (readsAs(value, old[key])) count++;
      return count;
    };
    let best = free.has(index) ? index : undefined;
    let most = best === undefined ? 0 : shared(best);
    for (const from of free) {
      if (most === readable.length) break;
      const count = shared(from);
      if (count > most) { best = from; most = count; }
    }
    if (best !== undefined) return best;
    // Nothing is left to claim: a copy of an entry, or one that has no stored value.
    const copied = stored.findIndex(old => unchanged(item, old));
    return copied < 0 ? undefined : copied;
  });
  return items.map((_, index) => stored[found.get(index) ?? -1]);
}

/** Resolve contact masks against the same record before applying structural edits.
 * Form settings count here too: a page read while they were still masked may be sent back. */
export function retainMaskedContacts(next: Lect, previous: Lect): Lect {
  const isContact = (key: string) => key.split('__').some(isContactKey);
  // A group counts in its nested form too: the page can have been read, and its name masked, as `contact__email`.
  const hasContact = (record: object): boolean => Object.entries(record).some(([key, child]) =>
    isContact(key) || (!!child && typeof child === 'object' && !Array.isArray(child) && hasContact(child)));
  function visit(value: unknown, before: unknown, contact: boolean): unknown {
    if (Array.isArray(value)) {
      const items = Array.isArray(before) ? before : [];
      const from = storedItems(value, items);
      return value.map((item, i) => visit(item, from[i], contact));
    }
    if (value && typeof value === 'object') {
      const stored = before && typeof before === 'object' ? before as Record<string, unknown> : {};
      const contactRecord = hasContact(stored);
      return Object.fromEntries(Object.entries(value).map(([key, child]) =>
        [key, visit(child, Object.hasOwn(stored, key) ? stored[key] : undefined, contact || isContact(key) || (contactRecord && isNameKey(key)))]));
    }
    return contact && isMasked(value) ? before : value;
  }
  return visit(next, previous, false) as Lect;
}
