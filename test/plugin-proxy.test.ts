import { describe, expect, it } from 'vitest';
import { pluginDocumentResponse } from '../src/features/plugins/proxy';

describe('plugin document CSP', () => {
  it('allows loopback HTTP images when the CMS document is served locally', () => {
    const response = pluginDocumentResponse(
      new Response('<!doctype html><img src="http://localhost:8080/media/picture.jpg">', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      'http://localhost:8787/admin/plugins/events/edm/12/preview',
    );

    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("img-src 'self' data: https: http://localhost:* http://127.0.0.1:*");
    expect(csp).not.toContain('[::1]');
  });

  it('does not allow HTTP images for production CMS documents', () => {
    const response = pluginDocumentResponse(
      new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
      'https://cms.eventuai.com/admin/plugins/events/edm/12/preview',
    );

    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("img-src 'self' data: https:");
    expect(csp).not.toContain('http://localhost:*');
  });

  const serve = (type: string | null, body = '<script src="evil.js"></script>') => {
    const upstream = new Response(new TextEncoder().encode(body));
    if (type !== null) upstream.headers.set('content-type', type);
    return pluginDocumentResponse(upstream, 'https://cms.example.com/admin/plugins/x/file');
  };
  const sandboxed = (response: Response) => /default-src 'none'.*; sandbox$/.test(response.headers.get('Content-Security-Policy') ?? '');

  it.each(['image/svg+xml', 'application/xhtml+xml', 'application/xml', 'text/xml', 'application/vnd.x+xml', 'text/css', 'multipart/x-mixed-replace', 'nonsense', null])(
    'cannot run anything in a plugin document typed %s', (type) => {
      expect(sandboxed(serve(type))).toBe(true);
    });

  it.each(['text/html', 'Text/HTML; charset=iso-2022-jp', 'text/html, application/xhtml+xml'])('sanitizes %s as UTF-8 HTML', async (type) => {
    const response = serve(type);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).not.toContain('<script');
  });

  it('never keeps a second type a browser could prefer', () => {
    expect(serve('text/plain; x=1, application/xhtml+xml').headers.get('content-type')).toBe('text/plain');
  });

  it.each(['text/javascript', 'application/javascript; charset=utf-8', 'Application/ECMAScript'])('does not serve %s as a script', (type) => {
    expect(serve(type).headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });

  it.each(['application/pdf', 'image/png', 'text/csv; charset=utf-8', 'application/json',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])('leaves %s usable', (type) => {
    const response = serve(type);
    expect(response.headers.get('content-type')).toBe(type);
    expect(sandboxed(response)).toBe(false);
  });

  it('removes an embedded srcdoc document', async () => {
    const html = await serve('text/html', '<iframe srcdoc="&lt;script src=/admin/x.js&gt;&lt;/script&gt;" title="t"></iframe>').text();
    expect(html).toBe('<iframe title="t"></iframe>');
  });
});
