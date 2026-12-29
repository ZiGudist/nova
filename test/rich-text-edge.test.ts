import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { BLOCK, Elem, NONE, Text, all, blocks, byClass, elems, loadRich, shape, spans } from './rich-dom.ts';

// Trying to break the message renderer (web/app/rich.js): odd fences, odd line ends, hostile links and HTML, and Copy's
// exact bytes. Same approach as rich-text.test.ts: a fake document that can't parse HTML (test/rich-dom.ts), so whatever
// renders was built from elements and text nodes only. Loaded alone, as the phone loads it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { render, sandbox, created } = loadRich();
const code = (text: string) => blocks(render(text)).map(b => [b.lang, b.code]);
/** The text a reader sees, without the code areas' own labels and buttons. */
const shown = (nodes: (Elem | Text)[]): string => nodes.map(n => (n instanceof Text ? n.data : n.attrs.class === 'cb-h' ? '' : shown(n.children))).join('');
const LINK = (href: string, label = href) => ['a', { href, target: '_blank', rel: 'noopener noreferrer' }, label];

// ---------- fences ----------

test('nested and mismatched fences: only the same mark, at least as long, with nothing after it, closes a block', () => {
  assert.deepEqual(code('```\na\n~~~\nb\n```'), [[NONE, 'a\n~~~\nb']], 'a ~~~ line inside a ``` block is code');
  assert.deepEqual(code('~~~\na\n```\nb\n~~~'), [[NONE, 'a\n```\nb']], 'a ``` line inside a ~~~ block is code');
  assert.deepEqual(code('````\na\n```\nb\n````'), [[NONE, 'a\n```\nb']], 'a shorter fence does not close');
  assert.deepEqual(code('```\na\n`````'), [[NONE, 'a']], 'a longer fence closes');
  assert.deepEqual(code('```\na\n``` x\nb\n```'), [[NONE, 'a\n``` x\nb']], 'a fence with words after it does not close');
  assert.deepEqual(code('```bash\na\n```bash\nb\n```'), [['bash', 'a\n```bash\nb']], 'an opener inside a block is code, not a new block');
  assert.deepEqual(code('~~~\na\n```'), [[NONE, 'a\n```']], 'mismatched and never closed: the rest is code');
  assert.deepEqual(code('```\na\n```\n```\nb\n```'), [[NONE, 'a'], [NONE, 'b']], 'two blocks back to back');
  assert.deepEqual(code('```\na\n```   \t'), [[NONE, 'a']], 'a closing fence may carry trailing blanks');
});

test('a fence with extra words after the language keeps only the language, and the words never reach the page', () => {
  assert.deepEqual(code('```bash title=x\nls\n```'), [['bash', 'ls']]);
  assert.deepEqual(code('```   python   title="a b" {1,3}\nx = 1\n```'), [['python', 'x = 1']]);
  assert.deepEqual(code('~~~ sh <img src=x onerror=alert(1)>\nls\n~~~'), [['sh', 'ls']]);
  const nodes = render('```bash title=x\nls\n```');
  assert.ok(!all(nodes).some(n => n instanceof Text && n.data.includes('title=x')));
  assert.ok(!all(nodes).some(n => n instanceof Elem && Object.values(n.attrs).some(v => v.includes('title=x'))));
});

test('CRLF and lone CR line ends: no \\r reaches the page or the clipboard, and blocks still close', () => {
  const nodes = render('Run:\r\n```bash\r\nnpm ci\r\n\r\nnpm test\r\n```\r\nthen `x`\r\nok\r\n');
  assert.deepEqual(blocks(nodes).map(b => b.code), ['npm ci\n\nnpm test']);
  assert.ok(!all(nodes).some(n => n instanceof Text && n.data.includes('\r')), 'no carriage return in any text node');
  assert.deepEqual(code('```\ra\r```'), [[NONE, 'a']], 'old Mac line ends too');
  assert.deepEqual(code('a\r\n~~~py\r\nprint(1)\r\n'), [['py', 'print(1)']], 'an unclosed block ending in CRLF has no trailing line');
});

test('tabs: kept inside code, and a tab-indented fence takes only its own indent off the lines', () => {
  assert.deepEqual(code('```make\nall:\n\tgo build ./...\n\t\techo "\tdone"\n```'), [['make', 'all:\n\tgo build ./...\n\t\techo "\tdone"']]);
  assert.deepEqual(code('\t```\n\t\tx\n\ty\n```'), [[NONE, '\tx\ny']]);
  assert.deepEqual(code('\t```sh\n\tls\n\t```'), [['sh', 'ls']], 'a tab-indented closing fence closes');
  assert.deepEqual(render('a\tb `c\td`').map(shape), [['p', 'a\tb ', ['code', 'c\td']]]);
});

test('a fence inside inline code stays inline code, and fence marks mid-line are just text', () => {
  assert.deepEqual(render('Start a block with `` ``` `` on its own line.').map(shape), [['p', 'Start a block with ', ['code', '```'], ' on its own line.']]);
  assert.deepEqual(render('```ls -la``` lists files').map(shape), [['p', ['code', 'ls -la'], ' lists files']]);
  assert.deepEqual(render('Type ``` then Enter').map(shape), [['p', 'Type ``` then Enter']]);
  assert.deepEqual(render('`~~~` and `````').map(shape), [['p', ['code', '~~~'], ' and `````']]);
  assert.equal(byClass(render('x ```\nnot a block\n```'), 'codeblock').length, 1, 'only the line-start fence opens a block');
});

test('very long lines and very many lines come out whole, and quickly', () => {
  const long = 'echo ' + 'x'.repeat(200_000) + ' && echo done';
  let t0 = performance.now();
  assert.deepEqual(code('```bash\n' + long + '\n```'), [['bash', long]]);
  const lines = Array.from({ length: 50_000 }, (_, i) => `line ${i}\t<${i}> & "${i}"`).join('\n');
  assert.deepEqual(code('```\n' + lines + '\n```'), [[NONE, lines]]);
  const inline = Array.from({ length: 20_000 }, (_, i) => `\`c${i}\` https://e.example/${i} **b**`).join(' ');
  assert.equal(spans(render(inline)).length, 20_000);
  assert.ok(performance.now() - t0 < 3000, `took ${Math.round(performance.now() - t0)} ms`);
  t0 = performance.now();
  render('```\n'.repeat(100_000));
  render('`'.repeat(100_000));
  render('['.repeat(50_000) + '](https://a.example)'.repeat(10));
  render(Array.from({ length: 1500 }, (_, i) => '`'.repeat(i + 1)).join('x'));
  assert.ok(performance.now() - t0 < 2000, `took ${Math.round(performance.now() - t0)} ms`);
});

test('empty blocks are empty code areas with Copy, never a lost or doubled fence', () => {
  assert.deepEqual(render('```\n```').map(shape), [BLOCK(null, '')]);
  assert.deepEqual(render('```bash\n```').map(shape), [BLOCK('bash', '')]);
  assert.deepEqual(code('```\n\n```'), [[NONE, '']]);
  assert.deepEqual(code('```\n\n\n```'), [[NONE, '\n']], 'two blank lines are one newline of code, as written');
  assert.deepEqual(code('text\n```'), [[NONE, '']], 'a fence as the last line is an empty block');
  assert.deepEqual(code('text\n```\n\n\n'), [[NONE, '']], 'an unclosed block of blank lines is empty');
});

test('a block at the very start or very end of a message leaves no stray paragraphs around it', () => {
  assert.deepEqual(render('```sh\nls\n```').map(shape), [BLOCK('sh', 'ls')]);
  assert.deepEqual(render('```sh\nls\n```\n').map(shape), [BLOCK('sh', 'ls')]);
  assert.deepEqual(render('\n\n```sh\nls\n```\n\n').map(shape), [BLOCK('sh', 'ls')]);
  assert.deepEqual(render('```sh\nls\n```\nafter').map(shape), [BLOCK('sh', 'ls'), ['p', 'after']]);
  assert.deepEqual(render('before\n```sh\nls\n```').map(shape), [['p', 'before'], BLOCK('sh', 'ls')]);
  assert.deepEqual(render('```a\n1\n```\n```b\n2\n```').map(shape), [BLOCK('a', '1'), BLOCK('b', '2')]);
});

// ---------- links ----------

const SAFE_HREF = /^https?:\/\/[^\s<>"'`]+$/;
const anchors = (nodes: (Elem | Text)[]) => elems(nodes, 'a');
const assertSafeLinks = (nodes: (Elem | Text)[], label: string) => {
  for (const a of anchors(nodes)) {
    assert.match(a.attrs.href, SAFE_HREF, label);
    assert.deepEqual(Object.keys(a.attrs).sort(), ['href', 'rel', 'target'], label);
    assert.equal(a.attrs.rel, 'noopener noreferrer', label);
  }
};

test('a link containing backticks: the code span wins, the href never holds a backtick, and nothing is lost', () => {
  for (const text of ['https://example.com/`whoami`/x', '[run `ls`](https://x.example/a)', '[x](https://x.example/`id`)', '`https://in.code/x` https://out.example/`y`', 'see https://e.example/a`b']) {
    const nodes = render(text);
    assertSafeLinks(nodes, text);
    assert.ok(anchors(nodes).every(a => !a.attrs.href.includes('`')), text);
    assert.equal(shown(nodes).replace(/\s/g, '').length > 0, true, text);
  }
  assert.deepEqual(render('https://example.com/`whoami`/x').map(shape), [['p', LINK('https://example.com/'), ['code', 'whoami'], '/x']]);
  assert.deepEqual(anchors(render('`https://in.code/x`')), [], 'a URL inside a code span is never a link');
});

test('javascript:, data:, vbscript: and other schemes never become links, however they are dressed up', () => {
  const evil = [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'javascript&colon;alert(1)', 'java&#115;cript:alert(1)',
    '[click](javascript:alert(1))', '[click]( javascript:alert(1) )', '[click](JAVASCRIPT:alert(1))', '[https://ok.example](javascript:alert(1))',
    'data:text/html,<script>alert(1)</script>', `data:text/html;${'base64'},PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==`, '[x](data:text/html,<b>hi</b>)',
    'vbscript:msgbox(1)', 'VBScript:MsgBox("x")', '[x](vbscript:msgbox(1))', 'file:///etc/passwd', '//evil.example/x', 'blob:https://a.example/1', 'about:blank',
    '<a href="javascript:alert(1)">x</a>', '<a href=https://ok.example onclick=alert(1)>x</a>', '`javascript:alert(1)`',
  ];
  for (const text of evil) {
    const nodes = render(text);
    assertSafeLinks(nodes, text);
    for (const a of anchors(nodes)) assert.ok(!/script|data:|about:|file:|blob:/i.test(a.attrs.href), `${text} → ${a.attrs.href}`);
    assert.ok(shown(nodes).length > 0, text);
  }
  // the http label of a javascript: link may link to itself, but never to the script
  assert.deepEqual(anchors(render('[https://ok.example](javascript:alert(1))')).map(l => l.attrs.href), ['https://ok.example']);
  assert.equal(shown(render('javascript:alert(1) data:text/html,x vbscript:y')), 'javascript:alert(1) data:text/html,x vbscript:y', 'kept as text, whole');
});

test('a bare scheme with nothing after it is text, not an empty link that swallows the words', () => {
  // "https://," or "https://." in a sentence: the link would have no address, and the words around it would go with it
  for (const text of ['Prefix URLs with https://, not http://.', 'use https://!', 'it must start with http:// or https://;']) {
    const nodes = render(text);
    assert.equal(shown(nodes), text, `${text}: every word still shows`);
    assert.deepEqual(anchors(nodes), [], `${text}: no link to nowhere`);
  }
  assert.deepEqual(render('see https://a.example, then https://.').map(shape), [['p', 'see ', LINK('https://a.example'), ', then https://.']]);
});

// ---------- unicode, < and & ----------

test('unicode comes through untouched: in code, code spans, labels, links and Copy', async () => {
  const py = 'print("héllo 😀 日本語 مرحبا ‮abc‬ é ​")\n# 𝔘𝔫𝔦𝔠𝔬𝔡𝔢';
  const nodes = render(`Ünïcödé **gras** \`naïve → ✓\` 👋🏽\n\`\`\`py\n${py}\n\`\`\`\nvoir https://例え.jp/パス?q=値 😀`);
  assert.deepEqual(blocks(nodes).map(b => [b.lang, b.code]), [['py', py]]);
  assert.deepEqual(spans(nodes).map(c => c.textContent), ['naïve → ✓']);
  assert.deepEqual(anchors(nodes).map(a => a.attrs.href), ['https://例え.jp/パス?q=値']);
  assert.match(shown(nodes), /^Ünïcödé gras naïve → ✓ 👋🏽/);
  const copied: string[] = [];
  sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
  await blocks(nodes)[0].copy.onclick({ stopPropagation() {} });
  delete sandbox.navigator;
  assert.deepEqual(copied, [py]);
  assert.equal(loadRich({ dashboard: true }).plainText!('`naïve` 😀 **日本語**\n```\n😀\n```'), 'naïve 😀 日本語');
});

test('< and & everywhere come out as the same characters, as text', () => {
  const nasty = 'a < b && c > d &amp; &lt;x&gt; &#60; <!-- c --> <![CDATA[x]]> </p> <';
  const nodes = render(`${nasty}\n# ${nasty}\n- ${nasty}\n**${nasty}**\n\`${nasty}\`\n[${'<&>'}](https://a.example/?x=1&y=<2>)\n\`\`\`<&>\n${nasty}\n\`\`\`\n${nasty}`);
  const count = (s: string, c: string) => s.split(c).length - 1;
  const text = all(nodes).filter((n): n is Text => n instanceof Text).map(n => n.data).join('');
  // the URL stops at its <, so the link line shows "[<&>](", a link to https://a.example/?x=1&y= and then "<2>)" as text
  assert.deepEqual(anchors(nodes).map(a => [a.attrs.href, a.textContent]), [['https://a.example/?x=1&y=', 'https://a.example/?x=1&y=']]);
  // so every < and & is on the page exactly once: seven copies of nasty, the link line's own, and the language label's
  assert.equal(count(text, '<'), count(nasty, '<') * 7 + 2 + 1);
  assert.equal(count(text, '&'), count(nasty, '&') * 7 + 2 + 1);
  assert.deepEqual(blocks(nodes).map(b => [b.lang, b.code]), [['<&>', nasty]]);
});

// ---------- nothing becomes HTML ----------

test('a fuzz of hostile messages: only the renderer’s own tags and attributes, links only to http(s), never a throw', () => {
  const parts = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<svg/onload=alert(1)>', '"', "'", '`', '``', '```', '````', '~~~', '**', '# ', '- ', '1. ', '> ', '    ', '---', '[', ']', '(', ')', '\n', '\r\n', '\t', ' ',
    'javascript:alert(1)', 'data:text/html,x', 'vbscript:x', 'https://ok.example/', 'http://', 'https://', '&amp;', '&', '<', '>', 'x', '😀', '\u0000', '\u2028', '\u00a0', 'onclick=', 'style=', 'href=', 'nova/lead.personal'];
  const TAGS = new Set(['a', 'blockquote', 'br', 'button', 'code', 'div', 'hr', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'ul']);
  const ATTRS: Record<string, string[]> = { a: ['href', 'rel', 'target'], blockquote: [], br: [], button: ['class', 'title', 'type'], code: [], div: ['class'], hr: [], li: ['class'], ol: ['start'], p: ['class'], pre: ['tabindex'], span: ['class'], strong: [], ul: [] };
  // both loads: alone as on the phone, and after core.js as on the dashboard, where addresses become people
  for (const page of [{ render, created }, loadRich({ dashboard: true })]) {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 3000; i++) {
      const text = Array.from({ length: 1 + rnd(40) }, () => parts[rnd(parts.length)]).join('');
      page.created.length = 0;
      const nodes = page.render(text);
      // a preview of the same words (toasts, rows): plain text, and never a throw
      if ('plainText' in page && page.plainText) assert.equal(typeof page.plainText(text), 'string', JSON.stringify(text));
      for (const t of page.created) assert.ok(TAGS.has(t), `${JSON.stringify(text)} made <${t}>`);
      for (const n of all(nodes)) {
        if (!(n instanceof Elem)) continue;
        for (const k of Object.keys(n.attrs)) assert.ok(ATTRS[n.tag].includes(k), `${JSON.stringify(text)}: <${n.tag} ${k}>`);
        if (n.tag === 'a') assert.match(n.attrs.href, SAFE_HREF, JSON.stringify(text));
        if (n.attrs.class) assert.match(n.attrs.class, /^(codeblock|cb-h|cb-lang|btn xs cb-copy|h|h h[1-3]|task|tk|tk done)$/, JSON.stringify(text));
        assert.ok(Object.keys(n).every(k => !/^on/.test(k)) || n.attrs.class === 'btn xs cb-copy', JSON.stringify(text));
      }
    }
  }
});

test('every message surface draws through the one renderer: dashboard chat (the phone\'s too: it runs the same page), thread timeline, job result, step report, review summary, brief', () => {
  const fn = (src: string, name: string) => { const i = src.indexOf(`function ${name}(`); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\n}\n', i)); };
  const [dock, thread, home, activity, news] = ['../web/app/dock.js', '../web/app/thread.js', '../web/app/home.js', '../web/app/activity.js', '../web/app/news.js'].map(read);
  const chat = fn(dock, 'chatLine');
  assert.match(chat, /m\.append\(rich\(by \? c\.text\.slice\(by\[0\]\.length\) : c\.text\)\)/, "Nova's and a watcher's lines");
  assert.match(chat, /r = rich\(c\.text\)/, 'system lines');
  assert.match(fn(thread, 'timelineItem'), /text\.append\(rich\(by \? it\.text\.slice\(by\[0\]\.length\) : it\.text \|\| ''\)\)/, "the leads' and the team's messages in a thread");
  const job = fn(thread, 'jobBox');
  assert.match(job, /rich\(detail\.result\)/, 'a job result');
  assert.match(job, /rich\(s\.report\.summary\)/, 'a step report');
  assert.match(job, /rich\(v\.summary \|\| ''\)/, 'a review summary');
  assert.match(fn(home, 'renderHome'), /d\.append\(s, rich\(brief\.text/, "Nova's brief");
  // one renderer: the phone runs the dashboard's, and PR #3's second one is gone
  assert.ok(!existsSync(new URL('../web/phone/app.js', import.meta.url)));
  assert.ok(!existsSync(new URL('../web/rich-text.js', import.meta.url)));
  for (const src of [dock, thread, home, activity, news]) assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

// ---------- Copy ----------

test('Copy copies exactly the code of its own block: no fences, nothing added or taken, whatever the block holds', async () => {
  const cases = [
    ['bash', '  psql "$DATABASE_URL" \\\n    -c "SELECT 1;"   '],
    ['', 'ends with a blank line\n'],
    ['sql', "SELECT '<script>alert(1)</script>' AS x, 'a & b' AS y;"],
    ['make', 'all:\n\tgo build\t./...'],
    ['md', '```bash\nls\n```'],
    ['', ''],
    ['py', 'print("😀 日本語")'],
  ];
  const text = cases.map(([lang, c], i) => `step ${i}:\n${'`'.repeat(c.includes('```') ? 4 : 3)}${lang}\n${c}\n${'`'.repeat(c.includes('```') ? 4 : 3)}`).join('\n') + '\nand a last one, unclosed:\n```sh\nnpm test\n\n';
  const bs = blocks(render(text.replace(/\n/g, '\r\n')));
  assert.equal(bs.length, cases.length + 1);
  const copied: string[] = [];
  sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
  for (const b of [...bs].reverse()) await b.copy.onclick({ stopPropagation() {} });
  delete sandbox.navigator;
  assert.deepEqual(copied.reverse(), [...cases.map(([, c]) => c), 'npm test']);
  assert.deepEqual(copied, bs.map(b => b.code), 'what is copied is what is shown');
  for (const c of copied) assert.ok(!/^(```|~~~)/.test(c) || c.startsWith('```bash\nls'), c);
});

// ---------- layout ----------

test('a long code line scrolls inside its code area instead of widening the message, the card or the page', () => {
  // A grid column sized "auto" or "1fr" never gets narrower than its content's widest line, so a code line wider than
  // the card made the column, and so the card and the prose around it, as wide as that line (PR #3's tester saw it on
  // the old page's job cards). Each grid on the way from the page to a code area needs a column that may shrink:
  // minmax(0, …), or min-width: 0 on the item. Seen in a browser too, at desktop and phone widths.
  const rules = (css: string, sel: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].split(',').map(s => s.trim()).includes(sel)).map(m => m[2]);
  const has = (css: string, sel: string, decl: RegExp) => assert.ok(rules(css, sel).some(r => decl.test(r)), `${sel} { ${decl.source} }`);
  const app = read('../web/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  has(app, '.app', /grid-template-columns:[^;]*minmax\(0, 1fr\)/);
  has(app, '.tl-item', /grid-template-columns: 24px minmax\(0, 1fr\)/);
  has(app, '.step-row', /grid-template-columns: 24px minmax\(0, 1fr\) auto/);
  has(app, '.step-row .s-report', /min-width: 0/);
  has(app, '.m', /min-width: 0/);
  for (const css of [app]) {
    has(css, '.codeblock', /min-width: 0/);
    has(css, '.codeblock pre', /overflow-x: auto/);
    has(css, '.codeblock pre', /white-space: pre;/);
    has(css, '.cb-clip', /position: fixed/);
  }
});
