import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';
import worker from '../../src/index';
import { coreExtensions } from '../../src/core/extensions';
import { featureInstalled } from '../../src/features';
import { reservePageCreates } from '../../src/features/services';
import { signJWT } from '../auth-fixtures';

const disabled = new Set(env.TEST_DISABLED_FEATURES.split(','));
const origin = 'https://cms.example.com';
const entryPoints: Record<string, string[]> = {
  audit: ['/admin/audit'],
  credits: ['/admin/settings/credits'],
  i18n: ['/admin/settings/languages', '/admin/settings/translations'],
  media: ['/admin/settings/content', '/media/upload/probe.txt'],
  plugins: ['/admin/plugins-manage', '/__cms/pages'],
  publish: ['/__cms/pages/publish'],
  'runtime-content-types': ['/admin/page_types', '/admin/block_types'],
  search: ['/admin/advanced-search', '/admin/advanced-search/default'],
  trash: ['/admin/trash'],
  'users-roles': ['/admin/users', '/admin/roles'],
};

it('serves core requests and omits the disabled feature entry points', async () => {
  for (const id of disabled) expect(featureInstalled(id), id).toBe(false);
  await env.DB.prepare(
    "INSERT INTO users (id, oauth_id, email, name, avatar_url, role) VALUES (1, 'eventuai:admin', 'profile@example.com', 'Admin', '', 'admin')",
  ).run();
  const token = await signJWT({
    sub: '1', email: 'profile@example.com', name: 'Admin', role: 'admin', type: 'access',
    exp: Math.floor(Date.now() / 1000) + 900,
  }, env.JWT_SECRET);
  let ip = 0;
  async function request(path: string, body?: Record<string, string>, bindings = env) {
    const context = createExecutionContext();
    const response = await worker.fetch(new Request(origin + path, {
      method: body ? 'POST' : 'GET',
      body: body ? new URLSearchParams(body) : undefined,
      headers: {
        Cookie: `access_token=${token}`, Origin: origin,
        'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `10.81.0.${++ip}`,
      },
    }), bindings, context);
    await waitOnExecutionContext(context);
    return response;
  }

  const created = await request('/admin/pages', { name: 'Private record', slug: 'private-record', page_type: 'default' });
  expect(created.status).toBe(302);
  const page = await env.DB.prepare("SELECT id FROM pages WHERE slug = 'private-record'").first<{ id: number }>();
  expect(page).not.toBeNull();
  const dashboard = await request('/admin');
  expect(dashboard.status).toBe(200);
  const html = await dashboard.text();
  expect(html).toContain('Private record');
  const editor = await request(`/admin/pages/${page!.id}/edit`);
  expect(editor.status).toBe(200);
  if (disabled.has('collaboration')) {
    expect(coreExtensions().collaboration).toBeUndefined();
    expect(await editor.text()).not.toMatch(/assets\/(yjs|editor-sync)\.js/);
    for (const path of ['presence', 'sync']) {
      expect((await request(`/admin/api/${path}/${page!.id}`)).status).toBe(404);
    }
    expect((await request(`/admin/api/presence/${page!.id}`, {})).status).toBe(404);
    const stub = env.PAGE_SYNC.get(env.PAGE_SYNC.idFromName(`page-${page!.id}`));
    expect((await stub.fetch('https://page-sync/?action=presence')).status).toBe(404);
    const updated = await request(`/admin/pages/${page!.id}`, {
      name: 'Edited alone', slug: 'private-record', page_type: 'default',
    });
    expect(updated.status).toBe(302);
    expect(await env.DB.prepare('SELECT name FROM pages WHERE id = ?').bind(page!.id).first('name')).toBe('Edited alone');
  }
  expect((await request('/admin/i18n/catalog/en')).status).toBe(200);
  for (const id of disabled) {
    for (const path of entryPoints[id] ?? []) {
      const body = path === '/__cms/pages/publish' ? {} : undefined;
      expect((await request(path, body)).status, path).toBe(404);
      if (path.startsWith('/admin/')) expect(html).not.toContain(`href="${path}"`);
    }
  }
  if (disabled.has('audit')) {
    expect(await env.DB.prepare('SELECT event_id FROM audit_events LIMIT 1').first()).not.toBeNull();
    const response = await request('/', undefined, {
      ...env, REGULATED_MODE: 'true', SESSION_IDLE_TTL: '1800',
      REGULATED_INVENTORY: JSON.stringify([{ kind: 'page_type', key: 'default', class: 'public' }]),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'regulated_profile_unavailable' });
  }
  if (disabled.has('credits')) {
    expect(await reservePageCreates(env, {
      pageTypes: [{ pageType: 'default', count: 1 }], payerUserId: 1,
    })).toMatchObject({ ok: true, charged: 0 });
  }
  if (disabled.has('jobs')) {
    expect(coreExtensions().enqueueBulkAction).toBeUndefined();
    expect(coreExtensions().enqueueAdminAction).toBeUndefined();
    if (!disabled.has('search')) {
      expect((await request('/admin/tags', { name: 'Inline action' })).status).toBe(302);
      const tag = await env.DB.prepare("SELECT id FROM tags WHERE slug = 'inline-action'").first<{ id: number }>();
      expect(tag).not.toBeNull();
      expect((await request('/admin/advanced-search/bulk', {
        bulk_action: 'add_tag', scope: 'selected', page_ids: String(page!.id), tag_ids: String(tag!.id),
      })).status).toBe(302);
      expect(await env.DB.prepare('SELECT tag_id FROM page_tags WHERE page_id = ?')
        .bind(page!.id).first('tag_id')).toBe(tag!.id);
    }
  }
  if (disabled.has('plugin-pointer-indexes')) {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'idx_pages_pointer_*'").all();
    expect(results.length > 0).toBe(env.TEST_RETAINED_SCHEMA);
  }
  if (disabled.has('publish')) {
    expect((await request(`/admin/pages/${page!.id}/publish`, {})).status).toBe(404);
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('submission_erasures', 'publication_approvals')",
    ).all();
    expect(results).toHaveLength(env.TEST_RETAINED_SCHEMA ? 2 : 0);
  }
  if (disabled.has('runtime-content-types')) {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE name IN ('page_types', 'block_types')").all();
    expect(results).toHaveLength(env.TEST_RETAINED_SCHEMA ? 2 : 0);
    if (env.TEST_RETAINED_SCHEMA) {
      await env.DB.prepare("INSERT INTO page_types (slug, name, blueprint) VALUES ('retained', 'Retained type', '[]')").run();
      expect((await request('/admin/pages', { name: 'Existing type', slug: 'existing-type', page_type: 'retained' })).status)
        .toBe(302);
      expect(await env.DB.prepare("SELECT page_type FROM pages WHERE slug = 'existing-type'").first('page_type'))
        .toBe('retained');
    }
  }
  if (disabled.has('trash')) {
    expect((await request(`/admin/pages/${page!.id}/delete`, {})).status).toBe(503);
    expect(await env.DB.prepare('SELECT id FROM pages WHERE id = ?').bind(page!.id).first()).toEqual(page);
  }
});
