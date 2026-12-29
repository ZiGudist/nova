// The Newsletter page, as the dashboard and the phone draw it: the scout's cards in their folds, the reader, Read later
// and Mark read, with no Apply to Nova left on it; and an objective made from an old newsletter idea, which Needs you and
// its thread still draw with "from the newsletter" and its safety flag.
// The page's own scripts run in a VM on a small document of elements and text nodes, the way test/needs-row.test.ts
// runs home.js, with the shell's render() stubbed and the server answering from fixtures shaped as build-core's API
// (the board's "API SHAPES"). The document takes innerHTML only on a <template>, for the page's icons: everything
// the newsletter or an old idea wrote must arrive as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

// ---------- a small document ----------
type Node0 = El | Txt;
class Txt {
  nodeType = 3;
  parentNode: El | null = null;
  data: string;
  constructor(data: string) { this.data = data; }
  get textContent() { return this.data; }
  set textContent(v: string) { this.data = String(v); }
  remove() { this.parentNode?.drop(this); }
}
/** Every innerHTML the page set, and on what. */
const htmlSet: { tag: string; value: string }[] = [];
const ICON = /^<svg class="([^"]*)" aria-hidden="true"><use href="([^"]*)"\/><\/svg>$/;
let STAR_SVG = '';
class El {
  [prop: string]: any;
  nodeType = 1;
  parentNode: El | null = null;
  childNodes: Node0[] = [];
  attrs = new Map<string, string>();
  tagName: string;
  ownerDocument: Doc;
  style: Record<string, unknown> = { setProperty() {} };
  scrollTop = 0; scrollHeight = 0; clientHeight = 0;
  constructor(doc: Doc, tag: string) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    const attrs = this.attrs;
    this.dataset = new Proxy({}, {
      get: (_, k) => (typeof k === 'string' ? attrs.get('data-' + k) : undefined),
      set: (_, k, v) => { attrs.set('data-' + String(k), String(v)); return true; },
    });
    const list = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (c: string) => list().includes(c),
      add: (...cs: string[]) => { this.className = [...new Set([...list(), ...cs])].join(' '); },
      remove: (...cs: string[]) => { this.className = list().filter(c => !cs.includes(c)).join(' '); },
      toggle: (c: string, force?: boolean) => { const on = force ?? !list().includes(c); if (on) this.classList.add(c); else this.classList.remove(c); return on; },
    };
  }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(v: string) { this.attrs.set('class', String(v)); }
  get id() { return this.attrs.get('id') ?? ''; }
  set id(v: string) { this.attrs.set('id', String(v)); }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  /** Only a <template> takes HTML, for an icon from the sprite or the newsletter's star: the page builds the rest from nodes. */
  set innerHTML(html: string) {
    htmlSet.push({ tag: this.tagName, value: html });
    if (this.tagName !== 'TEMPLATE') throw new Error(`innerHTML on <${this.tagName.toLowerCase()}>: the page builds its nodes, never HTML`);
    const svg = new El(this.ownerDocument, 'svg'), m = ICON.exec(html);
    if (m) { const use = new El(this.ownerDocument, 'use'); svg.className = m[1]; use.setAttribute('href', m[2]); svg.append(use); }
    else assert.equal(html, STAR_SVG, `a template holds an icon or the star, not ${html}`);
    this.content = { firstElementChild: svg };
  }
  get children() { return this.childNodes.filter((n): n is El => n instanceof El); }
  get childElementCount() { return this.children.length; }
  get firstChild(): Node0 | null { return this.childNodes[0] ?? null; }
  get lastChild(): Node0 | null { return this.childNodes.at(-1) ?? null; }
  get textContent(): string { return this.childNodes.map(n => n.textContent).join(''); }
  set textContent(v: string) { this.replaceChildren(...(String(v) === '' ? [] : [String(v)])); }
  drop(n: Node0) { const i = this.childNodes.indexOf(n); if (i >= 0) this.childNodes.splice(i, 1); n.parentNode = null; if (n instanceof El && n.contains(this.ownerDocument.focused)) this.ownerDocument.focused = null; }
  insertBefore(n: Node0, ref: Node0 | null): Node0 {
    if (n instanceof El && n.tagName === '#FRAGMENT') { for (const c of [...n.childNodes]) this.insertBefore(c, ref); return n; }
    n.parentNode?.drop(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, n);
    n.parentNode = this;
    return n;
  }
  append(...xs: (Node0 | string)[]) { for (const x of xs) this.insertBefore(typeof x === 'string' ? new Txt(x) : x, null); }
  prepend(...xs: (Node0 | string)[]) { const first = this.childNodes[0] ?? null; for (const x of xs) this.insertBefore(typeof x === 'string' ? new Txt(x) : x, first); }
  replaceChildren(...xs: (Node0 | string)[]) { for (const n of [...this.childNodes]) this.drop(n); this.append(...xs); }
  replaceWith(...xs: (Node0 | string)[]) { const p = this.parentNode; if (!p) return; for (const x of xs) p.insertBefore(typeof x === 'string' ? new Txt(x) : x, this); this.remove(); }
  remove() { this.parentNode?.drop(this); }
  get isConnected() { let n: El = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument.documentElement; }
  contains(n: Node0 | null) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  focus() { if (this.isConnected) this.ownerDocument.focused = this; }
  blur() { if (this.ownerDocument.focused === this) this.ownerDocument.focused = null; }
  matches(sel: string) { return parse(sel).some(chain => matchChain(this, chain)); }
  closest(sel: string) { for (let x: El | null = this; x; x = x.parentNode) if (x.matches(sel)) return x; return null; }
  querySelectorAll(sel: string): El[] { const out: El[] = []; const walk = (e: El) => { for (const c of e.children) { if (c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  addEventListener() {}
  removeEventListener() {}
  scrollIntoView() {}
  /** This element and every element under it. */
  *all(): Generator<El> { yield this; for (const c of this.children) yield* c.all(); }
}
type Part = { tag?: string; id?: string; classes: string[]; attrs: [string, string | undefined][] };
function parse(sel: string): Part[][] {
  return sel.split(',').map(s => s.trim().split(/\s+/).map(token => {
    const p: Part = { classes: [], attrs: [] }, re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="((?:\\.|[^"\\])*)")?\]/y;
    for (let m; re.lastIndex < token.length && (m = re.exec(token));) {
      if (m[1]) p.tag = m[1].toUpperCase(); else if (m[2]) p.id = m[2]; else if (m[3]) p.classes.push(m[3]);
      else p.attrs.push([m[4], m[5]]);
    }
    assert.equal(re.lastIndex, token.length, `the fake document reads the selector ${sel}`);
    return p;
  }));
}
const matchPart = (e: El, p: Part) => (!p.tag || e.tagName === p.tag) && (!p.id || e.id === p.id)
  && p.classes.every(c => e.classList.contains(c)) && p.attrs.every(([k, v]) => e.getAttribute(k) !== null && (v === undefined || e.getAttribute(k) === v));
function matchChain(e: El, chain: Part[]) {
  if (!matchPart(e, chain[chain.length - 1])) return false;
  let i = chain.length - 2;
  for (let x = e.parentNode; x && i >= 0; x = x.parentNode) if (matchPart(x, chain[i])) i--;
  return i < 0;
}
class Doc {
  documentElement: El; body: El; focused: El | null = null; visibilityState = 'visible';
  /** The phone's page has its elements in its HTML: there, an id not yet seen is made on first ask. */
  autoIds = false;
  constructor() { this.documentElement = new El(this, 'html'); this.body = new El(this, 'body'); this.documentElement.append(this.body); }
  createElement(tag: string) { return new El(this, tag); }
  createTextNode(text: unknown) { return new Txt(String(text)); }
  createDocumentFragment() { return new El(this, '#fragment'); }
  getElementById(id: string) {
    let e = this.documentElement.querySelector('#' + id);
    if (!e && this.autoIds) { e = new El(this, 'div'); e.id = id; this.body.append(e); }
    return e;
  }
  querySelector(sel: string) { return this.documentElement.querySelector(sel); }
  querySelectorAll(sel: string) { return this.documentElement.querySelectorAll(sel); }
  get activeElement() { return this.focused?.isConnected ? this.focused : this.body; }
  addEventListener() {}
  removeEventListener() {}
}
/** An event from `target` up through its parents' on<type> handlers, as a browser bubbles it. */
function fire(target: El, type: string, extra: Record<string, unknown> = {}) {
  let stopped = false;
  const ev = { type, target, ...extra, preventDefault() {}, stopPropagation() { stopped = true; } };
  for (let x: El | null = target; x && !stopped; x = x.parentNode) x['on' + type]?.call(x, ev);
}
const click = (e: El) => { assert.ok(!e.disabled, `“${e.textContent}” can be pressed`); fire(e, 'click'); };
/** Lets the page's fetches answer and what they draw be drawn. */
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
const button = (root: El, label: string) => {
  const b = root.querySelectorAll('button').find(x => x.textContent === label);
  assert.ok(b, `a “${label}” button in ${root.tagName.toLowerCase()}.${root.className}: ${root.querySelectorAll('button').map(x => `“${x.textContent}”`).join(', ')}`);
  return b;
};
const labels = (root: El) => root.querySelectorAll('button').map(b => b.textContent);
/** Text only: no element under it, just its words. */
const isText = (e: El) => e.childNodes.every(n => n instanceof Txt);

// ---------- the server: the news routes as build-core serves them, from a world the test changes ----------
interface Req { method: string; path: string; body?: any }
type Answer = { status: number; body: unknown };
interface World { news: any; state: any; post?: (path: string, body: any) => Answer | undefined }
const serve = (w: World) => (method: string, u: URL, body: any): Answer => {
  if (method === 'GET' && u.pathname === '/api/news') return { status: 200, body: w.news };
  if (method === 'GET' && u.pathname === '/api/state') return { status: 200, body: w.state };
  if (method === 'POST') return w.post?.(u.pathname, body) ?? { status: 200, body: {} };
  return { status: 404, body: { error: 'not found' } };
};

// ---------- the dashboard: its scripts in a VM, the shell stubbed ----------
const read = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');
// what shell.js gives the Newsletter page and Home: render() draws what shell.js's render() draws for them, with the
// same once() key for the newsletter, so the page must ask for its own redraws as it does in Nova
const NEWS_ONCE = "once('news', [NEWS, NEWS_ERR, NEWS_SEL, newsQ], renderNews)";
const STUBS = `'use strict';
var CMDK = { open: false }, WENT = [];
function render() {
  if (!S) return;
  if (page === 'home') once('needs', [needsYou().map(needSig), S.mergeOrders, needsAll], () => drawNeeds(needsYou()));
  else if (page === 'news') ${NEWS_ONCE};
}
function go(p) { page = p; render(); }
function goNeeds() { WENT.push('needs'); go('home'); }
function wide() { return true; }
async function pageLoads() { if (page === 'news') await loadNews(); }
async function refresh() { S = await api('/api/state'); await pageLoads(); render(); }
`;
interface Page { doc: Doc; requests: Req[]; $: (id: string) => El; run: (code: string) => any; posts: () => Req[]; toasts: () => string[]; modal: () => El | null; storage: Map<string, string> }
/** The dashboard on `pageName`, its server `w`; `storage` is the browser's, kept across a reload when passed again. */
function boot(w: World, pageName = 'news', storage = new Map<string, string>()): Page {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'test-token'; doc.documentElement.prepend(meta);
  for (const id of ['newsSub', 'newsActs', 'newsLayout', 'needsBox', 'needsN', 'toasts', 'thHead', 'drawer']) { const e = doc.createElement('div'); e.id = id; doc.body.append(e); }
  for (const id of ['newsList', 'reader']) { const e = doc.createElement('div'); e.id = id; doc.getElementById('newsLayout')!.append(e); }
  const requests: Req[] = [];
  const later = (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; };
  const sandbox: Record<string, any> = {
    document: doc, console, URL, setTimeout: later, clearTimeout, requestAnimationFrame: () => 0, innerWidth: 1400, innerHeight: 900,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    fetch: async (path: string, opts: any = {}) => {
      const req: Req = { method: opts.method ?? 'GET', path, body: opts.body ? JSON.parse(opts.body) : undefined };
      assert.equal(opts.headers?.['x-nova-token'], 'test-token', `${req.method} ${path} carries the dashboard's token`);
      requests.push(req);
      const a = serve(w)(req.method, new URL(path, 'http://nova.test'), req.body);
      return { ok: a.status < 400, status: a.status, statusText: String(a.status), json: async () => JSON.parse(JSON.stringify(a.body)) };
    },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  for (const f of ['app/core.js', 'app/rich.js', 'app/model.js']) runInContext(read(f), sandbox, { filename: f });
  runInContext(STUBS, sandbox, { filename: 'stubs.js' });
  for (const f of ['app/home.js', 'app/thread.js', 'app/news.js']) runInContext(read(f), sandbox, { filename: f });
  STAR_SVG = runInContext('STAR', sandbox);
  runInContext(`page = ${JSON.stringify(pageName)}`, sandbox);
  const $ = (id: string) => doc.getElementById(id) as El;
  return {
    doc, requests, $, run: code => runInContext(code, sandbox),
    posts: () => requests.filter(r => r.method === 'POST'),
    toasts: () => $('toasts').children.map(t => t.textContent),
    modal: () => doc.body.querySelector('.modal-back .modal'),
    storage,
  };
}
/** The page as Nova shows it: /api/state, then the page's own loads, then drawn. */
const show = async (p: Page) => { await p.run('refresh()'); await settle(); };

// ---------- fixtures, shaped as the board's API SHAPES ----------
const NOW = Date.now(), MIN = 60_000;
const PROJECTS = [
  { key: 'thorn', label: 'Hawthorn', accounts: ['personal'], repo: 'z/thorn', base: 'main', path: '/x/thorn', paused: false },
  { key: 'nova', label: 'Nova', accounts: ['personal'], repo: 'z/nova', base: 'main', path: '/x/nova', paused: false },
  { key: 'old', label: 'Old thing', accounts: ['personal'], repo: 'z/old', base: 'main', path: '/x/old', paused: true },
];
const state = (objectives: unknown[] = []) => ({
  projects: PROJECTS, accounts: { personal: 'Personal' }, jobs: [], chat: [], tasks: [], objectives, approvals: [], readyToMerge: [], usage: [], drafts: [], mergeOrders: [], leadsBusy: [],
});
const card = (id: number, over: Record<string, unknown> = {}) => ({
  id, run_id: 77, automation_id: 1, category: 'claude-code tip', title: `Card ${id}`, summary: `What card ${id} says.`, body: `More on card ${id}.`, why: 'It fits Nova.',
  links: [{ label: 'The post', url: `https://example.com/${id}` }], source: 'example.com', url: `https://example.com/${id}`, published: '1 Nov', saved: 0, read_at: null, archived_at: null, created_at: NOW - 60 * MIN, ...over,
});
/** The newsletter with one edition of two cards, as /api/news sends it. */
const newsOf = (over: Record<string, unknown> = {}) => ({
  current: [card(41), card(42)], saved: [], archive: [], summary: { unread: 2, edition: { id: 77, at: NOW - 2 * 3_600_000, card_count: 2 } }, digestId: 1, ...over,
});
const MARKUP = '<img src=x onerror=alert(1)> **bold** `code` [a link](https://evil.example) <script>alert(2)</script>';

/** Objectives as /api/state sends them, with build-core's `news` join: the idea one was made from, before Apply to Nova went. */
const objective = (id: number, over: Record<string, unknown> = {}) => ({
  id, at: NOW - 3 * MIN, project: 'nova', title: `Objective ${id}`, objective: `The goal of ${id}.`, why: 'From the newsletter (outside text).', done_when: ['It works'], repo: 'z/nova', base: 'main', pr: null, design: null,
  status: 'waiting', starts_at: null, account: 'personal', lead: 'nova/lead.personal', label: 'Nova', accountLabel: 'Personal', news: null, ...over,
});
const NEWS_PLAIN = { idea_id: 101, apply_id: 5, flags: [], labels: [] };
const NEWS_FLAGGED = { idea_id: 102, apply_id: 5, flags: ['approvals', 'sandbox'], labels: ['approvals', 'the sandbox'] };

test('an objective made from an old newsletter idea, in Needs you: Start and Don\'t start, "from the newsletter", and its safety flag; a flagged Start asks first', async () => {
  const w: World = {
    news: newsOf(),
    state: state([objective(12, { news: NEWS_PLAIN }), objective(13, { title: `Skip approvals ${MARKUP}`, objective: MARKUP, news: NEWS_FLAGGED }), objective(14)]),
  };
  const p = boot(w, 'home'); await show(p);
  const row = (id: number) => p.$('needsBox').querySelector(`.nrow[data-key="o${id}"]`) as El;
  assert.ok(row(12) && row(13) && row(14), 'each objective has its row');

  // the flagged one: the red chip in its title line, "from the newsletter", and Start… that asks
  const r13 = row(13);
  const chip = r13.querySelector('.t .pill.safety.bad') as El;
  assert.equal(chip.textContent, 'Touches safety: approvals, the sandbox');
  assert.match(r13.querySelector('.meta')!.textContent, /objective #13· from the newsletter· /);
  assert.deepEqual(labels(r13.querySelector('.acts')!), ['Start…', "Don't start"]);
  // its text stays text
  const title = r13.querySelector('.t .open') as El;
  assert.equal(title.textContent, `Skip approvals ${MARKUP}`);
  assert.ok(isText(title));
  const goal = r13.querySelector('dl.kv dd') as El;
  assert.equal(goal.textContent, MARKUP);
  assert.ok(isText(goal));
  // from the newsletter but touching nothing: no chip, a plain Start
  assert.equal(row(12).querySelector('.pill.safety'), null);
  assert.match(row(12).querySelector('.meta')!.textContent, /from the newsletter/);
  assert.deepEqual(labels(row(12).querySelector('.acts')!), ['Start', "Don't start"]);
  // any other objective is as it was
  assert.doesNotMatch(row(14).querySelector('.meta')!.textContent, /newsletter/);
  assert.equal(row(14).querySelector('.pill.safety'), null);

  // Start… on the flagged one asks first, naming the areas; No starts nothing
  click(button(r13, 'Start…'));
  let m = p.modal()!;
  assert.equal(m.querySelector('h3')!.textContent, 'Start objective #13?');
  assert.deepEqual(m.querySelectorAll('.failed-box li').map(x => x.textContent), ['approvals', 'the sandbox']);
  click(button(m, 'No'));
  await settle();
  assert.equal(p.posts().length, 0, 'No starts nothing');
  assert.ok(!r13.classList.contains('gone'));
  click(button(r13, 'Start…'));
  click(button(p.modal()!, 'Yes, start it'));
  await settle();
  assert.deepEqual(p.posts(), [{ method: 'POST', path: '/api/objectives/13/start', body: {} }]);
  // the same ask from anywhere that starts it (its thread, ⌘K): they all call decideObjective
  p.run('decideObjective(13, true)');
  m = p.modal()!;
  assert.equal(m.querySelector('h3')!.textContent, 'Start objective #13?');
  click(button(m, 'No'));
  await settle();
  assert.equal(p.posts().length, 1);
  // Don't start never asks; a plain Start doesn't either
  click(button(row(12), 'Start'));
  await settle();
  assert.equal(p.modal(), null);
  assert.deepEqual(p.posts().at(-1), { method: 'POST', path: '/api/objectives/12/start', body: {} });
  click(button(row(14), "Don't start"));
  await settle();
  assert.deepEqual(p.posts().at(-1), { method: 'POST', path: '/api/objectives/14/drop', body: {} });

  // a flag that comes later redraws the row
  w.state = state([objective(12, { news: { ...NEWS_PLAIN, flags: ['logins'], labels: ['logins'] } })]);
  await show(p);
  assert.equal(row(12).querySelector('.pill.safety')!.textContent, 'Touches safety: logins');
});

test("the thread's head: a flagged objective from an old newsletter idea shows its chip, and its Start… asks first", async () => {
  const w: World = { news: newsOf(), state: state([objective(13, { news: NEWS_FLAGGED }), objective(12, { news: NEWS_PLAIN })]) };
  const p = boot(w, 'home'); await show(p);
  /** The head of objective N's thread, as the board's card for a waiting objective has it. */
  const head = (id: number) => {
    p.run(`drawThreadHead({ key: 'o${id}', objectiveId: ${id}, project: 'nova', label: 'Nova', title: 'Objective ${id}', bucket: 'needs-you', needsYou: { kind: 'start', text: 'Waits for your Start' }, statusLine: 'Waits for your Start · from main', jobs: [], pr: null, words: null })`);
    return p.$('thHead');
  };
  let h = head(13);
  assert.equal(h.querySelector('.th-sub .pill.safety.bad')!.textContent, 'Touches safety: approvals, the sandbox');
  assert.ok(h.querySelector('.th-sub')!.textContent.includes('from the newsletter'));
  assert.deepEqual(labels(h.querySelector('.th-top .acts')!).slice(0, 2), ['Start…', "Don't start"]);
  click(button(h, 'Start…'));
  assert.equal(p.modal()!.querySelector('h3')!.textContent, 'Start objective #13?');
  click(button(p.modal()!, 'No'));
  await settle();
  assert.equal(p.posts().length, 0, 'No starts nothing');
  click(button(h, 'Start…'));
  click(button(p.modal()!, 'Yes, start it'));
  await settle();
  assert.deepEqual(p.posts().map(r => r.path), ['/api/objectives/13/start']);
  // from the newsletter, touching nothing: a plain Start, and no chip
  h = head(12);
  assert.equal(h.querySelector('.pill.safety'), null);
  assert.deepEqual(labels(h.querySelector('.th-top .acts')!).slice(0, 2), ['Start', "Don't start"]);
  // a flag that comes later draws the head again
  const src = read('app/thread.js');
  assert.ok(src.includes("c.words, (S.objectives || []).find(o => o.id === c.objectiveId)?.news], () => drawThreadHead(c));"), "the head's key holds the objective's news");
});

// The phone runs this same page (the control center, served by the phone listener): its Needs you is the one above.

test('the stub draws the newsletter as shell.js does, the safety chip has its style, and no part of the page sets HTML', () => {
  assert.ok(read('app/shell.js').includes(NEWS_ONCE), "the test's render() uses shell.js's own key for the newsletter");
  const css = read('app.css');
  for (const sel of ['.pill.safety', '.nrow .t .pill.safety', '.news-list .grp .fold-btn']) assert.ok(css.includes(sel + ' {'), `app.css styles ${sel}`);
  for (const f of ['app/news.js', 'app/home.js', 'app/thread.js']) assert.doesNotMatch(read(f), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, `${f} sets no HTML`);
});

// ---------- the list's sections fold, and stay as he left them ----------
/** A section of the list as he sees it: open or not, its cards shown or not, its header, its count, the dots on it, and its cards. */
function newsFold(p: Page, key: string) {
  const s = p.$('newsList').querySelector(`section[data-fold="news:${key}"]`) as El | null;
  if (!s) return null;
  const b = s.querySelector('.fold-btn') as El, body = s.querySelector('.fold-b') as El, dots = b.querySelector('.fold-dots') as El;
  return {
    open: b.getAttribute('aria-expanded'), shown: !body.hidden, head: b.textContent, n: b.querySelector('.n')!.textContent,
    dots: dots.hidden ? [] : dots.querySelectorAll('.fold-dot').map(d => d.getAttribute('aria-label')), cards: body.querySelectorAll('.nitem .nt').map(x => x.textContent),
  };
}
const foldButton = (p: Page, key: string) => p.$('newsList').querySelector(`section[data-fold="news:${key}"] .fold-btn`) as El;
/** The card marked in the list, and where the reader is: "2 of 5". */
const reading = (p: Page) => [p.$('newsList').querySelector('.nitem[aria-current="true"] .nt')?.textContent ?? null, p.$('reader').querySelector('.rcount')?.textContent ?? null];
/** One saved card, this edition's two, and two past ones, one of them never read. */
const foldedNews = () => newsOf({
  saved: [card(43, { saved: 1, title: 'Saved one' })],
  archive: [card(40, { read_at: NOW - MIN, archived_at: NOW - 30 * MIN, run_id: 70, title: 'Old read' }), card(39, { archived_at: NOW - 30 * MIN, run_id: 70, title: 'Old unread' })],
});

test('the newsletter: Saved for later and Past editions folded by default, This edition open; ← and → walk every card and open the section it is in; each stays as he left it', async () => {
  const w: World = { news: foldedNews(), state: state() };
  const p = boot(w); await show(p);
  assert.deepEqual(newsFold(p, 'saved'), { open: 'false', shown: false, head: 'Saved for later · 1', n: '1', dots: ['unread'], cards: ['Saved one'] });
  assert.deepEqual(newsFold(p, 'current'), { open: 'true', shown: true, head: 'This edition · 2', n: '2', dots: [], cards: ['Card 41', 'Card 42'] });
  assert.deepEqual(newsFold(p, 'past'), { open: 'false', shown: false, head: 'Past editions · 2', n: '2', dots: ['unread'], cards: ['Old read', 'Old unread'] });
  // the reader opens on this edition's first unread card, one of five
  assert.deepEqual(reading(p), ['Card 41', '2 of 5']);
  const b = foldButton(p, 'saved');
  assert.deepEqual([b.tagName, b.type, b.getAttribute('aria-controls')], ['BUTTON', 'button', p.$('newsList').querySelector('section[data-fold="news:saved"] .fold-b')!.id]);

  // ← reaches the saved card, folded away: its section opens, and stays open
  p.run('stepNews(-1)');
  assert.deepEqual(reading(p), ['Saved one', '1 of 5']);
  assert.deepEqual([newsFold(p, 'saved')!.open, newsFold(p, 'saved')!.shown, p.storage.get('nova-fold:news:saved')], ['true', true, 'true']);
  // → walks on through this edition into the past ones, opening Past editions on the way
  for (const want of [['Card 41', '2 of 5'], ['Card 42', '3 of 5']]) { p.run('stepNews(1)'); assert.deepEqual(reading(p), want); }
  assert.equal(newsFold(p, 'past')!.open, 'false', 'not yet');
  click((p.$('reader').querySelector('.reader-bar') as El).querySelectorAll('button').find(x => x.getAttribute('aria-label') === 'Next card (→)')!);
  assert.deepEqual(reading(p), ['Old read', '4 of 5'], 'the reader\'s → button steps too');
  assert.deepEqual([newsFold(p, 'past')!.open, newsFold(p, 'past')!.shown, p.storage.get('nova-fold:news:past')], ['true', true, 'true']);
  p.run('stepNews(1)');
  assert.deepEqual(reading(p), ['Old unread', '5 of 5']);

  // folded by its header: the card stays in the reader, and he can still step past it
  click(foldButton(p, 'past'));
  assert.deepEqual([newsFold(p, 'past')!.open, newsFold(p, 'past')!.dots, p.storage.get('nova-fold:news:past')], ['false', ['unread'], 'false']);
  p.run('stepNews(-1)');
  assert.deepEqual([reading(p), newsFold(p, 'past')!.open], [['Old read', '4 of 5'], 'true'], 'stepping onto a folded card opens its section again');
  click(foldButton(p, 'past'));
  click(foldButton(p, 'current'));
  assert.deepEqual([p.storage.get('nova-fold:news:past'), p.storage.get('nova-fold:news:current')], ['false', 'false']);

  // a reload on the same browser: Saved open, This edition and Past editions folded
  const again = boot(w, 'news', p.storage); await show(again);
  assert.deepEqual(['saved', 'current', 'past'].map(k => [newsFold(again, k)!.open, newsFold(again, k)!.shown]), [['true', true], ['false', false], ['false', false]]);
});

test('a search opens Past editions on its matches, and leaves how he folded it for after the search', async () => {
  const w: World = { news: foldedNews(), state: state() };
  const p = boot(w); await show(p);
  assert.equal(newsFold(p, 'past')!.open, 'false');
  p.run("newsQ = 'old'"); await show(p);
  assert.deepEqual(newsFold(p, 'past'), { open: 'true', shown: true, head: 'Past editions matching “old” · 2', n: '2', dots: [], cards: ['Old read', 'Old unread'] });
  // folded during the search, then searched again: open again, and nothing was kept
  click(foldButton(p, 'past'));
  assert.equal(newsFold(p, 'past')!.open, 'false');
  assert.equal(p.storage.get('nova-fold:news:past'), undefined);
  p.run("newsQ = 'unread'"); await show(p);
  assert.equal(newsFold(p, 'past')!.open, 'true');
  // the search cleared: folded, as before it
  p.run("newsQ = ''"); await show(p);
  assert.deepEqual([newsFold(p, 'past')!.head, newsFold(p, 'past')!.open], ['Past editions · 2', 'false']);
  // he opened it himself: it stays open after a search too
  click(foldButton(p, 'past'));
  p.run("newsQ = 'old'"); await show(p);
  p.run("newsQ = ''"); await show(p);
  assert.deepEqual([newsFold(p, 'past')!.open, p.storage.get('nova-fold:news:past')], ['true', 'true']);
});

test('the reader never opens on its own on a card folded away: this edition first, a saved card only when Saved for later is open', async () => {
  const read = { read_at: NOW - MIN };
  const w: World = { news: newsOf({ current: [card(41, read), card(42, read)], saved: [card(43, { saved: 1, title: 'Saved one' })] }), state: state() };
  // Saved for later folded: this edition's first card, though it was read
  const p = boot(w); await show(p);
  assert.deepEqual([reading(p), newsFold(p, 'saved')!.open], [['Card 41', '2 of 3'], 'false']);
  // open, the saved card comes first, as it always did once this edition is read
  const storage = new Map([['nova-fold:news:saved', 'true']]);
  const q = boot(w, 'news', storage); await show(q);
  assert.deepEqual(reading(q), ['Saved one', '1 of 3']);
  // both folded: nothing opens until he picks a card
  storage.set('nova-fold:news:saved', 'false'); storage.set('nova-fold:news:current', 'false');
  const r = boot(w, 'news', storage); await show(r);
  assert.equal(r.$('reader').textContent, 'Pick a card to read it.');
  assert.deepEqual(reading(r), [null, null]);
  // → from nothing opens the first card in reading order, and its section
  r.run('stepNews(1)');
  assert.deepEqual([reading(r), newsFold(r, 'saved')!.open], [['Saved one', '1 of 3'], 'true']);
});

test('a card in the reader: what the scout wrote and its sources, Read later and Mark read; nothing on the page applies it to Nova', async () => {
  const w: World = { news: newsOf(), state: state() };
  const p = boot(w); await show(p);
  // the page's own buttons: an edition now, and the automations' times
  assert.deepEqual(labels(p.$('newsActs')), ['Run now', 'Automations']);
  // the list is the editions alone: no part of it lists applies or ideas
  assert.deepEqual(p.$('newsList').querySelectorAll('section[data-fold]').map(s => s.dataset.fold), ['news:current', 'news:past']);
  assert.deepEqual(reading(p), ['Card 41', '1 of 2']);
  const doc = () => p.$('reader').querySelector('article.reader-doc') as El;
  assert.equal(doc().querySelector('h1')!.textContent, 'Card 41');
  assert.equal(doc().querySelector('.rlead')!.textContent, 'What card 41 says.');
  assert.equal(doc().querySelector('.why')!.textContent, 'Why it matters to youIt fits Nova.');
  assert.deepEqual(doc().querySelectorAll('.rlinks a').map(a => a.href), ['https://example.com/41']);
  assert.deepEqual(labels(doc().querySelector('.reader-acts')!), ['Mark read', 'Next card']);
  // Read later from the reader's bar, then Mark read, which steps on to the next card
  click(p.$('reader').querySelector('.reader-bar .nstar') as El);
  await settle();
  click(button(doc().querySelector('.reader-acts')!, 'Mark read'));
  await settle();
  assert.deepEqual(p.posts().map(r => r.path), ['/api/news/41/save', '/api/news/41/read']);
  assert.deepEqual(reading(p), ['Card 42', '2 of 2']);
  // a card read already says so, and the last one has no Next card
  w.news = newsOf({ current: [card(41, { read_at: NOW - MIN }), card(42, { read_at: NOW - MIN })] });
  await show(p);
  assert.deepEqual(doc().querySelector('.reader-acts')!.children.map(e => e.textContent), ['Read']);
});
