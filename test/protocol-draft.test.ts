import { cmsConfig } from '../src/cms-config';
import { applyStructuredAction } from '../src/core/pages/editor';
import { blueprintToLect } from '../src/core/pages/lect/blueprint';
import { lectToPrint, type PrintItem } from '../src/core/pages/lect/print';
import { mergeLects } from '../src/core/pages/lect/storage';
import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { draftSlug } from '../src/core/http/slugs';
import { allocateSlug, existingSlugSet, ensureUniqueDraftSlug } from '../src/core/pages/database/page-queries';
import { sanitizePluginHtmlFragment } from '../src/features/plugins/sanitize';

it('C13 and C19 normalize requests and preserve an existing slug on empty normalization', () => {
  expect(draftSlug('', '新聞', 'press_release')).toBe('press-release');
  expect(draftSlug('Summer Ball!', 'Other', 'event')).toBe('summer-ball');
  expect(draftSlug('b'.repeat(201), 'Other', 'event')).toBe('b'.repeat(200));
  expect(draftSlug('!!!', 'Autumn Fair', 'event')).toBe('autumn-fair');
  expect(draftSlug('???', 'Other', 'event', 'autumn-fair')).toBe('autumn-fair');
});

it('C12 finds shortened collision suffixes across types and batch boundaries', async () => {
  const base = 'a'.repeat(200);
  const used = new Set<string>();
  for (let i = 1; i <= 9; i++) {
    const slug = allocateSlug(base, used);
    expect(slug).toBe(i === 1 ? base : base.slice(0, 198) + '-' + i);
    await env.DB.prepare('INSERT INTO pages (uuid, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), 'Gala', slug, i % 2 ? 'event' : 'press_release', '{}').run();
  }
  const expected = base.slice(0, 197) + '-10';
  expect(await ensureUniqueDraftSlug(env.DB, base)).toBe(expected);
  expect(allocateSlug(base, await existingSlugSet(env.DB, [base]))).toBe(expected);
});

it('strips active plugin markup from fragments', async () => {
  expect(await sanitizePluginHtmlFragment('<base href="/"><object>hidden</object><embed><META HTTP-EQUIV="refresh"><b>ok</b>')).toBe('<b>ok</b>');
});

it('C09 starts with no rows, initializes nested groups on add, and allows deletion of the last item', () => {
  const config = { ...cmsConfig, blueprint: { ...cmsConfig.blueprint, event: ['title', { speakers: ['name', { talks: ['title'] }] }] } };
  const empty = blueprintToLect('event', config.blueprint, 'en');
  expect(empty.speakers).toEqual([]);
  const added = applyStructuredAction(config, empty, 'event', 'item-add:speakers', new FormData());
  expect(added.speakers).toEqual([expect.objectContaining({ _id: expect.any(String), _weight: 0, talks: [] })]);
  const edited = mergeLects(added, { title: { en: 'Gala' } });
  expect(edited.speakers).toEqual(added.speakers);
  expect(applyStructuredAction(config, edited, 'event', 'item-delete:speakers|0', new FormData()).speakers).toEqual([]);
});

it('C16 applies stable numeric weights to repeatable items and blocks', () => {
  for (const [weights, expected] of [[[1, undefined, 0, undefined], 'BCDA'], [['10', '2'], 'BA']] as const) {
    const rows = weights.map((_weight, i) => ({ _weight, label: 'ABCD'[i] }));
    const printed = lectToPrint({ _blocks: rows, speakers: rows }, 'en', 'en');
    expect(printed.blocks.map(block => block.raw.label).join('')).toBe(expected);
    expect((printed.tokens.speakers as PrintItem[]).map(item => item.raw.label).join('')).toBe(expected);
  }
});
