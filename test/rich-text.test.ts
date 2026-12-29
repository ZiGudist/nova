import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK, Elem, NONE, Text, all, blocks, elems, loadRich, richSource, shape, spans } from './rich-dom.ts';

// The message renderer the dashboard and the phone share (web/app/rich.js), run against a fake document that can't
// parse HTML (test/rich-dom.ts): a render that works was built from elements and text nodes alone. Loaded as the phone
// loads it, on its own; the dashboard's load, after core.js, is checked at the end.
const { render, doc, sandbox, created, timers } = loadRich();
const click = async (btn: Elem) => { let stopped = false; await btn.onclick({ stopPropagation: () => (stopped = true) }); return stopped; };
const LINK = (href: string, label = href) => ['a', { href, target: '_blank', rel: 'noopener noreferrer' }, label];

test('a multi-line shell block keeps every space, tab and blank line, with its language over it', () => {
  const code = 'cd ~/projects/nova\n  npm ci   \n\nif [ -f .env ]; then\n\techo "found it"   # a comment\nfi';
  assert.deepEqual(render(`Run these:\n\`\`\`bash\n${code}\n\`\`\`\nThen reload.`).map(shape), [
    ['p', 'Run these:'],
    BLOCK('bash', code),
    ['p', 'Then reload.'],
  ]);
});

test('a SQL block comes out exactly as written, and two blocks in one message stay apart', () => {
  const sql = "SELECT id,\n       title\n  FROM jobs\n WHERE status = 'done'   \n\n ORDER BY id DESC;";
  const nodes = render(`Two queries:\n\n\`\`\`sql\n${sql}\n\`\`\`\n\nand\n\n\`\`\`sql\nSELECT 1;\n\`\`\``);
  assert.deepEqual(blocks(nodes).map(b => [b.lang, b.code]), [['sql', sql], ['sql', 'SELECT 1;']]);
  // the blank lines that only separate prose from a block are no paragraphs of their own
  assert.deepEqual(nodes.map(n => (n as Elem).tag), ['p', 'div', 'p', 'div']);
  assert.deepEqual(elems(nodes, 'p').map(p => p.textContent), ['Two queries:', 'and']);
});

test('a block with no language is labelled plainly as code, and still has its Copy button', () => {
  const [b] = blocks(render('```\ngit status --short\n```'));
  assert.equal(b.lang, NONE);
  assert.equal(b.code, 'git status --short');
  assert.equal(b.copy.textContent, 'Copy');
  assert.equal(b.copy.attrs.title, 'Copy the code');
});

test('an unclosed fence makes the rest of the message code', () => {
  const nodes = render('Here it is:\n```python\nprint(1)\n\nprint("**not bold** `not code` https://x.example")\n');
  assert.deepEqual(blocks(nodes).map(b => [b.lang, b.code]), [['python', 'print(1)\n\nprint("**not bold** `not code` https://x.example")']]);
  assert.equal(nodes.length, 2);
  assert.deepEqual(blocks(render('```\nonly code')).map(b => b.code), ['only code']);
  assert.deepEqual(blocks(render('```')).map(b => b.code), [''], 'a fence alone is an empty block');
});

test('backticks inside a block stay in the code: a shorter fence, a ~~~ fence and inline backticks', () => {
  const inner = '```bash\nls -la\n```';
  assert.deepEqual(blocks(render(`\`\`\`\`markdown\n${inner}\n\`\`\`\``)).map(b => [b.lang, b.code]), [['markdown', inner]]);
  assert.deepEqual(blocks(render(`~~~md\n${inner}\n~~~`)).map(b => [b.lang, b.code]), [['md', inner]]);
  const nodes = render('```sh\necho "today is `date`" && echo ``two``\n```');
  assert.deepEqual(blocks(nodes).map(b => b.code), ['echo "today is `date`" && echo ``two``']);
  assert.equal(spans(nodes).length, 0, 'no code span inside a block');
  assert.equal(elems(nodes, 'a').length, 0);
});

test('a fence indented inside a list copies without the list indent', () => {
  const nodes = render('1. Install:\n   ```bash\n   npm ci\n     --no-audit\n   ```\n2. Test.');
  assert.deepEqual(blocks(nodes).map(b => b.code), ['npm ci\n  --no-audit']);
  assert.deepEqual(elems(nodes, 'li').map(li => li.children.map(c => (c instanceof Text ? c.data : c.attrs.class))), [['Install:', 'codeblock'], ['Test.']], 'the block stays in its list item');
});

test('Windows line ends become plain newlines in the code', () => {
  assert.deepEqual(blocks(render('```bash\r\nnpm ci\r\nnpm test\r\n```\r\n')).map(b => b.code), ['npm ci\nnpm test']);
});

test('inline code next to a link: a code span, then a link that opens in a new tab, never inside code', () => {
  assert.deepEqual(render('Run `npm test` then open https://github.com/sam/nova/pull/9.').map(shape), [
    ['p', 'Run ', ['code', 'npm test'], ' then open ', LINK('https://github.com/sam/nova/pull/9'), '.'],
  ]);
  assert.deepEqual(render('`curl https://example.com/x`https://example.com/y').map(shape), [
    ['p', ['code', 'curl https://example.com/x'], LINK('https://example.com/y')],
  ]);
  assert.deepEqual(render('see [the PR](https://github.com/a/b/pull/1)').map(shape), [['p', 'see ', LINK('https://github.com/a/b/pull/1', 'the PR')]]);
  assert.deepEqual(render('a lone ` stays, and so does ``this').map(shape), [['p', 'a lone ` stays, and so does ``this']]);
  assert.deepEqual(render('`` a `tick` inside ``').map(shape), [['p', ['code', 'a `tick` inside']]]);
});

test('only http and https become links: javascript:, data: and the rest stay text', () => {
  for (const text of ['javascript:alert(1)', '[click](javascript:alert(1))', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox', '<a href="javascript:alert(1)">x</a>', 'file:///etc/passwd', 'JAVASCRIPT:alert(1)']) {
    const nodes = render(text);
    assert.deepEqual(nodes.map(shape), [['p', text]], text);
  }
  const a = elems(render('[x](https://ok.example/"onmouseover=alert(1)) https://ok.example/<img>'), 'a');
  assert.ok(a.length > 0);
  for (const l of a) assert.match(l.attrs.href, /^https?:\/\/[^\s<>"'`]+$/);
});

test('HTML and script in a message, in text or inside a block, come out as text and never as elements', () => {
  created.length = 0;
  const evil = '<script>alert(1)</script> <img src=x onerror=alert(1)>';
  const text = render(`Look: ${evil} **<b onclick=alert(1)>bold</b>** \`<svg onload=alert(1)>\``);
  assert.deepEqual(text.map(shape), [['p', `Look: ${evil} `, ['strong', '<b onclick=alert(1)>bold</b>'], ' ', ['code', '<svg onload=alert(1)>']]]);
  const block = render(`\`\`\`html\n${evil}\n<iframe src="javascript:alert(1)"></iframe>\n\`\`\``);
  assert.equal(blocks(block)[0].code, `${evil}\n<iframe src="javascript:alert(1)"></iframe>`);
  const lang = render('```<img src=x onerror=alert(1)>\nx\n```');
  assert.equal(blocks(lang)[0].lang, '<img');
  // only the renderer's own elements were made, and none of them carries a handler from the text
  assert.deepEqual([...new Set(created)].sort(), ['button', 'code', 'div', 'p', 'pre', 'span', 'strong']);
  for (const n of all([...text, ...block, ...lang])) {
    if (!(n instanceof Elem)) continue;
    assert.ok(Object.keys(n.attrs).every(k => !/^on/i.test(k) && k !== 'src' && k !== 'style'), `${n.tag} ${JSON.stringify(n.attrs)}`);
    assert.ok(n.onclick === undefined || n.attrs.class === 'btn xs cb-copy', n.tag);
  }
});

test("the renderer's source never parses HTML", () => {
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser', 'createContextualFragment', 'eval(', 'Function(']) assert.ok(!richSource.includes(sink), sink);
});

test('Copy copies exactly the code between the fences, then says Copied', async () => {
  const code = '  psql "$DATABASE_URL" \\\n    -c "SELECT 1;"   ';
  const copied: string[] = [];
  sandbox.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } };
  const [b] = blocks(render(`Try:\n\`\`\`bash\n${code}\n\`\`\`\nok`));
  const stopped = await click(b.copy);
  assert.deepEqual(copied, [code], 'no fences, no newline added or taken');
  assert.ok(stopped, "a press on Copy isn't a press on what holds the message");
  assert.equal(b.copy.textContent, 'Copied');
  timers.splice(0).forEach(fn => fn());
  assert.equal(b.copy.textContent, 'Copy', 'and goes back to Copy');
  delete sandbox.navigator;
});

test("where the clipboard can't be used, Copy falls back on a hidden text box, and selects the code when that fails too", async () => {
  const boxes: Elem[] = [];
  let allowed = true;
  doc.body = { append: (ta: Elem) => boxes.push(ta) };
  doc.execCommand = (cmd: string) => cmd === 'copy' && allowed;
  sandbox.navigator = { clipboard: { writeText: async () => { throw new Error('not allowed'); } } };
  const [b] = blocks(render('```\nnpm run typecheck\n```'));
  await click(b.copy);
  assert.deepEqual(boxes.map(ta => [ta.attrs.class, ta.value]), [['cb-clip', 'npm run typecheck']]);
  assert.equal(b.copy.textContent, 'Copied');

  // no clipboard at all (a page off https): the box at once, while the press is still on
  sandbox.navigator = {};
  const [n] = blocks(render('```\nls\n```'));
  void n.copy.onclick({});
  assert.deepEqual(boxes.map(ta => ta.value), ['npm run typecheck', 'ls'], 'tried before the press handler returns');

  allowed = false;
  let selected: unknown = null;
  doc.getSelection = () => ({ selectAllChildren: (x: unknown) => (selected = x) });
  const [c] = blocks(render('```\nnpm test\n```'));
  await click(c.copy);
  assert.equal((selected as Elem).textContent, 'npm test', 'the code is selected to copy by hand');
  assert.equal(c.copy.textContent, 'Select and copy');
  delete doc.body; delete doc.execCommand; delete doc.getSelection; delete sandbox.navigator;
  timers.length = 0;
});

test('bold, bullets and simple headings, as elements and never as HTML', () => {
  assert.deepEqual(render('## Steps\n- **one** thing\n* two').map(shape), [
    ['p', { class: 'h h2' }, 'Steps'], ['ul', ['li', ['strong', 'one'], ' thing'], ['li', 'two']],
  ]);
  assert.deepEqual(render('a stray ** stays, `**code**` keeps its stars').map(shape), [['p', 'a stray ** stays, ', ['code', '**code**'], ' keeps its stars']]);
  assert.deepEqual(render('#123 is not a heading').map(shape), [['p', '#123 is not a heading']]);
  assert.deepEqual(render('').map(shape), []);
  assert.deepEqual(render(null).map(shape), []);
});

test('long crafted runs render quickly: no pattern backtracks over them', () => {
  const { plainText } = loadRich({ dashboard: true });
  const inputs = [
    '# ' + ' '.repeat(100_000) + 'x',
    '## ' + '#'.repeat(100_000) + ' y',
    'a' + '\n'.repeat(100_000) + 'b\n```\nx\n```',
    'https://a' + '.'.repeat(100_000) + 'b',
    'see https://a' + '.'.repeat(100_000),
    '[a](https://'.repeat(10_000),
    Array.from({ length: 400 }, (_, i) => '`'.repeat(i + 1) + 'x').join(''),
    '**'.repeat(50_000) + '*',
    '```' + ' '.repeat(100_000) + 'x\n' + '``` '.repeat(20_000),
    '```' + ' '.repeat(100_000) + '!',
  ];
  for (const text of inputs) {
    const t0 = performance.now();
    render(text);
    plainText!(text);
    assert.ok(performance.now() - t0 < 1000, `${JSON.stringify(text.slice(0, 20))}… took ${Math.round(performance.now() - t0)} ms`);
  }
  assert.deepEqual(render('## Title ##').map(shape), [['p', { class: 'h h2' }, 'Title']]);
  assert.deepEqual(render('# C#').map(shape), [['p', { class: 'h h1' }, 'C#']], 'a hash that is part of the words stays');
});

test('a line no block claims still ends: a heading mark before a line separator is a paragraph, never a hang', () => {
  // "# a<LS>b" is no heading (its words hold a line separator), and once wasn't a paragraph either: nothing took the line
  for (const text of ['# a b', '##  ', '>  ', '- a b']) {
    const t0 = performance.now();
    assert.ok(render(text).length > 0, JSON.stringify(text));
    assert.ok(performance.now() - t0 < 1000);
  }
});

test('a short preview is plain words: no fences, backticks, stars or heading marks showing', () => {
  const { plainText } = loadRich({ dashboard: true });
  assert.equal(plainText!('Run:\n```bash\nnpm test\n```\nThen **done** with `x`.'), 'Run: Then done with x.');
  assert.equal(plainText!('## Done\nunclosed:\n~~~\ncode'), 'Done unclosed:');
  assert.equal(plainText!('~~~sql\nSELECT 1;\n~~~\nafter it'), 'after it', 'a closed ~~~ block leaves the words after it');
  assert.equal(plainText!('Type ``` then Enter'), 'Type then Enter', 'fence marks mid-line are only stripped');
});

test('on the dashboard, after core.js: addresses in the prose are said as people, and code keeps them as written', () => {
  const { render: draw } = loadRich({ dashboard: true });
  const nodes = draw('nova/lead.personal reviewed it:\n```sh\nnova mail nova/lead.personal\n```\nand `nova/lead.personal` too');
  assert.equal(elems(nodes, 'p')[0].textContent, 'the Nova lead reviewed it:');
  assert.deepEqual(blocks(nodes).map(b => b.code), ['nova mail nova/lead.personal']);
  assert.deepEqual(spans(nodes).map(s => s.textContent), ['nova/lead.personal']);
  assert.equal(elems(draw('nova/lead.personal', { people: false }), 'p')[0].textContent, 'nova/lead.personal', 'people: false keeps them');
  // the phone has no core.js: the same text, addresses as written
  assert.equal(elems(render('nova/lead.personal reviewed it'), 'p')[0].textContent, 'nova/lead.personal reviewed it');
});
