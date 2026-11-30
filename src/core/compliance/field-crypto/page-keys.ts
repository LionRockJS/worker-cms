// ============================================================
// Per-page data keys (page_keys).
//
// Each page that holds a sealed value has its own random AES-256-GCM data key,
// stored only wrapped under a kek version from PII_KEYRING. The page is the
// subject: shredding its keys makes every copy of its sealed values unreadable
// — versions, trash, published rows, snapshots and database backups included.
//
// A sealed value names its key version (seal.ts), so a page may hold values
// under several versions while one is being replaced. New values always use
// the newest live version; after a shred, the next seal starts a new version.
//
// Make one PageKeys per request or job. It caches unwrapped keys and the rows
// it has read, and a shred committed elsewhere is not seen by an instance that
// already holds the key.
// ============================================================

import { base64urlDecode, base64urlEncode } from './encoding';
import { FieldCryptoError, publishWrappingKey, wrappingKey, type Keyring } from './keyring';

interface PageKeyRow {
  page_uuid: string;
  version: number;
  kek_kid: number;
  wrapped_dek: string | null;
}

const COLUMNS = 'page_uuid, version, kek_kid, wrapped_dek';
const INSERT_BATCH = 100;

export class PageKeys {
  readonly #rows = new Map<string, PageKeyRow>();
  readonly #keys = new Map<string, Promise<CryptoKey>>();
  /** Newest version seen per page; 0 once a read found none. */
  readonly #latest = new Map<string, number>();

  constructor(private readonly db: D1DatabaseClient, private readonly keyring: Keyring) {}

  /** Key for sealing new values: the newest live version, created on first use. */
  async current(pageUuid: string): Promise<{ version: number; key: CryptoKey }> {
    if (!this.#live(pageUuid)) await this.ensure([pageUuid]);
    const version = this.#live(pageUuid);
    if (!version) throw new FieldCryptoError('key_unavailable', 'Page key could not be created');
    return { version, key: await this.version(pageUuid, version) };
  }

  /**
   * Gives every listed page a live key: one read, then one insert batch for
   * the pages that have none (or only shredded ones), then one read back. A
   * concurrent writer may win an insert; reading back means every writer of a
   * page uses whichever key was stored.
   */
  async ensure(pageUuids: string[]): Promise<void> {
    await this.preload(pageUuids.filter((uuid) => !this.#latest.has(uuid)));
    const needed = [...new Set(pageUuids)].filter((uuid) => !this.#live(uuid));
    if (!needed.length) return;
    const kid = this.keyring.kek.current;
    const wrapping = await wrappingKey(this.keyring, kid);
    const inserts = await Promise.all(needed.map(async (uuid) => {
      const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as CryptoKey;
      const wrapped = new Uint8Array(await crypto.subtle.wrapKey('raw', dek, wrapping, 'AES-KW'));
      return this.db.prepare(`INSERT INTO page_keys (page_uuid, version, kek_kid, wrapped_dek) VALUES (?, ?, ?, ?)
        ON CONFLICT(page_uuid, version) DO NOTHING`).bind(uuid, (this.#latest.get(uuid) ?? 0) + 1, kid, base64urlEncode(wrapped));
    }));
    for (let i = 0; i < inserts.length; i += INSERT_BATCH) await this.db.batch(inserts.slice(i, i + INSERT_BATCH));
    await this.preload(needed);
  }

  /** Key a sealed value names. Throws key_missing or key_shredded. */
  async version(pageUuid: string, version: number): Promise<CryptoKey> {
    const id = `${pageUuid}:${version}`;
    let row = this.#rows.get(id);
    if (!row) {
      row = await this.db.prepare(`SELECT ${COLUMNS} FROM page_keys WHERE page_uuid = ? AND version = ?`)
        .bind(pageUuid, version).first<PageKeyRow>() ?? undefined;
      if (!row) throw new FieldCryptoError('key_missing', 'Page key not found');
      this.#remember(row);
    }
    if (!row.wrapped_dek) throw new FieldCryptoError('key_shredded', 'Page key was shredded');
    let key = this.#keys.get(id);
    if (!key) {
      key = this.#unwrap(row);
      this.#keys.set(id, key);
    }
    return key;
  }

  /**
   * Every live key of these pages, re-wrapped under the publish root for the
   * published database. Shredded versions are left out, so republishing after
   * an erasure drops them there too.
   */
  async exportForPublish(pageUuids: string[], publishRoot: Uint8Array): Promise<Array<{ page_uuid: string; version: number; wrapped_dek: string }>> {
    await this.preload(pageUuids.filter((uuid) => !this.#latest.has(uuid)));
    const wanted = new Set(pageUuids);
    const target = await publishWrappingKey(publishRoot);
    const exported: Array<{ page_uuid: string; version: number; wrapped_dek: string }> = [];
    for (const row of this.#rows.values()) {
      if (!wanted.has(row.page_uuid) || !row.wrapped_dek) continue;
      let dek: CryptoKey;
      try {
        dek = await crypto.subtle.unwrapKey('raw', base64urlDecode(row.wrapped_dek), await wrappingKey(this.keyring, row.kek_kid), 'AES-KW',
          { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
      } catch (error) {
        if (error instanceof FieldCryptoError) throw error;
        throw new FieldCryptoError('key_invalid', 'Stored page key does not unwrap');
      }
      const wrapped = new Uint8Array(await crypto.subtle.wrapKey('raw', dek, target, 'AES-KW'));
      exported.push({ page_uuid: row.page_uuid, version: row.version, wrapped_dek: base64urlEncode(wrapped) });
    }
    return exported;
  }

  /**
   * Re-wraps up to `limit` live keys held under a kek version other than the
   * current one: the whole of a root-key rotation, since sealed values name a
   * page key version, never a kek. Keys under a version no longer in the
   * keyring cannot be read and are left for review. Returns how many moved.
   */
  async rewrapStale(limit: number): Promise<number> {
    const current = this.keyring.kek.current;
    const readable = [...this.keyring.kek.keys.keys()].filter((kid) => kid !== current);
    if (!readable.length) return 0;
    const rows = await this.db.prepare(`SELECT ${COLUMNS} FROM page_keys WHERE wrapped_dek IS NOT NULL
      AND kek_kid IN (SELECT value FROM json_each(?)) LIMIT ?`).bind(JSON.stringify(readable), limit).all<PageKeyRow>();
    if (!rows.results.length) return 0;
    const target = await wrappingKey(this.keyring, current);
    const statements = await Promise.all(rows.results.map(async (row) => {
      const dek = await crypto.subtle.unwrapKey('raw', base64urlDecode(row.wrapped_dek!), await wrappingKey(this.keyring, row.kek_kid), 'AES-KW',
        { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
      const wrapped = base64urlEncode(new Uint8Array(await crypto.subtle.wrapKey('raw', dek, target, 'AES-KW')));
      // Guarded on the row being unchanged, so a concurrent shred wins.
      return this.db.prepare(`UPDATE page_keys SET kek_kid = ?, wrapped_dek = ?
        WHERE page_uuid = ? AND version = ? AND kek_kid = ? AND wrapped_dek = ?`)
        .bind(current, wrapped, row.page_uuid, row.version, row.kek_kid, row.wrapped_dek);
    }));
    for (let i = 0; i < statements.length; i += INSERT_BATCH) await this.db.batch(statements.slice(i, i + INSERT_BATCH));
    return rows.results.length;
  }

  /** Reads the keys of many pages in one query, so a list costs no query per row. */
  async preload(pageUuids: string[]): Promise<void> {
    const uuids = [...new Set(pageUuids)];
    if (!uuids.length) return;
    const rows = await this.db.prepare(`SELECT ${COLUMNS} FROM page_keys WHERE page_uuid IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(uuids)).all<PageKeyRow>();
    for (const uuid of uuids) this.#latest.set(uuid, 0);
    for (const row of rows.results) this.#remember(row);
  }

  /** Newest version of a page if it is live, else 0. */
  #live(pageUuid: string): number {
    const version = this.#latest.get(pageUuid) ?? 0;
    return version && this.#rows.get(`${pageUuid}:${version}`)?.wrapped_dek ? version : 0;
  }

  #remember(row: PageKeyRow): void {
    const id = `${row.page_uuid}:${row.version}`;
    const known = this.#rows.get(id);
    // A shred seen by this instance stays seen.
    if (known && !known.wrapped_dek) return;
    if (!row.wrapped_dek) this.#keys.delete(id);
    this.#rows.set(id, row);
    if (row.version > (this.#latest.get(row.page_uuid) ?? 0)) this.#latest.set(row.page_uuid, row.version);
  }

  async #unwrap(row: PageKeyRow): Promise<CryptoKey> {
    let wrapped: Uint8Array;
    try { wrapped = base64urlDecode(row.wrapped_dek ?? ''); } catch { throw new FieldCryptoError('key_invalid', 'Stored page key is malformed'); }
    try {
      return await crypto.subtle.unwrapKey('raw', wrapped, await wrappingKey(this.keyring, row.kek_kid), 'AES-KW',
        { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    } catch (error) {
      if (error instanceof FieldCryptoError) throw error;
      throw new FieldCryptoError('key_invalid', 'Stored page key does not unwrap');
    }
  }
}

/**
 * Destroys every key of one page. Commit it with the erasure or purge it
 * belongs to; the rows stay as a record of what was shredded and when.
 */
export function shredPageKeysStatement(db: D1DatabaseClient, pageUuid: string): D1PreparedStatement {
  return db.prepare(`UPDATE page_keys SET wrapped_dek = NULL, shredded_at = CURRENT_TIMESTAMP
    WHERE page_uuid = ? AND wrapped_dek IS NOT NULL`).bind(pageUuid);
}
