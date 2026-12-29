import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Elem, Text, all, elems, loadRich, richSource, shape } from './rich-dom.ts';
import { inert } from '../src/newsideas.ts';

// The threat model of the markdown the renderer gained (web/app/rich.js): the page holds the token that approves and
// merges, and chat lines carry outside text from GitHub, web pages and mail. Nothing in a message is parsed as HTML, no
// link goes anywhere but http(s), nothing makes the page fetch, text made inert by inert() (src/newsideas.ts) stays
// inert, and pathological input renders quickly. Same fake document as the other rich-text tests (test/rich-dom.ts):
// it throws on innerHTML and the like, so whatever renders was built from elements and text nodes alone.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const SAFE_HREF = /^https?:\/\/[^\s<>"'`]+$/;
// the renderer's own elements, and the attributes each may carry: nothing else, whatever the text says
const TAGS = new Set(['a', 'blockquote', 'br', 'button', 'code', 'del', 'div', 'em', 'hr', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
const ATTRS: Record<string, string[]> = {
  a: ['href', 'rel', 'target'], blockquote: [], br: [], button: ['class', 'title', 'type'], code: [], del: [], div: ['class', 'tabindex'], em: [], hr: [], li: ['class'],
  ol: ['start'], p: ['class'], pre: ['tabindex'], span: ['class'], strong: [], table: [], tbody: [], td: ['class'], th: ['class'], thead: [], tr: [], ul: [],
};
const CLASSES = /^(codeblock|cb-h|cb-lang|btn xs cb-copy|h|h h[1-3]|tablebox|al-[lcr]|task|tk|tk done)$/;

/** Checks what a render built: only the renderer's tags and attributes, links only to http(s), no handler from the text. */
function holds(page: ReturnType<typeof loadRich>, text: string) {
  page.created.length = 0;
  const nodes = page.render(text);
  const label = JSON.stringify(text.length > 300 ? text.slice(0, 300) + '…' : text);
  for (const t of page.created) assert.ok(TAGS.has(t), `${label} made <${t}>`);
  for (const n of all(nodes)) {
    if (!(n instanceof Elem)) continue;
    for (const k of Object.keys(n.attrs)) assert.ok(ATTRS[n.tag]?.includes(k), `${label}: <${n.tag} ${k}=${n.attrs[k]}>`);
    if (n.attrs.class) assert.match(n.attrs.class, CLASSES, label);
    if (n.tag === 'a') { assert.match(n.attrs.href, SAFE_HREF, label); assert.equal(n.attrs.rel, 'noopener noreferrer', label); }
    if (n.attrs.tabindex !== undefined) assert.equal(n.attrs.tabindex, '0', label);
    assert.ok(Object.keys(n).every(k => !/^on/.test(k)) || n.attrs.class === 'btn xs cb-copy', `${label}: a handler on <${n.tag}>`);
  }
  return nodes;
}
const hrefs = (nodes: (Elem | Text)[]) => elems(nodes, 'a').map(a => a.attrs.href);

// ---------- XSS ----------

const HOSTILE = [
  '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<svg onload=alert(1)>', '<iframe src="javascript:alert(1)">', '<a href="javascript:alert(1)">x</a>',
  '<style>@import url(https://evil.example/x.css)</style>', '<link rel=stylesheet href=https://evil.example/x.css>', '&lt;script&gt;alert(1)&lt;/script&gt;', '&#60;img src=x onerror=alert(1)&#62;',
];
const SCHEMES = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', `data:image/svg+xml;${'base64'},PHN2Zy8+`, 'vbscript:msgbox(1)', 'file:///etc/passwd',
  '&#106;avascript:alert(1)', 'java\tscript:alert(1)', ' javascript:alert(1)', '//evil.example/x', 'blob:https://a.example/1', 'about:blank', 'mailto:z@evil.example', 'ftp://evil.example/x'];

test('HTML, script and entities in every new place come out as text: tables, marks, headings, task items, link labels and images', () => {
  const page = loadRich();
  for (const h of HOSTILE) {
    for (const text of [
      `| ${h} | b |\n|---|---|\n| ${h} | **${h}** |`, `*${h}* _${h}_ ~~${h}~~ ***${h}***`, `# ${h}\n## ${h}`, `- [ ] ${h}\n- [x] ${h}`,
      `[${h}](https://ok.example/a)`, `![${h}](https://ok.example/i.png)`, `<${h}>`, `\\${h}`, `> | ${h} |\n> |---|`,
    ]) {
      const nodes = holds(page, text);
      // the hostile words are on the page as words, whole
      const words = all(nodes).filter((n): n is Text => n instanceof Text).map(n => n.data).join('');
      assert.ok(words.includes(h.replace(/\\/g, '')) || words.includes(h.slice(1)), `${JSON.stringify(text)} lost ${h}`);
    }
  }
});

test('javascript:, data:, vbscript:, file: and every other scheme never become links: not in [label](…), <…>, images or table cells', () => {
  const page = loadRich();
  for (const s of SCHEMES) {
    for (const text of [`[click](${s})`, `[click](${s} "t")`, `<${s}>`, `![img](${s})`, `| [c](${s}) | <${s}> |\n|---|---|\n| ![i](${s}) | ${s} |`, `**[b](${s})**`, `[a](<${s}>)`, `[a](https://ok.example)(${s})`]) {
      const nodes = holds(page, text);
      for (const href of hrefs(nodes)) assert.ok(!/script|data:|about:|file:|blob:|mailto:|ftp:/i.test(href), `${text} → ${href}`);
    }
  }
  // a link whose address only starts like http(s) is cut where it stops being an address, never the other way round
  assert.deepEqual(hrefs(holds(page, '[x](https://ok.example/"onmouseover=alert(1)) <https://ok.example/"x> https://ok.example/<img>')), ['https://ok.example/', 'https://ok.example/', 'https://ok.example/']);
});

test("the renderer's source never parses HTML, and the dock's streaming draws through it", () => {
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser', 'createContextualFragment', 'srcdoc', 'eval(', 'Function(', '.style', 'createElement(\'img', 'new Image']) {
    assert.ok(!richSource.includes(sink), `rich.js: ${sink}`);
  }
  const dock = read('../web/app/dock.js');
  assert.doesNotMatch(dock, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser/);
  assert.match(dock, /richStream\(body, t\.text\)/, 'the reply under way is drawn by the renderer');
  assert.match(dock, /if \(node\) richStream\(node, t\.text, \{ scroller: box \}\); else renderDock\(\);/, 'and so is each piece of it that streams in');
});

// ---------- inert() and escapes ----------

test('text made inert by inert() stays inert: no link, autolink, image or bare link comes back once escapes render', () => {
  const page = loadRich({ dashboard: true });
  for (const outside of [
    '[label](https://evil.example)', '![i](https://evil.example/i.png)', '<https://evil.example>', 'https://evil.example', 'HTTPS://EVIL.EXAMPLE/x', 'docs_https://evil.example',
    '[a](https://ok.example) **[b](http://evil.example)**', '| [x](https://evil.example) | <https://evil.example> |\n|---|---|\n| ![i](https://evil.example) | https://evil.example |',
    '*[x](https://evil.example)*', '\\[x](https://evil.example)', '\\\\[x](https://evil.example)', '[x]\\(https://evil.example)', 'ftp://evil.example', 'http://evil.example/a_b_c',
  ]) {
    const made = inert(outside);
    assert.deepEqual(hrefs(holds(page, made)), [], `${outside} → ${made}`);
  }
  // the brief's own two: escaped, they are words, never links
  for (const text of ['\\[label\\](https\\://evil.example)', 'https\\://evil.example']) {
    const nodes = holds(page, text);
    assert.deepEqual(hrefs(nodes), [], text);
    assert.equal(nodes[0].textContent, text.replace(/\\/g, ''), 'shown without the backslashes');
  }
});

test('fuzz: outside text through inert() never draws a link, whatever markdown it carries', () => {
  const page = loadRich({ dashboard: true });
  const parts = ['[', ']', '(', ')', '!', '<', '>', '|', '*', '_', '~~', '`', '\\', '\\\\', ' ', '\n', '-', ':', '/', '#', '> ', '- [ ] ', '|---|', 'https://evil.example/a', 'http://evil.example', 'HTTPS://', 'https:/\\/evil.example',
    'ftp://x', 'evil.example', 'javascript:alert(1)', '<script>', '&#58;', '%3A', 'docs_', 'x', '😀'];
  let seed = 45;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let i = 0; i < 4000; i++) {
    const outside = Array.from({ length: 1 + rnd(30) }, () => parts[rnd(parts.length)]).join('');
    assert.deepEqual(hrefs(holds(page, inert(outside))), [], JSON.stringify(outside));
  }
});

test('an escaped pipe never splits a cell, an escaped star never opens emphasis, and an escaped backtick never opens code', () => {
  const page = loadRich();
  const [t] = elems(holds(page, '| a \\| b | c |\n|---|---|\n| \\*x\\* | \\`y\\` |'), 'table');
  assert.deepEqual(elems([t], 'tr').map(tr => tr.children.map(c => c.textContent)), [['a | b', 'c'], ['*x*', '`y`']]);
  assert.deepEqual(elems([t], 'em').length + elems([t], 'code').length, 0);
  // and a row whose only pipes are escaped is no row
  assert.equal(elems(holds(page, '| a |\n|---|\n\\| b \\|'), 'td').length, 0);
});

// ---------- no outside request ----------

test('nothing in a message makes the page fetch: no image, frame, media, style or link element, and no src or style', () => {
  const page = loadRich();
  const fetchers = ['img', 'image', 'iframe', 'frame', 'object', 'embed', 'video', 'audio', 'source', 'picture', 'link', 'style', 'script', 'svg', 'input', 'meta', 'base', 'form'];
  for (const text of ['![a](https://evil.example/a.png)', '![](https://evil.example/b.png)', '[![c](https://evil.example/c.png)](https://ok.example)', '<img src=https://evil.example/d.png>',
    '| ![e](https://evil.example/e.png) |\n|---|', '<https://evil.example/f.png>', '- [x] ![g](https://evil.example/g.png)', '<style>body{background:url(https://evil.example/h)}</style>']) {
    const nodes = holds(page, text);
    for (const t of page.created) assert.ok(!fetchers.includes(t), `${text} made <${t}>`);
    for (const n of all(nodes)) if (n instanceof Elem) for (const k of ['src', 'srcset', 'style', 'background', 'poster', 'data', 'action']) assert.equal(n.attrs[k], undefined, `${text}: ${k}`);
  }
  for (const f of ['../web/app.css', '../web/phone/app.css'].filter(x => existsSync(new URL(x, import.meta.url)))) {
    const css = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
    const mine = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => /\.rt\b|\.tablebox|\.rt-caret|\.tk\b/.test(m[1]));
    assert.ok(mine.length > 5, f);
    for (const m of mine) assert.doesNotMatch(m[2], /url\(|@import|image-set/, `${f}: ${m[1].trim()}`);
  }
});

// ---------- denial of service ----------

/** How long one render of `text` takes, with its plain-text preview, in ms. */
function timed(page: ReturnType<typeof loadRich>, text: string) {
  const t0 = performance.now();
  const nodes = page.render(text);
  page.plainText?.(text);
  return { ms: performance.now() - t0, nodes };
}
/** The deepest chain of elements under the nodes. */
function depth(nodes: (Elem | Text)[]) {
  let most = 0;
  const stack: [Elem | Text, number][] = nodes.map(n => [n, 1]);
  while (stack.length) { const [n, d] = stack.pop()!; if (n instanceof Elem) { most = Math.max(most, d); for (const c of n.children) stack.push([c, d + 1]); } }
  return most;
}
const MB = 1_000_000;
// generous bounds, so a busy machine running every test file at once doesn't trip them: alone, the slowest of these
// renders (a 1 MB line of *a, 250,000 marks) takes about a second and most take tens of ms, while a walk that went
// quadratic would take minutes
const BOUND = 5000, BOUND_MB = 10_000;

test('a 1 MB line of words, of marks, or of any one special character renders in near-linear time', () => {
  const page = loadRich({ dashboard: true });
  const fill = (unit: string) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  for (const unit of ['word ', 'h', '*', '_', '~', '`', '\\', '[', ']', '<', '!', '|', '**a** _b_ `c` [d](https://e.example/f) ~~g~~ | ', '*a', 'a*', '_a ', '[a](', '](https://a.example)', '<https://a.example/', 'https://a.example/', '\\*', '``a`', '!['] ) {
    const { ms } = timed(page, fill(unit));
    assert.ok(ms < BOUND_MB, `1 MB of ${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
  }
});

test('50k asterisks or underscores, 10k pipes and deeply nested emphasis render quickly, and nesting is capped', () => {
  const page = loadRich({ dashboard: true });
  const cases = [
    '*'.repeat(50_000), '_'.repeat(50_000), '* '.repeat(50_000), '_ '.repeat(50_000), '*a'.repeat(50_000), 'a_'.repeat(50_000), '**a '.repeat(25_000),
    '|'.repeat(10_000), '|'.repeat(10_000) + '\n' + '|-'.repeat(10_000) + '|', '| a '.repeat(10_000) + '|\n' + '|---'.repeat(10_000) + '|\n' + '| b '.repeat(10_000) + '|',
    '*'.repeat(25_000) + 'x' + '*'.repeat(25_000), '*_'.repeat(20_000) + 'x' + '_*'.repeat(20_000), '~~'.repeat(20_000) + 'x' + '~~'.repeat(20_000),
    '*a _a '.repeat(10_000) + 'x' + ' a_ a*'.repeat(10_000), '*a**'.repeat(30_000), '_a__'.repeat(30_000), '~~a'.repeat(30_000),
    '***a'.repeat(15_000) + '*'.repeat(15_000), '*a **b '.repeat(10_000) + '***'.repeat(10_000), '_a __b '.repeat(10_000) + '___'.repeat(10_000),
    '['.repeat(20_000) + 'x' + '](https://a.example)'.repeat(20_000), '![['.repeat(10_000) + '](https://a.example)'.repeat(10_000),
  ];
  for (const text of cases) {
    const { ms, nodes } = timed(page, text);
    assert.ok(ms < BOUND, `${JSON.stringify(text.slice(0, 24))}… took ${Math.round(ms)} ms`);
    assert.ok(depth(nodes) < 40, `${JSON.stringify(text.slice(0, 24))}…: elements ${depth(nodes)} deep`);
  }
  // nested marks past the cap are still all there, as the characters they were written with
  const deep = page.render('*'.repeat(100) + 'x' + '*'.repeat(100));
  assert.equal(deep[0].textContent.replace(/\*/g, '').trim(), 'x');
  assert.ok(depth(deep) < 40);
});

test('200,000 short blocks are drawn as 200,000 blocks, more than one call takes as arguments, and never as the fallback', () => {
  const page = loadRich({ dashboard: true });
  const errors: unknown[] = [];
  page.sandbox.console = { error: (...a: unknown[]) => errors.push(a) };
  const top = (nodes: (Elem | Text)[], tag: string) => nodes.filter(n => n instanceof Elem && n.tag === tag).length;
  for (const [text, tag, n] of [['a\n\n'.repeat(200_000), 'p', 200_000], ['---\n'.repeat(200_000), 'hr', 200_000], ['# a\n'.repeat(200_000), 'p', 200_000], ['>a\nb\n'.repeat(100_000), 'blockquote', 100_000]] as const) {
    const { ms, nodes } = timed(page, text);
    assert.ok(ms < BOUND_MB, `${JSON.stringify(text.slice(0, 8))}… took ${Math.round(ms)} ms`);
    assert.equal(top(nodes, tag), n, JSON.stringify(text.slice(0, 8)));
  }
  // and inside one quote
  const [quote] = page.render('>a\n>\n'.repeat(200_000)) as Elem[];
  assert.equal(quote.tag, 'blockquote');
  assert.equal(quote.children.length, 200_000);
  assert.deepEqual(errors, [], 'none of it fell back to plain text');
});

test('a message the renderer can’t draw is shown as written and logged, so one message never stops a page drawing the rest', () => {
  const page = loadRich();
  const errors: unknown[] = [];
  page.sandbox.console = { error: (...a: unknown[]) => errors.push(a) };
  const make = page.doc.createElement;
  // whatever goes wrong inside, as running out of stack once did
  page.doc.createElement = (tag: string) => { if (tag === 'table') throw new RangeError('Maximum call stack size exceeded'); return make(tag); };
  const text = 'Costs:\n| a | b |\n|---|---|\n| **1** | <https://a.example> |';
  try {
    assert.deepEqual(page.render(text).map(shape), [['p', text]], 'the words as written, as text');
    assert.equal(errors.length, 1, 'and the console says so');
  } finally { page.doc.createElement = make; }
  assert.equal(elems(page.render(text), 'table').length, 1, 'the next draw is as ever');
});

test('a 5,000-row table and a 200-column table render as tables in near-linear time; past the cell budget the rest stays text', () => {
  const page = loadRich({ dashboard: true });
  const rows = (n: number, cols: number) => Array.from({ length: n }, (_, i) => '| ' + Array.from({ length: cols }, (_, c) => `r${i}c${c} **${c}**`).join(' | ') + ' |').join('\n');
  const table = (cols: number, n: number) => `| ${Array.from({ length: cols }, (_, c) => `h${c}`).join(' | ')} |\n|${'---|'.repeat(cols)}\n${rows(n, cols)}`;
  let { ms, nodes } = timed(page, table(4, 5000));
  assert.ok(ms < BOUND, `5,000 rows took ${Math.round(ms)} ms`);
  assert.equal(elems(nodes, 'tr').length, 5001);
  ({ ms, nodes } = timed(page, table(200, 50)));
  assert.ok(ms < BOUND, `200 columns took ${Math.round(ms)} ms`);
  assert.equal(elems(nodes, 'th').length, 200);
  assert.equal(elems(nodes, 'td').length, 200 * 50);
  // far more than any reply: a 200-column, 1,000-row table stops being a table at its cell budget, and nothing is lost
  ({ ms, nodes } = timed(page, table(200, 1000)));
  assert.ok(ms < BOUND_MB, `200 × 1,000 took ${Math.round(ms)} ms`);
  const cells = elems(nodes, 'td').length;
  assert.ok(cells > 0 && cells <= 50_000, `${cells} cells drawn`);
  assert.ok(all(nodes).some(n => n instanceof Text && n.data.includes('r999c199')), 'the last row is still on the page, as text');
  // a table wider than the column cap is text
  assert.equal(elems(page.render(table(300, 2)), 'table').length, 0);
});

// ---------- layout ----------

test('a wide table or a 2,000-character cell scrolls inside its box: the dock and every panel stay their width', () => {
  // a grid column sized auto or 1fr grows to its widest content; the box that scrolls, with min-width: 0 on the way to
  // it, keeps that content inside. The dock's messages hide what still overflows, and its composer is outside them.
  const page = loadRich();
  const [box] = holds(page, `| a | b |\n|---|---|\n| ${'x'.repeat(2000)} | y |`) as Elem[];
  assert.equal(box.attrs.class, 'tablebox');
  assert.equal(box.attrs.tabindex, '0', 'the keyboard can scroll it');
  const rules = (css: string, sel: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].split(',').map(s => s.trim()).includes(sel)).map(m => m[2]).join(';');
  for (const f of ['../web/app.css', '../web/phone/app.css'].filter(x => existsSync(new URL(x, import.meta.url)))) {
    const css = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(rules(css, '.rt .tablebox'), /overflow-x: auto/, f);
    assert.match(rules(css, '.rt .tablebox'), /max-width: 100%/, f);
    assert.match(rules(css, '.rt .tablebox'), /min-width: 0/, f);
    assert.doesNotMatch(rules(css, '.rt .tablebox'), /display: (inline-)?(grid|flex)/, f);
  }
  const app = read('../web/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(rules(app, '.msgs'), /overflow-x: hidden/);
  assert.match(rules(app, '.m'), /min-width: 0/);
  assert.match(rules(app, '.dock-say'), /flex: none/, 'the composer keeps its height whatever the messages hold');
});
