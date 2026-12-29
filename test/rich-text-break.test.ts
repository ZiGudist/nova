import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { BLOCK, Elem, NONE, Text, all, blocks, byClass, elems, loadRich, richSource, shape, spans } from './rich-dom.ts';

// The tester's round on the shared renderer (web/app/rich.js): the pages that load it, fences in odd places, Copy's
// exact bytes on both of its paths, a round-trip fuzz of fenced code, and a long code line in a job's Result and a
// step's Report as thread.js builds them. Same fake document as rich-text.test.ts (test/rich-dom.ts).
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { render, doc, sandbox, timers } = loadRich();
const code = (text: string) => blocks(render(text)).map(b => [b.lang, b.code]);

// ---------- the pages that load it ----------

/** The classic scripts a page loads, in order, as paths under web/. */
const scriptsOf = (html: string, map: (src: string) => string) => [...html.matchAll(/<script src="\/([^"]+)"( defer)?><\/script>/g)].map(m => map(m[1]));
const DASHBOARD = scriptsOf(read('../web/index.html'), s => s);
/** rich.js's own functions: a page script that declared one again would quietly replace it. */
const RICH_FUNCTIONS = [...richSource.matchAll(/^(?:async\s+)?function\s+([\w$]+)/gm)].map(m => m[1]);

/** Every script of a page run in order in one global scope, with a browser that does nothing: what clashed. */
function loadPage(files: string[], extra: Record<string, string> = {}) {
  const any: any = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : any), apply: () => any, construct: () => any, set: () => true, has: () => true });
  const ctx = createContext({
    document: any, window: any, navigator: any, location: any, localStorage: any, sessionStorage: any, history: any, matchMedia: any, EventSource: any, ResizeObserver: any, IntersectionObserver: any, MutationObserver: any, Notification: any, Audio: any,
    fetch: () => new Promise(() => {}), AbortController, URL, URLSearchParams, setTimeout: () => 0, setInterval: () => 0, clearTimeout() {}, clearInterval() {}, requestAnimationFrame: () => 0,
    addEventListener() {}, removeEventListener() {}, innerWidth: 1300, innerHeight: 900, console: { log() {}, warn() {}, error() {} },
  });
  const syntax: string[] = [];
  let mine: Record<string, unknown> = {};
  const fnOf = (name: string) => runInContext(`typeof ${name} === 'function' ? ${name} : undefined`, ctx);
  for (const f of files) {
    const source = extra[f] ?? read(`../web/${f}`);
    // a page script may stop early in a browser that does nothing; a clash of names stops it before it starts
    try { runInContext(source, ctx, { filename: f }); } catch (e: any) { if (e?.name === 'SyntaxError') syntax.push(`${f}: ${e.message}`); }
    if (f === 'app/rich.js') mine = Object.fromEntries(RICH_FUNCTIONS.map(n => [n, fnOf(n)]));
  }
  const replaced = RICH_FUNCTIONS.filter(n => typeof mine[n] !== 'function' || fnOf(n) !== mine[n]);
  return { syntax, replaced };
}

test('the renderer shares one global scope with every script the dashboard loads, on the Mac and the phone alike, and no name clashes', () => {
  assert.ok(DASHBOARD.includes('app/rich.js') && DASHBOARD.indexOf('app/core.js') < DASHBOARD.indexOf('app/rich.js'), DASHBOARD.join(' '));
  // the phone listener serves this same page: there is no page of the phone's own
  assert.ok(!existsSync(new URL('../web/phone/index.html', import.meta.url)) && !existsSync(new URL('../web/phone/app.js', import.meta.url)));
  assert.ok(RICH_FUNCTIONS.includes('rich') && RICH_FUNCTIONS.length > 10, RICH_FUNCTIONS.join(' '));
  for (const [page, files] of [['dashboard', DASHBOARD]] as const) {
    const { syntax, replaced } = loadPage(files);
    assert.deepEqual(syntax, [], `${page}: a later script declared a name rich.js has (or the other way round), so it never ran`);
    assert.deepEqual(replaced, [], `${page}: a later script replaced rich.js's own functions`);
  }
  // and the check can see both kinds of clash
  assert.match(loadPage(['app/rich.js', 'x.js'], { 'x.js': 'const rtEl = 1;' }).syntax.join(), /already been declared/);
  assert.deepEqual(loadPage(['app/rich.js', 'x.js'], { 'x.js': 'function inline() {}' }).replaced, ['inline']);
});

// ---------- fences in odd places ----------

test('a fence that opens on a list item’s own line is a code block in that item, with no stray empty block after it', () => {
  // "1. ```bash" is a list item holding a fenced block (CommonMark): the code shows as code and Copy copies it.
  // Here the fence and the code came out as the item's words, and the closing fence opened an empty block instead.
  for (const [text, lang, body] of [
    ['1. ```bash\n   npm ci\n   ```\n2. Test.', 'bash', 'npm ci'],
    ['- ```\n  git status\n  ```', NONE, 'git status'],
    ['Steps:\n\n* ```sql\n  SELECT 1;\n  ```', 'sql', 'SELECT 1;'],
  ]) {
    const nodes = render(text);
    assert.deepEqual(blocks(nodes).map(b => [b.lang, b.code]), [[lang, body]], JSON.stringify(text));
    const words = all(elems(nodes, 'li')).filter((n): n is Text => n instanceof Text && !(n.parent instanceof Elem && n.parent.tag === 'code')).map(n => n.data).join('');
    assert.doesNotMatch(words, /```|~~~/, `${JSON.stringify(text)}: no fence shows as words`);
  }
});

// a list as the renderer builds it: each item's children
const ul = (...items: unknown[][]) => ['ul', ...items.map(c => ['li', ...c])];
const ol = (...items: unknown[][]) => ['ol', ...items.map(c => ['li', ...c])];

test('"- ```" with an indented body: the item’s indent comes off each line, never more than a line has, and the list goes on', () => {
  // the item's 2 come off; the code's own indent, its trailing spaces and its blank lines stay
  assert.deepEqual(render('- ```\n  if x:\n      y()\n\n  z  \n  ```\n- next').map(shape), [ul([BLOCK(null, 'if x:\n    y()\n\nz  ')], ['next'])]);
  // lines with less than the item's indent lose only what they have
  assert.deepEqual(code('1. ```\n   a\n  b\n c\nd\n\te\n   ```'), [[NONE, 'a\nb\nc\nd\ne']]);
});

test('a fence on an item’s own line with any marker, a language and words after it, or a longer fence holding a shorter one', () => {
  for (const [mk, w] of [['-', 2], ['*', 2], ['•', 2], ['1.', 3], ['1)', 3], ['10.', 4], ['-  ', 4]] as const) {
    const pad = ' '.repeat(w);
    assert.deepEqual(code(`${mk} \`\`\`sh title="x"\n${pad}ls\n${pad}  -la\n${pad}\`\`\``), [['sh', 'ls\n  -la']], mk);
    assert.deepEqual(code(`${mk} ~~~~md\n${pad}~~~\n${pad}x\n${pad}~~~~`), [['md', '~~~\nx']], mk);
    assert.deepEqual(code(`${mk} \`\`\`\`\n${pad}\`\`\`js\n${pad}x\n${pad}\`\`\`\n${pad}\`\`\`\``), [[NONE, '```js\nx\n```']], mk);
  }
  // an ordered list keeps its start
  assert.deepEqual(render('3) ```js\n   x()\n   ```\n4) y').map(shape), [['ol', { start: '3' }, ['li', BLOCK('js', 'x()')], ['li', 'y']]]);
});

test('a nested list item holding a fence on its own line: the nested item’s indent comes off, and both lists go on', () => {
  assert.deepEqual(render('1. Set up:\n   - ```sh\n     npm ci\n       --no-audit\n     ```\n   - done\n2. Test.').map(shape), [
    ol(['Set up:', ul([BLOCK('sh', 'npm ci\n  --no-audit')], ['done'])], ['Test.']),
  ]);
});

test('tab-indented items: the item’s indent is in columns, a tab reaching the next multiple of 4', () => {
  // a tab before the marker: the code under "\t- " may be indented with "\t  " or six spaces alike
  assert.deepEqual(render('- a\n\t- ```go\n\t  fmt.Println("hi")\n\t    x\n\t  ```\n- b').map(shape), [ul(['a', ul([BLOCK('go', 'fmt.Println("hi")\n  x')])], ['b'])]);
  assert.deepEqual(code('\t- ```sh\n      ls\n\t    cd x\n\t  ```'), [['sh', 'ls\n  cd x']]);
  assert.deepEqual(render('\t1. ```sh\n\t   ls\n\t   ```\n\t2. two').map(shape), [ol([BLOCK('sh', 'ls')], ['two'])]);
  // a tab after the marker: one tab of code indent is the item's, a second is the code's
  assert.deepEqual(render('-\t```sh\n\tls\n\t\tcd x\n\t```\n-\tnext').map(shape), [ul([BLOCK('sh', 'ls\n\tcd x')], ['next'])]);
  // a tab under a "- " item reaches past its 2 columns and goes whole: the code keeps nothing of it
  assert.deepEqual(code('- ```make\n\tall:\n\t\tgo build\n\t```'), [['make', 'all:\n\tgo build']]);
});

test('an unclosed fence in an item runs to the end of the message, less the message’s blank lines at its end', () => {
  assert.deepEqual(render('Do:\n1. ```py\n   print(1)\n\n   print(2)\n2. not an item now\n\n').map(shape), [['p', 'Do:'], ol([BLOCK('py', 'print(1)\n\nprint(2)\n2. not an item now')])]);
  assert.deepEqual(render('- a\n- ~~~\n  ls').map(shape), [ul(['a'], [BLOCK(null, 'ls')])]);
});

test('a fence on an item’s own line next to the rest: the item’s words after it, CRLF, a quote, hostile HTML, and fence marks that open nothing', () => {
  assert.deepEqual(render('1. ```bash\n   npm ci\n   ```\n   then this\n2. Test.').map(shape), [ol([BLOCK('bash', 'npm ci'), ['br'], 'then this'], ['Test.'])]);
  assert.deepEqual(render('- ```sh\r\n  ls\r\n  ```\r\n- b\r\n').map(shape), [ul([BLOCK('sh', 'ls')], ['b'])]);
  assert.deepEqual(render('> - ```sh\n>   ls\n>   ```\n> - b').map(shape), [['blockquote', ul([BLOCK('sh', 'ls')], ['b'])]]);
  assert.deepEqual(render('- ```html\n  <script>alert(1)</script><img src=x onerror=alert(1)>\n  ```').map(shape), [ul([BLOCK('html', '<script>alert(1)</script><img src=x onerror=alert(1)>')])]);
  // inline code and a fence with a backtick after it are the item's words, as before
  assert.deepEqual(render('- ```ls``` lists files\n- ``` a ` b').map(shape), [ul([['code', 'ls'], ' lists files'], ['``` a ` b'])]);
});

test('fuzz: a fence on a list item’s own line gives back exactly its code, at the top, nested or in a quote, closed or not, and the list goes on', async () => {
  const pieces = ['x', 'echo "$HOME"', '\t', '  ', ' ', '`', '``', '```', '~~~', '<script>alert(1)</script>', '**b**', '# h', '- li', '1. ol', '> q', '&amp;', '😀', '\\', 'SELECT 1;', ''];
  const markers = ['-', '*', '•', '1.', '2)', '10.'];
  const langs = ['', 'bash', 'sql', 'c++', '<img'];
  let seed = 23;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const copied: string[] = [];
  sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
  for (let i = 0; i < 1000; i++) {
    const lines = Array.from({ length: rnd(5) }, () => Array.from({ length: rnd(4) }, () => pieces[rnd(pieces.length)]).join(''));
    const mark = rnd(2) ? '`' : '~';
    const longest = Math.max(0, ...[...lines.join('\n').matchAll(mark === '`' ? /`+/g : /~+/g)].map(m => m[0].length));
    const fence = mark.repeat(Math.max(3, longest + 1));
    const lang = langs[rnd(langs.length)], info = lang + (lang && !rnd(3) ? ' title="a b"' : '');
    // the item: maybe nested under another, with a space or a tab after its marker
    const nested = rnd(2) ? ['  ', '\t'][rnd(2)] : '', marker = markers[rnd(markers.length)], gap = rnd(4) ? ' ' : '\t';
    const lead = nested + marker + gap, pad = lead.replace(/[^\t]/g, ' ');
    const closed = rnd(4) > 0;
    const item = [lead + fence + info, ...lines.map(l => pad + l), ...(closed ? [pad + fence, nested + marker + ' next'] : [])];
    const text0 = [...(nested ? ['- outer'] : []), ...item];
    const quoted = !rnd(4);
    const text = (quoted ? text0.map(l => '> ' + l) : text0).join('\n');
    const msg = rnd(2) ? text.replace(/\n/g, '\r\n') : text;
    const label = JSON.stringify(msg);
    // unclosed, the code runs to the message's end, less its blank lines there
    const kept = [...lines];
    if (!closed) while (kept.length && !kept.at(-1)!.trim()) kept.pop();
    const body = kept.join('\n');
    const nodes = render(msg);
    const bs = blocks(nodes);
    assert.equal(bs.length, 1, label);
    assert.equal(bs[0].lang, lang || NONE, label);
    assert.equal(bs[0].code, body, label);
    copied.length = 0;
    await bs[0].copy.onclick({ stopPropagation() {} });
    assert.deepEqual(copied, [body], label);
    // the block sits in its item, and the item after it is an item of the same list
    const li = elems(nodes, 'li').filter(l => blocks([l]).length && !elems(l.children, 'li').length);
    assert.equal(li.length, 1, label);
    if (closed) assert.equal((li[0].parent as Elem).children.at(-1)!.textContent, 'next', label);
    const words = all(elems(nodes, 'li')).filter((n): n is Text => n instanceof Text && !(n.parent instanceof Elem && (n.parent.tag === 'code' || n.parent.tag === 'span'))).map(n => n.data).join('');
    assert.doesNotMatch(words, /```|~~~/, label);
  }
  delete sandbox.navigator;
  timers.length = 0;
});

test('fences at the edges: inside quotes, after a list, right after a paragraph, and back to back with prose', () => {
  assert.deepEqual(code('> ```sh\n> ls -la\n>   cd x\n> ```'), [['sh', 'ls -la\n  cd x']]);
  assert.deepEqual(elems(render('> ```sh\n> ls\n> ```'), 'blockquote').length, 1, 'the block stays in its quote');
  assert.deepEqual(code('- a\n- b\n```\nafter the list\n```'), [[NONE, 'after the list']]);
  assert.deepEqual(code('para one\npara two\n```js\nx()\n```\nmore'), [['js', 'x()']]);
  assert.deepEqual(code('```\n```\n```\n```'), [[NONE, ''], [NONE, '']], 'two empty blocks, back to back');
  assert.deepEqual(code('````\n```\n````'), [[NONE, '```']], 'a lone shorter fence inside is the code');
  // a closing fence followed by a no-break space isn't a closing fence: the rest is code, nothing is lost
  assert.deepEqual(code('```\nx\n``` \ny'), [[NONE, 'x\n``` \ny']]);
});

// ---------- Copy ----------

/** Messages and the exact code their Copy must hand over: the same set was pressed in a real browser (WebKit). */
const COPY_CASES: [string, string, string][] = [
  ['spaces, a tab, a trailing blank line', 'Run:\n```bash\n  psql "$DATABASE_URL" \\\n\t-c "SELECT 1;"   \n\n```\nok', '  psql "$DATABASE_URL" \\\n\t-c "SELECT 1;"   \n'],
  ['inside a list item', '1. Install:\n   ```bash\n   npm ci\n     --no-audit\n   ```\n2. Test.', 'npm ci\n  --no-audit'],
  ['on a list item’s own line', '1. ```bash\n   npm ci\n     --no-audit\n   ```\n2. Test.', 'npm ci\n  --no-audit'],
  ['on a tab-indented item’s own line', '- a\n\t- ```sh\n\t  ls\t\n\n\t    -la\n\t  ```\n- b', 'ls\t\n\n  -la'],
  ['a fence inside a longer fence', '````md\n```bash\nls\n```\n````', '```bash\nls\n```'],
  ['CRLF', '```sh\r\nnpm ci\r\nnpm test\r\n```\r\n', 'npm ci\nnpm test'],
  ['HTML, entities and unicode', '```html\n<script>alert("😀")</script> &amp; 日本語\n```', '<script>alert("😀")</script> &amp; 日本語'],
  ['unclosed, blank lines after', 'x\n```py\nprint(1)\n\n\n', 'print(1)'],
  ['empty', '```\n```', ''],
  ['words after the language', '```bash title=x\necho hi\n```', 'echo hi'],
  ['a very long line', '```\n' + 'a'.repeat(50_000) + '\n```', 'a'.repeat(50_000)],
];

test("Copy hands the clipboard exactly the code, and the hidden text box has exactly the code selected when the clipboard refuses", async () => {
  for (const [name, text, want] of COPY_CASES) {
    // the clipboard
    const copied: string[] = [];
    sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
    const [b] = blocks(render(text));
    await b.copy.onclick({ stopPropagation() {} });
    assert.deepEqual(copied, [want], `${name}: clipboard`);
    assert.equal(b.copy.textContent, 'Copied', name);
    // the clipboard refuses: what execCommand('copy') would copy is the box's selection
    const selected: string[] = [];
    let box: Elem | null = null;
    const body = new Elem('body');
    doc.body = { append: (t: Elem) => { box = t; body.append(t); } };
    let range: [number, number] = [-1, -1];
    doc.execCommand = (cmd: string) => { selected.push(box!.value.slice(...range)); return cmd === 'copy'; };
    sandbox.navigator = { clipboard: { writeText: async () => { throw new Error('refused'); } } };
    const [c] = blocks(render(text));
    const select = Elem.prototype.select, setRange = Elem.prototype.setSelectionRange;
    Elem.prototype.select = function (this: Elem) { range = [0, String(this.value).length]; };
    (Elem.prototype as any).setSelectionRange = function (this: Elem, a: number, z: number) { range = [a, z]; };
    try { await c.copy.onclick({ stopPropagation() {} }); } finally { Elem.prototype.select = select; Elem.prototype.setSelectionRange = setRange; }
    assert.deepEqual(selected, [want], `${name}: the hidden box`);
    assert.equal(c.copy.textContent, 'Copied', name);
    assert.equal(body.children.length, 0, `${name}: the box is gone again`);
  }
  delete sandbox.navigator; delete doc.body; delete doc.execCommand;
  timers.length = 0;
});

test('Copy on a block copies that block only, however many blocks a message has and in whatever order they are pressed', async () => {
  const bodies = ['first', '  second\t', '', 'fourth\n\nwith a gap', '~~~\ninside'];
  const text = bodies.map((c, i) => `p${i}\n\`\`\`l${i}\n${c}\n\`\`\``).join('\n');
  const bs = blocks(render(text));
  assert.deepEqual(bs.map(b => b.lang), bodies.map((_, i) => `l${i}`));
  const copied: string[] = [];
  sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
  for (const i of [3, 0, 4, 1, 2, 3]) await bs[i].copy.onclick({ stopPropagation() {} });
  delete sandbox.navigator;
  assert.deepEqual(copied, [3, 0, 4, 1, 2, 3].map(i => bodies[i]));
  timers.length = 0;
});

// ---------- a round-trip fuzz of fenced code ----------

test('fuzz: any code between fences comes back exactly, at the top, in a list item or in a quote, with LF or CRLF', async () => {
  const pieces = ['x', 'echo "$HOME"', '\t', '  ', ' ', '`', '``', '```', '~~~', '~', '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '**b**', '# h', '- li', '1. ol', '> q', '[l](javascript:alert(1))',
    'https://a.example/', '&amp;', '😀', '日本', ' ', ' ', '\u0000', '\\', '$(rm -rf /)', 'SELECT 1;', ''];
  const langs = ['', 'bash', 'sql', 'c++', 'objective-c', '<img', 'x'.repeat(40)];
  let seed = 11;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const copied: string[] = [];
  sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
  for (let i = 0; i < 1500; i++) {
    const lines = Array.from({ length: rnd(6) }, () => Array.from({ length: rnd(5) }, () => pieces[rnd(pieces.length)]).join(''));
    const body = lines.join('\n');
    const mark = rnd(2) ? '`' : '~';
    // a fence longer than any run of its mark in the code, so nothing inside can close it
    const longest = Math.max(0, ...[...body.matchAll(mark === '`' ? /`+/g : /~+/g)].map(m => m[0].length));
    const fence = mark.repeat(Math.max(3, longest + 1));
    const lang = langs[rnd(langs.length)], info = lang + (lang && !rnd(3) ? ' title="a b"' : '');
    const block = [fence + info, ...lines, fence];
    const where = rnd(3);
    const text = where === 0 ? ['Before:', ...block, 'After.'].join('\n')
      : where === 1 ? ['1. Install:', ...block.map(l => '   ' + l), '2. Done.'].join('\n')
      : block.map(l => '> ' + l).join('\n');
    const msg = rnd(2) ? text.replace(/\n/g, '\r\n') : text;
    const label = JSON.stringify(msg);
    const bs = blocks(render(msg));
    assert.equal(bs.length, 1, label);
    assert.equal(bs[0].lang, lang.slice(0, 32) || NONE, label);
    assert.equal(bs[0].code, body, label);
    copied.length = 0;
    await bs[0].copy.onclick({ stopPropagation() {} });
    assert.deepEqual(copied, [body], label);
  }
  delete sandbox.navigator;
  timers.length = 0;
});

// ---------- a long code line in a job's Result and a step's Report ----------

test("a job's Result and a step's Report as thread.js builds them: the whole code in its own code area with Copy, hostile text as text", async () => {
  const page = loadRich({ dashboard: true });
  // what the browser has and the fake document lacks, for thread.js and core.js's own icons
  Object.defineProperty(Elem.prototype, 'childElementCount', { configurable: true, get(this: Elem) { return this.children.filter(c => c instanceof Elem).length; } });
  Object.defineProperty(Elem.prototype, 'classList', { configurable: true, get(this: Elem) {
    const e = this, list = () => e.className.split(' ').filter(Boolean);
    return { add: (...c: string[]) => { e.className = [...new Set([...list(), ...c])].join(' '); }, contains: (c: string) => list().includes(c), remove: (...c: string[]) => { e.className = list().filter(x => !c.includes(x)).join(' '); } };
  } });
  const icons: string[] = [];
  const make = page.doc.createElement;
  page.doc.createElement = (tag: string) => {
    if (tag !== 'template') return make(tag);
    // core.js draws its icons from its own fixed markup: recorded, to show no message text ever reaches it
    const t: any = { content: { firstElementChild: null } };
    Object.defineProperty(t, 'innerHTML', { set(v: string) { icons.push(v); t.content.firstElementChild = new Elem('svg'); } });
    return t;
  };
  runInContext(read('../web/app/thread.js'), page.sandbox, { filename: 'web/app/thread.js' });
  const jobBox = runInContext('jobBox', page.sandbox) as (j: unknown, d: unknown) => Elem;

  const LONG = 'curl -sS -H "Authorization: Bearer $TOKEN" "https://api.example.com/v1/jobs?' + 'q=1&'.repeat(400) + '" | jq .';
  const evil = '<script>alert(1)</script><img src=x onerror=alert(1)>';
  const report = `${'Built it. '.repeat(40)}${evil}\n\`\`\`sh\n${LONG}\n\`\`\`\nAll green.`;
  const result = `Done. ${evil} Run:\n\`\`\`bash\n${LONG}\n  --again\t\n\`\`\`\nand \`npm test\`.`;
  const j = { id: 7, project: 'nova', status: 'done', kind: 'team', phase: 'done', created_at: Date.now(), steps: [] };
  const detail = { status: 'done', result, steps: [{ key: 'build', title: 'Build it', role: '"><img src=x onerror=alert(1)>', status: 'done', report: { summary: report } }], events: [], board: [] };
  const box = jobBox(j, detail);

  const [row] = byClass([box], 'step-row');
  const [rep] = byClass([row], 's-report');
  assert.equal(rep.tag, 'details', 'the report folds out under its step');
  assert.deepEqual(blocks([rep]).map(b => [b.lang, b.code]), [['sh', LONG]], 'the whole report, not the 300-character preview');
  const [extra] = byClass([box], 'extra');
  assert.deepEqual(blocks([extra]).map(b => [b.lang, b.code]), [['bash', `${LONG}\n  --again\t`]]);
  assert.deepEqual(spans([extra]).map(s => s.textContent), ['npm test']);
  // the preview line is plain words: no fence, no code
  const [line] = byClass([row], 's-line');
  assert.doesNotMatch(line.textContent, /```|curl/);
  // every code area sits in the step row's report or the job's extra part, never straight in the card
  for (const b of byClass([box], 'codeblock')) {
    const chain: string[] = [];
    for (let n: any = b.parent; n && n !== box; n = n.parent) chain.push(n.attrs?.class ?? n.tag);
    assert.ok(chain.includes('s-report') || chain.includes('extra'), chain.join(' < '));
  }
  // hostile text came out as text; the only markup parsed was core.js's own icons, with no message text in them
  assert.ok(all([box]).some(n => n instanceof Text && n.data.includes(evil)));
  assert.ok(!all([box]).some(n => n instanceof Elem && ['script', 'img', 'iframe'].includes(n.tag)));
  assert.ok(icons.length > 0 && icons.every(h => /^<svg class="[\w -]+" aria-hidden="true"><use href="#[\w-]+"\/><\/svg>$/.test(h)), icons.join('\n'));
  // and Copy in each hands over exactly its code
  const copied: string[] = [];
  page.sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
  for (const b of blocks([box])) await b.copy.onclick({ stopPropagation() {} });
  assert.deepEqual(copied, [LONG, `${LONG}\n  --again\t`]);
  delete (Elem.prototype as any).childElementCount; delete (Elem.prototype as any).classList;
});

test('the CSS on the way from a job card to its code areas lets a long line scroll inside the code area', () => {
  // a grid column sized auto or 1fr grows to the widest line in it; minmax(0, …) or min-width: 0 lets it shrink
  const css = read('../web/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = (sel: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].split(',').map(s => s.trim()).includes(sel)).map(m => m[2]).join(';');
  for (const sel of ['.th-job', '.th-job .extra', '.step-row', '.step-row .s-report', '.rt', '.codeblock']) {
    const r = rules(sel);
    if (/display:\s*grid/.test(r)) assert.match(r, /grid-template-columns:[^;]*minmax\(0,/, `${sel}: a grid whose columns can shrink`);
    if (/display:\s*(inline-)?flex/.test(r) && !/flex-direction:\s*column/.test(r)) assert.fail(`${sel}: a flex row would size to the code's widest line`);
  }
  assert.match(rules('.step-row .s-report'), /min-width: 0/);
  assert.match(rules('.codeblock pre'), /overflow-x: auto/);
  assert.match(rules('.codeblock pre'), /white-space: pre;/);
  assert.match(rules('.codeblock pre'), /overflow-wrap: normal/, ".rt's overflow-wrap: anywhere would wrap the code instead of scrolling it");
  // an item that opens with a code area keeps its number or bullet in sight: as a block with overflow: hidden, WebKit
  // (Nova.app, the phone) drew the marker under the area
  for (const [page, sheet] of [['dashboard and phone', css]]) {
    assert.match(sheet, /\.rt li > \.codeblock:first-child \{[^}]*display: inline-block;[^}]*width: 100%;[^}]*vertical-align: top/, page);
  }
});
