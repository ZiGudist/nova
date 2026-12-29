// The dashboard's streams: above the dock's main chat, one row per objective under way with its latest line and how
// many lines Owner hasn't read, opening its thread; a Clear for the main chat; a thread's streaming text kept out of the
// main chat; and in a thread's drawer, a composer that talks to Nova by default, with its expert one tap away. The
// page's own scripts run in a VM on test/page-dom.ts's document.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, settle } from './page-dom.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

function page() {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const [id, tag] of [['dockMark', 'nova-mark'], ['brandMark', 'nova-mark'], ['dockWho', 'b'], ['dockState', 'span'], ['talkSwitch', 'button'], ['sayText', 'textarea'], ['connDot', 'span'], ['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['streams', 'div'], ['chatClear', 'button'], ['msgs', 'div'], ['toasts', 'div'], ['drawer', 'div'], ['drawerScrim', 'div']] as const) {
    const e = doc.createElement(tag); e.id = id; doc.body.append(e);
  }
  const posts: { path: string; body: any }[] = [];
  const opened: string[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (path: string, o: any = {}) => { if (o.method === 'POST') posts.push({ path, body: JSON.parse(o.body) }); return { ok: true, status: 200, json: async () => ({ reply: null }), text: async () => '{}' }; },
    __opened: opened,
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(`'use strict'; var refetched = 0; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() { refetched++; } function linkChips() { return null; } function boardCards() { return []; } function openThread(k) { __opened.push(k); }`, sandbox);
  load('dock.js');
  return { doc, run: (code: string) => runInContext(code, sandbox), posts, opened, load, sandbox };
}
const row = (id: number, label: string, title: string, last: string | null, unread: number, thinking = false) => ({ id, project: 'demo', label, title, status: 'started', last: last ? { at: 1_800_000_000_000 + id, who: 'system', text: last } : null, unread, nova: thinking ? { thinking: true, live: null, aside: null, talk: { with: 'nubla', turn: 'nubla' } } : null });
const base = (streams: unknown[], chat: unknown[] = []) => JSON.stringify({ chat, streams, jobs: [], projects: [{ key: 'demo', label: 'Demo', mode: 'experts' }], approvals: [], nova: { thinking: false }, talk: { with: 'nubla', turn: null } });

test('the dock has a Clear button and a streams list above the main chat, in the page itself', () => {
  assert.match(html, /id="chatClear"/);
  const streams = html.indexOf('id="streams"'), msgs = html.indexOf('id="msgs"');
  assert.ok(streams > 0 && streams < msgs, 'the streams list comes before the chat');
});

test('the streams list: one row per objective under way, with its project, title, latest line and unread count; a tap opens its thread', () => {
  const { doc, run, opened } = page();
  run(`online = true; S = ${base([row(7, 'Demo', 'Alpha export', 'Job 9: tests pass', 3, true), row(8, 'Demo', 'Beta login', null, 0)])}; renderDock()`);
  const rows = doc.getElementById('streams')!.querySelectorAll('.stream-row');
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.equal(a.querySelector('.st-title')!.textContent, 'Alpha export');
  assert.match(a.querySelector('.st-proj')!.textContent, /Demo/);
  assert.equal(a.querySelector('.st-last')!.textContent, 'Job 9: tests pass');
  assert.equal(a.querySelector('.st-unread')!.textContent, '3');
  assert.ok(a.querySelector('.st-busy'), 'its Nova is at work');
  assert.equal(b.querySelector('.st-unread'), null, 'nothing unread: no count');
  assert.equal(b.querySelector('.st-last')!.textContent, 'Nothing said yet.');
  assert.match(a.getAttribute('aria-label')!, /Alpha export.*3 unread/);
  click(a);
  assert.deepEqual(opened, ['o7']);
  // no stream: the list hides
  run(`S = ${base([])}; drawn.streams = null; renderDock()`);
  assert.equal(doc.getElementById('streams')!.hidden, true);
});

test('Clear in the dock says "clear" to Nova, which empties the main chat', async () => {
  const { doc, run, posts } = page();
  run(`online = true; S = ${base([])}; renderDock()`);
  click(doc.getElementById('chatClear')!);
  await settle();
  assert.deepEqual(posts, [{ path: '/api/say', body: { text: 'clear' } }]);
  assert.equal(run('refetched'), 1);
});

test("a thread's streaming text never shows in the main chat; the main chat's still does", () => {
  const { doc, run } = page();
  run(`online = true; S = ${base([])}; S.nova = { thinking: true, live: { since: 5, steps: [] } }; renderDock()`);
  run(`novaText({ since: 9, text: 'Writing in a thread', stream: 'o7' })`);
  assert.ok(!doc.getElementById('msgs')!.textContent.includes('Writing in a thread'));
  run(`novaText({ since: 5, text: 'Writing in the main chat' })`);
  assert.ok(doc.getElementById('msgs')!.textContent.includes('Writing in the main chat'));
});

test("in a thread's drawer the composer talks to Nova by default, and To its expert sends his words to the expert as before; a Clear there resets Nova's conversation in that thread", async () => {
  const p = page();
  p.run(`online = true; S = ${base([row(7, 'Demo', 'Alpha export', null, 0)])}; S.board = []; S.objectives = [];`);
  p.load('thread.js');
  p.run(`THREAD = { key: 'o7', draft: '', items: [], objective: { id: 7, status: 'started', lead: 'nova', project: 'demo' }, loading: false, job: null }; threadCard = () => ({ key: 'o7', objectiveId: 7, project: 'demo', label: 'Demo', title: 'Alpha export', bucket: 'working', statusLine: '', jobs: [], pr: null, lastAt: 0 });`);
  const box = p.doc.createElement('div'); box.id = 'thCompose'; p.doc.body.append(box);
  p.run('buildComposer()');
  const ta = p.doc.getElementById('thText') as El;
  const toNova = p.doc.getElementById('thToNova') as El, toTask = p.doc.getElementById('thToTask') as El;
  assert.equal(toNova.getAttribute('aria-pressed'), 'true', 'To Nova is the default');
  assert.equal(toTask.getAttribute('aria-pressed'), 'false');
  assert.equal(toTask.textContent, 'To its expert');
  assert.match(ta.placeholder, /Nova/);
  const submit = async (text: string) => { ta.value = text; box.querySelector('form')!.onsubmit!({ preventDefault() {} } as any); await settle(); };
  await submit('How far is it?');
  assert.deepEqual(p.posts.at(-1), { path: '/api/objectives/7/nova', body: { text: 'How far is it?' } });
  click(toTask);
  assert.equal(toTask.getAttribute('aria-pressed'), 'true');
  assert.equal(ta.placeholder, 'Message its expert…');
  await submit('Use CSV.');
  assert.deepEqual(p.posts.at(-1), { path: '/api/objectives/7/say', body: { text: 'Use CSV.' } });
  click(p.doc.getElementById('thClear')!);
  await settle();
  assert.deepEqual(p.posts.at(-1), { path: '/api/objectives/7/nova', body: { text: 'clear' } });
});

test("a thread's drawer shows its own Nova turn while it works, and its streaming text", () => {
  const p = page();
  p.run(`online = true; S = ${base([row(7, 'Demo', 'Alpha export', null, 0)])}; S.streams[0].nova = { thinking: true, live: { since: 11, steps: [{ at: 1, kind: 'step', label: 'Reading job 9' }] }, aside: null, talk: { with: 'nubla', turn: 'nubla' } }; S.board = []; S.objectives = [];`);
  p.load('thread.js');
  p.run(`THREAD = { key: 'o7', draft: '', items: [], objective: { id: 7, status: 'started', lead: 'nova', project: 'demo' }, loading: false, job: null };`);
  const live = p.run('threadLive(threadCard ? { objectiveId: 7 } : null)') as El;
  assert.ok(live, 'a live block');
  assert.match(live.textContent, /Nubla is thinking/);
  assert.match(live.textContent, /Reading job 9/);
  p.run(`novaText({ since: 11, text: 'Job 9 is in review', stream: 'o7' })`);
  const again = p.run('threadLive({ objectiveId: 7 })') as El;
  assert.match(again.textContent, /Job 9 is in review/);
});
