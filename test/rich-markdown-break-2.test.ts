import { test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { Elem, Text, loadRich } from './rich-dom.ts';
import { Doc } from './page-dom.ts';

// Holes found in the second attack on job 45's renderer (web/app/rich.js), within its threat model: "a 1 MB line …
// renders in near-linear time without freezing the page".
//
// 1. rich() hands every block of a message to one append call as arguments: box.append(...richBlocks(…)), and the same
//    inside a quote. An engine takes only so many arguments (about 125,000 in V8, fewer in Safari's), so a message of
//    many short blocks throws "Maximum call stack size exceeded": 450 KB of "a\n\n" does it. In the dock the throw
//    leaves drawChat before box.replaceChildren, so one such line freezes the panel, as the nested quotes did.
// 2. Lists still nest without a limit. rich() itself survives (its recursion needs ~8.5 MB to overflow), but the page
//    then has to lay out two boxes per level: a list nested 1,000 deep (~500 KB) crashed headless Chromium's renderer
//    (SIGILL) as soon as the line was on the page, while 900 deep drew in 62 ms. Quotes and marks stop at 12.

// as generous as rich-markdown-attack.test.ts's bounds: a quadratic walk or a crash fails them either way
const BOUND_MB = 10_000;

/** Every node under the given ones, without recursion or spreading: a message here has hundreds of thousands. */
function walk(nodes: (Elem | Text)[], visit: (n: Elem | Text, depth: number) => void) {
  const stack: [Elem | Text, number][] = nodes.map(n => [n, 1]);
  while (stack.length) {
    const [n, d] = stack.pop()!;
    visit(n, d);
    if (n instanceof Elem) for (const c of n.children) stack.push([c, d + 1]);
  }
}
/** Renders text, failing with the error rather than throwing out of the test, and says how long it took. */
function render(page: ReturnType<typeof loadRich>, text: string) {
  const t0 = performance.now();
  let nodes: (Elem | Text)[] = [];
  let error = '';
  try { nodes = page.render(text); } catch (e) { error = (e as Error).message; }
  return { nodes, error, ms: performance.now() - t0 };
}
const hasWords = (nodes: (Elem | Text)[], words: string) => { let found = false; walk(nodes, n => { if (n instanceof Text && n.data.includes(words)) found = true; }); return found; };

test('BREAK: a message of many short blocks (paragraphs, rules, headings, quotes) renders without running out of stack', () => {
  const page = loadRich({ dashboard: true });
  for (const [label, text] of [
    ['200,000 paragraphs (600 KB)', 'a\n\n'.repeat(200_000) + 'the end'],
    ['200,000 rules (800 KB)', '---\n'.repeat(200_000) + 'the end'],
    ['200,000 headings (800 KB)', '# a\n'.repeat(200_000) + 'the end'],
    ['200,000 quotes, each with a line after it (1 MB)', '>a\nb\n'.repeat(200_000) + 'the end'],
    ['one quote of 200,000 paragraphs (1 MB)', '>a\n>\n'.repeat(200_000) + '> the end'],
  ] as const) {
    const { nodes, error, ms } = render(page, text);
    assert.equal(error, '', `${label}: rich() threw`);
    assert.ok(ms < BOUND_MB, `${label} took ${Math.round(ms)} ms`);
    assert.ok(hasWords(nodes, 'the end'), `${label}: the last words are lost`);
  }
});

test('BREAK: one Nova line of 200,000 short paragraphs does not freeze the dock: the lines after it still draw', () => {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const [id, tag] of [['dockMark', 'nova-mark'], ['brandMark', 'nova-mark'], ['dockState', 'span'], ['connDot', 'span'], ['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['msgs', 'div'], ['toasts', 'div']] as const) {
    const e = doc.createElement(tag); e.id = id; doc.body.append(e);
  }
  const sandbox: Record<string, any> = {
    document: doc, console, TextDecoder, performance, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(`'use strict'; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() {} function linkChips() { return null; }`, sandbox);
  load('dock.js');
  const now = Date.now();
  sandbox.big = 'a\n\n'.repeat(200_000) + 'the end';
  runInContext(`S = { chat: [
    { id: 1, who: 'nova', at: ${now - 2000}, text: big },
    { id: 2, who: 'nova', at: ${now - 1000}, text: 'The line after it.' },
  ], jobs: [], projects: [], approvals: [], nova: { thinking: false } }`, sandbox);
  let error = '';
  try { runInContext('renderDock()', sandbox); } catch (e) { error = (e as Error).message; }
  assert.equal(error, '', 'drawing the dock threw');
  const text = doc.getElementById('msgs')!.textContent;
  assert.ok(text.includes('The line after it.'), 'the dock never drew the line after the long one');
});

test('BREAK: lists nested a thousand deep stop nesting somewhere sensible, and their words stay on the page', () => {
  const page = loadRich({ dashboard: true });
  const nested = (levels: number, pad = ' ') => Array.from({ length: levels }, (_, i) => pad.repeat(i) + '- a').join('\n') + '\n' + pad.repeat(levels) + '- the words';
  const mb = (() => { let n = 1; while (nested(n + 1).length < 1_000_000) n++; return nested(n); })();
  for (const [label, text] of [
    ['a list nested 1,000 deep (500 KB)', nested(1000)],
    ['a list nested 1,000 deep by tabs', nested(1000, '\t')],
    ['a 1 MB list, nested as deep as it goes', mb],
  ] as const) {
    const { nodes, error, ms } = render(page, text);
    assert.equal(error, '', `${label}: rich() threw`);
    assert.ok(ms < BOUND_MB, `${label} took ${Math.round(ms)} ms`);
    assert.ok(hasWords(nodes, 'the words'), `${label}: the words are lost`);
    // as the nested quotes' test asks (rich-markdown-break.test.ts): a page can't lay out thousands of nested boxes
    let most = 0; walk(nodes, (n, d) => { if (n instanceof Elem) most = Math.max(most, d); });
    assert.ok(most < 100, `${label}: elements ${most} deep`);
  }
});
