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

// The example names everything by uuid. This CMS also keeps the ids of its drafts in
// a snapshot, and here they are ids that the database has given to other rows.
const DRAFT_ID = 31, DRAFT_TAG_ID = 57;
const snapshot = {
  ...writing.snapshot,
  page: { ...writing.snapshot.page, id: DRAFT_ID, page_id: 1100, creator: 1, editors: '1' },
  tags: writing.snapshot.tags.map((tag: object) => ({ ...tag, tag_id: DRAFT_TAG_ID })),
  tagCatalogue: writing.snapshot.tagCatalogue.map((tag: object) => ({ ...tag, id: DRAFT_TAG_ID, parent_tag: null })),
} as PublishSnapshot;

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;
/** The rows without their ids, and with the uuid of the row that each reference leads to. */
function byUuid(tables: Tables): Tables {
  const target = (table: string, id: unknown) => id === null ? null : tables[table].find((row) => row.id === id)?.uuid ?? 'nothing';
  return Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.map(({ id, ...row }) => ({
    ...row,
    ...('page_id' in row && { page_id: target('pages', row.page_id) }),
    ...('tag_id' in row && { tag_id: target('tags', row.tag_id) }),
    ...('parent_tag' in row && { parent_tag: target('tags', row.parent_tag) }),
  }))]));
}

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
    const [parent] = writing.database.pages;
    await env.PUBLISHED_DB!.prepare(`INSERT INTO pages (${Object.keys(parent).join(', ')}) VALUES (${Object.keys(parent).map(() => '?').join(', ')})`)
      .bind(...Object.values(parent)).run();
    await d1Adapter(env.PUBLISHED_DB!).publish(snapshot);
    const stored: Tables = {};
    for (const [table, rows] of Object.entries(writing.database as Tables)) {
      stored[table] = (await env.PUBLISHED_DB!.prepare(`SELECT ${Object.keys(rows[0]).join(', ')} FROM ${table} ORDER BY id`).all<Row>()).results;
    }
    expect(byUuid(stored)).toEqual(byUuid(writing.database));
    expect(stored.pages[0].id).toBe(parent.id);
  });

  it('writes a page to files', async () => {
    await r2Adapter(env.MEDIA_BUCKET!, prefix).publish(snapshot);
    for (const [name, content] of Object.entries(writing.files)) {
      const { generated_at, ...stored } = await (await env.MEDIA_BUCKET!.get(prefix + name))!.json<Record<string, unknown>>();
      expect(stored, name).toEqual(content);
      expect(typeof generated_at, name).toBe(name === 'index.json' ? 'string' : 'undefined');
    }
  });

  it('imports a submission', async () => {
    const { row, draft } = submission;
    // The guest page has another id in each database.
    for (const [db, id] of [[env.DB, 1201], [env.PUBLISHED_DB!, row.page_id]] as const) {
      await db.prepare("INSERT INTO pages (id, uuid, name, slug, page_type) VALUES (?, ?, 'Spring Gala', 'spring-gala', 'event')").bind(id, row.parent_uuid).run();
    }
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('submissions.types', ?)").bind(JSON.stringify([row.page_type])).run();
    const columns = Object.keys(row);
    const source = await env.PUBLISHED_DB!.prepare(`INSERT INTO pages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING uuid, created_at`)
      .bind(...Object.values(row)).first();

    expect((await ingestSubmissions(env as unknown as Env)).created).toBe(1);
    const stored = await env.DB.prepare(`SELECT uuid, created_at, page_id, ${Object.keys(draft).join(', ')} FROM pages WHERE page_type = ?`)
      .bind(row.page_type).first();
    expect(stored).toEqual({ ...source, ...draft, page_id: 1201 });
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
