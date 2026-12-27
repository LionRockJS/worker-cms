import { notice, readNotice } from '../../core/http/notice';
import { mutateLocaleAdmin,LocaleMutationUnavailableError } from './mutation-evidence';
import { LocaleInputValidationError } from '../../core/i18n';
import type { AppContext } from '../../core/http/context';
// Language and translation administration: which locales exist, which are
// enabled for content and for the UI, and per-locale message overrides.
//
// Extracted from routes/admin/settings.ts. Serving the catalog stays core
// (routes/admin/i18n-catalog.ts) — only editing is optional.

import { Hono } from 'hono';
import type { Env, Variables } from '../../types';
import { requirePermission } from '../../core/auth/access/guards';
import { requireAdminFormToken } from '../../core/http/admin-form-token';
import { renderPage } from '../../core/render/chrome';
import { languagesPage, translationsPage, type LocaleViewRow } from './template';
import {
  listLocaleMessages,
  listLocales,
  localeRegistry,
  loadBundledLocaleCatalog,
  buildTranslationCatalog,
} from '../../core/i18n';

export const i18nRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();
i18nRoutes.onError((error,c)=>{if(error instanceof LocaleMutationUnavailableError)return c.json({error:'locale_change_unavailable'},503,{'Cache-Control':'no-store'});throw error;});

async function validationRedirect(c:AppContext,error:unknown,href:string):Promise<Response> {
  if(error instanceof LocaleInputValidationError)return c.redirect(`${href}${href.includes('?')?'&':'?'}${await notice(c, error.message, 'error')}`,303);
  throw error;
}

i18nRoutes.use('/settings/languages', requirePermission('menu:manage'), requireAdminFormToken);
i18nRoutes.use('/settings/languages/*', requirePermission('menu:manage'), requireAdminFormToken);
i18nRoutes.use('/settings/translations', requirePermission('menu:manage'), requireAdminFormToken);
i18nRoutes.use('/settings/translations/*', requirePermission('menu:manage'), requireAdminFormToken);

function message(value: string | undefined): string {
  return value ? value.slice(0, 300) : '';
}

i18nRoutes.get('/settings/languages', async (c) => {
  const registry = await localeRegistry(c.env);
  const locales = registry.locales;
  const rows: LocaleViewRow[] = locales.map((locale) => ({
    code: locale.code,
    label: locale.label,
    contentEnabled: locale.content_enabled === 1,
    uiEnabled: locale.ui_enabled === 1,
    isDefault: locale.code === registry.defaultContentLanguage,
    direction: locale.direction,
    fallbackCode: locale.fallback_code ?? '',
    weight: locale.weight,
    builtin: locale.builtin === 1,
    protected: locale.code === 'mis',
    updateAction: `/admin/settings/languages/${encodeURIComponent(locale.code)}`,
    deleteAction: `/admin/settings/languages/${encodeURIComponent(locale.code)}/delete`,
    translationsHref: `/admin/settings/translations?locale=${encodeURIComponent(locale.code)}`,
    fallbackOptions: locales.filter((option) => option.code !== locale.code).map((option) => ({
      code: option.code,
      label: `${option.label} (${option.code})`,
      selected: option.code === locale.fallback_code,
    })),
  }));
  return renderPage(c, languagesPage, {
    locales: rows,
    defaultLanguage: registry.defaultContentLanguage,
    defaultLanguageOptions: locales
      .filter((locale) => locale.content_enabled === 1)
      .map((locale) => ({
        code: locale.code,
        label: locale.label,
        selected: locale.code === registry.defaultContentLanguage,
      })),
    flash: message(await readNotice(c)),
    error: message(await readNotice(c, 'error')),
  });
});

i18nRoutes.post('/settings/languages/default', async (c) => {
  const form = await c.req.formData();
  try {
    await mutateLocaleAdmin(c,{action:'default',code:form.get('default_language')});
    return c.redirect(`/admin/settings/languages?${await notice(c, 'Default language saved')}`, 303);
  } catch (error) {
    return validationRedirect(c,error,'/admin/settings/languages');
  }
});

i18nRoutes.post('/settings/languages', async (c) => {
  const form = await c.req.formData();
  try {
    await mutateLocaleAdmin(c,{action:'create',input:Object.fromEntries(form)});
    return c.redirect(`/admin/settings/languages?${await notice(c, 'Language added')}`, 303);
  } catch (error) {
    return validationRedirect(c,error,'/admin/settings/languages');
  }
});

i18nRoutes.post('/settings/languages/:code', async (c) => {
  const form = await c.req.formData();
  try {
    await mutateLocaleAdmin(c,{action:'update',input:Object.fromEntries(form),code:c.req.param('code')});
    return c.redirect(`/admin/settings/languages?${await notice(c, 'Language saved')}`, 303);
  } catch (error) {
    return validationRedirect(c,error,'/admin/settings/languages');
  }
});

i18nRoutes.post('/settings/languages/:code/delete', async (c) => {
  try {
    await mutateLocaleAdmin(c,{action:'delete',code:c.req.param('code')});
    return c.redirect(`/admin/settings/languages?${await notice(c, 'Language deleted')}`, 303);
  } catch (error) {
    return validationRedirect(c,error,'/admin/settings/languages');
  }
});

i18nRoutes.get('/settings/translations', async (c) => {
  const loginLabels = c.req.query('scope') === 'login';
  const locales = await listLocales(c.env);
  const requested = c.req.query('locale') ?? 'en';
  const selected = locales.find((locale) => locale.code === requested) ?? locales.find((locale) => locale.code === 'en') ?? locales[0];
  if (!selected) return c.notFound();
  const [messages, bundledMessages] = await Promise.all([
    listLocaleMessages(c.env, selected.code),
    loadBundledLocaleCatalog(c.env, selected.code),
  ]);
  const overrides = new Map(messages.map((entry) => [entry.message_key, entry]));
  const fallback = loginLabels ? await loadBundledLocaleCatalog(c.env, 'en') : {};
  const effective = loginLabels && selected.ui_enabled === 1 ? await buildTranslationCatalog(c.env, selected.code) : {};
  const messageKeys = [...new Set([...Object.keys(fallback), ...Object.keys(bundledMessages), ...overrides.keys()])]
    .filter(key => !loginLabels || key.startsWith('login.') || key.startsWith('view_strings.sections_login.')).sort();
  return renderPage(c, translationsPage, {
    loginLabels,
    localeCode: selected.code,
    localeLabel: selected.label,
    localeOptions: locales.map((locale) => ({ code: locale.code, label: locale.label, selected: locale.code === selected.code })),
    messages: messageKeys.map((key) => {
      const override = overrides.get(key);
      return {
        key,
        labelKey: `i18n.login_labels.${key.split('.').at(-1)}`,
        editValue: override?.value ?? effective[key] ?? bundledMessages[key] ?? fallback[key] ?? '',
        fileValue: bundledMessages[key] ?? '',
        hasFileValue: key in bundledMessages,
        overrideValue: override?.value ?? '',
        hasOverride: !!override,
        deleteAction: override
          ? `/admin/settings/translations/${encodeURIComponent(selected.code)}/${encodeURIComponent(key)}/delete${loginLabels ? '?scope=login' : ''}`
          : '',
      };
    }),
    flash: message(await readNotice(c)),
    error: message(await readNotice(c, 'error')),
  });
});

i18nRoutes.post('/settings/translations', async (c) => {
  const form = await c.req.formData();
  const locale = String(form.get('locale') ?? 'en');
  const scope = form.get('scope') === 'login' ? '&scope=login' : '';
  try {
    await mutateLocaleAdmin(c,{action:'message-save',code:locale,key:form.get('key'),value:form.get('value')});
    return c.redirect(`/admin/settings/translations?locale=${encodeURIComponent(locale)}${scope}&${await notice(c, 'Translation saved')}`, 303);
  } catch (error) {
    return validationRedirect(c,error,`/admin/settings/translations?locale=${encodeURIComponent(locale)}${scope}`);
  }
});

i18nRoutes.post('/settings/translations/:locale/:key/delete', async (c) => {
  const requested = c.req.param('locale');
  const scope = c.req.query('scope') === 'login' ? '&scope=login' : '';
  try {
    const locale = await mutateLocaleAdmin(c,{action:'message-delete',code:requested,key:c.req.param('key')});
    return c.redirect(`/admin/settings/translations?locale=${encodeURIComponent(locale)}${scope}&${await notice(c, 'Translation deleted')}`, 303);
  } catch(error) {
    return validationRedirect(c,error,`/admin/settings/translations?locale=${encodeURIComponent(requested)}${scope}`);
  }
});
