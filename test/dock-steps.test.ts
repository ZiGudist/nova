// The new dashboard's Nova dock and Nova's steps: live while it works, with the time since the turn began, then folded
// under its reply as "Worked for … · N steps", a button that opens by click or keyboard. The page's own scripts
// (core.js, rich.js, model.js, shell.js and dock.js) run here in a VM on a small document of elements and text nodes,
// the way test/needs-row.test.ts does, fed by a real /api/state: a real Nova turn through the runtime and a fake
// Claude CLI, as test/live-steps.test.ts runs one, so the steps come the way the server makes them.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

const home = mkdtempSync(join(tmpdir(), 'nova-dock-steps-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { runAgent } = await import('../src/runtime.ts');
const { loadToken, startServer } = await import('../src/server.ts');

// ---------- a document of elements and text nodes, with a record of every innerHTML set ----------
class Text {
  nodeType = 3;
  data: string;
  constructor(data: string) { this.data = data; }
  get textContent(): string { return this.data; }
}
const htmlSet: { tag: string; value: string }[] = [];
const document: any = {
  activeElement: null as Element | null,
  createElement: (tag: string) => new Element(tag),
  createTextNode: (s: string) => new Text(String(s)),
  createDocumentFragment: () => new Element('#fragment'),
  // the page's <meta name="nova-token">: the token the server below answers to
  querySelector: () => ({ content: loadToken(home) }),
  getElementById: (id: string) => ids.get(id) ?? null,
};
class Element {
  nodeType = 1;
  tagName: string;
  children: (Element | Text)[] = [];
  className = '';
  id = '';
  type = '';
  title = '';
  hidden = false;
  disabled = false;
  tabIndex: number;
  onclick: ((e: unknown) => void) | null = null;
  scrollTop = 0; scrollHeight = 0; clientHeight = 0;
  // as a browser's DOMStringMap: whatever is set is kept as a string
  dataset: Record<string, string> = new Proxy({}, { set: (o: Record<string, string>, k: string, v) => { o[k] = String(v); return true; } });
  attributes = new Map<string, string>();
  style: Record<string, unknown> = { setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v; } };
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    // as in a browser: a button is in the tab order, a div or a list item isn't
    this.tabIndex = ['BUTTON', 'A', 'INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName) ? 0 : -1;
  }
  get childElementCount(): number { return this.children.filter(c => c instanceof Element).length; }
  get lastChild(): Element | Text | null { return this.children.at(-1) ?? null; }
  get firstChild(): Element | Text | null { return this.children[0] ?? null; }
  append(...nodes: (Element | Text | string)[]) {
    for (const n of nodes) {
      if (n instanceof Element && n.tagName === '#FRAGMENT') this.children.push(...n.children.splice(0));
      else this.children.push(typeof n === 'string' ? new Text(n) : n);
    }
  }
  replaceChildren(...nodes: (Element | Text | string)[]) { this.children = []; this.append(...nodes); }
  get textContent(): string { return this.children.map(c => c.textContent).join(''); }
  set textContent(v: string) { this.children = v === '' ? [] : [new Text(String(v))]; }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => names().includes(c),
      add: (...cs: string[]) => { this.className = [...new Set([...names(), ...cs])].join(' '); },
      remove: (...cs: string[]) => { this.className = names().filter(n => !cs.includes(n)).join(' '); },
      toggle: (c: string, on = !names().includes(c)) => { this.className = on ? [...new Set([...names(), c])].join(' ') : names().filter(n => n !== c).join(' '); return on; },
    };
  }
  // the page sets HTML only for the icon sprite's <template>; the test checks that nothing else does
  set innerHTML(v: string) { htmlSet.push({ tag: this.tagName, value: v }); }
  get content() { return { firstElementChild: new Element('svg') }; }
  /** This element and every element under it. */
  *all(): Generator<Element> { yield this; for (const c of this.children) if (c instanceof Element) yield* c.all(); }
  contains(x: unknown) { return [...this.all()].includes(x as Element); }
  querySelectorAll(sel: string) {
    assert.equal(sel, '[data-focus]', 'the only query the dock makes');
    return [...this.all()].filter(e => e !== this && 'focus' in e.dataset);
  }
  focus() { document.activeElement = this; }
  click() { if (!this.disabled) this.onclick?.({ target: this, preventDefault() {} }); }
  /**
   * A key pressed while this element has focus, as a browser handles it: a <button> that isn't disabled is pressed by
   * Enter and by Space, as a click. Nothing else here reacts to a key.
   */
  press(key: 'Enter' | ' ') {
    assert.equal(document.activeElement, this, 'a key goes to the element with focus');
    if (this.tagName === 'BUTTON' && (key === 'Enter' || key === ' ')) this.click();
  }
}
// the dock's own elements from index.html
const ids = new Map(['app', 'msgs', 'dockMark', 'brandMark', 'dockState'].map(id => { const e = new Element(id === 'msgs' ? 'div' : 'span'); e.id = id; return [id, e]; }));
const msgs = ids.get('msgs')!;

// what the page fetched, by path; a test can hold the next answers back, or make the next one fail as a lost network does
const fetched: string[] = [];
let holdFetch: Promise<void> | null = null, failFetch = false;
/** The page's fetch: the real server below, with whatever the page sent, its token included. */
async function pageFetch(path: string, init: RequestInit) {
  fetched.push(path);
  if (holdFetch) await holdFetch;
  if (failFetch) { failFetch = false; throw new TypeError('Failed to fetch'); }
  return fetch(`http://127.0.0.1:${port}${path}`, init);
}

// the dashboard's own scripts, in index.html's order, up to the dock
const timers: (() => void)[] = [];
const page: Record<string, unknown> = {
  document, console, innerWidth: 1400,
  location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }),
  setInterval: (f: () => void) => timers.push(f), clearInterval: (n: number) => { if (n) timers[n - 1] = () => {}; },
  setTimeout: () => 0, clearTimeout: () => {},
  fetch: (path: string, init: RequestInit) => pageFetch(path, init),
};
createContext(page);
for (const f of ['core', 'rich', 'model', 'shell', 'dock']) runInContext(readFileSync(new URL(`../web/app/${f}.js`, import.meta.url), 'utf8'), page, { filename: `web/app/${f}.js` });
// the page's clock, set by each test
let now = Date.now();
page.__now = () => now;
runInContext('Date.now = () => __now(); online = true;', page);

/** Draws the dock for this /api/state, as the page does when it changes. */
function dock(state: unknown, opts: { fresh?: boolean } = {}) {
  page.__state = state;
  runInContext('S = __state;', page);
  if (opts.fresh) runInContext('drawn.talk = null;', page);
  runInContext('renderDock()', page);
}
const els = (root: Element = msgs) => [...root.all()];
const byClass = (cls: string, root: Element = msgs) => els(root).filter(e => e.classList.contains(cls));
/** The chat row of this line. It must be there: a missing row fails here, not later in a search of the whole dock. */
function rowOf(id: number): Element {
  const row = msgs.children.find(n => n instanceof Element && n.dataset.id === String(id));
  assert.ok(row instanceof Element, `chat line ${id} is drawn`);
  return row;
}
const kids = (e: Element) => e.children.filter((c): c is Element => c instanceof Element).map(c => `${c.tagName.toLowerCase()}.${c.className}`);
/** The live block under the chat while Nova works: its time, and its list of steps if it has one. */
function liveBlock() {
  const [box] = byClass('nlive');
  assert.ok(box, 'the live block is drawn');
  const time = els(box).find(e => e.tagName === 'TIME')!;
  const list = els(box).find(e => e.tagName === 'OL');
  return { box, time, list, items: list ? list.children as Element[] : [] };
}

// ---------- a real Nova, whose turns run through the runtime and a fake Claude CLI ----------
const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-dock-steps-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);
const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } } }), new Store(':memory:'));
(h as any).tick = async () => {};
const nova = new Nova(h);
nova.runAgent = spec => runAgent(h, spec);
const server = startServer(h, nova, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const state = async () => (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-nova-token': loadToken(home) } })).json() as Promise<any>;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Waits for the page to show what `ok` wants. */
async function waitFor(ok: () => boolean, what: string) {
  for (let i = 0; i < 1_000; i++) { if (ok()) return; await sleep(5); }
  throw new Error(`never: ${what}`);
}

// the fake CLI answers the SDK's handshake, then plays its script; a { "wait": file } line holds it till the file is there
const dir = mkdtempSync(join(tmpdir(), 'nova-dock-fake-claude-'));
const scriptFile = join(dir, 'script.jsonl');
const fake = join(dir, 'fake-claude.mjs');
writeFileSync(fake, `
import { createInterface } from 'node:readline';
import { existsSync, readFileSync } from 'node:fs';
const out = o => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', async line => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [], models: [], account: {} } } });
  if (m.type !== 'user') return;
  for (const l of readFileSync(${JSON.stringify(scriptFile)}, 'utf8').split('\\n')) {
    const wait = JSON.parse(l).wait;
    if (wait) { while (!existsSync(wait)) await new Promise(r => setTimeout(r, 15)); continue; }
    out(l); await new Promise(r => setTimeout(r, 15));
  }
});
rl.on('close', () => process.exit(0));
`);
// no real model can start: the CLI is the fake, with an empty config folder and a dead API address
h.cfg.claudePath = fake;
h.cfg.accounts.personal.configDir = mkdtempSync(join(tmpdir(), 'nova-dock-fake-config-'));
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';

const A = (content: unknown[]) => ({ type: 'assistant', parent_tool_use_id: null, session_id: 'fake', message: { id: `m${Math.random()}`, role: 'assistant', content } });
const done = (text: string) => ({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'fake', total_cost_usd: 0 });
let gates = 0;
const gate = () => join(dir, `gate-${++gates}`);
const open = (file: string) => writeFileSync(file, '');
/** Starts a turn of Nova's on this script. Agents are let through only while it runs. */
async function turn(said: string, script: unknown[]) {
  writeFileSync(scriptFile, [{ type: 'system', subtype: 'init', session_id: 'fake', tools: [], mcp_servers: [] }, ...script].map(m => JSON.stringify(m)).join('\n'));
  delete process.env.NOVA_NO_AGENTS;
  await nova.hear(said);
}
/** Waits for /api/state to show what `ok` wants, and returns that state. */
async function until(ok: (s: any) => boolean, what: string) {
  for (let i = 0; i < 1_000; i++) { const s = await state(); if (ok(s)) return s; await sleep(10); }
  throw new Error(`never: ${what}`);
}
async function ended() {
  const s = await until(s => !s.nova.thinking, 'the turn ended');
  process.env.NOVA_NO_AGENTS = '1';
  return s;
}
after(() => { for (let i = 1; i <= gates; i++) if (!existsSync(join(dir, `gate-${i}`))) open(join(dir, `gate-${i}`)); process.env.NOVA_NO_AGENTS = '1'; });

// markup a label may carry: a search pattern and a thought, which must stay words on the page
const HOSTILE = '<img src=x onerror=alert(1)>';
const tool = (n: number) => A([{ type: 'tool_use', id: `t${n}`, name: 'mcp__nova__job_status', input: { job_id: n } }]);
const firstGate = gate(), secondGate = gate(), lastGate = gate();
const script = [
  A([{ type: 'thinking', thinking: '**Looking at the jobs**\n\nThree of them moved today.', signature: 's' }]),
  A([{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: HOSTILE, path: project } }]),
  A([{ type: 'thinking', thinking: `**Is ${HOSTILE} a job?**\n\nNo.`, signature: 's' }]),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map(tool),
  { wait: firstGate },
  tool(9),
  { wait: secondGate },
  tool(10),
  { wait: lastGate },
  done('Jobs 1 to 10 are all in review.'),
];
const want = [
  ['thought', 'Looking at the jobs'],
  ['step', `Searching demo for "${HOSTILE}"`],
  ['thought', `Is ${HOSTILE} a job?`],
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => ['step', `Checking job ${n}`]),
];
const labels = (items: Element[]) => items.map(li => li.textContent);

let first: any, second: any, finished: any;
test("while Nova works, the dock shows its steps live, oldest first, with the time since the turn began", { timeout: 30_000 }, async () => {
  await turn('how are jobs 1 to 10?', script);
  first = await until(s => s.nova.live?.steps?.length === 11, 'eleven live steps');
  assert.equal(first.nova.thinking, true);
  assert.deepEqual(first.nova.live.steps.map((s: any) => [s.kind, s.label]), want.slice(0, 11), 'the steps /api/state sends');

  // 72 seconds into the turn
  now = first.nova.live.since + 72_000;
  dock(first);
  const { box, time, list, items } = liveBlock();
  assert.ok(box.children.some(c => c instanceof Element && c.classList.contains('thinking') && c.textContent.startsWith('Nubla is thinking…')), "its head says Nubla is thinking: his line got a quick turn, Nubla's");
  assert.equal(time.textContent, '1m 12s', 'the time since the turn began');
  assert.ok(list, 'a list of the steps');
  assert.equal(list.getAttribute('aria-label'), "Nova's steps so far");
  assert.equal(box.getAttribute('aria-live'), 'off', 'the ticking time and the steps are not read out in the chat’s live region');
  // eleven steps: the last eight show, oldest first, newest at the bottom, and a button shows the three before them
  assert.deepEqual(labels(items), want.slice(3, 11).map(w => w[1]));
  assert.ok(items.at(-1)!.classList.contains('now') && items.at(-1)!.getAttribute('aria-current') === 'step', 'the newest is the one Nova is on');
  assert.equal(items.filter(li => li.classList.contains('now')).length, 1);
  const [more] = byClass('nsteps-more');
  assert.equal(more.tagName, 'BUTTON');
  assert.equal(more.textContent, 'Show 3 earlier');
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(more.getAttribute('aria-controls'), list.id);

  // the time goes on each second, without a redraw
  now += 1_000;
  for (const f of timers) f();
  assert.equal(time.textContent, '1m 13s');
  assert.equal(liveBlock().time, time, 'the same node, not a new list');

  // shown in full, with thoughts set apart, and focus stays on the button through the redraw
  more.focus();
  more.click();
  const full = liveBlock();
  assert.notEqual(full.list, list, 'drawn again');
  assert.deepEqual(full.items.map(li => [li.classList.contains('thought') ? 'thought' : 'step', li.textContent]), want.slice(0, 11));
  const [fewer] = byClass('nsteps-more');
  assert.equal(fewer.textContent, 'Show fewer');
  assert.equal(fewer.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, fewer, 'focus is back on the button');
  fewer.click();
  assert.equal(liveBlock().items.length, 8);
});

test("a new step redraws the dock: it is in the dock's redraw key", { timeout: 30_000 }, async () => {
  open(firstGate);
  second = await until(s => s.nova.live?.steps?.length === 12, 'the twelfth step');
  assert.equal(second.nova.live.since, first.nova.live.since, 'the same turn');
  dock(first);
  const before = liveBlock().list;
  dock(first);
  assert.equal(liveBlock().list, before, 'the same state draws nothing new');
  dock(second);
  const { list, items } = liveBlock();
  assert.notEqual(list, before, 'the new step drew the dock again');
  assert.equal(items.at(-1)!.textContent, 'Checking job 9');
  assert.ok(items.at(-1)!.classList.contains('now'));
  assert.equal(items.length, 8, 'still the last eight');
  assert.equal(byClass('nsteps-more')[0].textContent, 'Show 4 earlier');
});

test('a label with markup in it stays text: no element is made from it, and no HTML is set', () => {
  // the whole list, so the search and the thought with markup are both drawn
  dock(second, { fresh: true });
  byClass('nsteps-more')[0].click();
  const { items } = liveBlock();
  const hostile = items.filter(li => li.textContent.includes(HOSTILE));
  assert.deepEqual(hostile.map(li => li.textContent), [`Searching demo for "${HOSTILE}"`, `Is ${HOSTILE} a job?`], 'both labels, exactly as /api/state sent them');
  for (const li of hostile) assert.ok(li.children.every(c => c instanceof Text), 'the item holds text, not elements');
  assert.ok(!els().some(e => e.tagName === 'IMG'), 'no <img> anywhere in the dock');
  assert.ok(htmlSet.every(x => x.tag === 'TEMPLATE' && x.value.startsWith('<svg')), 'innerHTML only for icons');
  assert.ok(!htmlSet.some(x => /onerror|<img/.test(x.value)), 'no label goes in as HTML');
  byClass('nsteps-more')[0].click();

  // the dock's own guard, whatever the labeller lets through: markup and a closing tag, live and in a reply's fold
  const raw = [{ at: 1, kind: 'step', label: `</li></ol>${HOSTILE}<script>alert(2)</script>` }, { at: 2, kind: 'thought', label: `<b>${HOSTILE}</b>` }];
  const reply = second.chat.findLast((c: any) => c.who === 'nova') ?? { id: 9_001, at: now, who: 'nova', text: 'Done.', about: null };
  dock({ ...second, nova: { ...second.nova, live: { since: second.nova.live.since, steps: raw } }, chat: [...second.chat.filter((c: any) => c.id !== reply.id), { ...reply, steps: raw, worked_ms: 5_000 }] }, { fresh: true });
  els(rowOf(reply.id)).find(e => e.classList.contains('wfold'))!.click();
  const drawn = [...liveBlock().items, ...(els(rowOf(reply.id)).find(e => e.tagName === 'OL')!.children as Element[])];
  assert.deepEqual(drawn.map(li => li.textContent), [...raw, ...raw].map(s => s.label), 'each label exactly as sent, as words');
  for (const li of drawn) assert.ok(li.children.every(c => c instanceof Text), 'the item holds text, not elements');
  assert.ok(!els().some(e => ['IMG', 'SCRIPT'].includes(e.tagName)), 'no element made from a label');
  assert.ok(!htmlSet.some(x => /onerror|<img|<script|<b>/.test(x.value)), 'no label goes in as HTML');
  els(rowOf(reply.id)).find(e => e.classList.contains('wfold'))!.click();
});

test("when the reply lands, the steps fold under it as 'Worked for … · N steps', which opens by click or keyboard", { timeout: 30_000 }, async () => {
  open(secondGate);
  await until(s => s.nova.live?.steps?.length === 13, 'the last step');
  open(lastGate);
  finished = await ended();
  assert.equal(finished.nova.live, null, 'no live steps once Nova is done');
  const reply = finished.chat.at(-1);
  assert.equal(reply.who, 'nova');
  assert.equal(reply.text, 'Jobs 1 to 10 are all in review.');
  assert.deepEqual(reply.steps.map((s: any) => [s.kind, s.label]), want, 'the reply carries every step');
  assert.ok(reply.worked_ms > 0);

  dock(finished);
  assert.equal(byClass('nlive').length, 0, 'the live block is gone');
  assert.ok(!els().some(e => e.classList.contains('thinking')));
  const row = rowOf(reply.id);
  assert.ok(row, 'the reply is drawn');
  const [fold] = byClass('worked', row);
  assert.equal(row.children.at(-1), fold, 'under the reply');
  const b = els(fold).find(e => e.tagName === 'BUTTON')!;
  const list = els(fold).find(e => e.tagName === 'OL')!;
  assert.ok(b.classList.contains('wfold'));
  assert.equal(b.type, 'button');
  assert.equal(b.tabIndex, 0, 'reachable by Tab');
  assert.equal(b.textContent, `Worked for ${Math.max(1, Math.round(reply.worked_ms / 1000))}s · 11 steps`, 'thoughts are listed, not counted');
  assert.equal(b.getAttribute('aria-expanded'), 'false');
  assert.equal(b.getAttribute('aria-controls'), list.id);
  assert.equal(list.hidden, true, 'folded');

  // Enter opens it, Space closes it again
  b.focus();
  b.press('Enter');
  assert.equal(b.getAttribute('aria-expanded'), 'true');
  assert.equal(list.hidden, false);
  assert.deepEqual(list.children.map(li => [(li as Element).classList.contains('thought') ? 'thought' : 'step', li.textContent]), want, 'every step, in order, thoughts set apart');
  for (const li of list.children as Element[]) assert.ok(li.children.every(c => c instanceof Text), 'each label as text');
  assert.ok(!els().some(e => e.tagName === 'IMG'));
  b.press(' ');
  assert.equal(b.getAttribute('aria-expanded'), 'false');
  assert.equal(list.hidden, true);

  // a click opens it, and it stays open when the dock is drawn again, with focus on it
  b.click();
  dock(finished, { fresh: true });
  const again = els(rowOf(reply.id)).find(e => e.classList.contains('wfold'))!;
  assert.notEqual(again, b, 'drawn afresh');
  assert.equal(again.getAttribute('aria-expanded'), 'true', 'still open');
  assert.equal(document.activeElement, again, 'focus is back on the fold');
  assert.equal(els(rowOf(reply.id)).find(e => e.tagName === 'OL')!.children.length, want.length);
  again.click();
});

test("the folded line reads 'Worked for 1m 12s · 14 steps': minutes and seconds, and only thoughts counted when there are no steps", () => {
  const reply = finished.chat.at(-1);
  const at = (patch: Record<string, unknown>) => {
    dock({ ...finished, chat: finished.chat.map((c: any) => (c.id === reply.id ? { ...c, ...patch } : c)) });
    return els(rowOf(reply.id)).find(e => e.classList.contains('wfold'))?.textContent;
  };
  const steps = (n: number, kind = 'step') => Array.from({ length: n }, (_, i) => ({ at: i, kind, label: `x${i}` }));
  assert.equal(at({ worked_ms: 72_000, steps: [...steps(14), ...steps(3, 'thought')] }), 'Worked for 1m 12s · 14 steps');
  assert.equal(at({ worked_ms: 400, steps: steps(1) }), 'Worked for 1s · 1 step');
  assert.equal(at({ worked_ms: 120_000, steps: steps(2) }), 'Worked for 2m · 2 steps');
  assert.equal(at({ worked_ms: 3_725_000, steps: steps(2) }), 'Worked for 1h 2m · 2 steps');
  assert.equal(at({ worked_ms: 9_000, steps: steps(3, 'thought') }), 'Worked for 9s · 3 thoughts');
  assert.equal(at({ worked_ms: null, steps: steps(2) }), '2 steps');
});

test('a reply without steps draws as before; with worked_ms it says only how long Nova worked', { timeout: 30_000 }, async () => {
  // a turn that took no step
  await turn('anything new?', [done('Nothing new.')]);
  const s = await ended();
  const plain = s.chat.at(-1);
  assert.equal(plain.text, 'Nothing new.');
  assert.equal(plain.steps, null);
  assert.ok(plain.worked_ms > 0);
  // a line of Nova's said outside a turn: no steps, no time. Nubla's, as the quick turn's reply before it
  const said = h.store.say('nova', 'Job 3 is merged.', {}, null, undefined, 'nubla');
  const s2 = await state();
  const old = s2.chat.find((c: any) => c.id === said);
  assert.deepEqual([old.steps, old.worked_ms], [null, null]);

  dock(s2);
  // a line's words are whatever the page's own rich() makes of them (rich.js is its own, and may change)
  const words = (text: string) => { const w = new Element('div'); w.append(runInContext(`rich(${JSON.stringify(text)})`, page)); return kids(w); };
  const row = rowOf(plain.id);
  assert.deepEqual(kids(row), ['div.m-h', ...words(plain.text), 'div.worked'], 'its head, its words, and how long it worked');
  const worked = byClass('worked', row)[0];
  assert.equal(worked.textContent, `Worked for ${Math.max(1, Math.round(plain.worked_ms / 1000))}s`);
  assert.equal(worked.childElementCount, 0, 'no button and no list');
  // exactly as the dock drew it before it had steps: a continued line of Nova's (here Nubla's) is its words alone
  const line = rowOf(said);
  assert.equal(line.className, 'm nova nubla cont');
  assert.deepEqual(kids(line), words('Job 3 is merged.'));
  assert.equal(line.textContent, 'Job 3 is merged.');
  for (const r of [row, line]) assert.ok(!els(r).some(e => e.tagName === 'BUTTON' || e.tagName === 'OL'), 'no fold and no list on a reply without steps');
  assert.equal(byClass('nlive').length, 0, 'no live block');
  // and an older Nova's state, with no live steps while it thinks, still says only that it is thinking
  dock({ ...s2, nova: { thinking: true } });
  const [t] = byClass('thinking');
  assert.equal(t.textContent, 'Nova is thinking…');
  assert.equal(byClass('nlive').length, 0);
});

test('the step styles are in app.css for both themes, and still under reduced motion', () => {
  const css = readFileSync(new URL('../web/app.css', import.meta.url), 'utf8');
  for (const sel of ['.nlive', '.nsteps', '.nsteps li.thought', '.wfold', '.worked']) assert.ok(css.includes(`\n${sel} {`), `${sel} is styled`);
  assert.match(/\.nsteps li\.thought \{([^}]*)\}/.exec(css)![1], /font-style: italic/, 'thoughts in italics');
  // colours from the theme's variables only, so the light theme has them too
  const rules = [...css.matchAll(/^\.(?:nlive|nsteps|wfold|worked|thinking \.elapsed)[^{]*\{([^}]*)\}/gm)].map(m => m[1]);
  assert.ok(rules.length >= 8);
  for (const r of rules) assert.doesNotMatch(r, /#[0-9a-f]{3,8}\b|rgba?\(/i, 'no fixed colour');
  const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map(m => m[1]).join('\n');
  assert.match(reduced, /\.nsteps li\.now::before \{ animation: none; \}/, 'the newest step stops pulsing');
  assert.match(reduced, /\.wfold[^{]*\{ transition: none; \}/);
});

test("an older reply, sent with its counts only, reads as before, fetches its steps once when its fold opens, draws them as text and survives a redraw", { timeout: 30_000 }, async () => {
  const reply = finished.chat.find((c: any) => c.text === 'Jobs 1 to 10 are all in review.');
  const foldOf = (id: number) => els(rowOf(id)).find(e => e.classList.contains('wfold'))!;
  const listOf = (id: number) => els(rowOf(id)).find(e => e.tagName === 'OL')!;
  const noteOf = (id: number) => byClass('nsteps-note', rowOf(id))[0];
  const items = (id: number) => listOf(id).children.map(li => [(li as Element).classList.contains('thought') ? 'thought' : 'step', li.textContent]);
  // the fold's label while the reply carried its steps
  dock(finished, { fresh: true });
  const label = foldOf(reply.id).textContent;
  assert.equal(label, `Worked for ${Math.max(1, Math.round(reply.worked_ms / 1000))}s · 11 steps`);

  // twenty replies with steps later, the state sends it with its counts only; so it does a reply with markup in its labels
  const hostile = [{ at: 1, kind: 'step', label: `</li></ol>${HOSTILE}<script>alert(3)</script>` }, { at: 2, kind: 'thought', label: `<b>${HOSTILE}</b>` }];
  const older = h.store.say('nova', 'Here is what I found.', {}, 'reply', { steps: hostile as any, workedMs: 4_000 });
  for (let i = 0; i < 20; i++) h.store.say('nova', `Reply ${i}.`, {}, 'reply', { steps: [{ at: i, kind: 'step', label: `Checking job ${i}` }], workedMs: 1_000 });
  const s = await state();
  const sent = (id: number) => { const c = s.chat.find((x: any) => x.id === id); return [c.steps, c.step_count, c.thought_count, c.worked_ms]; };
  assert.deepEqual(sent(reply.id), [null, 11, 2, reply.worked_ms], 'sent with its counts only');
  assert.deepEqual(sent(older), [null, 1, 1, 4_000]);
  assert.equal(s.chat.at(-1).steps.length, 1, 'the latest reply still carries its steps');

  fetched.length = 0;
  dock(s, { fresh: true });
  assert.equal(foldOf(reply.id).textContent, label, "the fold's label doesn't change");
  assert.equal(foldOf(older).textContent, 'Worked for 4s · 1 step');
  assert.equal(foldOf(reply.id).getAttribute('aria-expanded'), 'false');
  assert.equal(foldOf(reply.id).getAttribute('aria-controls'), listOf(reply.id).id);
  assert.deepEqual([listOf(reply.id).hidden, listOf(reply.id).children.length, noteOf(reply.id).hidden], [true, 0, true], 'folded, with nothing in it yet');
  assert.deepEqual(fetched, [], 'nothing is fetched before a fold opens');
  // the latest reply draws as it did, from the steps it carries: no fetch and no loading line
  const latest = s.chat.at(-1).id;
  foldOf(latest).click();
  assert.deepEqual(items(latest), [['step', 'Checking job 19']]);
  assert.equal(byClass('nsteps-note', rowOf(latest)).length, 0);
  foldOf(latest).click();
  assert.deepEqual(fetched, []);

  // Enter opens it: one fetch, with a short line while the steps are on the way
  let release!: () => void;
  holdFetch = new Promise<void>(r => (release = r));
  foldOf(reply.id).focus();
  foldOf(reply.id).press('Enter');
  assert.deepEqual(fetched, [`/api/chat/${reply.id}/steps`]);
  assert.equal(foldOf(reply.id).getAttribute('aria-expanded'), 'true');
  assert.deepEqual([noteOf(reply.id).hidden, noteOf(reply.id).textContent, noteOf(reply.id).getAttribute('role')], [false, 'Loading the steps…', 'status']);
  assert.equal(listOf(reply.id).hidden, true, 'no empty list while they come');
  // a redraw while they come: the new fold is open, loading, focused, and fetches nothing more
  const first = foldOf(reply.id);
  dock(s, { fresh: true });
  assert.notEqual(foldOf(reply.id), first, 'drawn afresh');
  assert.deepEqual([foldOf(reply.id).getAttribute('aria-expanded'), noteOf(reply.id).textContent], ['true', 'Loading the steps…']);
  assert.equal(document.activeElement, foldOf(reply.id), 'focus is back on the fold');
  holdFetch = null;
  release();
  // they fill the fold drawn last, as text, in order, thoughts set apart
  await waitFor(() => listOf(reply.id).children.length > 0, "the reply's steps came");
  assert.deepEqual(items(reply.id), want, 'every step, from the server, in order');
  for (const li of listOf(reply.id).children as Element[]) assert.ok(li.children.every(c => c instanceof Text), 'each label as text');
  assert.deepEqual([listOf(reply.id).hidden, noteOf(reply.id).hidden], [false, true], 'the loading line is gone');
  assert.deepEqual(fetched, [`/api/chat/${reply.id}/steps`], 'fetched once');

  // closed, opened again, and drawn afresh: the steps it has, with no new fetch
  foldOf(reply.id).click();
  assert.equal(listOf(reply.id).hidden, true);
  foldOf(reply.id).click();
  dock(s, { fresh: true });
  assert.equal(foldOf(reply.id).getAttribute('aria-expanded'), 'true', 'still open');
  assert.deepEqual(items(reply.id), want);
  assert.equal(fetched.length, 1, 'still one fetch');
  foldOf(reply.id).click();

  // a lost network: the fold says so, with "Try again"; closing and opening it doesn't fetch again by itself
  failFetch = true;
  foldOf(older).click();
  await waitFor(() => noteOf(older).classList.contains('bad'), 'the error shows');
  assert.equal(noteOf(older).hidden, false);
  assert.equal(noteOf(older).textContent, "Couldn't load the steps: Failed to fetchTry again");
  const again = els(noteOf(older)).find(e => e.tagName === 'BUTTON')!;
  assert.equal(again.textContent, 'Try again');
  assert.equal(again.type, 'button');
  assert.equal(listOf(older).hidden, true);
  foldOf(older).click();
  foldOf(older).click();
  assert.equal(noteOf(older).classList.contains('bad'), true, 'still the error');
  // the error survives a redraw too, and "Try again" keeps its focus through it
  els(noteOf(older)).find(e => e.tagName === 'BUTTON')!.focus();
  dock(s, { fresh: true });
  const retry = els(noteOf(older)).find(e => e.tagName === 'BUTTON')!;
  assert.equal(document.activeElement, retry);
  assert.deepEqual(fetched, [`/api/chat/${reply.id}/steps`, `/api/chat/${older}/steps`]);
  retry.click();
  assert.equal(noteOf(older).textContent, 'Loading the steps…');
  assert.equal(document.activeElement, foldOf(older), 'focus moves to the fold as the button goes');
  await waitFor(() => listOf(older).children.length > 0, 'the steps came on the second try');
  assert.deepEqual(fetched, [`/api/chat/${reply.id}/steps`, `/api/chat/${older}/steps`, `/api/chat/${older}/steps`]);
  // labels with markup, from the server, are words on the page
  assert.deepEqual(listOf(older).children.map(li => li.textContent), hostile.map(x => x.label), 'each label exactly as stored, as words');
  for (const li of listOf(older).children as Element[]) assert.ok(li.children.every(c => c instanceof Text), 'the item holds text, not elements');
  // (the line's own head names who said it in bold: that is the page's, not a label's)
  assert.ok(!els().some(e => (['IMG', 'SCRIPT'].includes(e.tagName) || (e.tagName === 'B' && !['Nova', 'Nubla'].includes(e.textContent))) && els(rowOf(older)).includes(e)), 'no element made from a label');
  assert.ok(!htmlSet.some(x => /onerror|<img|<script|<b>/.test(x.value)), 'no label goes in as HTML');
  assert.equal(noteOf(older).hidden, true);
  foldOf(older).click();
});
