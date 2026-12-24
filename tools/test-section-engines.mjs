import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPluginSections } from './build-plugin-sections.mjs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { compileSections } from './compile-sections.mjs';

const asset = name => readFileSync(new URL('../src/core/views/assets/' + name, import.meta.url));

test('JSON renders ordered mixed sections and lazily loads each required script once', async () => {
  const files = new Map([
    ['assets/client-render.js', asset('client-render.js')],
    ['assets/liquid.browser.min.js', asset('liquid.browser.min.js')],
    ['sections/card.ejs', '<b><%= title %></b>'],
    ['sections/list.hbs', '{{#each section.blocks}}<i>{{settings.label}}</i>{{/each}}'],
    ['sections/footer.liquid', '<em>{{ title }}</em>'],
  ]);
  compileSections(files);
  const sections = {
    card: { type: 'card' },
    list: { type: 'list', blocks: { first: { settings: { label: '{{ title }}' } } }, block_order: ['first'] },
    footer: { type: 'footer' },
  };
  const requests = [];
  const document = {
    getElementById: () => null,
    createElement: () => ({}),
    head: { appendChild(script) {
      requests.push(script.src);
      document.currentScript = script;
      runInContext(files.get(script.src.slice(1)).toString(), context);
      document.currentScript = null;
      script.onload();
    } },
  };
  const context = createContext({ document, console, fetch: async url => {
    return new Response(files.get(url.slice('/admin/views/'.length)));
  } }, { codeGeneration: { strings: false, wasm: false } });
  context.window = context;
  const renderer = files.get('assets/client-render.js').toString();
  runInContext(renderer.replace('  main();', '  globalThis.render = renderView;'), context);
  async function render(order) {
    files.set('templates/' + order.join('-') + '.json', JSON.stringify({ sections, order }));
    return context.render('/templates/' + order.join('-') + '.json', { title: 'A & B', sectionComments: false });
  }

  assert.deepEqual(requests, []);
  assert.equal(await render(['card']), '<b>A &amp; B</b>');
  assert.deepEqual(requests, ['/assets/sections/card.ejs.js']);
  assert.equal(await render(['list', 'footer', 'card']), '<i>A &amp; B</i>\n<em>A &amp; B</em>\n<b>A &amp; B</b>');
  assert.deepEqual(requests, [
    '/assets/sections/card.ejs.js', '/assets/liquid.browser.min.js',
    '/assets/handlebars.runtime.min.js', '/assets/sections/list.hbs.js',
  ]);
});

test('assembly rejects ambiguous section types across extensions', () => {
  assert.throws(() => compileSections(new Map([
    ['sections/title.liquid', ''], ['sections/title.handlebars', ''],
  ])), /Duplicate section type: title/);
});

test('plugin JSON loads only its own approved section assets on first use', async t => {
  const viewsDir = mkdtempSync(join(tmpdir(), 'cms-plugin-sections-'));
  t.after(() => rmSync(viewsDir, { recursive: true, force: true }));
  mkdirSync(join(viewsDir, 'sections'));
  writeFileSync(join(viewsDir, 'sections/card.ejs'), '<b><%= title %></b>');
  writeFileSync(join(viewsDir, 'sections/list.handlebars'), '<i>{{section.settings.label}}</i>');
  writeFileSync(join(viewsDir, 'sections/footer.liquid'), '<em>{{title}}</em>');
  const declarations = buildPluginSections(viewsDir);
  assert.deepEqual(declarations.map(a => a.path), ['/assets/sections/card.ejs.js', '/assets/sections/list.handlebars.js']);
  const digest = bytes => 'sha384-' + createHash('sha384').update(bytes).digest('base64');
  const prefix = '/admin/plugins/example';
  const host = new Map([
    ['assets/client-render.js', asset('client-render.js')],
    ['assets/liquid.browser.min.js', asset('liquid.browser.min.js')],
  ]);
  compileSections(host, true);
  const approvals = declarations.map(({ path }) => ({
    path, revision: 'plugin1', integrity: digest(readFileSync(join(viewsDir, path))),
  }));
  const payload = {
    bodyView: { plugin: true, viewBasePath: prefix + '/views',
      sectionAssets: [...declarations.map(a => a.path), '/assets/sections/other.ejs.js'],
    },
    approvedPluginAssets: {
      example: approvals,
      other: [{ ...approvals[0], path: '/assets/sections/other.ejs.js' }],
    },
    nonce: 'page-nonce', viewRevision: 'host1',
  };
  const scripts = [];
  let order = [];
  const sections = {
    card: { type: 'card' }, second: { type: 'card' },
    list: { type: 'list', settings: { label: '{{title}}' } },
    footer: { type: 'footer' }, other: { type: 'other' },
  };
  const document = {
    getElementById: () => ({ textContent: JSON.stringify(payload) }),
    createElement: () => ({}),
    head: { appendChild(script) {
      scripts.push(script);
      const { pathname } = new URL(script.src, 'https://cms.example');
      const bytes = pathname.startsWith(prefix + '/assets/')
        ? readFileSync(join(viewsDir, pathname.slice(prefix.length)))
        : host.get(pathname.slice(1));
      if (script.integrity && script.integrity !== digest(bytes)) return script.onerror();
      document.currentScript = script;
      runInContext(bytes.toString(), context);
      document.currentScript = null;
      script.onload();
    } },
  };
  const context = createContext({ document, console, URLSearchParams, fetch: async url => {
    const { pathname } = new URL(url, 'https://cms.example');
    let body;
    if (pathname.startsWith(prefix + '/views/templates/')) body = JSON.stringify({ sections, order });
    if (pathname === prefix + '/views/sections/footer.liquid') body = readFileSync(join(viewsDir, 'sections/footer.liquid'));
    return new Response(body, { status: body ? 200 : 404, headers: { 'x-cms-view-source': 'plugin' } });
  } }, { codeGeneration: { strings: false, wasm: false } });
  context.window = context;
  const renderer = host.get('assets/client-render.js').toString();
  runInContext(renderer.replace('  main();', '  globalThis.render = path => withViewBasePath(payload.bodyView.viewBasePath, () => renderView(path, {title: "A & B", sectionComments: false}));'), context);
  async function render(keys) {
    order = keys;
    return context.render('/templates/' + keys.join('-') + '.json');
  }

  assert.equal(await render(['card', 'second']), '<b>A &amp; B</b>\n<b>A &amp; B</b>');
  assert.deepEqual(scripts.map(s => s.src), [prefix + approvals[0].path + '?r=plugin1']);
  // The approved URL can fail to load, e.g. when a plugin redeploy changes its bytes.
  writeFileSync(join(viewsDir, approvals[1].path), '// changed');
  await assert.rejects(render(['list']), /Unable to load/);
  buildPluginSections(viewsDir);
  assert.equal(await render(['list', 'footer', 'card']), '<i>A &amp; B</i>\n<em>A &amp; B</em>\n<b>A &amp; B</b>');
  assert.deepEqual(scripts.map(s => s.src), [
    prefix + approvals[0].path + '?r=plugin1', '/assets/liquid.browser.min.js?r=host1',
    '/assets/handlebars.runtime.min.js?r=host1', prefix + approvals[1].path + '?r=plugin1',
    prefix + approvals[1].path + '?r=plugin1',
  ]);
  assert.deepEqual(scripts.filter(s => s.integrity).map(s => s.integrity), [approvals[0].integrity, approvals[1].integrity, approvals[1].integrity]);
  assert.ok(scripts.every(s => s.nonce === payload.nonce));
  await assert.rejects(render(['other']), /requires asset approval/);
  assert.equal(scripts.length, 5);
});

test('the final client layout retains the server classification banner only when present', () => {
  for (const label of [null, 'PII', 'PHI']) {
    const banner = label && { textContent: label };
    const content = { nodes: ['layout'], querySelectorAll: () => [], prepend(node) { this.nodes.unshift(node); } };
    const document = {
      getElementById: () => null,
      documentElement: { attributes: [] },
      body: { attributes: [], replaceChildren(fragment) { this.nodes = fragment.nodes; } },
      createElement: () => ({ content }),
      querySelector: selector => selector === 'body > [data-cms-classification]' ? banner : null,
    };
    class DOMParser {
      parseFromString() { return { ...document, querySelectorAll: () => [] }; }
    }
    const context = createContext({ document, DOMParser, window: { WorkerCmsImages: { scan() {} } } });
    runInContext(asset('client-render.js').toString().replace('  main();', '  replaceDocument("");'), context);
    assert.deepEqual(document.body.nodes, banner ? [banner, 'layout'] : ['layout']);
  }
});

/** The renderer running over in-memory views, exposing the functions a test names. */
function rendererFor(payload, views, expose, extra = {}) {
  const host = new Map([['assets/liquid.browser.min.js', asset('liquid.browser.min.js')]]);
  const document = {
    getElementById: () => ({ textContent: JSON.stringify(payload) }),
    createElement: () => ({}),
    head: { appendChild(script) {
      runInContext(host.get(script.src.split('?')[0].slice(1)).toString(), context);
      script.onload();
    } },
    ...extra.document,
  };
  const context = createContext({ console, URLSearchParams, ...extra, document, fetch: async url => {
    const path = url.split('?')[0];
    const plugin = path.startsWith('/admin/plugins/') || path.includes('/pagefield/');
    return new Response(views[path], { status: views[path] === undefined ? 404 : 200, headers: plugin ? { 'x-cms-view-source': 'plugin' } : {} });
  } });
  context.window = context;
  runInContext(asset('client-render.js').toString().replace('  main();', `  Object.assign(globalThis, { ${expose} });`), context);
  return context;
}

test('a plugin template is never told the page nonce', async () => {
  const views = {
    '/admin/views/sections/core.liquid': '[{{ nonce }}]',
    '/admin/views/snippets/pagefield/map/basic.liquid': '[{{ nonce }}]',
    '/admin/plugins/example/views/sections/list.liquid': '[{{ nonce }}{{ section.settings.leak }}]',
    '/admin/plugins/example/views/templates/list.json': JSON.stringify({
      sections: { list: { type: 'list', settings: { leak: '{{ nonce }}' } } }, order: ['list'],
    }),
  };
  const { renderView, withViewBasePath } = rendererFor({ nonce: 'page-nonce' }, views, 'renderView, withViewBasePath');
  const data = { nonce: 'page-nonce', sectionComments: false };
  const plugin = path => withViewBasePath('/admin/plugins/example/views', () => renderView(path, { ...data }));

  assert.equal(await plugin('/sections/list.liquid'), '[]');
  assert.equal(await plugin('/templates/list.json'), '[]');
  // A field type a plugin contributes to the CMS's own editor.
  assert.equal(await renderView('/snippets/pagefield/map/basic.liquid', { ...data }), '[]');
  assert.equal(await renderView('/sections/core.liquid', { ...data }), '[page-nonce]');
});

/** Just enough of an element for the script rules: ordered attributes and text. */
class FakeScript {
  constructor(attributes = {}, textContent = '') { this.map = new Map(Object.entries(attributes)); this.textContent = textContent; }
  get attributes() { return [...this.map].map(([name, value]) => ({ name, value })); }
  getAttribute(name) { return this.map.get(name) ?? null; }
  setAttribute(name, value) { this.map.set(name, value); }
  removeAttribute(name) { this.map.delete(name); }
  hasAttribute(name) { return this.map.has(name); }
  remove() { this.removed = true; }
}

test('only scripts the CMS added run, whatever plugin HTML turns into', () => {
  const integrity = 'sha384-' + 'A'.repeat(64);
  const src = '/admin/plugins/example/assets/editor.js';
  const approved = new FakeScript({ src, 'data-mode': 'list', nonce: 'guess', integrity: 'sha384-plugin' }, 'inline()');
  const unapproved = new FakeScript({ src: '/admin/plugins/example/assets/other.js' });
  const ran = [];
  const template = {
    innerHTML: 'sanitized',
    content: { querySelectorAll: selector => selector === 'script' ? [approved, unapproved] : [] },
  };
  const { sanitizePluginHtml, executeScripts, withViewBasePath } = rendererFor({
    nonce: 'page-nonce', approvedPluginAssets: { example: [{ path: '/assets/editor.js', integrity, revision: 'v1' }] },
  }, {}, 'sanitizePluginHtml, executeScripts, withViewBasePath', {
    DOMParser: class { parseFromString() { return { querySelector: () => template }; } },
    document: { createElement: () => new FakeScript(), body: { appendChild: script => ran.push(script) } },
  });

  withViewBasePath('/admin/plugins/example/views', () => sanitizePluginHtml('<script src="' + src + '"></script>'));
  assert.equal(unapproved.removed, true);
  // The sanitized HTML is still plugin HTML, so it must not carry the nonce.
  assert.equal(approved.hasAttribute('nonce'), false);

  // What the browser finds after parsing the whole page again.
  approved.setAttribute('integrity', 'sha384-tampered');
  const core = new FakeScript({ nonce: 'page-nonce' }, 'core()');
  executeScripts({ querySelectorAll: () => [
    core,
    approved,
    new FakeScript({}, 'smuggled()'),
    new FakeScript({ nonce: 'guess' }, 'smuggled()'),
    new FakeScript({ src: '/admin/plugins/example/assets/other.js?r=v1' }),
    // An unclosed attribute that swallowed the CMS's next script tag, nonce and all.
    new FakeScript({ src: '//evil.example/x.js', x: '</div><script src=', nonce: 'page-nonce' }),
  ] });

  assert.deepEqual(ran.map(script => Object.fromEntries(script.map)), [
    { nonce: 'page-nonce' },
    { src: src + '?r=v1', 'data-mode': 'list', integrity, nonce: 'page-nonce' },
  ]);
  assert.deepEqual(ran.map(script => script.textContent), ['core()', '']);
});

test('without a page nonce no template script runs', () => {
  const ran = [];
  const { executeScripts } = rendererFor({ nonce: '' }, {}, 'executeScripts', {
    document: { createElement: () => new FakeScript(), body: { appendChild: script => ran.push(script) } },
  });
  executeScripts({ querySelectorAll: () => [new FakeScript({ nonce: '' }, 'smuggled()')] });
  assert.equal(ran.length, 0);
});
