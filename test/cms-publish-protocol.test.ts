import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import protocol from '../docs/cms-publish-protocol.md?raw';
import type { PublishSnapshot } from '../src/contracts/publish';
import { base64urlDecode } from '../src/core/compliance/field-crypto/encoding';
import { publishWrappingKey } from '../src/core/compliance/field-crypto/keyring';
import { LectFieldCrypto } from '../src/core/compliance/field-crypto/lect-fields';
import type { PageKeys } from '../src/core/compliance/field-crypto/page-keys';
import { openValue } from '../src/core/compliance/field-crypto/seal';
import { parseSensitiveFields } from '../src/core/compliance/field-crypto/sensitive-fields';
import { d1Adapter } from '../src/features/publish/d1';
import { projectLect } from '../src/features/publish/projection';
import { r2Adapter } from '../src/features/publish/r2';
import { publicationStatusForPage } from '../src/features/publish/status';
import { ingestSubmissions } from '../src/features/publish/submission-ingest';
import type { Env } from '../src/types';

// The test vectors in docs/cms-publish-protocol.md, appendix A, are normative for
// other implementations, so this CMS has to give the same results.

const appendix = protocol.slice(protocol.indexOf('## Appendix A: test vectors\n'), protocol.indexOf('## Appendix B: implementation checklists\n'));
const [reductions, windows, writing, submission, encrypted] = [...appendix.matchAll(/```json\n([\s\S]*?)```/g)].map(match => JSON.parse(match[1]));

const prefix = 'protocol-test/';
const files = Object.keys(writing.files).map(name => prefix + name);
async function clear(): Promise<void> {
  for (const table of ['page_versions', 'page_tags', 'pages', 'settings']) await env.DB.prepare(`DELETE FROM ${table}`).run();
  for (const table of ['page_tags', 'pages', 'tags']) await env.PUBLISHED_DB!.prepare(`DELETE FROM ${table}`).run();
  await env.MEDIA_BUCKET!.delete(files);
}
beforeEach(clear);
afterEach(clear);

describe('CMS publish protocol test vectors', () => {
  it.each(reductions as Array<{ case: string; lect: object; publishLect?: object; sensitiveFields?: object; result: object }>)(
    'reduces a lect: $case', ({ lect, publishLect, sensitiveFields, result }) => {
      const labels = new LectFieldCrypto(env as unknown as Env, parseSensitiveFields(sensitiveFields && { sample: sensitiveFields }));
      const reduced = labels.projectForPublish('sample', projectLect(JSON.stringify(lect), publishLect));
      expect(JSON.parse(reduced!)).toEqual(result);
    });

  it.each(windows as Array<{ case: string; now: string; start: string | null; end: string | null; timezone: string | null; status: string }>)(
    'reads a window: $case', ({ now, status, ...page }) => {
      expect(publicationStatusForPage(page, true, new Date(now))).toBe(status);
    });

  it('writes a page to the database', async () => {
    await d1Adapter(env.PUBLISHED_DB!).publish(writing.snapshot as PublishSnapshot);
    // The example still has the ids of the drafts. The database gives its own.
    const ids = ['id', 'page_id', 'tag_id'];
    for (const [table, example] of Object.entries(writing.database as Record<string, object[]>)) {
      const rows = example.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !ids.includes(key))));
      const stored = await env.PUBLISHED_DB!.prepare(`SELECT ${Object.keys(rows[0]).join(', ')} FROM ${table}`).all();
      expect(stored.results, table).toEqual(rows);
    }
  });

  it('writes a page to files', async () => {
    await r2Adapter(env.MEDIA_BUCKET!, prefix).publish(writing.snapshot as PublishSnapshot);
    for (const [name, content] of Object.entries(writing.files)) {
      const { generated_at, ...stored } = await (await env.MEDIA_BUCKET!.get(prefix + name))!.json<Record<string, unknown>>();
      expect(stored, name).toEqual(content);
      expect(typeof generated_at, name).toBe(name === 'index.json' ? 'string' : 'undefined');
    }
  });

  it('imports a submission', async () => {
    for (const db of [env.DB, env.PUBLISHED_DB!]) {
      await db.prepare("INSERT INTO pages (id, uuid, name, slug, page_type) VALUES (?, 'guest-uuid', 'Guest', 'guest', 'default')").bind(submission.row.page_id).run();
    }
    const columns = Object.keys(submission.row);
    await env.PUBLISHED_DB!.prepare(`INSERT INTO pages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .bind(...Object.values(submission.row)).run();
    const source = await env.PUBLISHED_DB!.prepare('SELECT uuid, created_at FROM pages WHERE id = ?').bind(submission.row.id).first();

    expect((await ingestSubmissions(env as unknown as Env)).created).toBe(1);
    const { id, ...draft } = (await env.DB.prepare(`SELECT id, uuid, created_at, ${Object.keys(submission.draft).join(', ')} FROM pages WHERE id <> ?`)
      .bind(submission.row.page_id).first<Record<string, unknown>>())!;
    expect(draft).toEqual({ ...source, ...submission.draft });
    expect(id).toBeGreaterThan(0);
  });

  it('opens encrypted values', async () => {
    const wrapping = await publishWrappingKey(base64urlDecode(encrypted.publish_key));
    const key = await crypto.subtle.unwrapKey('raw', base64urlDecode(encrypted.wrapped_dek), wrapping, 'AES-KW', { name: 'AES-GCM' }, false, ['decrypt']);
    const keys = { version: async () => key } as unknown as PageKeys;
    for (const { field, language, encrypted: value, value: plain } of encrypted.values) {
      expect(await openValue(keys, { pageUuid: encrypted.page_uuid, field, lang: language }, value)).toBe(plain);
      await expect(openValue(keys, { pageUuid: encrypted.page_uuid, field: 'other', lang: language }, value)).rejects.toThrow();
    }
  });
});
