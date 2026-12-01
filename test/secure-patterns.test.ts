import { env, exports } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { signJWT } from './auth-fixtures';
import { jsonScript } from '../src/core/render/layout';
import { advancedSearchOrder, advancedSearchSort } from '../src/core/search/database/search';

// Negative tests for patterns in docs/secure-coding.md (A.8.28).

it('encodes script JSON so a value cannot close the script element', () => {
  const lineSeparator = String.fromCharCode(0x2028);
  const value = { path: '</script><script>alert(1)</script><!--', line: `${lineSeparator}&` };
  const encoded = jsonScript(value);
  for (const unsafe of ['<', '>', '&', lineSeparator]) expect(encoded).not.toContain(unsafe);
  expect(JSON.parse(encoded)).toEqual(value);
});

it('maps an unknown advanced-search sort or order to a fixed default', () => {
  for (const value of ['id; DROP TABLE pages', 'lect', '(SELECT 1)', null]) {
    expect(advancedSearchSort(value)).toBe('updated_at');
    expect(advancedSearchOrder(value)).toBe('DESC');
  }
  expect(advancedSearchSort('name')).toBe('name');
});

it('delivers a stored page name with markup to the admin list without a live tag', async () => {
  const worker = (exports as unknown as { default: Fetcher }).default;
  const suffix = crypto.randomUUID();
  const user = await env.DB.prepare('INSERT INTO users (oauth_id, email, name, role) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(suffix, `${suffix}@example.com`, 'Pattern Admin', 'admin').first<{ id: number }>();
  const name = '</script><img src=x onerror=alert(1)>';
  await env.DB.prepare('INSERT INTO pages (uuid, name, slug, page_type, lect) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), name, `xss-${suffix}`, 'default', '{}').run();
  const now = Math.floor(Date.now() / 1000);
  const token = await signJWT({ sub: String(user!.id), email: `${suffix}@example.com`, name: 'Pattern Admin', role: 'admin', type: 'access', exp: now + 900, iat: now }, env.JWT_SECRET);

  const response = await worker.fetch(new Request('http://localhost/admin/pages/list/default', {
    headers: { Cookie: `access_token=${token}`, 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '10.8.0.1' },
  }));
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(html).not.toContain('<img src=x onerror');
  expect(html).not.toContain('</script><img');
  // The name is there, encoded: the page list really carried it.
  expect(html).toMatch(/\\u003cimg src=x onerror|&lt;img src=x onerror/);
});
