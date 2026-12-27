// Builds the HTML page of a protocol from its Markdown in docs/, which stays the source.
// Usage: node tools/build-plugin-protocol.mjs [plugin-protocol | cms-core-protocol | cms-publish-protocol | cms-features-protocol] [zh-hk]
// With zh-hk it builds the Traditional Chinese page from docs/zh-hk/.
import { readFileSync, writeFileSync } from 'node:fs';
import { Marked } from 'marked';

const name = process.argv[2] ?? 'plugin-protocol';
const zh = process.argv[3] === 'zh-hk';
const root = new URL(zh ? '../docs/zh-hk/' : '../docs/', import.meta.url);
const t = (english, chinese) => (zh ? chinese : english);
const doc = {
  'plugin-protocol': {
    title: 'CMS Plugin Protocol',
    heading: 'CMS Plugin <span>Protocol</span>',
    search: 'Technical specification of the HTTP protocol between a content management system and its plugins: manifest, authentication, enrollment, host API, hooks, publishing and admin UI. Developers read it to build a compatible CMS or plugin.',
    reference: 'Reference host: Worker CMS. Reference plugin SDK: <code>@lionrockjs/worker-cms-plugin</code>',
    zh: {
      title: 'CMS 插件協定',
      heading: 'CMS 插件<span>協定</span>',
      search: '內容管理系統與其插件之間 HTTP 協定的技術規格：manifest、身分驗證、登記、主機 API、hook、發佈及後台介面。供開發者建立相容的 CMS 或插件。',
      reference: '參考主機：Worker CMS。參考插件 SDK：<code>@lionrockjs/worker-cms-plugin</code>',
    },
  },
  'cms-core-protocol': {
    title: 'CMS Core Protocol',
    heading: 'CMS Core <span>Protocol</span>',
    search: 'Technical specification of the content model of a content management system: pages, structured content, blueprints, merge rules, content types, tags, languages, roles and page lifecycle, with test vectors. Developers read it to build a compatible CMS.',
    reference: 'Reference CMS: Worker CMS',
    zh: {
      title: 'CMS 核心協定',
      heading: 'CMS 核心<span>協定</span>',
      search: '內容管理系統內容模型的技術規格：頁面、結構化內容、blueprint、合併規則、內容類型、標籤、語言、角色及頁面生命週期，並附測試向量。供開發者建立相容的 CMS。',
      reference: '參考 CMS：Worker CMS',
    },
  },
  'cms-publish-protocol': {
    title: 'CMS Publish Protocol',
    heading: 'CMS Publish <span>Protocol</span>',
    search: 'Technical specification of how a content management system publishes pages to a database or files, how public sites read them, and how sites send submissions back, with test vectors. Developers read it to build a compatible CMS or website.',
    reference: 'Reference CMS: Worker CMS',
    zh: {
      title: 'CMS 發佈協定',
      heading: 'CMS 發佈<span>協定</span>',
      search: '內容管理系統如何把頁面發佈至資料庫或檔案、公開網站如何讀取，以及網站如何送回提交內容的技術規格，並附測試向量。供開發者建立相容的 CMS 或網站。',
      reference: '參考 CMS：Worker CMS',
    },
  },
  'cms-features-protocol': {
    title: 'CMS Features Protocol',
    heading: 'CMS Features <span>Protocol</span>',
    search: 'Technical specification of the optional features of a content management system: media files, search, interface languages, credits, background work, the settings file and the audit log, with test vectors. Developers read it to build a compatible CMS.',
    reference: 'Reference CMS: Worker CMS',
    zh: {
      title: 'CMS 功能協定',
      heading: 'CMS 功能<span>協定</span>',
      search: '內容管理系統選用功能的技術規格：媒體檔案、搜尋、介面語言、點數、背景工作、設定檔及審計日誌，並附測試向量。供開發者建立相容的 CMS。',
      reference: '參考 CMS：Worker CMS',
    },
  },
}[name];
if (!doc) throw new Error(`Unknown protocol ${name}`);
if (zh) Object.assign(doc, doc.zh);
const source = readFileSync(new URL(`${name}.md`, root), 'utf8');

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fail = (message) => { throw new Error(message); };
// Same anchors as GitHub gives the Markdown headings.
const slug = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');

// Code colours: strings and values blue, keys and keywords orange, comments muted.
const TOKEN = /(\/\/.*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)(?=(\s*:)?)|\b(const|let|for|of|if|return|function|async|await|export|default|new|continue)\b|\b(true|false|null|\d+)\b/g;
const paint = (text) => {
  let out = '';
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    const kind = m[1] ? 'c' : m[3] || m[4] ? 'k' : 's';
    out += `${esc(text.slice(at, m.index))}<i class="${kind}">${esc(m[0])}</i>`;
    at = m.index + m[0].length;
  }
  return out + esc(text.slice(at));
};
// Section numbers take the quieter second tone, like headings on 0xcms.com.
const tone = (html) => html.replace(/^(\d+(?:\.\d+|\.)|Appendix \w:|附錄 \w：)/, '<span class="n">$1</span>');

// ── The two ASCII drawings become figures ──
const lane = (dir, path, note) => `<li class="${dir}"><code>${esc(path)}</code> <span>${note}</span></li>`;
const architecture = `<figure class="arch" id="diagram" aria-label="${t('Calls between the host and the plugin', '主機與插件之間的呼叫')}">
<div class="host"><b>${t('Host', '主機')}</b><span>${t('The CMS. Owns content, users and approvals.', '即 CMS。擁有內容、使用者及批准。')}</span></div>
<ul>
${lane('to', 'GET /__plugin/manifest', t('Public', '公開'))}
${lane('to', 'POST /__plugin/hooks/*', t('Secret', '需要密鑰'))}
${lane('to', 'POST /__plugin/publish/*', t('Secret', '需要密鑰'))}
${lane('to', 'ANY /__plugin/admin/*', t('Secret', '需要密鑰'))}
${lane('from', 'ANY /__cms/*', t('Secret', '需要密鑰'))}
</ul>
<div class="plug"><b>${t('Plugin', '插件')}</b><span>${t('A separate HTTPS service that extends it.', '擴充主機功能的獨立 HTTPS 服務。')}</span></div>
</figure>`;

const steps = [
  ['a-h', t('Connect', '連接')],
  ['h', t('Create the ticket, store only its hash', '建立票據，只儲存其雜湊值')],
  ['h-p', '<code>POST /__plugin<wbr>/tenants<wbr>/enroll</code> <code>{ tenant, plugin_id, ticket }</code>'],
  ['p', t('Validate the tenant origin', '驗證租戶的 origin')],
  ['p-h', '<code>POST /__cms<wbr>/tenant<wbr>/claim</code> <code>{ ticket, plugin_id }</code>'],
  ['h', t('Consume the ticket', '使用票據')],
  ['h-p', '<code>{ tenant, cms_url, secret }</code>'],
  ['p', t('Verify, then store', '核實後儲存')],
  ['p-h', '<code>200 { ok: true, ... }</code>'],
];
const names = { a: t('Admin', '管理員'), h: t('Host', '主機'), p: t('Plugin', '插件') };
const who = (at) => at.split('-').map((k) => names[k]).join(t(' to ', '至'));
const enrollment = `<figure class="seq" aria-label="${t('Enrollment sequence', '登記次序')}">
<div class="heads" aria-hidden="true"><b>${names.a}</b><b>${names.h}</b><b>${names.p}</b></div>
<ol>
${steps.map(([at, text]) => `<li class="${at}"><span class="sr">${who(at)}: </span><span>${text}</span></li>`).join('\n')}
</ol>
</figure>`;

// ── Markdown to HTML ──
const headings = [];
let architectureSeen = false;
let enrollmentSeen = false;
const md = new Marked({
  renderer: {
    heading({ tokens, depth, text }) {
      const id = slug(text);
      const html = this.parser.parseInline(tokens);
      headings.push({ depth, id, html, number: /^(\d+(?:\.\d+)?)/.exec(text)?.[1] });
      return `<h${depth} id="${id}"><a href="#${id}">${tone(html)}</a></h${depth}>\n`;
    },
    code({ text, lang }) {
      if (text.includes('|  HOST  |')) {
        architectureSeen = true;
        return t('<p>The <a href="#diagram">diagram at the top of this page</a> shows every call and which ones need the secret.</p>\n',
          '<p><a href="#diagram">本頁頂部的圖</a>顯示每種呼叫，以及哪些需要密鑰。</p>\n');
      }
      if (text.startsWith('Admin        Host')) {
        enrollmentSeen = true;
        return enrollment;
      }
      return `<div class="code"><pre tabindex="0"><code${lang ? ` class="${lang}"` : ''}>${lang ? paint(text) : esc(text)}</code></pre></div>\n`;
    },
    table({ header, rows }) {
      const labels = header.map((cell) => esc(cell.text.replace(/[`*]/g, '')));
      const cell = (tag, c, i) => `<${tag}${tag === 'td' ? ` data-l="${labels[i]}"` : ''}>${this.parser.parseInline(c.tokens)}</${tag}>`;
      const row = (tag, cells) => `<tr>${cells.map((c, i) => cell(tag, c, i)).join('')}</tr>`;
      return `<div class="scroll"><table class="${header.length > 2 ? 'stack' : 'pair'}"><thead>${row('th', header)}</thead>
<tbody>${rows.map((r) => row('td', r)).join('\n')}</tbody></table></div>\n`;
    },
    listitem(item) {
      if (!item.task) return false;
      const tokens = item.tokens.filter((t) => t.type !== 'checkbox');
      return `<li class="check">${this.parser.parse(tokens).replace(/<input[^>]*>\s*/g, '')}</li>\n`;
    },
    link({ href, tokens }) {
      const html = this.parser.parseInline(tokens);
      // The protocols link to each other. Links to other files in this repository would be
      // dead wherever the page is hosted.
      href = href.replace(/^((?:plugin|cms-core|cms-publish|cms-features)-protocol)\.md(?=#|$)/, '$1.html');
      if (/^(?:plugin|cms-core|cms-publish|cms-features)-protocol\.html/.test(href)) return `<a href="${esc(href)}">${html}</a>`;
      return href.startsWith('#') || /^https?:/.test(href) ? `<a href="${esc(href)}">${html}</a>` : `<code>${html}</code>`;
    },
  },
});

const [intro, rest] = source.split(/^## (?:Contents|目錄)$/m);
const bodyMd = rest.slice(rest.indexOf('\n---\n') + 5);
const abstract = intro.slice(intro.indexOf(t('This document specifies', '本文件規定')));
let body = md.parse(bodyMd);
if (name === 'plugin-protocol' && (!architectureSeen || !enrollmentSeen)) fail('A drawing in the Markdown changed; update its figure here.');

// ── Section numbers in prose become links ──
const byNumber = new Map(headings.filter((h) => h.number).map((h) => [h.number, h.id]));
const ref = (n) => (byNumber.has(n) ? `<a href="#${byNumber.get(n)}">${n}</a>` : fail(`No section ${n}`));
const refs = (list) => list.replace(/\d+(?:\.\d+)?/g, ref);
body = body
  .split(/(<pre[\s\S]*?<\/pre>|<h\d[\s\S]*?<\/h\d>|<code>[\s\S]*?<\/code>|<a [\s\S]*?<\/a>)/)
  .map((part, i) => (i % 2 ? part : part
    .replace(/(<td data-l="(?:Section|章節)">)([\d., ]+)(<\/td>)/g, (_, a, n, b) => a + refs(n) + b)
    .replace(/\b(sections?\s+|see\s+)(\d+(?:\.\d+)?)\b/g, (_, a, n) => a + ref(n))
    .replace(/\b(in\s+)(\d+\.\d+)\b/g, (_, a, n) => a + ref(n))
    .replace(/\((\d{1,2}(?:\.\d+)?(?:, \d{1,2}(?:\.\d+)?)*)\)/g, (_, n) => `(${refs(n)})`)
    .replace(/（(\d{1,2}(?:\.\d+)?(?:, \d{1,2}(?:\.\d+)?)*)）/g, (_, n) => `（${refs(n)}）`)
    .replace(/第 (\d+(?:\.\d+)?)((?:、| 及 | 或 | 至 )\d+(?:\.\d+)?)* 節|見 \d+(?:\.\d+)?|(?<=[\u4e00-\u9fff] |：)\d+\.\d+(?= [\u4e00-\u9fff]|[，。：])/g, (m) => refs(m))))
  .join('');

const top = headings.filter((h) => h.depth === 2);
const nav = top.map((h) => {
  const end = headings.findIndex((x, i) => i > headings.indexOf(h) && x.depth === 2);
  const subs = headings.slice(headings.indexOf(h) + 1, end < 0 ? undefined : end).filter((x) => x.depth === 3);
  const link = (x) => `<a href="#${x.id}">${tone(x.html)}</a>`;
  return `<li>${link(h)}${subs.length ? `<ul>${subs.map((s) => `<li>${link(s)}</li>`).join('')}</ul>` : ''}</li>`;
}).join('\n');

const version = /\*\*(?:Version:|版本：)\*\* (.+)/.exec(intro)?.[1] ?? fail('No version line');
const status = /\*\*(?:Status:|狀態：)\*\* (.+)/.exec(intro)?.[1] ?? fail('No status line');

const css = `
/* Colours, fonts and panel styles are those of 0xcms.com (theme.css there). */
:root{color-scheme:dark;--bg:#0e0e0e;--ink:#ecefe6;--text:#c8cbc3;--muted:#9a9f93;--line:rgb(236 239 230/.09);--line2:rgb(236 239 230/.2);--panel:rgb(236 239 230/.018);--orange:#ff7b00;--blue:#3da1ff;
--sans:"Barlow",ui-sans-serif,system-ui,sans-serif;--head:"Barlow Condensed","Arial Narrow",ui-sans-serif,system-ui,sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;--gut:max(20px,2.5vw)}
*{box-sizing:border-box;min-width:0}
html{scroll-padding-top:88px;scrollbar-color:#2a2a29 var(--bg);background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.65 var(--sans);-webkit-font-smoothing:antialiased;overflow-x:clip}
::selection{background:var(--orange);color:var(--bg)}
a{color:var(--orange);text-decoration:underline;text-decoration-color:rgb(255 123 0/.4);text-underline-offset:3px}a:hover{text-decoration-color:currentColor}
:focus-visible{outline:2px solid var(--orange);outline-offset:3px}
strong,em{color:var(--ink)}strong{font-weight:600}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
h1,h2{font-family:var(--head);font-weight:400;letter-spacing:-.04em;color:var(--ink);text-wrap:balance;margin:0}
h1{font-size:clamp(60px,9vw,104px);line-height:1}h1 span{display:block;color:var(--muted)}
h2{font-size:clamp(42px,5vw,60px);line-height:1.05;margin-top:104px}
h3{font:500 27px/1.2 var(--head);letter-spacing:-.01em;color:var(--ink);margin:56px 0 0}
h2 a,h3 a{color:inherit;text-decoration:none}h2 a:hover,h3 a:hover{color:var(--orange)}
.n{color:var(--muted)}h3 code{font-size:.72em;font-weight:500}
code,pre{font-family:var(--mono)}code{font-size:.85em;color:var(--ink);overflow-wrap:anywhere}
.bar{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:28px;min-height:68px;padding:0 var(--gut);background:rgb(14 14 14/.86);backdrop-filter:blur(12px);border-bottom:1px solid var(--line);font:14px var(--mono)}
.bar a{color:var(--muted);text-decoration:none;flex:none;padding:12px 0}.bar a:hover,.bar [aria-current]{color:var(--orange)}
.bar .logo{display:flex;align-items:center;gap:10px;font-weight:700;font-size:16px;color:var(--ink)}.logo i{display:grid;place-items:center;width:36px;height:36px;border-radius:6px;border:1px solid rgb(154 159 147/.4);background:rgb(255 123 0/.12);color:var(--orange);font:700 13px var(--mono)}.logo span span{color:var(--muted)}
.bar div{display:flex;gap:30px;overflow-x:auto}
header{position:relative;isolation:isolate;padding:clamp(48px,7vw,96px) var(--gut) 0}
header>*{max-width:1216px;margin-inline:auto}
header::before{content:"";position:absolute;inset:0;z-index:-2;background:radial-gradient(rgb(236 239 230/.1) 1px,transparent 1px) 0 0/22px 22px;mask-image:radial-gradient(ellipse 80% 70% at 50% 0,#000 40%,transparent)}
#net{position:absolute;inset:0;width:100%;height:100%;max-width:none;z-index:-1;pointer-events:none}
.intro .pill{display:inline-flex;align-items:center;gap:9px;margin:0 0 26px;padding:6px 16px;border:1px solid var(--line);border-radius:99px;background:var(--bg);color:var(--blue);font:13px/1.4 var(--mono)}.pill::before{content:"";width:8px;height:8px;border-radius:9px;background:var(--blue)}
.intro{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:28px 64px;align-items:end}
.intro p{margin:0;font-size:18px;color:var(--text)}.intro .meta{margin-top:18px;font:13px/1.8 var(--mono);color:var(--muted)}.meta code{font-size:1em;color:var(--ink)}
.arch{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.7fr) minmax(0,1fr);align-items:center;margin-top:clamp(36px,5vw,64px);padding:clamp(20px,3vw,40px);border:1px solid var(--line);border-radius:10px;background:rgb(18 18 18/.9)}
.arch>div{align-self:stretch;display:flex;flex-direction:column;justify-content:center;gap:8px;padding:24px;border:1px solid;border-radius:8px;text-align:center;font:14px/1.7 var(--mono);color:var(--text)}
.arch b{font:400 clamp(40px,5vw,60px)/1 var(--head);letter-spacing:-.03em}
.host{border-color:rgb(61 161 255/.5)!important;background:rgb(61 161 255/.07)}.host b{color:var(--blue)}
.plug{border-color:rgb(255 123 0/.5)!important;background:rgb(255 123 0/.08)}.plug b{color:var(--orange)}
.arch ul{list-style:none;margin:0;padding:0 14px}
.arch li{--c:var(--blue);position:relative;padding:9px 12px 13px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 12px;font:13px/1.6 var(--mono);color:var(--muted)}.arch li code{font-size:1em}
.arch .from{--c:var(--orange)}
.arch li::before,.seq [class*="-"]>span:last-child::before{content:"";position:absolute;left:0;right:8px;bottom:4px;height:2px;background:repeating-linear-gradient(90deg,var(--c) 0 6px,transparent 6px 11px);background-size:200% 100%}
.arch li::after,.seq [class*="-"]>span:last-child::after{content:"";position:absolute;right:0;bottom:0;border:5px solid transparent;border-left:8px solid var(--c);border-right:0}
.arch .from::before,.seq .p-h>span:last-child::before{left:8px;right:0}
.arch .from::after,.seq .p-h>span:last-child::after{right:auto;left:0;border:5px solid transparent;border-right:8px solid var(--c);border-left:0}
.page{display:grid;grid-template-columns:262px minmax(0,1fr);gap:64px;max-width:calc(1216px + 2*var(--gut));margin:auto;padding:0 var(--gut) 120px}
nav{position:sticky;top:68px;align-self:start;max-height:calc(100vh - 68px);overflow-y:auto;scrollbar-width:thin;margin-top:72px;padding:28px 4px 24px 1px;font-size:15px;line-height:1.35}
nav ul{list-style:none;margin:0;padding:0}nav a{display:block;padding:5px 0 5px 16px;text-decoration:none;color:var(--muted);border-left:1px solid var(--line2)}
nav a:hover{color:var(--ink)}nav [aria-current]{color:var(--orange);border-color:var(--orange)}nav .n{color:inherit}
nav ul ul{display:none;font-size:14px}nav ul ul a{padding-left:32px}nav .open>ul{display:block}nav code{font-size:.88em;color:inherit}
main>h2:first-child{margin-top:96px}
main>p,main>ul,main>ol{max-width:72ch}main li{margin:7px 0}main ul,main ol{padding-left:20px}main li::marker{color:var(--muted)}
.scroll{overflow-x:auto;margin:24px 0;border:1px solid var(--line);border-radius:10px;background:var(--panel)}
table{border-collapse:collapse;width:100%;font-size:15px;line-height:1.5}
th,td{text-align:left;vertical-align:top;padding:12px 18px;border-bottom:1px solid var(--line)}tr:last-child td{border-bottom:0}
th{font:500 13px/1.5 var(--mono);color:var(--muted);border-color:var(--line2)}.pair td:first-child{width:34%}td:first-child code{overflow-wrap:break-word}
.code{position:relative;margin:24px 0;border:1px solid var(--line);border-radius:10px;background:#121212;overflow:hidden}
pre{margin:0;padding:22px 24px;overflow-x:auto;font-size:15px;line-height:1.75;color:var(--muted)}pre code{overflow-wrap:normal;color:inherit;font-size:13.5px}
pre i{font-style:normal}.k{color:var(--orange)}.s{color:var(--blue)}
.code button{position:absolute;top:0;right:0;min-height:44px;padding:0 18px;border:0;background:#121212;color:var(--muted);font:13px var(--mono);cursor:pointer}.code button:hover{color:var(--orange)}
main .check{list-style:none;margin-left:-20px;padding-left:32px;position:relative}
.check::before{content:"";position:absolute;left:0;top:5px;width:16px;height:16px;border:1px solid var(--muted);border-radius:4px}
.seq{margin:24px 0;padding:18px 18px 22px;border:1px solid var(--line);border-radius:10px;background:#121212;font-size:15px;line-height:1.45}
.heads{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));text-align:center}
.heads b{justify-self:center;width:min(150px,92%);padding:9px 4px;border:1px solid var(--line2);border-radius:8px;font:500 15px var(--mono);color:var(--text)}.heads b:nth-child(2){border-color:rgb(61 161 255/.5);background:rgb(61 161 255/.07);color:var(--blue)}.heads b:nth-child(3){border-color:rgb(255 123 0/.5);background:rgb(255 123 0/.08);color:var(--orange)}
main .seq ol{list-style:none;margin:0;padding:10px 0 0;background:linear-gradient(var(--line2),var(--line2)) calc(100%/6) 0/1px 100% no-repeat,linear-gradient(var(--line2),var(--line2)) 50% 0/1px 100% no-repeat,linear-gradient(var(--line2),var(--line2)) calc(500%/6) 0/1px 100% no-repeat}
main .seq li{margin:0;padding:8px 0;display:grid;grid-template-columns:repeat(6,minmax(0,1fr));text-align:center}
.seq li>span:last-child{--c:var(--blue);background:#121212;padding:5px 8px;position:relative}.seq code{display:block}
.seq .h>span:last-child{grid-column:3/5}.seq .p>span:last-child{grid-column:5/7}.seq .a-h>span:last-child{grid-column:2/4;--c:var(--muted)}
.seq .h-p>span:last-child,.seq .p-h>span:last-child{grid-column:4/6}.seq .p-h>span:last-child{--c:var(--orange)}
.seq [class*="-"]>span:last-child{padding-bottom:16px;margin-inline:2px}
@media(max-width:940px){
.page{display:block}
nav{position:static;max-height:none;margin:36px calc(var(--gut)*-1) 0;padding:0;overflow-x:auto;border-block:1px solid var(--line);font:13px var(--mono)}
nav>ul{display:flex;gap:26px;padding:0 var(--gut);width:max-content}nav a{padding:15px 0;border:0;white-space:nowrap}nav .open>ul{display:none}nav [aria-current]{color:var(--muted)}main>h2:first-child{margin-top:56px}}
@media(max-width:760px){.intro{grid-template-columns:minmax(0,1fr)}
.arch{grid-template-columns:44px minmax(0,1fr) 44px;padding:12px}.arch>div{padding:0;align-items:center}.arch>div span{display:none}.arch b{writing-mode:vertical-rl;font-size:32px;letter-spacing:0}.host b{transform:rotate(180deg)}.arch ul{padding:0 6px}.arch li{padding-inline:8px;font-size:12px}}
@media(max-width:600px){.bar div{gap:20px;font-size:13px}.stack,.stack tbody{display:block}.stack thead{display:none}.stack tr{display:block;padding:12px 16px;border-bottom:1px solid var(--line)}.stack tr:last-child{border:0}
.stack td{display:flow-root;border:0;padding:3px 0 3px 7.2em}.stack td::before{content:attr(data-l);float:left;width:6.9em;margin-left:-7.2em;color:var(--muted)}
.stack td:empty{display:none}.pair td:first-child{width:42%}th,td{padding-inline:14px}h2{margin-top:80px}
.seq{padding-inline:6px}.seq,.seq code{font-size:13px}.seq li>span:last-child{padding-inline:2px}}
@media print{:root{color-scheme:light;--bg:#fff;--ink:#000;--text:#111;--muted:#555;--line:#ddd;--line2:#999;--orange:#a84f00;--blue:#0b5fa8}.bar,nav,.code button,#net,header::before{display:none}.page{display:block}.arch,.code,.seq,.code button,.seq li>span:last-child{background:#fff}h2,h3{break-after:avoid}tr,.seq{break-inside:avoid}pre{white-space:pre-wrap}}
${t('', `:root{--sans:"Barlow","PingFang HK","Microsoft JhengHei","Noto Sans HK",system-ui,sans-serif;--head:"Barlow Condensed","PingFang HK","Microsoft JhengHei","Noto Sans HK",system-ui,sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,"PingFang HK","Microsoft JhengHei","Noto Sans HK",monospace}
h1,h2,h3,.arch b{letter-spacing:0}em{font-style:normal}
`)}`;

const script = `{
const links=new Map([...document.querySelectorAll('nav a')].map(a=>[a.hash.slice(1),a]));
const heads=[...document.querySelectorAll('main h2,main h3')];
let current;
const mark=()=>{
  let now=heads[0];
  for(const h of heads){if(h.getBoundingClientRect().top>150)break;now=h;}
  if(now===current)return;
  current=now;
  document.querySelectorAll('nav [aria-current]').forEach(a=>a.removeAttribute('aria-current'));
  document.querySelectorAll('nav .open').forEach(li=>li.classList.remove('open'));
  const a=links.get(now.id),li=a.closest('nav>ul>li');
  a.setAttribute('aria-current','true');li.classList.add('open');
  const nav=a.closest('nav');
  if(nav.scrollHeight>nav.clientHeight+1&&getComputedStyle(nav).position==='sticky')nav.scrollTop=a.offsetTop-nav.clientHeight/2;
};
addEventListener('scroll',mark,{passive:true});mark();
for(const box of document.querySelectorAll('.code')){
  const b=document.createElement('button');b.type='button';b.textContent='${t('Copy', '複製')}';
  b.onclick=async()=>{
    try{await navigator.clipboard.writeText(box.querySelector('code').textContent);b.textContent='${t('Copied', '已複製')}'}
    catch{b.textContent='${t('Copy failed', '複製失敗')}'}
    setTimeout(()=>{b.textContent='${t('Copy', '複製')}'},1500);
  };
  box.append(b);
}
// The drifting network behind 0xcms.com, here only behind the page header.
const net=document.getElementById('net'),pen=net.getContext('2d'),still=matchMedia('(prefers-reduced-motion: reduce)');
let dots=[],w=0,h=0,shown=true,frame=0;
const draw=()=>{
  pen.clearRect(0,0,w,h);pen.lineWidth=1;
  for(const d of dots){d.x=(d.x+d.u+w)%w;d.y=(d.y+d.v+h)%h}
  dots.forEach((d,i)=>{
    for(const e of dots.slice(i+1)){const far=Math.hypot(d.x-e.x,d.y-e.y);if(far<130){pen.strokeStyle='rgb(236 239 230/'+(1-far/130)*.16+')';pen.beginPath();pen.moveTo(d.x,d.y);pen.lineTo(e.x,e.y);pen.stroke()}}
    pen.fillStyle=i%7?'rgb(236 239 230/.45)':'rgb(255 123 0/.8)';pen.fillRect(d.x-1.5,d.y-1.5,3,3);
  });
  frame=shown&&!still.matches?requestAnimationFrame(draw):0;
};
const size=()=>{
  const k=Math.min(devicePixelRatio||1,2);w=net.clientWidth;h=net.clientHeight;if(!w||!h)return;
  net.width=w*k;net.height=h*k;pen.setTransform(k,0,0,k,0,0);
  dots=Array.from({length:Math.min(80,Math.round(w*h/13000))},()=>({x:Math.random()*w,y:Math.random()*h,u:(Math.random()-.5)*.25,v:(Math.random()-.5)*.25}));
  cancelAnimationFrame(frame);draw();
};
const resized=new ResizeObserver(size);resized.observe(net);
const seen=new IntersectionObserver(([e])=>{shown=e.isIntersecting;cancelAnimationFrame(frame);if(shown&&w)draw()});seen.observe(net);
}`;

// The website has these three pages in Chinese; the others are in English only.
const bar = [
  [t('index.html', 'zh-hk/index.html'), t('Overview', '總覽')],
  [t('features.html', 'zh-hk/features.html'), t('Features', '功能')],
  [t('cms-update.html', 'zh-hk/cms-update.html'), t('Updates', '更新')],
  ['code-layers.html', t('Code layers', '程式碼分層')],
  ['folder-structure.html', t('Folder structure', '資料夾結構')],
  ['compliance-status.html', t('Compliance status', '合規狀況')],
  ...Object.entries({ 'cms-core-protocol': t('Core protocol', '核心協定'), 'cms-publish-protocol': t('Publish protocol', '發佈協定'), 'cms-features-protocol': t('Features protocol', '功能協定'), 'plugin-protocol': t('Plugin protocol', '插件協定') })
    .map(([n, label]) => [`${t('', 'zh-hk/')}${n}.html`, label, n === name]),
].map(([path, label, current]) => `<a href="https://0xcms.com/${path}"${current ? ' aria-current="page"' : ''}>${label}</a>`).join('');
const other = t(`<a href="https://0xcms.com/zh-hk/${name}.html" hreflang="zh-HK" lang="zh-HK">繁中</a>`, `<a href="https://0xcms.com/${name}.html" hreflang="en" lang="en">English</a>`);

const html = `<!DOCTYPE html>
<!-- Generated from ${zh ? 'zh-hk/' : ''}${name}.md by tools/build-plugin-protocol.mjs. Edit the Markdown, then rebuild. -->
<html lang="${t('en', 'zh-HK')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${doc.title}</title>
<link rel="alternate" hreflang="en" href="${t('', '../')}${name}.html">
<link rel="alternate" hreflang="zh-HK" href="${t('zh-hk/', '')}${name}.html">
<meta name="claude:search" content="${doc.search}${t(' A long, near-black reference page with orange and blue accents, a section menu, tables and code samples, like an RFC or API spec.', '')}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;600&family=Barlow+Condensed:wght@400;500&family=Geist+Mono:wght@400;500;700&display=swap">
<style>${css}</style>
</head>
<body>
<div class="bar"><a class="logo" href="https://0xcms.com/"><i>0x</i><span>0x<span>CMS</span></span></a>
<div>${bar}</div>${other}</div>
<header id="top">
<canvas id="net" aria-hidden="true"></canvas>
<div class="intro">
<div><p class="pill">${t('Version', '版本')} ${esc(version)}</p><h1>${doc.heading}</h1></div>
<div>${md.parse(abstract)}<p class="meta">${esc(status)}<br>${doc.reference}${t('', `<br>如與<a href="../${name}.html">英文版</a>有歧異，以英文版為準`)}</p></div></div>
${name === 'plugin-protocol' ? architecture : ''}
</header>
<div class="page">
<nav aria-label="${t('Contents', '目錄')}"><ul>
${nav}
</ul></nav>
<main>
${body}</main>
</div>
<script>${script}</script>
</body>
</html>
`;
writeFileSync(new URL(`${name}.html`, root), html);
console.log(`docs/${zh ? 'zh-hk/' : ''}${name}.html: ${headings.length} headings, ${html.length} characters`);
