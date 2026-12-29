// Sections that fold (web/app/core.js foldSection): a header button with a chevron, the title and its count, a dot while
// folded when something inside needs Owner or is unread, and the state kept on this device under
// nova-fold:<page>:<section>. Here the helper on its own, then the pages that use it beyond the Board, Tasks and the
// newsletter (their own tests cover those): Pull requests' folds per project, and Settings → Connectors' "Off". The
// page's own scripts run in a VM on test/page-dom.ts's document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, type El } from './page-dom.ts';

const read = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');
/** core.js and `parts` in a VM, after `stubs`; `storage` is the browser's, kept across a reload when passed again. */
function boot({ parts = [] as string[], stubs = '', storage = new Map<string, string>(), ids = [] as string[], refuse = false } = {}) {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'test-token'; doc.documentElement.prepend(meta);
  for (const id of ['toasts', ...ids]) { const e = doc.createElement('div'); e.id = id; doc.body.append(e); }
  const posted: string[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, URL, location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }),
    setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0,
    // a browser that refuses storage (private mode, full): the page goes on with the defaults
    localStorage: refuse ? { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } }
      : { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    // avatars never load here
    Image: class { set src(_v: string) { queueMicrotask(() => (this as any).onerror?.()); } },
    fetch: async (path: string) => { posted.push(path); return { ok: true, status: 200, json: async () => ({}) }; },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  runInContext(read('app/core.js'), sandbox, { filename: 'web/app/core.js' });
  if (stubs) runInContext(`'use strict';\n${stubs}`, sandbox, { filename: 'stubs.js' });
  for (const f of parts) runInContext(read(`app/${f}.js`), sandbox, { filename: `web/app/${f}.js` });
  const run = (code: string) => runInContext(code, sandbox);
  return { doc, run, storage, posted, sandbox, $: (id: string) => doc.getElementById(id) as El };
}
/** A fold as he sees it: open or not, its body shown or not, its header's words, and the words of the dots on it. */
function fold(section: El) {
  const b = section.querySelector('.fold-btn')!, body = section.querySelector('.fold-b')!, dots = b.querySelector('.fold-dots')!;
  return { open: b.getAttribute('aria-expanded'), shown: !body.hidden, head: b.textContent, dots: dots.hidden ? [] : dots.querySelectorAll('.fold-dot').map(d => d.getAttribute('aria-label')) };
}

// ---------- the helper ----------
test('foldSection: folded by default, its header a button that names the part it opens; a click opens it and this browser keeps that', () => {
  const p = boot();
  const make = () => p.run(`foldSection('board:ended', 'Ended', 2, [el('p', 'x', 'one'), el('p', 'x', 'two')])`) as El;
  const s = make();
  assert.deepEqual([s.tagName, s.className, s.dataset.fold], ['SECTION', 'fold folded', 'board:ended']);
  const b = s.querySelector('.fold-btn')!, body = s.querySelector('.fold-b')!;
  assert.deepEqual([b.tagName, b.type, b.getAttribute('aria-expanded'), b.getAttribute('aria-controls'), body.id], ['BUTTON', 'button', 'false', 'fold-board-ended', 'fold-board-ended']);
  assert.deepEqual([b.querySelector('svg.chev use')!.getAttribute('href'), b.querySelector('.fold-t')!.textContent, b.querySelector('.n')!.textContent], ['#i-right', 'Ended', '2']);
  // folded, it shows its header only: what is in it stays, out of sight
  assert.deepEqual([body.hidden, body.querySelectorAll('p.x').map(x => x.textContent)], [true, ['one', 'two']]);
  click(b);
  assert.deepEqual([fold(s).open, fold(s).shown, s.className, p.storage.get('nova-fold:board:ended')], ['true', true, 'fold', 'true']);
  // drawn again, it is as he left it; folded again, that is kept too
  const again = make();
  assert.equal(fold(again).open, 'true');
  click(again.querySelector('.fold-btn')!);
  assert.deepEqual([fold(again).open, p.storage.get('nova-fold:board:ended'), fold(make()).open], ['false', 'false', 'false']);
  // anywhere on the header row: its edge, or the count in the button
  const third = make();
  click(third.querySelector('.fold-h')!);
  assert.equal(fold(third).open, 'true');
  click(third.querySelector('.fold-btn .n')!);
  assert.deepEqual([fold(third).open, p.storage.get('nova-fold:board:ended')], ['false', 'false']);
  // what is in it is not its header: a click in the opened part folds nothing
  click(third.querySelector('.fold-h')!);
  click(third.querySelector('.fold-b p.x')!);
  assert.equal(fold(third).open, 'true');
});

test('foldSection: `open` is only the default; what he chose wins, and anything else kept under the key is ignored', () => {
  const p = boot({ storage: new Map([['nova-fold:a:kept', 'false'], ['nova-fold:a:odd', '"yes"'], ['nova-fold:a:broken', '{']]) });
  const open = (key: string, dflt: boolean) => fold(p.run(`foldSection(${JSON.stringify(key)}, 'T', 1, [], { open: ${dflt} })`) as El).open;
  assert.deepEqual([open('a:new', true), open('a:new2', false), open('a:kept', true), open('a:odd', true), open('a:broken', false)], ['true', 'false', 'false', 'true', 'false']);
  // a browser that refuses storage still folds and opens, from the defaults
  const q = boot({ refuse: true });
  const s = q.run(`foldSection('a:x', 'T', 1, [], { open: true })`) as El;
  assert.equal(fold(s).open, 'true');
  click(s.querySelector('.fold-btn')!);
  assert.equal(fold(s).open, 'false');
});

test('foldSection: `force` draws it open whatever was kept (the newsletter\'s search), and a toggle then is not kept', () => {
  const p = boot({ storage: new Map([['nova-fold:news:past', 'false']]) });
  const s = p.run(`foldSection('news:past', 'Past editions', 3, [], { force: true })`) as El;
  assert.equal(fold(s).open, 'true');
  click(s.querySelector('.fold-btn')!);
  assert.deepEqual([fold(s).open, p.storage.get('nova-fold:news:past')], ['false', 'false']);
  click(s.querySelector('.fold-btn')!);
  assert.deepEqual([fold(s).open, p.storage.get('nova-fold:news:past')], ['true', 'false']);
});

test('foldSection: a heading around the button, a mark before the title, words around the count, and the page\'s own controls after the button', () => {
  const p = boot();
  p.run(`var pressed = 0; var extra = el('button', 'btn', 'Apply edition'); extra.onclick = () => pressed++;`);
  const s = p.run(`foldSection('news:current', 'This edition', 2, [], { open: true, cls: 'x', head: 'grp', tag: 'h3', lead: dot('working'), sep: ' · ', note: ' · 1 touches your files', extra })`) as El;
  const h = s.querySelector('.fold-h')!;
  assert.deepEqual([s.className, h.className, h.children.map(c => c.tagName)], ['fold x', 'fold-h grp', ['H3', 'BUTTON']]);
  const b = h.querySelector('h3 .fold-btn')!;
  assert.ok(b.parentNode === h.children[0], 'the button sits in the heading');
  assert.deepEqual(b.children.map(c => c.className), ['ic sm chev', 'dot working', 'fold-t', 'fold-sep', 'n', 'fold-note', 'fold-dots']);
  assert.equal(b.textContent, 'This edition · 2 · 1 touches your files');
  // the page's own button is beside the header's, never in it, and pressing it folds nothing
  click(h.querySelectorAll('button').find(x => x.textContent === 'Apply edition')!);
  assert.deepEqual([p.run('pressed'), fold(s).open], [1, 'true']);
  // a key of any shape makes an id of its own
  assert.equal((p.run(`foldSection('pulls:my.repo/x:recent', 'R', 0, [])`) as El).querySelector('.fold-b')!.id, 'fold-pulls-my-repo-x-recent');
});

test('foldSection: folded, a dot says something in it needs him or is unread, in words a screen reader reads; open, or with nothing waiting, no dot', () => {
  const p = boot();
  const s = p.run(`foldSection('board:working', 'Working', 3, [], { needs: true, unread: true })`) as El;
  assert.deepEqual(fold(s).dots, ['needs you', 'unread']);
  const [needs, unread] = s.querySelectorAll('.fold-dot');
  assert.deepEqual([needs.className, needs.getAttribute('role'), needs.title, unread.className, unread.title], ['fold-dot needs', 'img', 'Something in here needs you', 'fold-dot unread', 'Something in here is unread']);
  assert.equal(s.querySelector('.fold-btn')!.textContent, 'Working3', 'the dots add no words to the header, only their labels');
  click(s.querySelector('.fold-btn')!);
  assert.deepEqual(fold(s).dots, [], 'open: the items say it themselves');
  const quiet = p.run(`foldSection('board:done', 'Done today', 0, [])`) as El;
  assert.deepEqual([fold(quiet).dots, quiet.querySelector('.fold-dots')!.hidden], [[], true]);
});

// ---------- Pull requests ----------
const pr = (number: number, over: Record<string, unknown> = {}) => ({
  number, title: `Change ${number}`, url: `https://github.com/owner/name/pull/${number}`, author: 'me', draft: false, updatedAt: new Date().toISOString(),
  base: 'main', head: `feat/${number}`, headOid: 'h' + number, fork: false, mergeable: 'MERGEABLE', review: null, checks: 'success', checkList: [],
  files: ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: false, jobId: null, behindBy: 0, ...over,
});
const closed = (number: number, state = 'MERGED') => ({ number, title: `Old ${number}`, url: `https://github.com/owner/name/pull/${number}`, state, base: 'main', at: Date.now() - 3_600_000, ours: true });
const PULLS = {
  pollMinutes: 5,
  projects: [
    // one of the others touches his file: they start open, as before
    { project: 'demo', label: 'Demo', repo: 'owner/demo', base: 'main', at: Date.now(), mergeMethod: 'MERGE', orders: [], noise: [], error: null,
      open: [pr(7), pr(9, { ours: false, author: 'them', files: ['a.txt'] }), pr(10, { ours: false, author: 'them', files: ['b.txt'] })], recent: [closed(5), closed(4, 'CLOSED')] },
    { project: 'site', label: 'Site', repo: 'owner/site', base: 'main', at: Date.now(), mergeMethod: 'MERGE', orders: [], noise: [], error: null,
      open: [3, 4, 5, 6].map(n => pr(n, { ours: false, author: 'them', files: ['z.txt'] })), recent: [closed(2)] },
  ],
};
function pullsPage(storage = new Map<string, string>()) {
  const p = boot({ storage, ids: ['pulls', 'pullsSub'], parts: ['pulls'], stubs: `var S = { mergeOrders: [] }, PULLS = ${JSON.stringify(PULLS)}; function boardCards() { return []; } function openThread() {} function render() {} async function loadPulls() {} function cancelOrder() {}` });
  p.run('renderPulls()');
  const section = (project: string, part: string) => p.$('pulls').querySelector(`section[data-fold="pulls:${project}:${part}"]`)!;
  return { ...p, section };
}

test("Pull requests: others' and recently closed ones fold per project; others start open only when they touch his files, and each stays as he left it", () => {
  const p = pullsPage();
  assert.deepEqual(fold(p.section('demo', 'others')), { open: 'true', shown: true, head: 'Others into main · 2 · 1 touch your files', dots: [] });
  assert.deepEqual(fold(p.section('demo', 'recent')), { open: 'false', shown: false, head: 'Recently merged or closed · 2', dots: [] });
  assert.deepEqual(fold(p.section('site', 'others')), { open: 'false', shown: false, head: 'Others into main · 4', dots: [] });
  assert.deepEqual(fold(p.section('site', 'recent')), { open: 'false', shown: false, head: 'Recently merged or closed · 1', dots: [] });
  // what they hold is there, folded away: his own pull requests stay outside them
  assert.deepEqual(p.section('demo', 'recent').querySelectorAll('.pr-row .t a').map(a => a.textContent), ['Old 5', 'Old 4']);
  assert.deepEqual(p.section('demo', 'others').querySelectorAll('.pr-row .no').map(n => n.textContent), ['#9', '#10']);
  assert.ok(!p.section('demo', 'others').textContent.includes('Change 7'));

  // Demo's recent ones opened, its others folded: kept for Demo only
  click(p.section('demo', 'recent').querySelector('.fold-btn')!);
  click(p.section('demo', 'others').querySelector('.fold-btn')!);
  assert.deepEqual([...p.storage.entries()].sort(), [['nova-fold:pulls:demo:others', 'false'], ['nova-fold:pulls:demo:recent', 'true']]);
  // a reload: Demo as he left it, Site as it starts
  const again = pullsPage(p.storage);
  assert.deepEqual([['demo', 'others'], ['demo', 'recent'], ['site', 'others'], ['site', 'recent']].map(([x, y]) => fold(again.section(x, y)).open), ['false', 'true', 'false', 'false']);
});

// ---------- Settings → Connectors ----------
const service = (id: string, label: string, enabled: boolean) => ({ service: id, label, enabled, own: false, where: enabled ? [{ account: 'personal', status: 'connected', reads: 2, changes: 0, error: null, at: Date.now() }] : [] });
function connPage(services: unknown[], storage = new Map<string, string>()) {
  const conn = { accounts: [{ account: 'personal', label: 'Personal', checkedAt: Date.now() }], checking: [], services, awsProfile: null, openRouterKey: false };
  const p = boot({ storage, ids: ['paneConn', 'saveBar'], parts: ['settings'], stubs: `var S = { accounts: { personal: 'Personal' }, usage: [], terminalBusy: [] }, CONN = ${JSON.stringify(conn)}, CONN_ERR = null, TERMS = {}; function render() {} function openTerminal() {}` });
  p.run('renderConn()');
  return { ...p, off: () => p.$('paneConn').querySelector('section[data-fold="settings:conn-off"]') };
}

test('Settings → Connectors: the ones switched off fold away once one is on, open while none is so the switches are in reach, and stay as he left them', () => {
  const p = connPage([service('github', 'GitHub', true), service('linear', 'Linear', false), service('slack', 'Slack', false)]);
  // the ones in use stay in sight, with their own header
  assert.deepEqual(p.$('paneConn').querySelectorAll('.sect-h').map(h => [h.textContent, h.classList.contains('fold-h')]), [['Nova may use · 1', false], ['Off · 2', true]]);
  assert.deepEqual(fold(p.off()!), { open: 'false', shown: false, head: 'Off · 2', dots: [] });
  assert.deepEqual(p.off()!.querySelectorAll('.ccard h3').map(h => h.textContent), ['Linear', 'Slack']);
  click(p.off()!.querySelector('.fold-btn')!);
  assert.equal(p.storage.get('nova-fold:settings:conn-off'), 'true');
  assert.equal(fold(connPage([service('github', 'GitHub', true), service('linear', 'Linear', false)], p.storage).off()!).open, 'true', 'kept');
  // none on: the switches are what he came for, so they start open
  const none = connPage([service('linear', 'Linear', false), service('slack', 'Slack', false)]);
  assert.equal(fold(none.off()!).open, 'true');
  // all on: nothing to fold
  assert.equal(connPage([service('github', 'GitHub', true)]).off(), null);
});

test('the folds have their styles: the chevron turns, the header keeps each page\'s look, and the dots have their colours', () => {
  const css = read('app.css');
  for (const sel of ['.fold-h', '.fold-btn', '.fold-btn .chev', '.fold-btn[aria-expanded="true"] .chev', '.fold-dot.needs', '.fold-dot.unread', '.tended-h', '.pr-more > .fold-h'])
    assert.ok(css.includes(sel + ' {') || css.includes(sel + ', ') || css.includes(sel + ' .'), `app.css styles ${sel}`);
  assert.match(css, /\.fold-btn \{[^}]*letter-spacing: inherit[^}]*\}/, 'a header button keeps the uppercase look of the headings around it');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.fold-btn \.chev \{ transition: none; \}/, 'the chevron does not move for those who asked for less motion');
  // no page sets HTML from what it folds
  for (const f of ['app/core.js', 'app/home.js', 'app/tasks.js', 'app/news.js', 'app/pulls.js']) assert.doesNotMatch(read(f), /innerHTML(?!\s*=\s*html\.trim)|outerHTML|insertAdjacentHTML|document\.write/, `${f} sets no HTML`);
});

test('foldSection: a fold drawn inside a link or a label of the page still folds by its header; only controls in its own header are left alone', () => {
  const p = boot();
  const s = p.run(`(() => { const a = el('a', 'card-link'); const s = foldSection('x:inside', 'Inside', 1, [el('p', null, 'it')]); a.append(s); return s; })()`) as El;
  click(s.querySelector('.fold-h')!);
  assert.equal(fold(s).open, 'true');
  click(s.querySelector('.fold-btn .fold-t')!);
  assert.equal(fold(s).open, 'false');
});
