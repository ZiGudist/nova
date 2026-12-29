import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Elem, Text, all, elems, byClass, loadRich, shape, spans } from './rich-dom.ts';

// The markdown the shared renderer (web/app/rich.js) gained for Nova's long replies: pipe tables, *italic*, _italic_,
// ***bold italic***, __bold__, ~~struck~~, headings sized by level, task-list marks, <autolinks>, images drawn as links
// and backslash escapes. Run against the fake document of test/rich-dom.ts, which can't parse HTML, loaded alone as the
// phone loads it; plainText() is checked on the dashboard's load, after core.js.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { render } = loadRich();
const LINK = (href: string, ...label: unknown[]) => ['a', { href, target: '_blank', rel: 'noopener noreferrer' }, ...(label.length ? label : [href])];
const p = (text: string) => render(text).map(shape);
/** A table as the renderer builds it: its scroll box, a header row and the body's rows, cells as [class, ...children]. */
const TABLE = (head: unknown[][], rows: unknown[][][]) => ['div', { class: 'tablebox', tabindex: '0' }, ['table',
  ['thead', ['tr', ...head.map(([cls, ...kids]) => ['th', ...(cls ? [{ class: cls }] : []), ...kids])]],
  ...(rows.length ? [['tbody', ...rows.map(r => ['tr', ...r.map(([cls, ...kids]) => ['td', ...(cls ? [{ class: cls }] : []), ...kids])])]] : [])]];
const tables = (nodes: (Elem | Text)[]) => elems(nodes, 'table');
/** A table's cells as text, row by row, the header first. */
const grid = (t: Elem) => elems([t], 'tr').map(tr => tr.children.map(c => c.textContent));

// ---------- tables ----------

test('a pipe table is a table: its header, its rows, and each column aligned as its delimiter row says', () => {
  assert.deepEqual(p('| Item | Qty | Cost | Note |\n|:--|:-:|--:|---|\n| Compute | 2 | $120 | per month |\n| Storage | 1 | $9.50 | |'), [
    TABLE([['al-l', 'Item'], ['al-c', 'Qty'], ['al-r', 'Cost'], ['', 'Note']], [
      [['al-l', 'Compute'], ['al-c', '2'], ['al-r', '$120'], ['', 'per month']],
      [['al-l', 'Storage'], ['al-c', '1'], ['al-r', '$9.50'], ['']],
    ]),
  ]);
  // the outer pipes are optional, and a header alone is a table with no body
  assert.deepEqual(p('a | b\n--|--'), [TABLE([['', 'a'], ['', 'b']], [])]);
  assert.deepEqual(p('| one |\n| --- |\n| 1 |'), [TABLE([['', 'one']], [[['', '1']]])]);
});

test("a table's cells hold marks, code and links; an escaped pipe or one inside `code` doesn't split a cell", () => {
  const [t] = tables(render('| What | Where |\n|---|---|\n| **total** *about* ~~old~~ | [docs](https://docs.example/a) |\n| a \\| b | `x | y` and `p\\|q` |'));
  const [, r1, r2] = elems([t], 'tr');
  assert.deepEqual(r1.children.map(shape), [
    ['td', ['strong', 'total'], ' ', ['em', 'about'], ' ', ['del', 'old']],
    ['td', LINK('https://docs.example/a', 'docs')],
  ]);
  assert.deepEqual(r2.children.map(shape), [['td', 'a | b'], ['td', ['code', 'x | y'], ' and ', ['code', 'p|q']]]);
});

test('ragged rows are padded or cut to the header’s width, and a row of the wrong shape never widens the table', () => {
  const [t] = tables(render('| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 | 5 |\n|  | | x |'));
  assert.deepEqual(grid(t), [['a', 'b', 'c'], ['1', '', ''], ['1', '2', '3'], ['', '', 'x']]);
});

test('without a delimiter row of the same width it stays text, and the table ends where its rows end', () => {
  // no delimiter row (yet), or one of another width: the lines as written
  for (const text of ['| a | b |\n| 1 | 2 |', '| a | b |\n|---|\n| 1 | 2 |', '| a |\n| :: |', '| a |\n|-x-|']) {
    const nodes = render(text);
    assert.deepEqual(nodes.map(n => (n as Elem).tag), ['p'], text);
    assert.equal(nodes[0].textContent, text);
  }
  // a line that is only dashes is a rule, not a table
  assert.deepEqual(p('a\n\n---\n\nb').map(n => n[0]), ['p', 'hr', 'p']);
  // the table ends at a blank line, a line with no pipe, or a line that starts something else
  const nodes = render('| a |\n|---|\n| 1 |\nAfter it.\n\n| b |\n|---|\n| 2 |\n- an item\n\n| c |\n|---|\n## A heading');
  assert.deepEqual(nodes.map(n => (n as Elem).tag + ((n as Elem).attrs.class ? '.' + (n as Elem).attrs.class : '')), ['div.tablebox', 'p', 'div.tablebox', 'ul', 'div.tablebox', 'p.h h2']);
  assert.deepEqual(tables(nodes).map(grid), [[['a'], ['1']], [['b'], ['2']], [['c']]]);
});

test('a table right after a line of prose, inside a quote, and next to code blocks and lists', () => {
  const nodes = render('Here are the costs:\n| Item | Cost |\n|---|--:|\n| A | 1 |\n\n> | q |\n> |---|\n> | 2 |\n\n```\n| not | a table |\n|---|---|\n```');
  assert.deepEqual(nodes.map(n => (n as Elem).tag), ['p', 'div', 'blockquote', 'div']);
  assert.equal(nodes[0].textContent, 'Here are the costs:');
  assert.deepEqual(grid(tables([nodes[1]])[0]), [['Item', 'Cost'], ['A', '1']]);
  assert.deepEqual(grid(tables([nodes[2]])[0]), [['q'], ['2']]);
  assert.equal(tables([nodes[3]]).length, 0, 'a table in a code block is code');
});

test('a long quotation reads as tables, with no raw pipe rows left', () => {
  // bold lines as small headings, a two-column table, a table whose
  // first header cell is empty, a right-aligned cost table with bold totals, a lone * and a 8.70* footnote mark in
  // cells, an escaped \* footnote, SKU names with underscores, and lists and links around them
  const quote = [
    "Here's the pilot quotation, on list prices. Two decisions first.",
    '',
    '**Two things to decide**',
    '- **Hosting runs about $210/mo.** Mostly the app node (B4s_m2_v3), ~$95 of it compute.',
    '- **Support is optional.** Priced separately below.',
    '',
    '---',
    '',
    '## Quotation: reporting pilot (draft)',
    '',
    '| Part | Notes, sizing |',
    '|---|---|',
    '| App box, 1 region | General purpose (B4s_m2_v3), 8 GB |',
    '| Storage | 500 GB hot, 2 TB cool |',
    '',
    '**3. Phases**',
    '',
    '| | Pilot | Rollout | Scale |',
    '|---|---|---|---|',
    '| Seats | 3, 1 site | 12, 2 sites | 40, 5 sites |',
    '| Months | 2 | 4 | 6 |',
    '',
    '**Monthly running cost (USD)**',
    '',
    '| Service | Pilot | Rollout | Scale |',
    '|---|--:|--:|--:|',
    '| App node (B4s_m2_v3) | 384.00 | 768.00 | 2,304.00 |',
    '| Blob storage, 500 GB | – | – | 21.50 |',
    '| Event Hubs | * | 11.16 | 22.32 |',
    '| Bandwidth | 8.70* | 17.40 | 43.50 |',
    '| **Total** | **392.70** | **796.56** | **2,391.32** |',
    '',
    '\\* Billed per use, from the second month.',
    '',
    'Sources:',
    '- [Cloud pricing](https://cloud.example/pricing/details/app-series)',
  ].join('\n');
  const nodes = render(quote);
  const ts = tables(nodes);
  assert.equal(ts.length, 3);
  assert.deepEqual(grid(ts[0]), [['Part', 'Notes, sizing'], ['App box, 1 region', 'General purpose (B4s_m2_v3), 8 GB'], ['Storage', '500 GB hot, 2 TB cool']]);
  assert.deepEqual(grid(ts[1])[0], ['', 'Pilot', 'Rollout', 'Scale'], 'an empty first header cell');
  const cost = ts[2];
  assert.deepEqual(elems([cost], 'th').map(c => c.attrs.class ?? ''), ['', 'al-r', 'al-r', 'al-r']);
  assert.deepEqual(grid(cost).slice(3, 5), [['Event Hubs', '*', '11.16', '22.32'], ['Bandwidth', '8.70*', '17.40', '43.50']]);
  const total = elems([cost], 'tr').at(-1)!;
  assert.deepEqual(total.children.map(shape), [['td', ['strong', 'Total']], ['td', { class: 'al-r' }, ['strong', '392.70']], ['td', { class: 'al-r' }, ['strong', '796.56']], ['td', { class: 'al-r' }, ['strong', '2,391.32']]]);
  // the prose around it: the footnote's star without its backslash, the SKU names whole, the heading sized
  const words = elems(nodes, 'p').map(x => x.textContent);
  assert.ok(words.includes('* Billed per use, from the second month.'), words.join('\n'));
  assert.ok(!words.some(w => /\|/.test(w)), `no raw pipe rows: ${words.filter(w => /\|/.test(w)).join('\n')}`);
  assert.ok(all(nodes).some(n => n instanceof Text && n.data.includes('B4s_m2_v3')));
  assert.deepEqual(byClass(nodes, 'h2').map(h => h.textContent), ['Quotation: reporting pilot (draft)']);
  assert.deepEqual(elems(nodes, 'a').map(a => a.attrs.href), ['https://cloud.example/pricing/details/app-series']);
});

// ---------- emphasis ----------

test('*italic*, _italic_, ***bold italic***, __bold__ and ~~struck~~ render as marks', () => {
  assert.deepEqual(p('*italic* and _italic_'), [['p', ['em', 'italic'], ' and ', ['em', 'italic']]]);
  assert.deepEqual(p('***bold italic*** and ___both___'), [['p', ['em', ['strong', 'bold italic']], ' and ', ['em', ['strong', 'both']]]]);
  assert.deepEqual(p('__bold__ and **bold**'), [['p', ['strong', 'bold'], ' and ', ['strong', 'bold']]]);
  assert.deepEqual(p('~~struck~~ out'), [['p', ['del', 'struck'], ' out']]);
  assert.deepEqual(p('**bold with *italic* inside** then *italic with **bold** inside*'), [['p',
    ['strong', 'bold with ', ['em', 'italic'], ' inside'], ' then ', ['em', 'italic with ', ['strong', 'bold'], ' inside']]]);
  assert.deepEqual(p('*`code` and [a link](https://a.example/x) in italics*'), [['p', ['em', ['code', 'code'], ' and ', LINK('https://a.example/x', 'a link'), ' in italics']]]);
  assert.deepEqual(p('[**bold** and _it_](https://a.example/y)'), [['p', LINK('https://a.example/y', ['strong', 'bold'], ' and ', ['em', 'it'])]]);
  assert.deepEqual(p('# The *plan*'), [['p', { class: 'h h1' }, 'The ', ['em', 'plan']]]);
  assert.deepEqual(p('- *one*\n- ~~two~~'), [['ul', ['li', ['em', 'one']], ['li', ['del', 'two']]]]);
});

test('snake_case_words, file_names, a lone * and 2 * 3 stay as written', () => {
  for (const text of [
    'snake_case_words and file_names.py and give_objective and B4s_m2_v3',
    'a lone * here, 2 * 3 = 6, and one at the end *',
    'nothing to close: **half, *half, _half and ~~half',
    'nor to open: half**, half*, half_ and half~~',
    '~$120/mo, ~5 min, ~~~ three, ~one~ tilde',
    'spaces inside don’t count: * not * and _ not _ and ** not ** and ~~ not ~~',
    'a_b_c, x__y__z and __dunder__method',
  ]) assert.deepEqual(p(text), [['p', text]], text);
});

test('emphasis follows CommonMark’s flanking rules at word edges and around punctuation', () => {
  assert.deepEqual(p('un*frigging*believable'), [['p', 'un', ['em', 'frigging'], 'believable']], 'a * may mark part of a word');
  assert.deepEqual(p('un_frigging_believable'), [['p', 'un_frigging_believable']], 'an _ inside a word is the word’s');
  assert.deepEqual(p('"*quoted*" and (_aside_).'), [['p', '"', ['em', 'quoted'], '" and (', ['em', 'aside'], ').']]);
  assert.deepEqual(p('***a** b*'), [['p', ['em', ['strong', 'a'], ' b']]]);
  assert.deepEqual(p('**a *b***'), [['p', ['strong', 'a ', ['em', 'b']]]]);
  assert.deepEqual(p('*a **b***'), [['p', ['em', 'a ', ['strong', 'b']]]]);
  assert.deepEqual(p('**foo*'), [['p', '*', ['em', 'foo']]], 'the extra star stays');
  assert.deepEqual(p('*foo**'), [['p', ['em', 'foo'], '*']]);
  assert.deepEqual(p('*a _b* c_'), [['p', ['em', 'a _b'], ' c_']], 'marks don’t cross');
  assert.equal(render('**a\nb**')[0].textContent, '**a\nb**', 'a mark stays on its line');
  assert.equal(elems(render('**a\nb**'), 'strong').length, 0);
});

// ---------- quotes ----------

test('quotes nest as written up to 12 deep; a deeper > shows as the characters it was written with', () => {
  assert.deepEqual(p('> a\n>> b\n>>> c'), [['blockquote', ['p', 'a'], ['blockquote', ['p', 'b'], ['blockquote', ['p', 'c']]]]]);
  let n = render('>'.repeat(14) + ' deep')[0] as Elem, levels = 0;
  while (n.tag === 'blockquote') { levels++; n = n.children[0] as Elem; }
  assert.equal(levels, 12);
  assert.deepEqual(shape(n), ['p', '>> deep'], 'the marks past the twelfth are words');
  // a table and a list still draw inside the deepest quote
  const deep = render('> > > | a |\n> > > |---|\n> > > | 1 |\n> > > - item');
  assert.equal(elems(deep, 'table').length, 1);
  assert.equal(elems(deep, 'li').length, 1);
});

test('lists nest as written up to 12 deep; a deeper item is an item of the deepest list, its words kept', () => {
  const nodes = render(Array.from({ length: 15 }, (_, i) => '  '.repeat(i) + `- level ${i + 1}`).join('\n'));
  let list = nodes[0] as Elem, levels = 1;
  for (let sub; (sub = (list.children.at(-1) as Elem).children.find(c => c instanceof Elem && c.tag === 'ul') as Elem | undefined); levels++) list = sub;
  assert.equal(levels, 12);
  assert.deepEqual(list.children.map(li => li.textContent), ['level 12', 'level 13', 'level 14', 'level 15']);
});

// ---------- headings ----------

test('#, ## and ### are sized by level; #### and below stay a bold line; closing hashes go, a C# stays', () => {
  assert.deepEqual(p('# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six'), [
    ['p', { class: 'h h1' }, 'One'], ['p', { class: 'h h2' }, 'Two'], ['p', { class: 'h h3' }, 'Three'],
    ['p', { class: 'h' }, 'Four'], ['p', { class: 'h' }, 'Five'], ['p', { class: 'h' }, 'Six'],
  ]);
  assert.deepEqual(p('## Title ##'), [['p', { class: 'h h2' }, 'Title']]);
  assert.deepEqual(p('### C#'), [['p', { class: 'h h3' }, 'C#']]);
  assert.deepEqual(p('####### seven'), [['p', '####### seven']]);
  assert.deepEqual(p('#hashtag'), [['p', '#hashtag']]);
});

// ---------- task lists ----------

test('task items show ☐ and ☑ marks, which are only marks: no box, nothing to press', () => {
  assert.deepEqual(p('- [ ] write it\n- [x] test it\n- [X] ship it\n  - [ ] nested\n1. [x] numbered'), [
    ['ul',
      ['li', { class: 'task' }, ['span', { class: 'tk' }, '☐'], ' ', 'write it'],
      ['li', { class: 'task' }, ['span', { class: 'tk done' }, '☑'], ' ', 'test it'],
      ['li', { class: 'task' }, ['span', { class: 'tk done' }, '☑'], ' ', 'ship it', ['ul', ['li', { class: 'task' }, ['span', { class: 'tk' }, '☐'], ' ', 'nested']]]],
    ['ol', ['li', { class: 'task' }, ['span', { class: 'tk done' }, '☑'], ' ', 'numbered']],
  ]);
  // only "[ ]", "[x]" or "[X]" then a space opens an item: anything else is the item's words
  assert.deepEqual(p('- [y] no\n- [ ]tight\n- [x]\n- see [ ] later'), [['ul', ['li', '[y] no'], ['li', '[ ]tight'], ['li', { class: 'task' }, ['span', { class: 'tk done' }, '☑'], ' '], ['li', 'see [ ] later']]]);
  const { render: draw, created } = loadRich();
  created.length = 0;
  const nodes = draw('- [ ] a\n- [x] **b**');
  assert.ok(!created.includes('input') && !created.includes('button'), created.join(' '));
  for (const n of all(nodes)) if (n instanceof Elem) assert.ok(n.onclick === undefined && n.attrs.tabindex === undefined, n.tag);
});

// ---------- links, autolinks and images ----------

test('<https://…> autolinks become links; other schemes in <…> stay text', () => {
  assert.deepEqual(p('see <https://a.example/x?y=1&z=(2)> now'), [['p', 'see ', LINK('https://a.example/x?y=1&z=(2)'), ' now']]);
  assert.deepEqual(p('<http://a.example>'), [['p', LINK('http://a.example')]]);
  for (const text of ['<javascript:alert(1)>', '<mailto:z@x.example>', '<www.a.example>', '<ftp://a.example/f>', '<https://>', '<https://a.example/ b>']) {
    assert.ok(!elems(render(text), 'a').some(a => !/^https?:\/\/[^\s<>]+$/.test(a.attrs.href)), text);
  }
  assert.deepEqual(p('<javascript:alert(1)>'), [['p', '<javascript:alert(1)>']]);
});

test('an image never loads: it is a link labelled with its alt text, or text when its address isn’t http(s)', () => {
  const { render: draw, created } = loadRich();
  created.length = 0;
  assert.deepEqual(draw('![the diagram](https://a.example/d.png) and ![](https://a.example/e.png)').map(shape), [['p',
    LINK('https://a.example/d.png', 'the diagram'), ' and ![](', LINK('https://a.example/e.png'), ')']]);
  assert.deepEqual(draw(`![x](javascript:alert(1)) ![y](data:image/png;${'base64'},AAAA)`).map(shape), [['p', `![x](javascript:alert(1)) ![y](data:image/png;${'base64'},AAAA)`]]);
  assert.ok(!created.includes('img'), created.join(' '));
});

test('links keep working with marks around and in them, and a link never holds another link', () => {
  assert.deepEqual(p('**see https://a.example/x_y_z**'), [['p', ['strong', 'see ', LINK('https://a.example/x_y_z')]]], 'an _ or * in an address is the address’s');
  assert.deepEqual(p('*https://a.example/b*'), [['p', ['em', LINK('https://a.example/b')]]], 'a star after an address closes the mark');
  assert.deepEqual(p('[https://a.example](https://b.example)'), [['p', LINK('https://b.example', 'https://a.example')]]);
  assert.deepEqual(p('[a [b](https://b.example) c](https://c.example)'), [['p', '[a ', LINK('https://b.example', 'b'), ' c](', LINK('https://c.example'), ')']]);
  assert.deepEqual(p('[a [b] c](https://c.example)'), [['p', LINK('https://c.example', 'a [b] c')]]);
  assert.deepEqual(p('[](https://a.example) [ ](https://b.example)'), [['p', '[](', LINK('https://a.example'), ') [ ](', LINK('https://b.example'), ')']]);
});

// ---------- backslash escapes ----------

test('a backslash escape shows the character without the backslash, and that character opens or closes nothing', () => {
  assert.deepEqual(p('\\*not italic\\* \\_nor this\\_ \\~~nor struck~~ \\`not code\\` \\[not a link\\](https\\://x.example)'),
    [['p', '*not italic* _nor this_ ~~nor struck~~ `not code` [not a link](https://x.example)']]);
  assert.deepEqual(p('\\# not a heading'), [['p', '# not a heading']]);
  assert.deepEqual(p('\\- not an item'), [['p', '- not an item']]);
  assert.deepEqual(p('\\* footnote'), [['p', '* footnote']]);
  assert.deepEqual(p('\\\\ \\! \\" \\$ \\% \\& \\\' \\( \\) \\+ \\, \\. \\/ \\: \\; \\< \\= \\> \\? \\@ \\^ \\{ \\} \\|'), [['p', '\\ ! " $ % & \' ( ) + , . / : ; < = > ? @ ^ { } |']]);
  assert.deepEqual(p('\\**not bold**'), [['p', '*', ['em', 'not bold'], '*']], 'an escaped star never opens; the one after it may');
  assert.deepEqual(p('*a\\*'), [['p', '*a*']], 'nor closes');
  assert.deepEqual(p('\\\\*em*'), [['p', '\\', ['em', 'em']]], 'an escaped backslash escapes nothing after it');
  // a backslash before anything else is a backslash, and inside code it is code
  assert.deepEqual(p('C:\\Users\\nova and \\n and a\\'), [['p', 'C:\\Users\\nova and \\n and a\\']]);
  assert.deepEqual(p('`\\*` and `a\\`'), [['p', ['code', '\\*'], ' and ', ['code', 'a\\']]]);
  assert.deepEqual(render('```\n\\*kept\\*\n```')[0].textContent.includes('\\*kept\\*'), true);
  assert.deepEqual(p('\\`not code` here'), [['p', '`not code` here']], 'an escaped backtick opens no code span');
});

// ---------- plainText ----------

test('plainText() drops the new marks: emphasis, strike, escapes, table pipes and delimiter rows; snake_case and a lone * stay', () => {
  const { plainText } = loadRich({ dashboard: true });
  const plain = plainText!;
  assert.equal(plain('| Item | Cost |\n|---|--:|\n| **Compute** | $120 |\n| Storage \\| hot | $9 |\n\nDone.'), 'Item Cost Compute $120 Storage | hot $9 Done.');
  assert.equal(plain('*italic*, _italic_, ~~struck~~, ***both*** and __bold__'), 'italic, italic, struck, both and bold');
  assert.equal(plain('snake_case_words, file_names.py, a lone * and 2 * 3 ~$5'), 'snake_case_words, file_names.py, a lone * and 2 * 3 ~$5');
  assert.equal(plain('\\* footnote, \\_x\\_ and C:\\Users'), '* footnote, _x_ and C:\\Users');
  assert.equal(plain('## Costs\n- [ ] one\nnot a | table'), 'Costs - [ ] one not a | table', 'pipes outside a table stay');
});

// ---------- the pages: every surface draws through rich(), styled on the dashboard and the phone ----------

const sheets = ['../web/app.css', '../web/phone/app.css'].filter(f => existsSync(new URL(f, import.meta.url))).map(f => [f, read(f).replace(/\/\*[\s\S]*?\*\//g, '')] as const);
const rules = (css: string, sel: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].split(',').map(s => s.trim()).includes(sel)).map(m => m[2]).join(';');

test('the stylesheets style tables, marks, heading sizes and task marks, and a wide table scrolls in its own box', () => {
  assert.ok(sheets.length >= 1);
  for (const [file, css] of sheets) {
    const box = rules(css, '.rt .tablebox');
    assert.match(box, /overflow-x: auto/, `${file}: the table scrolls sideways in its own box`);
    assert.match(box, /max-width: 100%/, file);
    assert.match(box, /min-width: 0/, file);
    assert.match(rules(css, '.rt table'), /border-collapse: collapse/, file);
    assert.match(rules(css, '.rt table'), /font-size: 13px/, `${file}: tables are compact`);
    assert.match(rules(css, '.rt th'), /font-weight: 600/, `${file}: a bold header`);
    // a cell's words wrap at spaces, while one long word widens its column and the box scrolls: .rt's
    // overflow-wrap: anywhere would squeeze every column to a letter instead
    assert.match(rules(css, '.rt td'), /overflow-wrap: normal/, file);
    assert.match(rules(css, '.rt .al-c'), /text-align: center/, file);
    assert.match(rules(css, '.rt .al-r'), /text-align: right/, file);
    assert.match(rules(css, '.rt em'), /font-style: italic/, file);
    assert.match(rules(css, '.rt del'), /text-decoration: line-through/, file);
    for (const [h, size] of [['.rt .h1', 1], ['.rt .h2', 2], ['.rt .h3', 3]] as const) assert.match(rules(css, h), /font-size: 1\.\d+em/, `${file}: ${h} (${size})`);
    assert.doesNotMatch(rules(css, '.rt .h'), /font-size/, `${file}: #### and below stay body size`);
    assert.match(rules(css, '.rt li.task'), /list-style: none/, file);
    assert.ok(rules(css, '.rt .tk'), `${file}: the task mark`);
    // nothing a message can bring in makes the page fetch: no url() in the rich text's rules
    assert.doesNotMatch([...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => /\.rt\b|\.tablebox|\.rt-caret/.test(m[1])).map(m => m[2]).join(), /url\(/, file);
  }
});
