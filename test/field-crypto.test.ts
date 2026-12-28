import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { cmsConfig } from '../src/cms-config';
import { assertRegulatedReady } from '../src/core/compliance/regulated/profile';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { FieldCryptoError, parseKeyring, parsePublishKek } from '../src/core/compliance/field-crypto/keyring';
import { PageKeys, shredPageKeysStatement } from '../src/core/compliance/field-crypto/page-keys';
import { isSealed, openValue, sealedKeyVersion, sealValue } from '../src/core/compliance/field-crypto/seal';
import { fieldPublishMode, parseSensitiveFields, resolveSensitiveFields } from '../src/core/compliance/field-crypto/sensitive-fields';
import type { Env } from '../src/types';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const kek1 = root();
const kek2 = root();
const idx1 = root();
const keyringJson = (current: number, keys: Record<string, string>) => JSON.stringify({ kek: { current, keys }, idx: { current: 1, keys: { 1: idx1 } } });
const ring1 = () => parseKeyring(keyringJson(1, { 1: kek1 }));
const ring2 = () => parseKeyring(keyringJson(2, { 1: kek1, 2: kek2 }));
const context = { pageUuid: 'page-a', field: 'email' };

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toSatisfy((error: unknown) => error instanceof FieldCryptoError && error.code === code);
}

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM page_keys').run();
});

describe('keyring', () => {
  it('parses versioned roots', () => {
    const keyring = ring2();
    expect(keyring.kek.current).toBe(2);
    expect([...keyring.kek.keys.keys()]).toEqual([1, 2]);
    expect(keyring.idx.current).toBe(1);
  });

  it.each([
    [undefined, 'keyring_missing'],
    ['not json', 'keyring_invalid'],
    [JSON.stringify({ kek: { current: 1, keys: { 1: root() } } }), 'keyring_invalid'],
    [keyringJson(2, { 1: root() }), 'keyring_invalid'],
    [keyringJson(1, { 1: base64urlEncode(new Uint8Array(16)) }), 'keyring_invalid'],
    [keyringJson(1, { '01': root() }), 'keyring_invalid'],
    [keyringJson(1, { 1: 'not+base64' }), 'keyring_invalid'],
  ])('rejects %s', (raw, code) => {
    expect(() => parseKeyring(raw)).toThrow(expect.objectContaining({ code }));
  });

  it('validates the publish root', () => {
    expect(parsePublishKek(root())).toHaveLength(32);
    expect(() => parsePublishKek(undefined)).toThrow(expect.objectContaining({ code: 'publish_kek_missing' }));
    expect(() => parsePublishKek('short')).toThrow(expect.objectContaining({ code: 'publish_kek_invalid' }));
  });
});

describe('page keys', () => {
  it('creates one key per page on first use and reuses it', async () => {
    const keys = new PageKeys(env.DB, ring1());
    const first = await keys.current('page-a');
    const again = await new PageKeys(env.DB, ring1()).current('page-a');
    expect(first.version).toBe(1);
    expect(again.version).toBe(1);
    const rows = await env.DB.prepare('SELECT page_uuid, version, kek_kid FROM page_keys').all();
    expect(rows.results).toEqual([{ page_uuid: 'page-a', version: 1, kek_kid: 1 }]);
  });

  it('keeps old wraps readable after the kek rotates, and wraps new keys under the current one', async () => {
    const sealed = await sealValue(new PageKeys(env.DB, ring1()), context, 'alice@example.com');
    const rotated = new PageKeys(env.DB, ring2());
    expect(await openValue(rotated, context, sealed)).toBe('alice@example.com');
    await rotated.current('page-b');
    expect(await env.DB.prepare("SELECT kek_kid FROM page_keys WHERE page_uuid = 'page-b'").first('kek_kid')).toBe(2);
  });

  it('fails closed when the wrapping version is gone from the keyring', async () => {
    await new PageKeys(env.DB, ring2()).current('page-a');
    await expectCode(new PageKeys(env.DB, ring1()).version('page-a', 1), 'kek_unknown');
  });

  it('shreds every version so sealed values no longer open, and starts a new version afterwards', async () => {
    const sealed = await sealValue(new PageKeys(env.DB, ring1()), context, 'alice@example.com');
    await shredPageKeysStatement(env.DB, 'page-a').run();
    const row = await env.DB.prepare("SELECT wrapped_dek, shredded_at FROM page_keys WHERE page_uuid = 'page-a'").first<{ wrapped_dek: string | null; shredded_at: string | null }>();
    expect(row?.wrapped_dek).toBeNull();
    expect(row?.shredded_at).toBeTruthy();

    const keys = new PageKeys(env.DB, ring1());
    await expectCode(openValue(keys, context, sealed), 'key_shredded');
    const next = await sealValue(keys, context, 'bob@example.com', sealed);
    expect(sealedKeyVersion(next)).toBe(2);
    expect(await openValue(keys, context, next)).toBe('bob@example.com');
  });

  it('preloads many pages in one read', async () => {
    const writer = new PageKeys(env.DB, ring1());
    const a = await sealValue(writer, { ...context, pageUuid: 'page-a' }, 'a');
    const b = await sealValue(writer, { ...context, pageUuid: 'page-b' }, 'b');
    const reader = new PageKeys(env.DB, ring1());
    await reader.preload(['page-a', 'page-b', 'page-a']);
    expect(await openValue(reader, { ...context, pageUuid: 'page-a' }, a)).toBe('a');
    expect(await openValue(reader, { ...context, pageUuid: 'page-b' }, b)).toBe('b');
  });

  it('reports a missing key', async () => {
    await expectCode(new PageKeys(env.DB, ring1()).version('nobody', 1), 'key_missing');
  });
});

describe('seal and open', () => {
  let keys: PageKeys;
  beforeEach(() => { keys = new PageKeys(env.DB, ring1()); });

  it.each(['alice@example.com', '陳大文', 42, 0, true, false])('round-trips %j with its type', async (value) => {
    const sealed = await sealValue(keys, context, value);
    expect(isSealed(sealed)).toBe(true);
    if (typeof value === 'string') expect(sealed).not.toContain(value);
    expect(await openValue(keys, context, sealed)).toBe(value);
  });

  it('leaves empty values and existing plaintext alone', async () => {
    expect(await sealValue(keys, context, null)).toBeNull();
    expect(await sealValue(keys, context, '')).toBe('');
    expect(await openValue(keys, context, 'legacy plaintext')).toBe('legacy plaintext');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM page_keys').first('n')).toBe(0);
  });

  it('binds a value to its page, field and language', async () => {
    const sealed = await sealValue(keys, { ...context, lang: 'en' }, 'Alice');
    await expectCode(openValue(keys, { ...context, lang: 'zh-hant' }, sealed), 'seal_invalid');
    await expectCode(openValue(keys, { ...context, lang: 'en', field: 'name' }, sealed), 'seal_invalid');
    await keys.current('page-b');
    await expectCode(openValue(keys, { ...context, lang: 'en', pageUuid: 'page-b' }, sealed), 'seal_invalid');
  });

  it('detects tampering', async () => {
    const sealed = String(await sealValue(keys, context, 'alice@example.com'));
    // Not the last character: its low bits can be padding the decoder ignores.
    const at = sealed.length - 5;
    const flipped = sealed[at] === 'A' ? 'B' : 'A';
    await expectCode(openValue(keys, context, sealed.slice(0, at) + flipped + sealed.slice(at + 1)), 'seal_invalid');
  });

  it('keeps the stored ciphertext when the value is unchanged', async () => {
    const stored = await sealValue(keys, context, 'alice@example.com');
    expect(await sealValue(keys, context, 'alice@example.com', stored)).toBe(stored);
    const changed = await sealValue(keys, context, 'alicia@example.com', stored);
    expect(changed).not.toBe(stored);
    expect(await sealValue(keys, context, 'alice@example.com', 'alice@example.com')).not.toBe('alice@example.com');
  });

  it('reserves the enc: prefix except for values that open for this page and field', async () => {
    const stored = await sealValue(keys, context, 'alice@example.com');
    expect(await sealValue(keys, context, stored, stored)).toBe(stored);
    // Restoring an older version passes back a value sealed for this page.
    expect(await sealValue(keys, context, stored)).toBe(stored);
    await expectCode(sealValue(keys, { ...context, field: 'name' }, stored), 'sealed_literal');
    await expectCode(sealValue(keys, { ...context, pageUuid: 'page-b' }, stored), 'sealed_literal');
    await expectCode(sealValue(keys, context, 'enc:anything'), 'sealed_literal');
  });
});

describe('sensitive field declarations', () => {
  it('fills defaults', () => {
    expect(parseSensitiveFields({ guest: { fields: { email: { class: 'pii' }, 'items[*].id_no': { class: 'phi', search: 'exact', kind: 'id' } } } })).toEqual({
      guest: {
        publish: 'strip',
        fields: {
          email: { class: 'pii', search: 'none', kind: 'text' },
          'items[*].id_no': { class: 'phi', search: 'exact', kind: 'id' },
        },
      },
    });
    expect(parseSensitiveFields(undefined)).toEqual({});
  });

  it.each([
    ['not an object', []],
    ['bad page type', { Guest: { fields: { email: { class: 'pii' } } } }],
    ['no fields', { guest: { fields: {} } }],
    ['bad publish mode', { guest: { publish: 'plain', fields: { email: { class: 'pii' } } } }],
    ['system field', { guest: { fields: { '_pointers.contact': { class: 'pii' } } } }],
    ['array as leaf', { guest: { fields: { 'items[*]': { class: 'pii' } } } }],
    ['bad class', { guest: { fields: { email: { class: 'public' } } } }],
    ['bad search', { guest: { fields: { email: { class: 'pii', search: 'fuzzy' } } } }],
    ['bad kind', { guest: { fields: { email: { class: 'pii', kind: 'address' } } } }],
    ['a class for containers only', { guest: { fields: { email: { class: 'confidential' } } } }],
    ['SPI n-grams', { guest: { fields: { id_no: { class: 'spi', search: 'ngram' } } } }],
    ['PHI n-grams', { guest: { fields: { diagnosis: { class: 'phi', search: 'ngram' } } } }],
  ])('rejects %s', (_label, value) => {
    expect(() => parseSensitiveFields(value)).toThrow(expect.objectContaining({ code: 'sensitive_fields_invalid' }));
  });

  it('never publishes SPI or PHI, even from a ciphertext type', () => {
    const [declaration] = Object.values(parseSensitiveFields({
      guest: { publish: 'ciphertext', fields: { email: { class: 'pii' }, id_no: { class: 'spi' }, diagnosis: { class: 'phi' } } },
    }));
    expect(fieldPublishMode(declaration, 'email')).toBe('ciphertext');
    expect(fieldPublishMode(declaration, 'id_no')).toBe('strip');
    expect(fieldPublishMode(declaration, 'diagnosis')).toBe('strip');
  });

  it('resolves the deployment declaration', async () => {
    const resolved = await resolveSensitiveFields(env as Env, { ...cmsConfig, sensitiveFields: { guest: { fields: { email: { class: 'pii' } } } } });
    expect(Object.keys(resolved)).toEqual(['guest']);
    await expect(resolveSensitiveFields(env as Env, { ...cmsConfig, sensitiveFields: { guest: { fields: {} } } }))
      .rejects.toThrow(expect.objectContaining({ code: 'sensitive_fields_invalid' }));
  });
});

describe('regulated readiness with sensitive fields', () => {
  const inventory = [{ kind: 'page_type', key: 'guest', class: 'pii' }];
  const profile = (overrides: Partial<Env> = {}): Env => ({
    ...env, REGULATED_MODE: 'true', REGULATED_INVENTORY: JSON.stringify(inventory),
    CANONICAL_ORIGIN: 'https://cms.example.com', SESSION_IDLE_TTL: '1800',
    PII_KEYRING: keyringJson(1, { 1: kek1 }), ...overrides,
  } as Env);

  async function withDeclaration<T>(declaration: typeof cmsConfig.sensitiveFields, run: () => Promise<T>): Promise<T> {
    const previous = cmsConfig.sensitiveFields;
    cmsConfig.sensitiveFields = declaration;
    try { return await run(); } finally { cmsConfig.sensitiveFields = previous; }
  }

  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM pages').run();
    await env.DB.prepare('DELETE FROM taxonomies').run();
    await env.DB.prepare('DELETE FROM data_classes').run();
    await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('page_type', 'guest', 'pii')").run();
  });

  it('accepts a keyring and a container at least as strict as its fields', async () => {
    await withDeclaration({ guest: { fields: { email: { class: 'pii' } } } }, async () => {
      await expect(assertRegulatedReady(profile(), true)).resolves.toBeUndefined();
    });
  });

  it('requires the keyring once a field is declared', async () => {
    await withDeclaration({ guest: { fields: { email: { class: 'pii' } } } }, async () => {
      await expect(assertRegulatedReady(profile({ PII_KEYRING: undefined }), true)).rejects.toThrow();
    });
  });

  it('requires the publish root for ciphertext types', async () => {
    await withDeclaration({ guest: { publish: 'ciphertext', fields: { email: { class: 'pii' } } } }, async () => {
      await expect(assertRegulatedReady(profile(), true)).rejects.toThrow();
      await expect(assertRegulatedReady(profile({ PII_PUBLISH_KEK: root() }), true)).resolves.toBeUndefined();
    });
  });

  it('rejects a PHI field in a type classified only PII', async () => {
    await withDeclaration({ guest: { fields: { diagnosis: { class: 'phi' } } } }, async () => {
      await expect(assertRegulatedReady(profile(), true)).rejects.toThrow('classified below its sensitive fields');
    });
  });

  it('rejects a declared type with no classification', async () => {
    await withDeclaration({ visitor: { fields: { email: { class: 'pii' } } } }, async () => {
      await expect(assertRegulatedReady(profile(), true)).rejects.toThrow('classified below its sensitive fields');
    });
  });
});

