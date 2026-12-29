// The dashboard with Nubla and Nova: each of their lines says who said it, with Nubla's small orb or Nova's mark; the
// dock's title says who Owner talks with, and its switch brings Nova or goes back to Nubla, said in the chat as his words;
// the live turn says who is thinking and writing. The page's own scripts run in a VM on test/page-dom.ts's document.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { Doc, settle } from './page-dom.ts';

function page() {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const [id, tag] of [['dockMark', 'nova-mark'], ['brandMark', 'nova-mark'], ['dockWho', 'b'], ['dockState', 'span'], ['talkSwitch', 'button'], ['sayText', 'textarea'], ['connDot', 'span'], ['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['msgs', 'div'], ['toasts', 'div'], ['novaSphere', 'nova-sphere']] as const) {
    const e = doc.createElement(tag); e.id = id; doc.body.append(e);
  }
  doc.getElementById('talkSwitch')!.hidden = true;
  const bar = doc.createElement('div'); bar.id = 'callBar'; bar.hidden = true;
  for (const cls of ['state', 'time']) { const e = doc.createElement('span'); e.className = cls; bar.append(e); }
  doc.body.append(bar);
  const hero = doc.createElement('div'); hero.id = 'novaCall';
  for (const cls of ['hint', 'live', 'acts']) { const e = doc.createElement('span'); e.className = cls; hero.append(e); }
  for (const cls of ['time', 'state']) { const e = doc.createElement('span'); e.className = cls; hero.querySelector('.live')!.append(e); }
  for (const act of ['mute', 'end']) { const b = doc.createElement('button'); b.dataset.act = act; b.append(doc.createElement('use')); hero.querySelector('.acts')!.append(b); }
  doc.body.append(hero);
  const posts: { path: string; body: any }[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (path: string, o: any = {}) => { if (o.method === 'POST') posts.push({ path, body: JSON.parse(o.body) }); return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' }; },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(`'use strict'; var refetched = 0; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() { refetched++; } function linkChips() { return null; }`, sandbox);
  load('dock.js');
  return { doc, run: (code: string) => runInContext(code, sandbox), posts };
}
const line = (id: number, text: string, persona: string | null) => ({ id, at: 1_800_000_000_000 + id, who: 'nova', text, persona, kind: 'reply', choices: null, steps: null, step_count: 0, thought_count: 0, worked_ms: null });

test("each line says who said it: Nubla's with its small orb, Nova's with its mark", () => {
  const { doc, run } = page();
  run(`online = true; S = { chat: ${JSON.stringify([line(1, 'Got it, Owner.', 'nubla'), line(2, 'Stream the rows.', null)])}, jobs: [], projects: [], approvals: [], nova: { thinking: false }, talk: { with: 'nubla', turn: null } }; renderDock()`);
  const [a, b] = doc.getElementById('msgs')!.querySelectorAll('.m.nova');
  assert.ok(a.classList.contains('nubla'));
  assert.equal(a.querySelector('.m-h b')!.textContent, 'Nubla');
  assert.ok(a.querySelector('.m-h .nubla-mark'), "Nubla's orb");
  assert.equal(a.querySelector('nova-mark'), null);
  assert.ok(!b.classList.contains('nubla'));
  assert.equal(b.querySelector('.m-h b')!.textContent, 'Nova');
  assert.ok(b.querySelector('.m-h nova-mark'), "Nova's mark");
});

test("the dock's title says who he talks with, and its switch brings Nova or goes back to Nubla, in his words", async () => {
  const { doc, run, posts } = page();
  run(`online = true; S = { chat: [], jobs: [], projects: [], approvals: [], nova: { thinking: false }, talk: { with: 'nubla', turn: null } }; renderDock()`);
  const who = doc.getElementById('dockWho')!, sw = doc.getElementById('talkSwitch')!;
  assert.deepEqual([who.textContent, sw.hidden, sw.textContent], ['Nubla', false, 'Talk to Nova']);
  assert.deepEqual([doc.getElementById('sayText')!.placeholder, doc.getElementById('sayText')!.getAttribute('aria-label')], ['Ask Nubla anything, on any project…', 'Message to Nubla'], 'his message goes to whoever he talks with');
  await run('switchTalk()'); await settle();
  assert.deepEqual(posts.at(-1), { path: '/api/say', body: { text: 'get Nova' } });
  run(`S.talk = { with: 'nova', turn: null }; renderDock()`);
  assert.deepEqual([who.textContent, sw.textContent, doc.getElementById('sayText')!.placeholder], ['Nova', 'Back to Nubla', 'Ask Nova anything, on any project…']);
  await run('switchTalk()'); await settle();
  assert.deepEqual(posts.at(-1), { path: '/api/say', body: { text: 'back to Nubla' } });
  assert.match(readFileSync(new URL('../web/app/boot.js', import.meta.url), 'utf8'), /\$\('talkSwitch'\)\.onclick = \(\) => void switchTalk\(\);/, 'the button is wired');
  assert.match(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'), /<b id="dockWho">Nubla<\/b>[\s\S]*id="talkSwitch"/);
});

test('the live turn says who is thinking and who is writing: Nubla in a quick turn, Nova in a full one', () => {
  const { doc, run } = page();
  run(`online = true; S = { chat: [], jobs: [], projects: [], approvals: [], nova: { thinking: true, live: { since: 5, steps: [], text: 'On it' } }, talk: { with: 'nubla', turn: 'nubla' } }; renderDock()`);
  const msgs = doc.getElementById('msgs')!;
  assert.match(msgs.querySelector('.thinking')!.textContent, /^Nubla is thinking…/);
  const writing = msgs.querySelector('.m.streaming')!;
  assert.deepEqual([writing.querySelector('b')!.textContent, writing.classList.contains('nubla')], ['Nubla', true]);
  run(`S.talk = { with: 'nova', turn: 'nova' }; drawn.talk = null; renderDock()`);
  assert.match(msgs.querySelector('.thinking')!.textContent, /^Nova is thinking…/);
  assert.equal(msgs.querySelector('.m.streaming b')!.textContent, 'Nova');
});
