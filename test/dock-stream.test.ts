// The reply Nova is writing, in the dock: drawn as rich text as it streams (tables, marks, code), never raw text that
// flips when it ends. A fast stream redraws it at most about every 100 ms, blocks already drawn the same stay as they
// are, the caret sits where the words end, and the dock stays at its bottom when Owner was there. The page's own scripts
// (core.js, rich.js, model.js and dock.js) run in a VM on test/page-dom.ts's document, with a clock and timers the test
// moves by hand, so the throttle is checked exactly.
import { test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { Doc, El } from './page-dom.ts';

function dockPage() {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const [id, tag] of [['dockMark', 'nova-mark'], ['brandMark', 'nova-mark'], ['dockState', 'span'], ['connDot', 'span'], ['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['msgs', 'div'], ['toasts', 'div']] as const) {
    const e = doc.createElement(tag); e.id = id; doc.body.append(e);
  }
  // the clock and the timers are the test's: nothing fires until it says time has passed
  let now = 1_700_000_000_000;
  const timers: { fn: () => void; at: number }[] = [];
  const advance = (ms: number) => {
    now += ms;
    for (let due; (due = timers.filter(t => t.at <= now)).length;) for (const t of due) { timers.splice(timers.indexOf(t), 1); t.fn(); }
  };
  const sandbox: Record<string, any> = {
    document: doc, console, TextDecoder, performance: { now: () => now }, tick: (ms: number) => { now += ms; },
    setTimeout: (fn: () => void, ms = 0) => { timers.push({ fn, at: now + ms }); return timers.length; }, clearTimeout: () => {},
    setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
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
  const run = (code: string) => runInContext(code, sandbox);
  // every draw of rich text, counted: rich() is the renderer's one way in
  run('var richCalls = 0; { const draw = rich; rich = (...a) => { richCalls++; return draw(...a); }; }');
  const msgs = doc.getElementById('msgs')!;
  run(`S = { chat: [], jobs: [], projects: [], approvals: [], nova: { thinking: true, live: { since: 4, steps: [{ at: 1, kind: 'step', label: 'Pricing it' }] } } }; renderDock()`);
  const say = (text: string, extra = '') => run(`novaText({ since: 4, text: ${JSON.stringify(text)}${extra} })`);
  const stream = () => msgs.querySelector('[data-stream="4"]') as El;
  return { doc, run, msgs, say, stream, advance, timers };
}
const tags = (e: El): string[] => e.children.flatMap(c => [c.tagName.toLowerCase(), ...tags(c)]);
/** The last element of all, in document order: where the caret should be. */
const lastLeaf = (e: El): El => { let n = e; while (n.lastElementChild) n = n.lastElementChild; return n; };

test("the reply being written is drawn formatted: a table, bold and code as it streams, with the caret where the words end", () => {
  const { say, stream, advance } = dockPage();
  say('Here are the costs:\n\n| Item | Cost |\n|---|--:|\n| GPU | **$384** |');
  const node = stream();
  assert.ok(node, 'the reply under way shows');
  assert.ok(node.querySelector('table'), 'as a table');
  assert.deepEqual(node.querySelectorAll('th').map(c => c.textContent), ['Item', 'Cost']);
  assert.equal(node.querySelector('td.al-r strong')?.textContent, '$384');
  assert.doesNotMatch(node.textContent, /\||\*\*/, 'no raw pipes or stars');
  const caret = node.querySelector('.rt-caret')!;
  assert.ok(caret, 'a caret');
  assert.equal(caret.getAttribute('aria-hidden'), 'true');
  assert.equal(lastLeaf(node), caret, 'at the very end');
  assert.equal(caret.parentNode!.tagName, 'TD', 'inside the last cell, beside the last words');
  // more words: still one caret, at the new end, after a paragraph's last words
  advance(150);
  say('Here are the costs:\n\n| Item | Cost |\n|---|--:|\n| GPU | **$384** |\n\nAll in *USD*, with `tax`');
  advance(150);
  assert.equal(node.querySelectorAll('.rt-caret').length, 1);
  assert.equal(node.querySelector('.rt-caret')!.parentNode!.tagName, 'P');
  assert.equal(lastLeaf(node), node.querySelector('.rt-caret'));
  assert.deepEqual(tags(node).filter(t => ['table', 'em', 'code', 'strong'].includes(t)), ['table', 'strong', 'em', 'code']);
});

test('half-written marks show as text until they complete, and a table shows once its delimiter row has come', () => {
  const { say, stream, advance } = dockPage();
  say('So **this is');
  assert.equal(stream().querySelector('strong'), null);
  assert.equal(stream().textContent, 'So **this is', 'the unclosed ** as written');
  advance(150); say('So **this is** done');
  advance(150);
  assert.equal(stream().querySelector('strong')?.textContent, 'this is');
  advance(150); say('So **this is** done\n\n| a | b |');
  advance(150);
  assert.equal(stream().querySelector('table'), null, 'a header row alone is text');
  advance(150); say('So **this is** done\n\n| a | b |\n|---|---|');
  advance(150);
  assert.ok(stream().querySelector('table'), 'the delimiter row makes it a table');
});

test('a flood of tiny deltas redraws at most about every 100 ms, the latest text always lands, and nothing is drawn twice', () => {
  const { run, say, stream, advance, timers } = dockPage();
  say('a');
  run('richCalls = 0');
  // 5,000 deltas inside one instant: none drawn now, one redraw due
  let text = 'a';
  for (let i = 0; i < 5000; i++) say((text += i % 50 ? 'x' : ' **b** '));
  assert.equal(run('richCalls'), 0, 'nothing redrawn inside the 100 ms');
  assert.equal(timers.length, 1, 'one redraw waiting, however many deltas came');
  assert.equal(stream().textContent, 'a', 'the last drawn text stays, never blank');
  advance(100);
  assert.equal(run('richCalls'), 1);
  assert.equal(stream().textContent, text.replace(/\*\*/g, ''), 'the latest text, formatted');
  // a steady stream, one delta a millisecond for 2 seconds: about 20 redraws, not 2,000
  run('richCalls = 0');
  for (let i = 0; i < 2000; i++) { advance(1); say((text += 'y')); }
  advance(200);
  const calls = run('richCalls');
  assert.ok(calls >= 15 && calls <= 25, `${calls} redraws`);
  assert.ok(stream().textContent.endsWith('y'.repeat(50)), 'the end of the text landed');
  // the same text again draws nothing
  run('richCalls = 0'); advance(200); say(text); advance(200);
  assert.equal(run('richCalls'), 0);
});

test('a slow draw stretches the wait: a huge reply streaming in can’t keep the page busy', () => {
  const { run, say, stream, advance } = dockPage();
  // each draw costs 50 ms of the page's clock: the next one waits at least four times that
  run('{ const draw = rich; rich = (...a) => { const r = draw(...a); tick(50); return r; }; }');
  say('x');
  run('richCalls = 0');
  for (let i = 0; i < 300; i++) { advance(1); say('x'.repeat(i + 2)); }
  advance(300);
  const calls = run('richCalls');
  assert.ok(calls >= 1 && calls <= 3, `${calls} draws in 0.6 s of 50 ms draws`);
  assert.equal(stream().textContent, 'x'.repeat(301), 'the latest text still lands');
});

test('a wall clock set back holds no redraw: the throttle keeps a clock that only goes forward', () => {
  const { run, say, stream, advance } = dockPage();
  say('one');
  // the Mac's clock is set back a day (a time zone fix, a sync): the next redraw still comes 100 ms later
  run('Date.now = () => 1_600_000_000_000');
  advance(5); say('one **two**');
  advance(150);
  assert.equal(stream().querySelector('strong')?.textContent, 'two');
});

test('a table or code area still growing keeps where Owner scrolled it sideways, though it is drawn anew', () => {
  const { say, stream, advance } = dockPage();
  const head = '| ' + Array.from({ length: 12 }, (_, i) => `Column ${i}`).join(' | ') + ' |\n|' + '---|'.repeat(12);
  say(`Costs:\n\n${head}\n| a |`);
  const box = stream().querySelector('.tablebox')!;
  box.scrollLeft = 240;
  advance(150); say(`Costs:\n\n${head}\n| a |\n| b |`); advance(150);
  const table = stream().querySelector('.tablebox')!;
  assert.notEqual(table, box, 'the growing table was drawn anew');
  assert.equal(table.scrollLeft, 240, 'and kept its sideways scroll');
  // the same for code: its code area keeps where it was scrolled
  const code = `Run:\n\n\`\`\`bash\n${'echo x && '.repeat(40)}`;
  advance(150); say(code); advance(150);
  stream().querySelector('.codeblock pre')!.scrollLeft = 300;
  advance(150); say(code + 'echo y'); advance(150);
  assert.equal(stream().querySelector('.codeblock pre')!.scrollLeft, 300);
  // a block of another kind in its place starts at the left
  advance(150); say('Run:\n\nnothing to run'); advance(150);
  assert.equal(stream().querySelector('.codeblock'), null);
});

test('the dock stays at its bottom while the reply grows when Owner was there, and stays where he scrolled when he wasn’t', () => {
  const { msgs, say, advance } = dockPage();
  // the list is as tall as what it holds: 1 px a character, in a 300 px window
  Object.defineProperty(msgs, 'scrollHeight', { get: () => 300 + msgs.textContent.length, configurable: true });
  msgs.clientHeight = 300;
  say('Start.');
  msgs.scrollTop = msgs.scrollHeight - msgs.clientHeight;
  advance(150); say('Start.\n\n' + 'More words. '.repeat(50));
  advance(5); say('Start.\n\n' + 'More words. '.repeat(80));
  advance(150);
  assert.equal(msgs.scrollTop, msgs.scrollHeight, 'pinned to the bottom after the redraw that came later');
  // he scrolls up to read: the redraws leave him there
  msgs.scrollTop = 0;
  advance(150); say('Start.\n\n' + 'More words. '.repeat(120));
  advance(5); say('Start.\n\n' + 'More words. '.repeat(160));
  advance(150);
  assert.equal(msgs.scrollTop, 0);
});

test('no flicker: blocks already drawn the same stay the same nodes, and the reply is never blank between redraws', () => {
  const { say, stream, advance } = dockPage();
  say('# Plan\n\nFirst paragraph.\n\n```bash\nnpm test\n```\n\nSecond');
  const node = stream();
  const [h, p1, code] = node.querySelector('.rt')!.children;
  for (let i = 0; i < 20; i++) {
    advance(30);
    say('# Plan\n\nFirst paragraph.\n\n```bash\nnpm test\n```\n\nSecond' + ' word'.repeat(i + 1));
    assert.ok(node.textContent.startsWith('PlanFirst paragraph.'), 'what was drawn stays drawn');
  }
  advance(150);
  const kids = node.querySelector('.rt')!.children;
  assert.equal(kids[0], h, 'the heading is the same node');
  assert.equal(kids[1], p1, 'so is the first paragraph');
  assert.equal(kids[2], code, 'and the code block, with its Copy button');
  assert.match(kids[3].textContent, /^Second( word){20}$/);
});

test("Nubla's quick reply beside a full turn streams formatted too, and the finished line takes the stream's place", () => {
  const { run, msgs, say, stream, advance } = dockPage();
  say('Working on **it**');
  run(`S.nova.aside = { since: 7, text: '' }`);
  run(`novaText({ since: 7, text: 'Quick: *yes*, ~~no~~', aside: true })`);
  const aside = msgs.querySelector('[data-stream="7"]')!;
  assert.equal(aside.querySelector('em')?.textContent, 'yes');
  assert.equal(aside.querySelector('del')?.textContent, 'no');
  assert.equal(stream().querySelector('strong')?.textContent, 'it');
  // the turn ends: its line is in the chat, the stream is gone, and a redraw still due draws nowhere
  say('Working on **it** and more');
  run(`S.nova = { thinking: false, live: null, aside: null }; S.chat = [{ id: 1, at: Date.now(), who: 'nova', text: 'Working on **it** and more, done.' }]; renderDock()`);
  advance(500);
  assert.equal(msgs.querySelector('.m.streaming'), null);
  assert.equal(msgs.querySelector('.m.nova strong')?.textContent, 'it');
  assert.equal(msgs.querySelectorAll('.rt-caret').length, 0);
});
