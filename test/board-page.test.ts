// The Board on a page of its own, and Nova in its place on Home. index.html has the Board's count, chips, columns and
// ended cards on their own page, second in the sidebar; Home has Needs you with Nova's sphere right below it, and
// nothing of the board. The page's own scripts (core, model, shell, home, cmdk, projects) run in a VM on the small
// document of test/page-dom.ts: the sidebar's order, the number keys, ⌘K, the Mac app's old "jobs", Home's counts and a
// project's card all open the Board, which draws there as it did on Home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El } from './page-dom.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
/** A page's section of index.html. */
function section(name: string) {
  const m = new RegExp(`<section class="page[^"]*" data-page="${name}"[\\s\\S]*?</section>`).exec(html);
  assert.ok(m, `index.html has a page for ${name}`);
  return m[0];
}
/** The ids in a piece of index.html, in order. */
const ids = (s: string) => [...s.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
const BOARD_IDS = ['boardN', 'boardProjects', 'board', 'ended'];
const ORDER = ['home', 'board', 'tasks', 'pulls', 'projects', 'map', 'news', 'activity', 'settings'];

test("Home: Needs you, then Nova's sphere right below it, a button, with Nubla's orb beside it, its name and the call under it, and nothing of the board", () => {
  const home = ids(section('home'));
  assert.deepEqual(home.slice(home.indexOf('needsHead')), ['needsHead', 'needsN', 'needsBox', 'novaHero', 'novaSphere', 'nublaOrb', 'novaCall'], 'the sphere comes right after Needs you, with Nubla beside it');
  assert.match(section('home'), /<div class="nova-hero" id="novaHero"><div class="nova-pair"><nova-sphere id="novaSphere" role="button" tabindex="0" aria-label="Call Nubla"><\/nova-sphere><button class="nubla-body" id="nublaOrb" type="button" aria-label="Call Nubla">[^]*?<\/button><\/div><div class="nova-name">Nova<\/div><div class="nova-call" id="novaCall">/);
  assert.deepEqual(BOARD_IDS.filter(id => home.includes(id)), [], 'no part of the board is left on Home');
  // the sphere is a module of its own, as Nova's mark is
  assert.match(html, /<script type="module" src="\/nova-sphere\.js"><\/script>/);
});

test('the Board: a page of its own with its count, chips, columns and ended cards, second in the sidebar with key 2', () => {
  assert.deepEqual(ids(section('board')).filter(id => BOARD_IDS.includes(id)), BOARD_IDS);
  assert.match(section('board'), /<h1>Board <span class="n" id="boardN"><\/span><\/h1>/);
  const side = [...html.matchAll(/<button class="nav-item" data-page="(\w+)"[^>]*>[\s\S]*?<span class="kbd">(\d)<\/span><\/button>/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(side, ORDER.map((p, i) => [p, String(i + 1)]), 'each page in the sidebar with its key');
  assert.match(html, /<symbol id="i-board" /, 'its icon is in the sprite');
});

// ---------- the page's own scripts ----------
const now = Date.now();
const card = (id: number, project: string, bucket: string, title: string, more: Record<string, unknown> = {}) => ({
  objectiveId: id, project, label: project === 'nova' ? 'Nova' : 'Hawthorn', title, bucket, needsYou: null, statusLine: `job ${id}: the expert is at work`,
  lastLine: '', lastAt: now, unread: false, pr: null, jobs: [], ...more,
});
const STATE = {
  projects: [{ key: 'nova', label: 'Nova', repo: 'owner/nova', base: 'main', accounts: ['personal'], mode: 'experts', context: null }, { key: 'thorn', label: 'Hawthorn', repo: null, base: 'main', accounts: ['personal'], mode: 'experts', context: null }],
  accounts: { personal: 'Personal' }, contexts: [], usage: [], leadsBusy: [], approvals: [], objectives: [], readyToMerge: [], drafts: [], chat: [], jobs: [], pulls: [], mergeOrders: [], focus: null, focusSet: null,
  board: [
    card(1, 'nova', 'working', 'Rename wrap to wrapText'), card(2, 'thorn', 'working', 'Keep the upload going in the background'),
    card(3, 'nova', 'in-review', 'Read replies aloud', { pr: { number: 36, state: 'open', checks: 'pending' } }), card(4, 'nova', 'done', 'Speed up the parser'),
    card(5, 'thorn', 'failed', 'Show the build time in the footer'),
  ],
};
// what the other parts give the shell; the pages they draw stay empty here
const STUBS = `'use strict';
var THREAD = null, settingsTab = 'general', dirty = false;
function closeThread() {} function renderThread() {} function openThread() {} function renderDock() {} function mapAway() {}
function renderPulls() {} function renderSettingsPage() {} async function loadSettings() {} function freshDraft() {} function renderTasks() {}
var opened = []; function openTask(key) { opened.push(key); }`;

/** The dashboard with `state`; `storage` is this browser's localStorage, kept across a reload when passed again. */
function boot(storage = new Map<string, string>(), state: unknown = STATE) {
  const doc = new Doc(); doc.autoIds = true;
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'test-token'; doc.documentElement.prepend(meta);
  const add = (id: string, parent: El) => { const e = doc.createElement('div'); e.id = id; parent.append(e); return e; };
  // each page and its button in the sidebar, as index.html has them; Home's boxes and the Board's in their pages
  const pages: Record<string, El> = {};
  for (const p of [...ORDER, 'term']) {
    const s = pages[p] = doc.createElement('section'); s.className = 'page'; s.dataset.page = p; doc.body.append(s);
    const b = doc.createElement('button'); b.className = 'nav-item'; b.dataset.page = p; doc.body.append(b);
  }
  for (const id of ['topline', 'briefBox', 'needsHead', 'needsN', 'needsBox']) add(id, pages.home);
  for (const id of BOARD_IDS) add(id, pages.board);
  add('projects', pages.projects);
  const sandbox: Record<string, any> = {
    document: doc, console, performance, innerWidth: 1440, innerHeight: 900,
    setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }), confirm: () => true,
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) }, CSS: { escape: (s: string) => s },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  for (const f of ['core', 'model', 'shell', 'home']) runInContext(readFileSync(new URL(`../web/app/${f}.js`, import.meta.url), 'utf8'), sandbox, { filename: `web/app/${f}.js` });
  runInContext(STUBS, sandbox, { filename: 'stubs.js' });
  for (const f of ['cmdk', 'projects']) runInContext(readFileSync(new URL(`../web/app/${f}.js`, import.meta.url), 'utf8'), sandbox, { filename: `web/app/${f}.js` });
  const run = (code: string) => runInContext(code, sandbox);
  sandbox.__state = JSON.parse(JSON.stringify(state));
  run("S = __state; page = 'home';");
  return { doc, run, pages, storage, $: (id: string) => doc.getElementById(id) as El };
}
/** A value from the page, as plain data: the page's arrays and objects are another realm's. */
const plain = (x: unknown) => JSON.parse(JSON.stringify(x ?? null));
/** Where the page is: the page shown, and the sidebar button marked as current. */
const where = (p: ReturnType<typeof boot>) => ({
  page: p.run('page'),
  shown: p.doc.querySelectorAll('section.page').filter(s => s.classList.contains('on')).map(s => s.dataset.page),
  current: p.doc.querySelectorAll('.nav-item').filter(b => b.getAttribute('aria-current') === 'page').map(b => b.dataset.page),
});
const at = (page: string) => ({ page, shown: [page], current: [page] });
const key = (p: ReturnType<typeof boot>, k: string) => p.run(`onKey({ key: ${JSON.stringify(k)}, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {} })`);

test("the Board's own page draws the board as Home did, and Home no longer draws it", () => {
  const p = boot();
  p.run("go('home')");
  assert.equal(p.$('board').childElementCount, 0, 'Home leaves the board alone');
  assert.ok(p.$('topline').childElementCount > 0 && p.$('needsBox').childElementCount > 0, 'Home draws its counts and Needs you');
  p.run("go('board')");
  assert.deepEqual(where(p), at('board'));
  const cols = p.$('board').querySelectorAll('section.col');
  // each column's heading holds the button that folds it: its title, then its count
  assert.deepEqual(cols.map(c => c.querySelector('h3 .fold-t')!.textContent), ['Working', 'In review', 'Done today']);
  assert.deepEqual(cols.map(c => c.querySelectorAll('.bcard .title').map(t => t.textContent)), [['Rename wrap to wrapText', 'Keep the upload going in the background'], ['Read replies aloud'], ['Speed up the parser']]);
  assert.equal(p.$('boardN').textContent, '4');
  assert.deepEqual(p.$('ended').querySelectorAll('.bcard .title').map(t => t.textContent), ['Show the build time in the footer']);
  // its chips filter it as before, and the filter is kept for next time
  const chips = p.$('boardProjects').querySelectorAll('button.chip');
  assert.deepEqual(chips.map(c => c.textContent), ['All projects', 'Nova', 'Hawthorn']);
  click(chips[2]);
  assert.equal(p.run('boardProject'), 'thorn');
  assert.equal(p.storage.get('nova-board-project'), 'thorn');
  assert.deepEqual(p.$('board').querySelectorAll('.bcard .title').map(t => t.textContent), ['Keep the upload going in the background']);
});

test('the sidebar, the number keys, ⌘K and the Mac app reach the Board; the other pages keep their order', () => {
  const p = boot();
  p.run("go('home')");
  // a sidebar button opens its page the way boot.js wires it
  p.run("document.querySelectorAll('.nav-item').forEach(b => (b.onclick = () => go(b.dataset.page)))");
  click(p.doc.querySelectorAll('.nav-item').find(b => b.dataset.page === 'board')!);
  assert.deepEqual(where(p), at('board'));
  assert.deepEqual(plain(p.run('PAGE_KEYS')), ORDER, "the keys follow the sidebar's order");
  key(p, '1'); assert.equal(p.run('page'), 'home');
  key(p, '2'); assert.equal(p.run('page'), 'board');
  key(p, '3'); assert.equal(p.run('page'), 'tasks');
  key(p, '4'); assert.equal(p.run('page'), 'pulls');
  key(p, '9'); assert.equal(p.run('page'), 'settings');
  key(p, '0'); assert.equal(p.run('page'), 'settings', 'no page has 0');
  // ⌘K: typed, the Board is a page with its key; empty, every page is listed, Settings last
  const found = (p.run("cmdkItems('board')") as any[]).filter(it => it.group === 'Pages');
  assert.deepEqual(plain(found.map(it => [it.title, it.kbd])), [['Board', '2']]);
  p.run("go('home')");
  found[0].run();
  assert.deepEqual(where(p), at('board'));
  assert.deepEqual(plain((p.run("cmdkItems('')") as any[]).filter(it => it.group === 'Pages').map(it => [it.title, it.kbd])),
    [['Home', '1'], ['Board', '2'], ['Tasks', '3'], ['Pull requests', '4'], ['Projects', '5'], ['Map', '6'], ['Newsletter', '7'], ['Activity', '8'], ['Settings', '9']]);
  assert.deepEqual(plain((p.run("cmdkItems('to-do')") as any[]).filter(it => it.group === 'Pages').map(it => it.title)), ['Tasks'], 'its words find the Tasks page, and no longer the Board');
  assert.deepEqual(plain((p.run("cmdkItems('jobs')") as any[]).filter(it => it.group === 'Pages').map(it => it.title)), ['Board'], 'its other words find it too');
  // the Mac app's "Jobs" (its menu and its notifications of a job) lands on the Board; its "Overview" stays Home
  p.run("go('jobs')"); assert.deepEqual(where(p), at('board'));
  p.run("go('overview')"); assert.deepEqual(where(p), at('home'));
});

test('on the Tasks page, C adds a task, as in Linear: not on another page, not while he types, and not over a dialog', () => {
  const p = boot();
  p.run("go('tasks')");
  key(p, 'c');
  assert.deepEqual(plain(p.run('opened')), [null]);
  p.run("go('home')"); key(p, 'c');
  p.run("go('tasks')");
  const input = p.doc.createElement('input'); p.pages.tasks.append(input); input.focus(); key(p, 'c'); input.blur();
  const back = p.doc.createElement('div'); back.className = 'modal-back'; p.doc.body.append(back); key(p, 'c'); back.remove();
  assert.deepEqual(plain(p.run('opened')), [null], 'none of those');
  key(p, 'c');
  assert.deepEqual(plain(p.run('opened')), [null, null]);
  assert.match(readFileSync(new URL('../web/app/boot.js', import.meta.url), 'utf8'), /\$\('taskNew'\)\.onclick = \(\) => openTask\(null\);/, 'and its New task button');
});

test("Home's counts and a project's card open the Board, the card's on its project", () => {
  const p = boot();
  p.run("go('home')");
  const counts = p.$('topline').querySelectorAll('.counts button');
  assert.deepEqual(counts.map(b => b.textContent), ['0 need you', '2 working', '1 in review']);
  click(counts[1]);
  assert.deepEqual(where(p), at('board'));
  p.run("go('home')");
  click(counts[2]);
  assert.deepEqual(where(p), at('board'));
  // Projects: a card's Board button opens the Board on that project alone
  p.run("go('projects')");
  const nova = p.$('projects').querySelector('[data-key="nova"]')!;
  click(nova.querySelectorAll('button').find(b => b.textContent === 'Board')!);
  assert.deepEqual(where(p), at('board'));
  assert.equal(p.run('boardProject'), 'nova');
  assert.deepEqual(p.$('board').querySelectorAll('.bcard .title').map(t => t.textContent), ['Rename wrap to wrapText', 'Read replies aloud', 'Speed up the parser']);
});

// ---------- the board's sections fold, and stay as he left them ----------
/** A fold as he sees it: open or not, its body shown or not, its title, its count, and the dots on its header. */
function fold(section: El) {
  const b = section.querySelector('.fold-btn')!, body = section.querySelector('.fold-b')!, dots = b.querySelector('.fold-dots')!;
  return {
    open: b.getAttribute('aria-expanded'), shown: !body.hidden, title: b.querySelector('.fold-t')!.textContent, n: b.querySelector('.n')?.textContent ?? null,
    dots: dots.hidden ? [] : dots.querySelectorAll('.fold-dot').map(d => d.getAttribute('aria-label')),
  };
}
const columns = (p: ReturnType<typeof boot>) => p.$('board').querySelectorAll('section.col');
const endedFold = (p: ReturnType<typeof boot>) => p.$('ended').querySelector('section.fold')!;

test('the Board: Ended folded by default, Working, In review and Done today open, and each folds by its header and stays as he left it after a reload', () => {
  const p = boot();
  p.run("go('board')");
  assert.deepEqual(columns(p).map(fold), [
    { open: 'true', shown: true, title: 'Working', n: '2', dots: [] },
    { open: 'true', shown: true, title: 'In review', n: '1', dots: [] },
    { open: 'true', shown: true, title: 'Done today', n: '1', dots: [] },
  ]);
  assert.deepEqual(fold(endedFold(p)), { open: 'false', shown: false, title: 'Ended', n: '1', dots: [] });
  assert.equal(endedFold(p).querySelector('h2 .fold-btn')!.textContent, 'Ended1', 'Ended is still a heading, holding the button');
  // its header is a real button, so a click, Enter or Space opens it, and it names the part it opens
  const b = endedFold(p).querySelector('.fold-btn')!;
  assert.deepEqual([b.tagName, b.type, b.getAttribute('aria-controls')], ['BUTTON', 'button', endedFold(p).querySelector('.fold-b')!.id]);
  assert.ok(b.getAttribute('aria-controls'), 'the part it opens has an id');
  assert.notEqual(columns(p)[0].querySelector('.fold-b')!.id, b.getAttribute('aria-controls'), 'each part its own');

  // Ended opened, Working folded to its header and its count: each is kept on this browser
  click(b);
  click(columns(p)[0].querySelector('.fold-btn')!);
  assert.deepEqual(fold(endedFold(p)), { open: 'true', shown: true, title: 'Ended', n: '1', dots: [] });
  assert.deepEqual(fold(columns(p)[0]), { open: 'false', shown: false, title: 'Working', n: '2', dots: [] });
  assert.deepEqual([p.storage.get('nova-fold:board:ended'), p.storage.get('nova-fold:board:working'), p.storage.get('nova-fold:board:review')], ['true', 'false', undefined]);
  // a folded column keeps its cards, out of sight
  assert.deepEqual(columns(p)[0].querySelectorAll('.bcard .title').map(t => t.textContent), ['Rename wrap to wrapText', 'Keep the upload going in the background']);

  // the board drawn again keeps them as they are
  p.run('drawn.board = null; render()');
  assert.deepEqual(columns(p).map(c => fold(c).open), ['false', 'true', 'true']);
  assert.equal(fold(endedFold(p)).open, 'true');

  // a reload: the same browser, a new page
  const again = boot(p.storage);
  again.run("go('board')");
  assert.deepEqual(columns(again).map(c => [fold(c).title, fold(c).open, fold(c).shown]), [['Working', 'false', false], ['In review', 'true', true], ['Done today', 'true', true]]);
  assert.deepEqual([fold(endedFold(again)).open, fold(endedFold(again)).shown], ['true', true]);
  // folded again, it stays folded
  click(endedFold(again).querySelector('.fold-btn')!);
  assert.equal(again.storage.get('nova-fold:board:ended'), 'false');
  const third = boot(again.storage); third.run("go('board')");
  assert.deepEqual(fold(endedFold(third)), { open: 'false', shown: false, title: 'Ended', n: '1', dots: [] });
});

test('a folded board header shows its count, and a dot when a card in it needs him or is unread; open, the cards say it themselves', () => {
  const state = JSON.parse(JSON.stringify(STATE));
  // a card waiting on his yes in Working, an unread one in Ended and one in Done today
  state.board[1] = { ...state.board[1], bucket: 'needs-you', needsYou: { kind: 'approval', approvalId: 4, text: 'Approval #4: npm test' } };
  state.board[4] = { ...state.board[4], unread: true };
  state.board.push(card(6, 'nova', 'done', 'Bump the version', { unread: true }));
  const p = boot(new Map(), state);
  p.run("go('board')");
  // open, no dot: the cards show it
  assert.deepEqual(columns(p).map(c => fold(c).dots), [[], [], []]);
  assert.ok(columns(p)[0].querySelector('.bcard.needs') && columns(p)[2].querySelector('.bcard.unread'));
  // Ended is folded: its unread card shows as a dot on its header, with its count
  assert.deepEqual(fold(endedFold(p)), { open: 'false', shown: false, title: 'Ended', n: '1', dots: ['unread'] });
  // folded, Working says something in it needs him, and Done today that something is unread; In review has neither
  for (const c of columns(p)) click(c.querySelector('.fold-btn')!);
  assert.deepEqual(columns(p).map(c => [fold(c).n, fold(c).dots]), [['2', ['needs you']], ['1', []], ['2', ['unread']]]);
  const dot = columns(p)[0].querySelector('.fold-dot')!;
  assert.deepEqual([dot.className, dot.getAttribute('role'), dot.title], ['fold-dot needs', 'img', 'Something in here needs you']);
  // opened again, the dots go
  click(endedFold(p).querySelector('.fold-btn')!);
  assert.deepEqual(fold(endedFold(p)).dots, []);
});

test('a fold header that had the focus has it again after the board is drawn afresh', async () => {
  const p = boot();
  p.run("go('board')");
  const b = endedFold(p).querySelector('.fold-btn')!;
  b.focus();
  // identity, as yes or no: a failed comparison of two nodes would print the whole page
  assert.ok(p.doc.activeElement === b, 'the header has the focus');
  p.run('drawn.board = null; render()');
  await new Promise(r => setImmediate(r));
  const now = endedFold(p).querySelector('.fold-btn')!;
  assert.ok(now !== b, 'drawn afresh');
  assert.ok(p.doc.activeElement === now, 'the focus is on the new header');
});
