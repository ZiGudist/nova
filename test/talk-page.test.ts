// The dashboard while Nova writes a reply: /api/events sends the text as it grows (nova-text), which the dock draws in
// place under Nova's live steps, with no refetch of the state; the other events still make it look again. The page's own
// scripts (core.js, rich.js, model.js and dock.js) run in a VM on test/page-dom.ts's document, fed a scripted stream.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { Doc, settle } from './page-dom.ts';

function streamPage() {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const [id, tag] of [['dockMark', 'nova-mark'], ['brandMark', 'nova-mark'], ['dockState', 'span'], ['connDot', 'span'], ['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['msgs', 'div'], ['toasts', 'div'], ['novaSphere', 'nova-sphere']] as const) {
    const e = doc.createElement(tag); e.id = id; doc.body.append(e);
  }
  const bar = doc.createElement('div'); bar.id = 'callBar'; bar.hidden = true;
  for (const cls of ['state', 'time']) { const e = doc.createElement('span'); e.className = cls; bar.append(e); }
  doc.body.append(bar);
  const hero = doc.createElement('div'); hero.id = 'novaCall';
  for (const cls of ['hint', 'live', 'acts']) { const e = doc.createElement('span'); e.className = cls; hero.append(e); }
  for (const cls of ['time', 'state']) { const e = doc.createElement('span'); e.className = cls; hero.querySelector('.live')!.append(e); }
  for (const act of ['mute', 'end']) { const b = doc.createElement('button'); b.dataset.act = act; b.append(doc.createElement('use')); hero.querySelector('.acts')!.append(b); }
  doc.body.append(hero);
  // the event stream: what the test pushes is what the page reads next
  const feed: string[] = [];
  let wake: (() => void) | null = null;
  const push = (s: string) => { feed.push(s); wake?.(); };
  const paths: string[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (path: string) => {
      paths.push(path);
      if (path !== '/api/events') return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      return { ok: true, status: 200, body: { getReader: () => ({ read: async () => { while (!feed.length) await new Promise<void>(r => (wake = r)); return { value: new TextEncoder().encode(feed.shift()!), done: false }; } }) } };
    },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  // what the rest of the page would give: here a refetch of the state is only counted
  runInContext(`'use strict'; var refetched = 0; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() { refetched++; } function linkChips() { return null; }`, sandbox);
  load('dock.js');
  const run = (code: string) => runInContext(code, sandbox);
  return { doc, run, push, paths };
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test("the dashboard draws Nova's reply as it streams: nova-text updates it in place under the live steps, with no refetch, and the other events still refetch", async () => {
  const { doc, run, push, paths } = streamPage();
  // the state from the turn's start: its run starts its own row, which the text names, a moment later
  run(`S = { chat: [], jobs: [], projects: [], approvals: [], nova: { thinking: true, live: { since: 4, steps: [{ at: 1, kind: 'step', label: 'Reading the server log' }] } } }; renderDock()`);
  const msgs = doc.getElementById('msgs')!;
  assert.equal(msgs.querySelector('.m.streaming'), null, 'no words yet, no reply being written');
  void run('stream()');
  await settle();
  assert.deepEqual(paths, ['/api/events']);
  // an event can come in two reads
  push('event: nova-text\ndata: {"since":5,"te');
  await settle();
  assert.equal(msgs.querySelector('.m.streaming'), null, 'half an event is not read yet');
  push('xt":"Hel"}\n\n');
  await settle();
  const node = msgs.querySelector('[data-stream="4"]')!;
  assert.ok(node, "the reply being written shows, as the turn under way's");
  assert.equal(node.textContent, 'Hel');
  assert.ok(msgs.querySelector('.nlive') || msgs.querySelector('.thinking'), 'under the live steps');
  assert.equal(node.closest('.m')!.querySelector('.writing')!.textContent, 'writing…');
  push('event: nova-text\ndata: {"since":5,"text":"Hello there, **all** quiet."}\n\n');
  // a fast stream is redrawn at most about every 100 ms (rich.js richStream): the redraw comes a moment later
  for (let i = 0; i < 60 && !node.querySelector('strong'); i++) await sleep(50);
  assert.equal(msgs.querySelector('[data-stream="4"]'), node, 'the same node, drawn in place');
  assert.equal(node.textContent, 'Hello there, all quiet.', 'as rich text while it is written');
  assert.equal(node.querySelector('strong')!.textContent, 'all');
  assert.equal(run('S.nova.live.text'), 'Hello there, **all** quiet.', 'kept with its turn, for the next redraw');
  // a quick reply's text with no quick reply going is not drawn
  push('event: nova-text\ndata: {"since":99,"text":"stray","aside":true}\n\n');
  await sleep(250);
  assert.doesNotMatch(msgs.textContent, /stray/);
  assert.equal(run('refetched'), 0, 'nothing of it made the page refetch the state');
  push('data: changed\n\n');
  await sleep(250);
  assert.equal(run('refetched'), 1, 'any other event still does');
  // a quick reply beside a full turn streams under its own line
  run(`S.nova.aside = { since: 7, text: '' }`);
  push('event: nova-text\ndata: {"since":7,"text":"Still on the failed job.","aside":true}\n\n');
  await settle();
  const aside = msgs.querySelector('[data-stream="7"]')!;
  assert.equal(aside.textContent, 'Still on the failed job.');
  assert.equal(aside.closest('.m')!.querySelector('.writing')!.textContent, 'writing…');
  assert.equal(aside.closest('.m')!.querySelector('b')!.textContent, 'Nubla', "a quick reply beside a full turn is Nubla's");
  assert.equal(node.closest('.m')!.querySelector('b')!.textContent, 'Nova', "the full turn's is Nova's");
  assert.equal(msgs.querySelector('[data-stream="4"]')!.textContent, 'Hello there, all quiet.', 'the full turn\'s text stays');
});

test("the first words show as soon as they come, before the page's state has said the turn started", async () => {
  const { doc, run, push } = streamPage();
  run(`online = true; S = { chat: [], jobs: [], projects: [], approvals: [], nova: { thinking: false, live: null } }; renderDock()`);
  const msgs = doc.getElementById('msgs')!;
  assert.equal(doc.getElementById('dockState')!.textContent, 'Ready');
  void run('stream()');
  await settle();
  push('event: nova-text\ndata: {"since":5,"text":"I\'m doing well"}\n\n');
  await settle();
  assert.equal(msgs.querySelector('[data-stream="5"]')?.textContent, "I'm doing well");
  assert.match(msgs.querySelector('.thinking')!.textContent, /Nova is thinking/, 'the turn shows as under way');
  assert.equal(doc.getElementById('dockState')!.textContent, 'Thinking…');
});
