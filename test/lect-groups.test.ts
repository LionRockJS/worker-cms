import { authorizedPluginFetch } from './authorized-plugin-fetch';
// A field in a group is read in both stored forms: `link: { url }` and `link__url`.
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { cmsConfig, type CmsConfig } from '../src/cms-config';
import { base64urlEncode } from '../src/core/compliance/field-crypto/encoding';
import { LectFieldCrypto } from '../src/core/compliance/field-crypto/lect-fields';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { lectForPage, lectFromForm } from '../src/core/pages/editor';
import { canonicalLect, storedPathForms } from '../src/core/pages/lect/groups';
import { getLectLocalizedValue } from '../src/core/pages/lect/fields';
import type { Lect } from '../src/core/pages/lect/model';
import { maskLectContactFields, pageTypeHasPrivacyFields, retainMaskedContacts } from '../src/core/render/privacy';
import { advancedSearchSortPaths, performAdvancedSearch, withPathForms } from '../src/core/search/database/search';
import { projectLect } from '../src/features/publish/projection';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from '../src/features/plugins/registry';
import type { Env } from '../src/types';

const config: CmsConfig = {
  defaultLanguage: 'mis', languages: ['mis', 'en'],
  blueprint: {
    default: ['name'],
    article: ['@date', 'name', 'link:link', 'when:date/range-tz', '@contact__email', 'contact__name', 'session:custom/session', '*link__page', { rows: ['@cta__url', 'cta__label'] }],
  },
  blocks: { default: ['name'], button: ['link__label', '@link__url'] },
  blockLists: {}, taxonomies: {}, taxonomyLists: {},
};
const nested = (): Lect => ({
  _type: 'article', name: { mis: 'Page' }, _pointers: { link__page: 'x' },
  link: { mis: 'own', label: { mis: 'More', en: 'More EN' }, url: { mis: '/more' } },
  when: { mis: '2027-01-01', end: { mis: '2027-01-02' }, timezone: { mis: 'Asia/Hong_Kong' } },
  contact: { email: 'a@example.com', name: { mis: 'Amy' } },
  rows: [{ _weight: 0, cta: { url: '/row', label: { mis: 'Row' } } }],
  _blocks: [{ _type: 'button', _name: '', _weight: 0, link: { label: { mis: 'Block' }, url: '/block' } }],
  other: { label: { mis: 'not declared' } }, session: { start: '09:00', capacity: 5 },
}) as Lect;
const flat = (): Lect => ({
  _type: 'article', name: { mis: 'Page' }, _pointers: { link__page: 'x' },
  link: { mis: 'own' }, link__label: { mis: 'More', en: 'More EN' }, link__url: { mis: '/more' },
  when: { mis: '2027-01-01' }, when__end: { mis: '2027-01-02' }, when__timezone: { mis: 'Asia/Hong_Kong' },
  contact__email: 'a@example.com', contact__name: { mis: 'Amy' },
  rows: [{ _weight: 0, cta__url: '/row', cta__label: { mis: 'Row' } }],
  _blocks: [{ _type: 'button', _name: '', _weight: 0, link__label: { mis: 'Block' }, link__url: '/block' }],
  other: { label: { mis: 'not declared' } }, session: { start: '09:00', capacity: 5 },
}) as Lect;
/** The form that the CMS writes. */
const written = flat;

describe('one form for both', () => {
  it('converts declared fields, items and blocks, and leaves the input and other values alone', () => {
    for (const source of [nested, flat]) {
      const input = source();
      expect(canonicalLect(config, 'article', input)).toEqual(written());
      expect(input).toEqual(source());
    }
  });

  it('lets a filled value win over an empty one in the other form', () => {
    const both = (inside: string, key: string) => canonicalLect(config, 'article', { contact: { email: inside }, contact__email: key } as Lect);
    const email = (value: string) => canonicalLect(config, 'article', { contact__email: value } as Lect);
    expect(both('kept', '')).toEqual(email('kept'));
    expect(both('old', 'new')).toEqual(email('new'));
    expect(both('', 'new')).toEqual(email('new'));
  });

  it('keeps every value when a page is opened, saved and saved again', () => {
    const opened = [nested, flat].map((source) => lectForPage(config, 'article', JSON.stringify(source())));
    expect(opened[0]).toEqual(opened[1]);
    expect(getLectLocalizedValue(opened[1], 'link__label', 'en')).toBe('More EN');
    expect(getLectLocalizedValue(opened[1], 'contact__email', 'en')).toBe('a@example.com');
    const form = new FormData();
    form.set('.link__label|en', 'Changed');
    form.set('#0@_type', 'button');
    form.set('#0.link__label|mis', 'Changed block');
    for (const lect of opened) {
      const saved = lectFromForm(config, 'article', lect, form, 'mis');
      expect(getLectLocalizedValue(saved, 'link__label', 'en')).toBe('Changed');
      expect(getLectLocalizedValue(saved, 'link__label', 'mis')).toBe('More');
      expect(getLectLocalizedValue(saved._blocks![0], 'link__label', 'mis')).toBe('Changed block');
      expect(getLectLocalizedValue(saved._blocks![0], 'link__url', 'mis')).toBe('/block');
      expect(canonicalLect(config, 'article', saved)).toEqual(saved);
    }
  });
});

describe('search', () => {
  const ids = [98801, 98802];
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM pages').run();
    for (const [index, lect] of [nested(), { ...flat(), contact__email: 'b@example.com' }].entries()) {
      await env.DB.prepare('INSERT INTO pages (id, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?)')
        .bind(ids[index], `Page ${index}`, `page-${index}`, 'article', JSON.stringify(lect)).run();
    }
  });
  afterEach(async () => { await env.DB.prepare('DELETE FROM pages').run(); });
  const search = (path: string, term: string, sort?: string) => performAdvancedSearch(env.DB, ['article'],
    withPathForms([{ index: 1, term, path, tags: [] }], ['article'], config), 'AND',
    { limit: 10, page: 1, sort: 'id', order: 'ASC', sortPaths: sort ? advancedSearchSortPaths(sort, ['article'], config, {}) : null })
    .then(({ results }) => results.map((page) => page.id));

  it.each([
    ['link.url', '/more'], ['link__url', '/more'], ['link.label.en', 'More EN'], ['link__label.en', 'More EN'],
    ['when.end', '2027-01-02'], ['rows[*].cta.url', '/row'], ['rows[*].cta__label', 'Row'],
  ])('finds %s in both forms', async (path, term) => {
    expect((await search(path, term)).sort()).toEqual(ids);
    expect(await search(path, 'nothing here')).toEqual([]);
  });

  it.each(['contact.email', 'contact__email'])('sorts by %s in both forms, unless it is sealed', async (path) => {
    expect(await search('name', 'Page', path)).toEqual(ids);
    expect(advancedSearchSortPaths(path, ['article'], config, { article: { fields: { 'contact.email': {} } } })).toBeNull();
  });

  it('leaves other paths as they are', () => {
    expect(storedPathForms('name.en', config.blueprint.article)).toEqual(['name.en']);
    expect(storedPathForms('other.label', config.blueprint.article)).toEqual(['other.label']);
  });
});

describe('personal data', () => {
  it('masks a contact field in both forms, and the names stored beside it', () => {
    for (const source of [nested, flat]) {
      const masked = canonicalLect(config, 'article', maskLectContactFields(source()).lect);
      expect(getLectLocalizedValue(masked, 'contact__email', 'mis')).toBe('***');
      expect(getLectLocalizedValue(masked, 'contact__name', 'mis')).toBe('***');
      // One key puts the page's own name beside the email.
      expect(masked.name).toEqual({ mis: source === flat ? '***' : 'Page' });
      expect(retainMaskedContacts(masked, canonicalLect(config, 'article', source()))).toEqual(written());
    }
    for (const field of ['contact__email', 'contact__mobile', 'contact__fax', 'phone__number', 'email__address']) {
      const person = { name: 'Amy', venue: 'Hall', [field]: '91234567' };
      const masked = maskLectContactFields(person).lect;
      expect(masked).toEqual({ name: '***', venue: 'Hall', [field]: '***' });
      expect(retainMaskedContacts(masked, person)).toEqual(person);
    }
    // Read as one key, sent back to a CMS that holds the nested form.
    const stored = { name: 'Amy', contact: { email: 'a@example.com' } };
    expect(retainMaskedContacts({ name: '***', contact: { email: '***' } }, stored)).toEqual(stored);
    expect(pageTypeHasPrivacyFields(['name', 'contact__mobile'])).toBe(true);
    const settings = { name: 'Form', form__label_email: 'Your email' };
    expect(maskLectContactFields(settings)).toEqual({ lect: settings, hasContactFields: false });
  });

  it('drops and keeps a whole group on publish', () => {
    for (const source of [nested, flat]) {
      const json = JSON.stringify(source());
      const dropped = JSON.parse(projectLect(json, { drop: ['link', 'contact__email'] })!);
      expect(Object.keys(dropped).filter((key) => key.startsWith('link'))).toEqual([]);
      expect(JSON.stringify(dropped)).not.toContain('a@example.com');
      expect(JSON.stringify(dropped)).toContain('Amy');
      expect(canonicalLect(config, 'article', JSON.parse(projectLect(json, { keep: ['link'] })!)))
        .toEqual({ _type: 'article', _pointers: { link__page: 'x' }, ...Object.fromEntries(Object.entries(written()).filter(([key]) => /^link/.test(key))) });
    }
  });

  const root = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const PII_KEYRING = JSON.stringify({ kek: { current: 1, keys: { 1: root() } }, idx: { current: 1, keys: { 1: root() } } });
  it.each(['contact.email', 'contact__email'])('seals %s in both forms, and a sealed value can move', async (field) => {
    const pageUuid = '98800000-0000-4000-8000-000000000001', page = { pageType: 'article', pageUuid };
    const fields = new LectFieldCrypto({ ...env, PII_KEYRING } as unknown as Env, { article: { publish: 'strip', fields: {
      [field]: { class: 'pii', search: 'none', kind: 'email' }, 'rows[*].cta.url': { class: 'pii', search: 'none', kind: 'text' },
    } } });
    const plain = [nested, flat].map((source) => JSON.stringify(source()));
    const sealed = await Promise.all(plain.map((lect) => fields.seal({ ...page, lect })));
    for (const [index, lect] of sealed.entries()) {
      expect(lect).not.toMatch(/a@example\.com|\/row/);
      expect(fields.hasPlaintext('article', plain[index])).toBe(true);
      expect(fields.hasPlaintext('article', lect)).toBe(false);
      expect((await fields.open({ ...page, lect }, true)).lect).toBe(plain[index]);
      expect((await fields.open({ ...page, lect }, false)).lect).not.toMatch(/a@example\.com|\/row|enc:/);
      expect(fields.projectForPublish('article', lect)).not.toMatch(/enc:/);
      expect(fields.blank('article', lect).cleared).toBe(2);
    }
    // Moved to the other form, and masked by a writer who may not see it.
    const other = [flat, nested].map((source) => JSON.stringify(source()).replace('a@example.com', '***'));
    for (const [index, lect] of other.entries()) {
      const kept = await fields.seal({ ...page, lect, previous: sealed[index], keepPrevious: true });
      expect((await fields.open({ ...page, lect: kept }, true)).lect).toBe(lect.replace('***', 'a@example.com'));
    }
  });
});

describe('plugin API', () => {
  const url = 'https://groups.invalid/plugin', secret = 'groups-secret', id = 98810;
  async function clean() {
    for (const table of ['plugin_page_type_approvals', 'plugin_identity_approvals', 'plugins', 'page_versions', 'pages']) await env.DB.prepare(`DELETE FROM ${table}`).run();
    clearConfigCache(); clearManifestCache(); __clearInjectedFetchers();
  }
  beforeEach(async () => {
    await clean();
    await env.DB.prepare('INSERT INTO plugins (id, label, url, enabled, secret) VALUES (98800, ?, ?, 1, ?)').bind('Groups', url, secret).run();
    await env.DB.prepare("INSERT INTO plugin_identity_approvals (plugin_row_id, manifest_id) VALUES (98800, 'groups')").run();
    await env.DB.prepare("INSERT INTO plugin_page_type_approvals (plugin_id, page_type, access, approved_by) VALUES ('groups', 'article', 'write', 'test')").run();
    __injectPluginFetcher(url, { fetch: async () => Response.json({ id: 'groups', name: 'Groups', version: '1', trustLevel: 'trusted-ui',
      contentTypes: { blueprint: { article: config.blueprint.article }, writeTypes: ['article'] } }) } as unknown as Fetcher);
  });
  afterEach(clean);
  let count = 0;
  async function call(method: string, path: string, body: unknown) {
    const context = createExecutionContext();
    const response = await authorizedPluginFetch(worker, new Request(`https://cms.example.com/__cms/${path}`, { method, body: JSON.stringify(body), headers: {
      'content-type': 'application/json', 'x-plugin-id': 'groups', 'x-plugin-secret': secret, 'CF-Connecting-IP': `10.108.0.${++count}`,
    } }), { ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined }, context);
    await waitOnExecutionContext(context);
    return response;
  }
  const stored = async (pageId: number) => JSON.parse((await env.DB.prepare('SELECT lect FROM pages WHERE id = ?').bind(pageId).first<{ lect: string }>())!.lect) as Lect;

  it.each([['nested', nested, { contact: { email: '***', name: { mis: 'Ann' } } }], ['nested', nested, { contact__email: '***', contact__name: { mis: 'Ann' } }],
    ['flat', flat, { contact: { email: '***', name: { mis: 'Ann' } } }], ['flat', flat, { contact__email: '***', contact__name: { mis: 'Ann' } }]])(
    'updates a %s page and keeps a masked address (%#)', async (_form, source, lect) => {
      const { _blocks: _, ...rest } = source();
      await env.DB.prepare("INSERT INTO pages (id, name, slug, page_type, lect) VALUES (?, 'Page', 'page', 'article', ?)").bind(id, JSON.stringify(rest)).run();
      expect((await call('PUT', `pages/${id}`, { lect })).status).toBe(200);
      const { _blocks: __, _draft: ___, ...expected } = canonicalLect({ ...config, blocks: cmsConfig.blocks }, 'article',
        { ...nested(), contact: { email: 'a@example.com', name: { mis: 'Ann' } } } as unknown as Lect);
      expect(await stored(id)).toMatchObject(expected);
      expect(Object.keys(await stored(id)).filter((key) => /^contact/.test(key))).toEqual(Object.keys(expected).filter((key) => /^contact/.test(key)));
    });

  it('creates the same page from both forms', async () => {
    const lects = [];
    for (const source of [nested, flat]) {
      const { _blocks: _, ...lect } = source();
      // The same logical row needs the same identity across these independent creates.
      if (Array.isArray(lect.rows)) lect.rows[0]._id = 'row-1';
      const response = await call('POST', 'pages', { page_type: 'article', name: 'New', lect });
      expect(response.status).toBeLessThan(300);
      const { _draft: __, _updated_at: ___, ...saved } = await stored(Number(((await response.json()) as { page: { id: number } }).page.id));
      lects.push(saved);
    }
    expect(lects[0]).toEqual(lects[1]);
  });
});
