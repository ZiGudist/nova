// The Update pill and panel (web/app/update.js), shared by the Mac's window and the phone: the pill with how many pull
// requests main has that Nova doesn't run; the panel with the running version, those pull requests with titles, the
// packages that change, the Mac app's rebuild command when it changed, and what is at work; Update, Update now (after a
// confirm that names what stops), Cancel, and Roll back to a kept release (after a confirm). The page's own scripts run
// in a VM on test/page-dom.ts's document.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, settle, type El } from './page-dom.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
function page() {
  const doc = new Doc();
  (doc as any).removeEventListener = () => {};
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  const pill = doc.createElement('span'); pill.id = 'updPillBox'; pill.hidden = true; doc.body.append(pill);
  const toasts = doc.createElement('div'); toasts.id = 'toasts'; doc.body.append(toasts);
  const posts: { path: string; body: any }[] = [];
  const asked: any[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (path: string, init: any = {}) => { posts.push({ path, body: init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 202, json: async () => ({ text: 'ok' }) }; },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  for (const f of ['core.js', 'rich.js']) runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  // what update.js uses from the other parts: the state, a refresh, the confirm dialog, and Settings' rows
  runInContext(`'use strict'; var S = null; var refreshed = 0; function refresh() { refreshed++; } var answer = true;
    function askFirst(o) { asked.push(o); return Promise.resolve(answer); }
    function srow(label, hint, ...controls) { const r = el('div', 'srow'); r.append(el('b', null, label), el('small', null, hint), ...controls); return r; }
    function selectInput(options, value, onChange) { const s = el('select', 'input'); for (const [v, l] of options) { const o = el('option', null, l); o.value = v; if (v === value) o.selected = true; s.append(o); } s.value = value; s.onchange = () => onChange(s.value); return s; }
    var dirtied = 0; function markDirty() { dirtied++; }`, Object.assign(sandbox, { asked }));
  runInContext(readFileSync(new URL('../web/app/update.js', import.meta.url), 'utf8'), sandbox, { filename: 'update.js' });
  const run = (code: string) => runInContext(code, sandbox);
  const set = (u: unknown) => run(`S = { update: ${JSON.stringify(u)} }`);
  const modal = () => doc.querySelector('.upd-dlg') as El | null;
  const button = (label: string, within: El = doc.documentElement) => within.querySelectorAll('button').find(b => b.textContent === label) as El;
  return { doc, run, set, posts, asked, modal, button, pill };
}
const view = (extra: Record<string, unknown> = {}) => ({
  running: { sha: A, release: true, builtAt: Date.parse('2026-11-02T14:05:00Z'), root: `/Users/z/.nova/releases/${A}` }, repo: 'owner/nova', base: 'main',
  available: { sha: B, short: 'bbbbbbb', from: A, at: Date.now(), count: 2, commits: 3, files: 9, mac: true, note: null,
    prs: [{ number: 58, title: 'Chat panel markdown' }, { number: 62, title: 'Update button: Nova runs from its own copy' }],
    deps: { added: ['yaml@2.8.0'], removed: ['gsap@3.15.0'], changed: ['zod 4.6.7 → 4.7.0'] } },
  checkedAt: Date.now(), checkError: null, blocked: null, job: null, failure: null, atWork: ['a call is on', '2 agents are working'],
  kept: [{ sha: A, short: 'aaaaaaa', builtAt: 2, prs: [], mac: false, bad: null, running: true, refusal: null }, { sha: C, short: 'ccccccc', builtAt: 1, prs: [{ number: 57, title: 'Folds' }], mac: false, bad: null, running: false, refusal: null }],
  auto: false, macRebuild: '~/.nova/releases/current/mac/build.sh --install', configPath: '~/.nova/nova.config.json', roleChoicesPath: '~/.nova/roles.json', ...extra,
});

test("the Update pill shows while main has merges Nova doesn't run, with their count; it opens the panel with what Nova runs, what came in, the packages, the Mac app's rebuild and what is at work", async () => {
  const p = page();
  p.set(view());
  p.run('renderUpdatePill()');
  assert.equal(p.pill.hidden, false);
  const pill = p.pill.querySelector('button')!;
  assert.equal(pill.textContent, 'Update2');
  assert.equal(pill.title, "main has 2 pull requests Nova doesn't run yet");
  click(pill);
  const m = p.modal()!;
  assert.ok(m, 'the panel');
  const text = m.textContent;
  assert.match(text, /^Update NovaNova runs aaaaaaa, built /);
  assert.match(text, /main is at bbbbbbb: 2 pull requests came in#58 Chat panel markdown#62 Update button: Nova runs from its own copy/);
  assert.match(text, /Packages: 1 added, 1 removed, 1 changedadded yaml@2\.8\.0removed gsap@3\.15\.0zod 4\.6\.7 → 4\.7\.0/);
  assert.match(text, /The Mac app changed tooOnce Nova runs this update, rebuild the app:~\/\.nova\/releases\/current\/mac\/build\.sh --install/);
  assert.match(text, /At work nowA call is on and 2 agents are working\. An update waits until they are done; Update now stops them\./);
  assert.match(text, /Kept releasesccccccc built .*#57 Folds/);
  // nothing new: the pill goes, and the panel says Nova runs main's latest
  p.set(view({ available: null }));
  p.run('renderUpdatePill(); drawUpdate()');
  assert.equal(p.pill.hidden, true);
  assert.match(p.modal()!.textContent, /Nova runs main's latest commit\. Checked just now\./);
});

test('Update now asks first, naming what stops, then asks Nova for exactly the commit the panel showed, at once; Update asks too, and waits', async () => {
  const p = page();
  p.set(view());
  p.run('openUpdate()');
  click(p.button('Update now…', p.modal()!));
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(p.asked.at(-1))), { title: 'Update Nova now?', text: 'Nova restarts on bbbbbbb as soon as it is built and checked, without waiting.', warn: 'A call is on and 2 agents are working. They stop now, and Nova picks the jobs up again when it starts; a missed automation runs once then.', yes: 'Update now' });
  assert.deepEqual(p.posts.filter(x => x.path === '/api/update'), [{ path: '/api/update', body: { sha: B, now: true } }]);
  click(p.button('Update', p.modal()!));
  await settle();
  assert.equal(p.asked.at(-1).title, 'Update Nova to bbbbbbb?');
  assert.deepEqual(p.posts.filter(x => x.path === '/api/update').at(-1), { path: '/api/update', body: { sha: B, now: false } });
  // a No sends nothing
  p.run('answer = false');
  const n = p.posts.length;
  click(p.button('Update now…', p.modal()!));
  await settle();
  assert.equal(p.posts.length, n);
});

test('while an update builds or waits, the pill says so and the panel shows its steps, with Cancel and Update now', async () => {
  const p = page();
  p.set(view({ job: { kind: 'update', sha: B, short: 'bbbbbbb', phase: 'building', step: 'typecheck', now: false, by: 'Owner', startedAt: 1, cancelled: false } }));
  p.run('renderUpdatePill(); openUpdate()');
  assert.equal(p.pill.querySelector('button')!.textContent, 'Updating');
  assert.match(p.pill.querySelector('button')!.title, /^Updating to bbbbbbb: typecheck$/);
  const steps = p.modal()!.querySelectorAll('.upd-steps li').map(li => [li.textContent, li.className]);
  assert.deepEqual(steps, [['Download', 'done'], ['Unpack', 'done'], ['Install', 'done'], ['Typecheck', 'cur'], ['Trial start', ''], ['Wait until nothing is at work', ''], ['Restart', '']]);
  click(p.button('Cancel', p.modal()!));
  await settle();
  assert.deepEqual(p.posts.at(-1), { path: '/api/update/cancel', body: {} });
  // a failed one: the step and why, in red, and the pill says so once nothing is new
  p.set(view({ available: null, failure: { kind: 'update', sha: B, step: 'install', text: 'npm ERR! could not resolve zod@9', at: 5 } }));
  p.run('renderUpdatePill(); drawUpdate()');
  assert.equal(p.pill.querySelector('button')!.textContent, 'Update failed');
  assert.match(p.modal()!.textContent, /The last update to bbbbbbb stopped at the install step, so Nova kept running what it ran\.npm ERR! could not resolve zod@9/);
});

test('Roll back goes to a kept release after a confirm; one Nova refuses shows why and does nothing; with the Mac app too old, the panel says to rebuild it and offers no Update', async () => {
  const p = page();
  p.set(view({ kept: [...view().kept, { sha: 'd'.repeat(40), short: 'ddddddd', builtAt: 0, prs: [], mac: false, bad: { at: 1, why: 'x' }, running: false, refusal: 'ddddddd kept stopping when it ran, so Nova won\'t go back to it.' }] }));
  p.run('openUpdate()');
  click(p.button('Roll back…', p.modal()!));
  await settle();
  assert.equal(p.asked.at(-1).title, 'Roll back Nova to ccccccc?');
  assert.match(p.asked.at(-1).warn, /^At work now: A call is on and 2 agents are working\. Nova waits for them\.$/);
  assert.deepEqual(p.posts.at(-1), { path: '/api/releases/rollback', body: { sha: C } });
  const bad = p.modal()!.querySelectorAll('button').filter(b => b.textContent === 'Roll back…')[1];
  assert.equal(bad.disabled, true);
  assert.match(bad.title, /kept stopping/);
  p.set(view({ blocked: "Update works from Nova.app, which starts Nova's releases, and this Nova runs from your checkout." }));
  p.run('drawUpdate()');
  assert.match(p.modal()!.textContent, /Update works from Nova\.app/);
  assert.equal(p.button('Update now…', p.modal()!), undefined, 'no Update while it would build nothing');
});

test("Settings → General: Nova's version, its update and kept releases, and the auto-update switch on the draft", () => {
  const p = page();
  p.set(view());
  p.run('var d = { selfUpdate: false }; document.body.append(updateCard(d))');
  const sel = p.doc.querySelector('select')!;
  assert.equal(sel.value, 'false');
  sel.value = 'true';
  sel.onchange();
  assert.equal(p.run('d.selfUpdate'), true);
  assert.equal(p.run('dirtied'), 1, 'it saves with the others, from the Save bar');
  assert.match(p.doc.body.textContent, /Update by itself.*Nova runs aaaaaaa.*Kept releases/);
  assert.ok(p.button('Open the update panel'));
});
