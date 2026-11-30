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
import { FieldCryptoError, wrappingKey, type Keyring } from './keyring';

interface PageKeyRow {
  page_uuid: string;
  version: number;
  kek_kid: number;
  wrapped_dek: string | null;
}

const COLUMNS = 'page_uuid, version, kek_kid, wrapped_dek';

export class PageKeys {
  readonly #rows = new Map<string, PageKeyRow>();
  readonly #keys = new Map<string, Promise<CryptoKey>>();

  constructor(private readonly db: D1DatabaseClient, private readonly keyring: Keyring) {}

  /** Key for sealing new values: the newest live version, created on first use. */
  async current(pageUuid: string): Promise<{ version: number; key: CryptoKey }> {
    const latest = await this.db.prepare(`SELECT ${COLUMNS} FROM page_keys WHERE page_uuid = ? ORDER BY version DESC LIMIT 1`)
      .bind(pageUuid).first<PageKeyRow>();
    if (latest?.wrapped_dek) {
      this.#remember(latest);
      return { version: latest.version, key: await this.version(pageUuid, latest.version) };
    }
    const version = (latest?.version ?? 0) + 1;
    const kid = this.keyring.kek.current;
    const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as CryptoKey;
    const wrapped = new Uint8Array(await crypto.subtle.wrapKey('raw', dek, await wrappingKey(this.keyring, kid), 'AES-KW'));
    // A concurrent first seal may win the insert. Read back whichever key was
    // stored so every writer of this page uses the same one.
    await this.db.prepare(`INSERT INTO page_keys (page_uuid, version, kek_kid, wrapped_dek) VALUES (?, ?, ?, ?)
      ON CONFLICT(page_uuid, version) DO NOTHING`).bind(pageUuid, version, kid, base64urlEncode(wrapped)).run();
    const stored = await this.db.prepare(`SELECT ${COLUMNS} FROM page_keys WHERE page_uuid = ? AND version = ?`)
      .bind(pageUuid, version).first<PageKeyRow>();
    if (!stored?.wrapped_dek) throw new FieldCryptoError('key_unavailable', 'Page key could not be created');
    this.#remember(stored);
    return { version, key: await this.version(pageUuid, version) };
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

  /** Reads the keys of many pages in one query, so a list costs no query per row. */
  async preload(pageUuids: string[]): Promise<void> {
    const missing = [...new Set(pageUuids)];
    if (!missing.length) return;
    const rows = await this.db.prepare(`SELECT ${COLUMNS} FROM page_keys WHERE page_uuid IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(missing)).all<PageKeyRow>();
    for (const row of rows.results) this.#remember(row);
  }

  #remember(row: PageKeyRow): void {
    const id = `${row.page_uuid}:${row.version}`;
    const known = this.#rows.get(id);
    // A shred seen by this instance stays seen.
    if (known && !known.wrapped_dek) return;
    if (!row.wrapped_dek) this.#keys.delete(id);
    this.#rows.set(id, row);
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
