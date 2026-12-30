// Phase 5 of field encryption: the cron sweep that seals rows written before a
// field was declared, fixes published copies, and carries key rotations.
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cmsConfig } from '../src/cms-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { LectFieldCrypto } from '../src/core/compliance/field-crypto/lect-fields';
import { isSealed } from '../src/core/compliance/field-crypto/seal';
import { resolveSensitiveFields } from '../src/core/compliance/field-crypto/sensitive-fields';
import { runSealedFieldSweep } from '../src/core/pages/sealed-field-sweep';
import { BlindSearch } from '../src/core/search/blind-index';
import type { Env } from '../src/types';

const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const kek1 = root(), kek2 = root(), idx1 = root(), idx2 = root(), publishRoot = root();
const ring = (kek: Record<string, string>, kekCurrent: number, idx: Record<string, string> = { 1: idx1 }, idxCurrent = 1) =>
  JSON.stringify({ kek: { current: kekCurrent, keys: kek }, idx: { current: idxCurrent, keys: idx } });
const cfg = (keyring = ring({ 1: kek1 }, 1)) => ({ ...env, PII_KEYRING: keyring, PII_PUBLISH_KEK: publishRoot, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined } as unknown as Env);
const uuid = '99610000-0000-4000-8000-000000000001';

let saved: typeof cmsConfig.sensitiveFields;
function declare(publish: 'strip' | 'ciphertext' = 'strip') {
  cmsConfig.sensitiveFields = { default: { publish, fields: { name: { class: 'pii', search: 'ngram', kind: 'name' } } } };
}
async function fields(e: Env) { return new LectFieldCrypto(e, await resolveSensitiveFields(e)); }
async function untilIdle(e: Env): Promise<string[]> {
  const steps: string[] = [];
  for (let i = 0; i < 50; i++) {
    const step = await runSealedFieldSweep(e);
    if (!step) return steps;
    steps.push(step.step);
  }
  throw new Error('sweep did not settle');
}
const plaintext = (name: string) => JSON.stringify({ name: { mis: name }, body: { mis: 'public' } });
const draft = async () => (await env.DB.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(uuid).first<{ lect: string }>())!.lect;

beforeEach(async () => {
  saved = cmsConfig.sensitiveFields;
  for (const table of ['audit_events', 'page_versions', 'page_tags', 'pages', 'trash_page_versions', 'trash_page_tags', 'trash_pages', 'page_keys', 'page_blind_tokens', 'data_classes', 'settings']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  for (const table of ['page_tags', 'pages', 'published_page_keys']) await env.PUBLISHED_DB!.prepare(`DELETE FROM ${table}`).run();
});
afterEach(() => { cmsConfig.sensitiveFields = saved; });

describe('sealed-field sweep', () => {
  it('does nothing while no field is declared', async () => {
    cmsConfig.sensitiveFields = undefined;
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9961, ?, 'P', 'p', 'default', ?)").bind(uuid, plaintext('陳大文')).run();
    expect(await runSealedFieldSweep(cfg())).toBeNull();
    expect(await draft()).toBe(plaintext('陳大文'));
  });

  it('seals pages and history written before the field was declared, keeps the newest version mirroring the page, and indexes them', async () => {
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9961, ?, 'P', 'p', 'default', ?)").bind(uuid, plaintext('陳大文')).run();
    await env.DB.prepare("INSERT INTO page_versions (id, page_id, lect, action) VALUES (99611, 9961, ?, 'create'), (99612, 9961, ?, 'update')")
      .bind(plaintext('陳小文'), plaintext('陳大文')).run();
    declare();
    const steps = await untilIdle(cfg());
    expect(steps).toEqual(expect.arrayContaining(['pages', 'page_versions']));

    const lect = await draft();
    expect(lect).not.toContain('陳');
    expect(isSealed(JSON.parse(lect).name.mis)).toBe(true);
    const versions = (await env.DB.prepare('SELECT id, lect FROM page_versions ORDER BY id').all<{ id: number; lect: string }>()).results;
    expect(versions.every((row) => !row.lect.includes('陳'))).toBe(true);
    expect(versions[1].lect).toBe(lect);
    const opened = await (await fields(cfg())).open({ pageType: 'default', pageUuid: uuid, lect: versions[0].lect }, true);
    expect(JSON.parse(opened.lect!).name.mis).toBe('陳小文');

    const search = await BlindSearch.forEnv(cfg(), true);
    const condition = await search.condition(['default'], 'name', '大文', 'p');
    const hit = await env.DB.prepare(`SELECT p.uuid FROM pages p WHERE ${condition!.sql}`).bind(...condition!.params).first<{ uuid: string }>();
    expect(hit?.uuid).toBe(uuid);

    const audited = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'page.seal-sweep' AND outcome = 'success'").first<{ n: number }>();
    expect(audited!.n).toBe(2);
    expect(await runSealedFieldSweep(cfg())).toBeNull();
  });

  it('seals trashed pages and their history', async () => {
    await env.DB.prepare("INSERT INTO trash_pages (id, uuid, name, slug, page_type, lect) VALUES (9962, ?, 'T', 't', 'default', ?)").bind(uuid, plaintext('李小明')).run();
    await env.DB.prepare("INSERT INTO trash_page_versions (id, page_id, lect, action) VALUES (99621, 9962, ?, 'update')").bind(plaintext('李小明')).run();
    declare();
    await untilIdle(cfg());
    const trashed = (await env.DB.prepare('SELECT lect FROM trash_pages').first<{ lect: string }>())!.lect;
    expect(trashed).not.toContain('李');
    expect((await env.DB.prepare('SELECT lect FROM trash_page_versions').first<{ lect: string }>())!.lect).toBe(trashed);
  });

  it('strips published copies of a strip type, and removes legacy published ciphertext', async () => {
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9961, ?, 'P', 'p', 'default', ?)").bind(uuid, plaintext('陳大文')).run();
    await env.PUBLISHED_DB!.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9961, ?, 'P', 'p', 'default', ?)").bind(uuid, plaintext('陳大文')).run();
    declare('strip');
    await untilIdle(cfg());
    const live = async () => (await env.PUBLISHED_DB!.prepare('SELECT lect FROM pages WHERE uuid = ?').bind(uuid).first<{ lect: string }>())!.lect;
    expect(JSON.parse(await live())).toEqual({ body: { mis: 'public' } });

    // A legacy declaration must not restore a private field or provision a key.
    declare('ciphertext');
    await env.PUBLISHED_DB!.prepare("INSERT INTO published_page_keys VALUES (?, 1, 'legacy')").bind(uuid).run();
    await env.PUBLISHED_DB!.prepare('UPDATE pages SET lect = ? WHERE uuid = ?').bind(await draft(), uuid).run();
    await untilIdle(cfg());
    expect(JSON.parse(await live())).toEqual({ body: { mis: 'public' } });
    expect((await env.PUBLISHED_DB!.prepare('SELECT COUNT(*) AS n FROM published_page_keys WHERE page_uuid = ?').bind(uuid).first<{ n: number }>())!.n).toBe(0);
  });

  it('re-wraps page keys after the kek rotates, so the old version can be retired', async () => {
    declare();
    const sealed = (await (await fields(cfg())).seal({ pageType: 'default', pageUuid: uuid, lect: plaintext('陳大文') }))!;
    await untilIdle(cfg(ring({ 1: kek1, 2: kek2 }, 2)));
    expect(await env.DB.prepare('SELECT kek_kid FROM page_keys WHERE page_uuid = ?').bind(uuid).first('kek_kid')).toBe(2);
    const retired = cfg(ring({ 2: kek2 }, 2));
    const opened = await (await fields(retired)).open({ pageType: 'default', pageUuid: uuid, lect: sealed }, true);
    expect(JSON.parse(opened.lect!).name.mis).toBe('陳大文');
  });

  it('re-indexes pages after the idx root rotates', async () => {
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9961, ?, 'P', 'p', 'default', ?)").bind(uuid, plaintext('陳大文')).run();
    declare();
    await untilIdle(cfg());
    const rotated = cfg(ring({ 1: kek1 }, 1, { 1: idx1, 2: idx2 }, 2));
    expect(await untilIdle(rotated)).toContain('idx');
    expect(await env.DB.prepare('SELECT DISTINCT idx_kid FROM page_blind_tokens').all()).toMatchObject({ results: [{ idx_kid: 2 }] });
  });

  it('runs again when the declarations change', async () => {
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9961, ?, 'P', 'p', 'default', ?)").bind(uuid, JSON.stringify({ name: { mis: 'A' }, body: { mis: 'secret body' } })).run();
    declare();
    await untilIdle(cfg());
    expect(await draft()).toContain('secret body');
    cmsConfig.sensitiveFields = { default: { fields: { name: { class: 'pii' }, body: { class: 'pii' } } } };
    await untilIdle(cfg());
    expect(await draft()).not.toContain('secret body');
  });
});
