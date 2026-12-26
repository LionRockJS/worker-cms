import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import protocol from '../docs/cms-features-protocol.md?raw';
import { parseConfigBundle } from '../src/core/config-transfer/bundle';
import { clearConfigCache } from '../src/core/content-types/content-config';
import { buildTranslationCatalog, resolveUiLocale } from '../src/core/i18n';
import { performAdvancedSearch, type AdvancedSearchOperator } from '../src/core/search/database/search';
import { canonicalSegment, sweepAuditEvents } from '../src/features/audit/sweep';
import { spendCredits } from '../src/features/credits/service';
import { sweepCreditSubscriptions } from '../src/features/credits/subscriptions';
import { applyMediaResponseHeaders, validateUpload } from '../src/features/media/security';
import worker from '../src/index';
import type { Env } from '../src/types';
import { formAuth, signJWT } from './auth-fixtures';
import { __clearInjectedFetchers, __injectPluginFetcher, clearManifestCache } from './plugin-fixtures';

// The test vectors in docs/cms-features-protocol.md, appendix A, are normative for
// other implementations, so this CMS has to give the same results.

const appendix = protocol.slice(protocol.indexOf('## Appendix A: test vectors\n'), protocol.indexOf('## Appendix B: implementation checklists\n'));
const [uploads, serving, search, locales, catalog, payments, recurring, files, settings, archive] =
  [...appendix.matchAll(/```json\n([\s\S]*?)```/g)].map(match => JSON.parse(match[1]));

const testEnv = env as unknown as Env;
const pluginUrl = 'https://sample.example.com';
const user = 701;

async function clear(): Promise<void> {
  for (const table of ['page_versions', 'page_tags', 'pages', 'tags', 'taxonomies', 'block_types', 'page_types', 'locale_messages', 'plugins',
    'credit_subscriptions', 'credit_ledger', 'shared_credit_ledger', 'plugin_credit_ledger', 'credit_wallets', 'plugin_credits', 'sessions', 'users',
    'audit_events', 'audit_seals', 'audit_archive_intents']) await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.prepare('UPDATE shared_credits SET balance = 0').run();
  await env.DB.prepare("DELETE FROM locales WHERE code IN ('fr', 'fr-ca')").run();
  await env.DB.prepare('UPDATE audit_archive_state SET lease_holder = NULL, lease_expires_at = 0, verified_seq = 0, verified_hash = NULL').run();
  for (const { key } of (await env.AUDIT_BUCKET!.list()).objects) await env.AUDIT_BUCKET!.delete(key);
  __clearInjectedFetchers(); clearManifestCache(); clearConfigCache();
}
beforeEach(clear);
afterEach(clear);

async function plugin(manifest: object, views: Record<string, object> = {}): Promise<void> {
  await env.DB.prepare("INSERT INTO plugins (label, url, enabled, secret) VALUES ('Sample', ?, 1, 'test-plugin-secret-value')").bind(pluginUrl).run();
  __injectPluginFetcher(pluginUrl, { fetch: async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path === '/__plugin/manifest') return Response.json({ id: 'sample', name: 'Sample', version: '1', ...manifest });
    const locale = /\/locales\/([a-z-]+)\.json$/.exec(path)?.[1];
    return locale && views[locale] ? Response.json(views[locale]) : new Response(null, { status: 404 });
  } } as unknown as Fetcher);
}

async function member(balance: number): Promise<void> {
  await env.DB.prepare("INSERT INTO users (id, oauth_id, email, name, role) VALUES (?, 'test:701', 'member@example.invalid', 'Member', 'editor')").bind(user).run();
  await env.DB.prepare("INSERT INTO credit_wallets (user_id, currency, balance) VALUES (?, 'credit', ?)").bind(user, balance).run();
}
const balance = (table: string, owner: string) => env.DB.prepare(`SELECT balance FROM ${table} WHERE currency = 'credit' AND ${owner}`).first<number>('balance');
const balances = async () => ({
  plugin: await balance('plugin_credits', "plugin_id = 'sample'"),
  user: await balance('credit_wallets', `user_id = ${user}`),
  shared: await balance('shared_credits', '1'),
});

describe('CMS features protocol test vectors', () => {
  it.each(uploads as Array<{ case: string; name: string; type: string; bytes: string; result: string }>)(
    'checks an upload: $case', ({ name, type, bytes, result }) => {
      const head = Uint8Array.from(bytes.match(/../g)!, byte => parseInt(byte, 16));
      const checked = validateUpload(new File([head], name, { type }), head, 1000);
      expect(checked.ok ? checked.contentType : checked.error).toBe(result);
    });

  it.each(serving as Array<{ type: string; attachment: boolean }>)('serves $type', ({ type, attachment }) => {
    const headers = new Headers({ 'Content-Type': type });
    applyMediaResponseHeaders(headers, 'upload/file');
    expect(headers.get('Content-Disposition')?.startsWith('attachment') ?? false).toBe(attachment);
    expect(headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
  });

  it('searches', async () => {
    for (const id of [4, 9]) await env.DB.prepare('INSERT INTO tags (id, name, slug) VALUES (?, ?, ?)').bind(id, `Tag ${id}`, `tag-${id}`).run();
    for (const [index, { tags, lect, ...page }] of search.pages.entries()) {
      await env.DB.prepare('INSERT INTO pages (id, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?)')
        .bind(index + 1, page.name, page.slug, page.page_type, JSON.stringify(lect)).run();
      for (const tag of tags) await env.DB.prepare('INSERT INTO page_tags (page_id, tag_id) VALUES (?, ?)').bind(index + 1, tag).run();
    }
    for (const { case: name, criteria, operator, result } of search.queries) {
      const found = await performAdvancedSearch(env.DB as unknown as D1DatabaseClient, ['event', 'news'],
        criteria.map((criterion: object, index: number) => ({ index, term: '', path: '', tags: [], ...criterion })),
        operator as AdvancedSearchOperator, { limit: 20, page: 1, sort: 'id', order: 'ASC' });
      expect(found.results.map(page => page.slug).sort(), name).toEqual([...result].sort());
      expect(found.pagination.total, name).toBe(result.length);
    }
  });

  it.each(locales as Array<{ case: string; chosen: string | null; accept_language: string; result: string }>)(
    'chooses a locale: $case', async ({ chosen, accept_language, result }) => {
      const app = new Hono().get('/', async c => c.text((await resolveUiLocale(c)).code));
      const headers = { 'Accept-Language': accept_language, ...(chosen ? { Cookie: `cms_ui_locale=${chosen}` } : {}) };
      expect(await (await app.request('/', { headers }, env)).text()).toBe(result);
    });

  it('builds a catalog', async () => {
    await plugin({ i18n: true }, catalog.plugin_files);
    await env.DB.prepare(`INSERT INTO locales (code, label, content_enabled, ui_enabled, direction, fallback_code, weight, builtin)
      VALUES ('fr', 'Français', 1, 1, 'ltr', NULL, 40, 0), ('fr-ca', 'Français (Canada)', 1, 1, 'ltr', 'fr', 50, 0)`).run();
    for (const [locale, messages] of Object.entries(catalog.changes as Record<string, Record<string, string>>)) {
      for (const [key, value] of Object.entries(messages)) {
        await env.DB.prepare('INSERT INTO locale_messages (locale_code, message_key, value) VALUES (?, ?, ?)').bind(locale, key, value).run();
      }
    }
    const VIEWS = { fetch: async (url: string) => {
      const file = catalog.cms_files[/([a-z-]+)\.json$/.exec(url)![1]];
      return file ? Response.json(file) : new Response(null, { status: 404 });
    } };
    expect(await buildTranslationCatalog({ ...env, VIEWS } as unknown as Env, catalog.locale, true)).toEqual(catalog.catalog);
  });

  it.each(payments as Array<{ case: string; amount: number; plugin_only?: boolean; wallets: Record<'plugin' | 'user' | 'shared', number>; source?: string; after?: number; error?: string }>)(
    'chooses who pays: $case', async ({ amount, plugin_only, wallets, source, after, error }) => {
      await member(wallets.user);
      await env.DB.prepare("INSERT INTO plugin_credits (plugin_id, currency, balance) VALUES ('sample', 'credit', ?)").bind(wallets.plugin).run();
      await env.DB.prepare("INSERT INTO shared_credits (currency, balance) VALUES ('credit', ?) ON CONFLICT(currency) DO UPDATE SET balance = excluded.balance").bind(wallets.shared).run();
      const paid = await spendCredits(testEnv, { userId: user, amount, action: 'sample:test', scopePluginId: 'sample', pluginOnly: plugin_only, createdBy: 'test' });
      expect(paid).toMatchObject(source ? { ok: true, source, balanceAfter: after } : { ok: false, error });
      expect(await balances()).toEqual(source ? { ...wallets, [source]: after } : wallets);
    });

  it.each(recurring as Array<{ case: string; price: number; per: number; billing: string; balance: number; now: string; before: Record<string, unknown>; charged: number; after: object }>)(
    'charges a recurring cost: $case', async ({ price, per, billing, balance: funds, now, before, charged, after }) => {
      await member(funds);
      await plugin({ credits: [{ key: 'storage', charge: 'recurring', default: price, per, billing }] });
      await env.DB.prepare(`INSERT INTO credit_subscriptions (user_id, plugin_id, credit_key, quantity, peak_quantity, status, next_charge_at, last_mode)
        VALUES (?, 'sample', 'storage', ?, ?, 'active', ?, ?)`).bind(user, before.quantity, before.peak_quantity, before.next_charge_at, before.last_billing).run();
      await sweepCreditSubscriptions(testEnv, { now: new Date(`${now.replace(' ', 'T')}Z`) });
      expect(await env.DB.prepare('SELECT status, peak_quantity, next_charge_at FROM credit_subscriptions').first()).toEqual(after);
      expect((await balances()).user).toBe(funds - charged);
    });

  it.each(files as Array<{ case: string; file: object; accepted: boolean }>)('reads a settings file: $case', ({ file, accepted }) => {
    expect(parseConfigBundle(JSON.stringify(file)) !== null).toBe(accepted);
  });

  it('imports settings', async () => {
    const token = await signJWT({ sub: '18000', name: 'Admin', email: 'admin@example.invalid', role: 'admin', type: 'access',
      exp: Math.floor(Date.now() / 1000) + 900 }, env.JWT_SECRET);
    const call = async (action: string, fields: Array<[string, string]>) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request(`https://cms.example.com/admin/settings/transfer/${action}`, {
        method: 'POST', body: new URLSearchParams([...fields, ...Object.keys(settings.sections).map((id): [string, string] => ['sections', id])]),
        headers: { ...await formAuth(`access_token=${token}`), 'Sec-Fetch-Site': 'same-origin' },
      }), env, ctx);
      await waitOnExecutionContext(ctx);
      expect(response.status).toBe(200);
      return response;
    };
    const events = () => env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_class <> 'read'").first<number>('n');

    await call('apply', [['bundle_json', JSON.stringify(settings)]]);
    expect(await (await call('export', [])).json()).toMatchObject(settings);
    // Importing the same file again changes nothing.
    const before = await events();
    await call('apply', [['bundle_json', JSON.stringify(settings)]]);
    expect(await events()).toBe(before);
  });

  it('archives audit events', async () => {
    for (const { event, name, segment_hash, rolling_hash } of archive) {
      await env.DB.prepare(`INSERT INTO audit_events (${Object.keys(event).join(', ')}) VALUES (${Object.keys(event).map(() => '?').join(', ')})`)
        .bind(...Object.values(event)).run();
      expect((await sweepAuditEvents(testEnv)).key).toBe(name);
      expect(await env.DB.prepare('SELECT segment_hash, rolling_hash FROM audit_seals ORDER BY last_seq DESC').first()).toEqual({ segment_hash, rolling_hash });
      const stored = (await env.AUDIT_BUCKET!.get(name))!.body.pipeThrough(new DecompressionStream('gzip'));
      expect(await new Response(stored).text()).toBe(canonicalSegment([event]));
    }
  });
});
