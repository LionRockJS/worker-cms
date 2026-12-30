// Publish §12 strips private fields even for old ciphertext declarations.
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cmsConfig } from '../src/cms-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { LectFieldCrypto } from '../src/core/compliance/field-crypto/lect-fields';
import { isSealed } from '../src/core/compliance/field-crypto/seal';
import { resolveSensitiveFields } from '../src/core/compliance/field-crypto/sensitive-fields';
import { publishPageToTargets, unpublishPageFromTargets } from '../src/features/publish';
import { draftLectProjector } from '../src/features/publish/projection';
import { ingestSubmissions } from '../src/features/publish/submission-ingest';
import type { Env } from '../src/types';

const root = () => crypto.getRandomValues(new Uint8Array(32));
const publishRoot = root();
const cfg = {
  ...env,
  PII_KEYRING: JSON.stringify({ kek: { current: 1, keys: { 1: base64urlEncode(root()) } }, idx: { current: 1, keys: { 1: base64urlEncode(root()) } } }),
  PII_PUBLISH_KEK: base64urlEncode(publishRoot),
  PUBLISH_TARGETS: 'd1',
  REGULATED_MODE: undefined,
  REGULATED_INVENTORY: undefined,
} as unknown as Env;
const actor = { userId: '9950', roles: 'admin', sessionSid: null, via: null };
const id = 9951, uuid = '99510000-0000-4000-8000-000000000001';
const plain = { name: { mis: '陳大文' }, diagnosis: 'private', body: { mis: 'public body' } };

let saved: typeof cmsConfig.sensitiveFields;
function declare(publish: 'strip' | 'ciphertext') {
  cmsConfig.sensitiveFields = { default: { publish, fields: { name: { class: 'pii' }, diagnosis: { class: 'phi' } } } };
}
async function fields() { return new LectFieldCrypto(cfg, await resolveSensitiveFields(cfg)); }
async function seed() {
  const lect = await (await fields()).seal({ pageType: 'default', pageUuid: uuid, lect: JSON.stringify(plain) });
  await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, 'Published', 'published', 'default', ?)").bind(id, uuid, lect).run();
  return lect!;
}
const live = async () => (await env.PUBLISHED_DB!.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(uuid).first<{ lect: string }>())?.lect;
const liveKeys = async () => (await env.PUBLISHED_DB!.prepare('SELECT version, wrapped_dek FROM published_page_keys WHERE page_uuid = ?').bind(uuid).all<{ version: number; wrapped_dek: string }>()).results;

beforeEach(async () => {
  saved = cmsConfig.sensitiveFields;
  for (const table of ['audit_events', 'page_versions', 'page_tags', 'pages', 'page_keys', 'page_blind_tokens', 'data_classes', 'settings']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  for (const table of ['page_tags', 'pages', 'published_page_keys']) await env.PUBLISHED_DB!.prepare(`DELETE FROM ${table}`).run();
});
afterEach(() => { cmsConfig.sensitiveFields = saved; });

describe('publish projection', () => {
  it('strips declared fields, rejects legacy ciphertext publication, and leaves other types untouched', async () => {
    declare('strip');
    const sealed = await seed();
    const stripped = JSON.parse((await fields()).projectForPublish('default', sealed)!);
    expect(stripped).toEqual({ body: { mis: 'public body' } });

    declare('ciphertext');
    const kept = JSON.parse((await fields()).projectForPublish('default', sealed)!);
    expect(kept.name).toBeUndefined();
    expect(kept.diagnosis).toBeUndefined();
    expect((await fields()).projectForPublish('article', sealed)).toBe(sealed);
  });
});

describe('D1 publication', () => {
  it('publishes a strip type without the fields and without keys', async () => {
    declare('strip');
    await seed();
    expect((await publishPageToTargets(cfg, id, actor))?.failures ?? []).toEqual([]);
    expect(JSON.parse((await live())!)).toEqual({ body: { mis: 'public body' } });
    expect(await liveKeys()).toEqual([]);
  });

  it('withholds ciphertext and retires old public keys on republish', async () => {
    declare('ciphertext');
    await env.PUBLISHED_DB!.prepare("INSERT INTO published_page_keys(page_uuid,version,wrapped_dek) VALUES (?,1,'legacy')").bind(uuid).run();
    await seed();
    expect((await publishPageToTargets(cfg, id, actor))?.failures ?? []).toEqual([]);
    const published = JSON.parse((await live())!);
    expect(published.diagnosis).toBeUndefined();
    expect(published.name).toBeUndefined();
    expect(await liveKeys()).toEqual([]);

    await unpublishPageFromTargets(cfg, uuid, false, actor);
    expect(await live()).toBeUndefined();
    expect(await liveKeys()).toEqual([]);
  });

  it('strips a value the draft still holds in clear, and leaves the draft to the sweep', async () => {
    declare('ciphertext');
    const lect = JSON.stringify(plain);
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (?, ?, 'Published', 'published', 'default', ?)").bind(id, uuid, lect).run();
    expect((await publishPageToTargets(cfg, id, actor))?.failures ?? []).toEqual([]);
    expect(await live()).not.toContain('陳大文');
    const published = JSON.parse((await live())!);
    expect(published.body).toEqual(plain.body);
    expect(published.diagnosis).toBeUndefined();
    expect(published.name).toBeUndefined();
    expect(await liveKeys()).toEqual([]);
    expect((await env.DB.prepare('SELECT lect FROM pages WHERE id = ?').bind(id).first<{ lect: string }>())?.lect).toBe(lect);
  });

  it('publishes only public fields without a publish root', async () => {
    declare('ciphertext');
    await seed();
    const outcome = await publishPageToTargets({ ...cfg, PII_PUBLISH_KEK: undefined } as Env, id, actor);
    expect(outcome?.failures).toEqual([]);
    expect(JSON.parse((await live())!)).toEqual({ body: plain.body });
  });

  it('compares the projected draft equal to the live copy', async () => {
    for (const mode of ['strip', 'ciphertext'] as const) {
      declare(mode);
      await env.DB.prepare('DELETE FROM pages').run();
      const sealed = await seed();
      await publishPageToTargets(cfg, id, actor);
      expect((await draftLectProjector(cfg))({ page_type: 'default', lect: sealed })).toBe(await live());
    }
  });
});

describe('submission ingest', () => {
  it('seals the mirror and replaces the plaintext the public Worker wrote', async () => {
    declare('strip');
    const submitted = JSON.stringify({ name: { mis: 'Walk-in Guest' }, body: { mis: 'hello' } });
    await env.PUBLISHED_DB!.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (-9001, ?, 'Submission', 'submission', 'default', ?)")
      .bind(uuid, submitted).run();
    expect((await ingestSubmissions(cfg)).created).toBe(1);

    const mirror = (await env.DB.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(uuid).first<{ lect: string }>())!.lect;
    expect(mirror).not.toContain('Walk-in Guest');
    expect(isSealed(JSON.parse(mirror).name.mis)).toBe(true);
    expect(JSON.parse((await live())!)).toEqual({ body: { mis: 'hello' } });
  });

  it('leaves the source of an undeclared type exactly as written', async () => {
    cmsConfig.sensitiveFields = undefined;
    const submitted = JSON.stringify({ name: { mis: 'Walk-in Guest' } });
    await env.PUBLISHED_DB!.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (-9001, ?, 'Submission', 'submission', 'default', ?)")
      .bind(uuid, submitted).run();
    expect((await ingestSubmissions(cfg)).created).toBe(1);
    expect(await live()).toBe(submitted);
  });
});
