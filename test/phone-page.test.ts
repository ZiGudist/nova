// The control center on Owner's iPhone: web/index.html as the phone listener serves it (no main token, marked as the
// phone's), with the dashboard's own scripts run in a VM on test/page-dom.ts's document, built from that page. Pairing
// (a code typed, or the QR code's #pair= link), the phone's own token on every request, notifications (on, off, a test,
// a tap opening its page, the Home Screen badge), presence, Forget this phone, being cut off, the screen kept awake on
// a call, no Mac-only control (terminal, .env, keys, sign-ins, pairing another phone, adding a project), and a typed
// "merge N" whose answer opens the same merge dialog as the Mac's.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, settle } from './page-dom.ts';

const read = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');
const html = read('index.html');
/** The scripts the page loads, in order (the module ones, the sphere and the mark, draw only). */
const SCRIPTS = [...html.matchAll(/<script src="\/([^"]+)"><\/script>/g)].map(m => m[1]).filter(f => f !== 'theme.js');

const VOID = new Set(['meta', 'link', 'input', 'br', 'img', 'hr', 'source', 'wbr']);
/** web/index.html as a document of the fake's elements: tags, attributes and text, no scripts run. */
function pageDoc(where: 'mac' | 'phone') {
  const doc = new Doc();
  const page = html.replace('{{NOVA_TOKEN}}', where === 'mac' ? 'mac-token' : '').replace('{{NOVA_WHERE}}', where);
  const stack: El[] = [doc.documentElement];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
  let inScript = false;
  for (const m of page.matchAll(re)) {
    const [, close, tag, attrs, self, text] = m;
    const top = stack.at(-1)!;
    if (text !== undefined) { if (!inScript && text.trim()) top.append(text); continue; }
    if (!tag) continue;
    const t = tag.toLowerCase();
    if (t === 'script') { inScript = !close; continue; }
    if (t === 'html' || t === 'head') continue;
    if (t === 'body') { if (!close) stack.push(doc.body); else stack.pop(); continue; }
    if (close) { if (top.tagName.toLowerCase() === t) stack.pop(); continue; }
    const e = doc.createElement(t);
    for (const a of attrs.matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)) {
      const [, k, v = ''] = a;
      e.setAttribute(k, v);
      if (k === 'hidden') e.hidden = true;
      if (k === 'value') e.value = v;
      if (k === 'type') e.type = v;
      if (k === 'content') e.content = v;
      if (k === 'placeholder') e.placeholder = v;
    }
    if (t === 'textarea' || t === 'input' || t === 'select') e.value ??= '';
    (top === doc.documentElement && t !== 'body' ? doc.documentElement : top).append(e);
    if (!VOID.has(t) && !self) stack.push(e);
  }
  return doc;
}

interface Req { path: string; method: string; headers: Record<string, string>; body: any }
/** What a phone has that a page uses: a service worker with a push subscription, the badge, the wake lock, the clipboard. */
function phoneWorld() {
  const w = {
    badge: [] as (number | null)[], locks: [] as { released: boolean }[], subscribed: null as null | { key: Uint8Array }, unsubscribed: 0,
    messages: null as null | ((e: { data: unknown }) => void), registered: [] as string[], standalone: true as boolean | undefined, permission: 'default',
  };
  const subscription = () => ({ toJSON: () => ({ endpoint: 'https://web.push.apple.com/QG-test', keys: { p256dh: 'BKey', auth: 'auth' } }), unsubscribe: async () => { w.unsubscribed++; w.subscribed = null; return true; } });
  const swReg = {
    pushManager: {
      getSubscription: async () => (w.subscribed ? subscription() : null),
      subscribe: async (o: { applicationServerKey: Uint8Array }) => { w.permission = 'granted'; w.subscribed = { key: o.applicationServerKey }; return subscription(); },
    },
  };
  const navigator = {
    get standalone() { return w.standalone; },
    serviceWorker: { register: async (url: string) => { w.registered.push(url); return swReg; }, addEventListener: (type: string, f: any) => { if (type === 'message') w.messages = f; } },
    setAppBadge: async (n: number) => { w.badge.push(n); }, clearAppBadge: async () => { w.badge.push(null); },
    wakeLock: { request: async (type: string) => { assert.equal(type, 'screen'); const l = { released: false, async release() { l.released = true; } }; w.locks.push(l); return l; } },
    clipboard: { writeText: async () => {}, readText: async () => 'abcd efgh' },
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
  };
  return { w, navigator };
}

/**
 * The page as the phone listener serves it (or the Mac's, with `where`), its scripts run in order on a phone 390 points
 * wide. `token` is what the phone keeps from its pairing, or none. `answer` stands in for Nova: each request is kept,
 * with its headers, and answered from it. Timers run, and stop with the test.
 */
function phonePage(o: { token?: string | null; hash?: string; where?: 'mac' | 'phone'; answer?: (r: Req) => unknown } = {}) {
  const doc = pageDoc(o.where ?? 'phone');
  (doc as any).removeEventListener = () => {};
  const requests: Req[] = [];
  const storage = new Map<string, string>(o.token ? [['nova-phone-token', o.token]] : []);
  const { w, navigator } = phoneWorld();
  const intervals: [() => void, number][] = [];
  const location = { search: '', pathname: '/', hash: o.hash ?? '' };
  const listeners = new Map<string, ((e: any) => void)[]>();
  const stream = { said: [] as string[], wake: null as null | (() => void), status: 200 };
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder, TextEncoder, AbortController, URL, URLSearchParams, Uint8Array, atob, Blob,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout,
    setInterval: (f: () => void, ms: number) => { intervals.push([f, ms]); return intervals.length; }, clearInterval() {},
    requestAnimationFrame: (f: () => void) => { setImmediate(f); return 1; },
    location, history: { replaceState: (_s: unknown, _t: string, url: string) => { const [p, h] = url.split('#'); location.pathname = p || '/'; location.hash = h ? `#${h}` : ''; } },
    matchMedia: () => ({ matches: false, addEventListener() {} }), innerWidth: 390, innerHeight: 800, scrollTo() {},
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)), removeItem: (k: string) => void storage.delete(k) },
    navigator, Notification: { get permission() { return w.permission; } }, PushManager: class {},
    addEventListener: (type: string, f: (e: any) => void) => listeners.set(type, [...(listeners.get(type) ?? []), f]),
    confirm: () => true, CSS: { escape: (s: string) => s }, getComputedStyle: () => ({}), ResizeObserver: class { observe() {} disconnect() {} }, structuredClone,
    fetch: async (path: string, init: any = {}) => {
      const r: Req = { path, method: init.method ?? 'GET', headers: JSON.parse(JSON.stringify(init.headers ?? {})), body: typeof init.body === 'string' ? JSON.parse(init.body || 'null') : init.body };
      requests.push(r);
      if (path === '/api/events') {
        // the live stream: what the test says Nova sent, as it comes
        if (stream.status !== 200) return { ok: false, status: stream.status, body: null, json: async () => ({}) };
        return { ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(res => { const give = () => { if (stream.said.length) res({ value: new TextEncoder().encode(stream.said.shift()!), done: false }); else stream.wake = give; }; give(); }) }) } };
      }
      const body = o.answer?.(r);
      const status = typeof body === 'object' && body && '__status' in body ? (body as any).__status : 200;
      return { ok: status < 300, status, statusText: 'OK', json: async () => JSON.parse(JSON.stringify(body ?? {})), text: async () => JSON.stringify(body ?? {}), headers: { get: () => null } };
    },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  // the theme and the marks before the first paint, then each part in its order
  runInContext(read('theme.js'), sandbox, { filename: 'theme.js' });
  for (const f of SCRIPTS) runInContext(read(f), sandbox, { filename: f });
  const run = (code: string) => runInContext(code, sandbox);
  return {
    doc, run, requests, storage, w, location, intervals,
    $: (id: string) => doc.getElementById(id) as El,
    /** What Nova says on the live stream: "changed", or that this phone was cut off. */
    say: (ev: string) => { stream.said.push(ev); stream.wake?.(); stream.wake = null; },
    stream,
    /** Every request to Nova, its path and how it was sent. */
    api: () => requests.filter(r => r.path.startsWith('/api/')),
    /** As the browser fires an event on the window (visibilitychange is the document's). */
    fire: (type: string, e: any = {}) => { for (const f of listeners.get(type) ?? []) f(e); },
  };
}

/** Nova's push key as a phone gets it: an uncompressed P-256 point, 65 bytes. */
const PUSH_KEY = Buffer.from([4, ...new Array(64).fill(7)]).toString('base64url');
/** Nova's state as a phone gets it: the Mac's, and this phone's own parts. */
function phoneState(over: Record<string, unknown> = {}) {
  return {
    ui: 'v1', chat: [], streams: [], tasks: [], tracker: { tasks: [], contexts: [], today: '2026-11-03' }, board: [], ways: [], jobs: [],
    approvals: [{ id: 4, at: Date.now(), agent: 'demo/job1/operator', tool: 'Bash', summary: 'npm publish', reason: 'it publishes', exact: 'npm publish', job_id: null }],
    readyToMerge: [], news: { unread: 0 }, automationSoon: false, browser: { connected: false, tabs: 0 }, drafts: [], mergeOrders: [], pulls: [],
    objectives: [{ id: 9, at: Date.now(), title: 'Add CSV export', objective: 'Export as CSV.', why: null, done_when: ['a CSV downloads'], project: 'demo', label: 'Demo', accountLabel: 'Personal', base: 'main', repo: null, pr: null, news: null }],
    usage: [{ account: 'personal', label: 'Personal', sevenDay: 0.2, fiveHour: 0.1 }],
    projects: [{ key: 'demo', label: 'Demo', accounts: ['personal'], repo: 'owner/name', base: 'main', path: '/Users/z/demo', paused: false, mode: 'experts', context: null }],
    contexts: [], focus: null, focusSet: null,
    voice: { provider: 'openai', ready: { speak: false, hear: false }, dailyChars: 20000, usedToday: 0, elevenlabs: { key: false }, openai: { key: true, voice: 'cedar', nublaVoice: 'marin', checked: null }, call: { dailyMinutes: 60, usedMinutes: 0, live: null } },
    connections: [], novaAccount: 'personal', accounts: { personal: 'Personal' }, agents: 0, agentStates: [], status: 'idle',
    nova: { thinking: false, live: null }, talk: { with: 'nubla', turn: null }, leadsBusy: [], quietHours: null, doneToday: 0,
    phone: { id: 3, name: 'Test iPhone' }, push: { key: PUSH_KEY, on: false }, call: { ready: true, mine: false, as: null },
    ...over,
  };
}
const answering = (state: Record<string, unknown>, more: (r: Req) => unknown = () => undefined) => (r: Req) => {
  const extra = more(r);
  if (extra !== undefined) return extra;
  if (r.path === '/api/state') return state;
  if (r.path === '/api/pulls') return { projects: [], pollMinutes: 5 };
  if (r.path === '/api/connectors') return { services: [], accounts: [], checking: [] };
  if (r.path === '/api/phones') return { on: true, port: 4748, hosts: [], address: null, phones: [], pairing: null };
  return {};
};

// ---------- pairing ----------

test('a phone not paired yet shows the pairing screen and asks Nova for nothing; a code from the Mac pairs it, and the control center starts on its own token', async () => {
  const p = phonePage({ token: null, answer: answering(phoneState(), r => (r.path === '/api/pair' ? { phone: { id: 3, name: 'Kitchen phone' }, token: 'nvp_' + 'x'.repeat(43) } : undefined)) });
  await settle();
  assert.ok(p.doc.documentElement.classList.contains('phone-app'), 'the page knows it is the phone\'s before it draws');
  assert.ok(p.doc.documentElement.classList.contains('unpaired'));
  assert.equal(p.$('pair').hidden, false, 'the pairing screen');
  assert.equal(p.$('pairForm').hidden, false, 'the code form in the Home Screen app');
  assert.deepEqual(p.api(), [], 'nothing is asked of Nova before it is paired');
  p.$('pairCode').value = 'abcd-efgh';
  p.$('pairName').value = 'Kitchen phone';
  await p.$('pairForm').onsubmit!({ preventDefault() {} });
  await settle();
  const [pair, ...rest] = p.api();
  assert.deepEqual([pair.path, pair.method, pair.body, Object.keys(pair.headers)], ['/api/pair', 'POST', { code: 'abcd-efgh', name: 'Kitchen phone' }, ['content-type']], 'the code goes alone, with no token');
  assert.equal(p.storage.get('nova-phone-token'), 'nvp_' + 'x'.repeat(43), 'the token is kept on the phone');
  assert.equal(p.$('pair').hidden, true);
  assert.ok(!p.doc.documentElement.classList.contains('unpaired'));
  const state = rest.find(r => r.path === '/api/state')!;
  assert.deepEqual(state.headers, { authorization: `Bearer nvp_${'x'.repeat(43)}`, 'content-type': 'application/json' }, "its own token, never a main one");
  assert.ok(rest.some(r => r.path === '/api/events' && r.headers.authorization === `Bearer nvp_${'x'.repeat(43)}`), 'the live stream on its token too');
  assert.ok(p.w.registered.includes('/sw.js'), 'notifications are possible from here on');
});

test('the QR code\'s #pair= link fills the code in and leaves the address bar; in a Safari tab the Add to Home Screen steps come first', async () => {
  const p = phonePage({ token: null, hash: '#pair=ABCDEFGH' });
  p.w.standalone = false;
  p.run("showPair()");
  assert.equal(p.location.hash, '', 'the code leaves the address bar and history');
  assert.equal(p.$('pairCode').value, 'ABCD-EFGH');
  assert.equal(p.$('pairInstall').hidden, false, 'Share → Add to Home Screen, then open Nova there');
  assert.equal(p.$('pairForm').hidden, true);
  assert.equal(p.$('pairCodeText').textContent, 'ABCD-EFGH');
  click(p.$('pairHere'));
  assert.equal(p.$('pairForm').hidden, false, 'or pair in Safari after all');
});

test('a phone Nova no longer knows goes back to pairing: a refused token, or the stream saying it was cut off on the Mac', async () => {
  let refused = false;
  const p = phonePage({ token: 'nvp_old', answer: answering(phoneState(), r => (refused && r.path === '/api/state' ? { __status: 401, error: 'This phone is not paired with Nova.' } : undefined)) });
  await settle();
  assert.equal(p.$('pair').hidden, true, 'paired: the control center');
  p.say('event: revoked\ndata: revoked\n\n');
  await settle();
  assert.equal(p.$('pair').hidden, false);
  assert.match(p.$('pairErr').textContent, /cut off from Nova on your Mac/);
  assert.equal(p.storage.has('nova-phone-token'), false, 'its token is dropped');
  assert.equal(p.run('TOKEN'), '');
  // a second phone whose token Nova refuses on a request
  const q = phonePage({ token: 'nvp_gone', answer: answering(phoneState(), r => (r.path === '/api/state' ? { __status: 401, error: 'This phone is not paired with Nova.' } : undefined)) });
  refused = true;
  await settle();
  assert.equal(q.$('pair').hidden, false);
  assert.match(q.$('pairErr').textContent, /no longer knows this phone/);
});

// ---------- the phone's own token, and nothing of the Mac's ----------

test("every request from the phone's page carries the phone's own token, and the Mac's page its main token; no part of the page names a token itself", async () => {
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState()) });
  await settle();
  p.run("void post('/api/say', { text: 'status' }); void speakLine(1); void playSample('/api/voice/openai-sample/cedar')");
  await settle();
  const api = p.api();
  assert.ok(api.length >= 6);
  for (const r of api) {
    if (r.path === '/api/pair') continue;
    assert.equal(r.headers.authorization, 'Bearer nvp_mine', r.path);
    assert.ok(!('x-nova-token' in r.headers), r.path);
  }
  const mac = phonePage({ where: 'mac', answer: answering(phoneState()) });
  await settle();
  assert.ok(mac.api().length >= 2, "the Mac's page asks too");
  for (const r of mac.api()) { assert.equal(r.headers['x-nova-token'], 'mac-token', r.path); assert.ok(!('authorization' in r.headers), r.path); }
  // one place says how a request is signed
  for (const f of SCRIPTS.filter(x => x.startsWith('app/'))) {
    const src = read(f);
    if (f === 'app/core.js') continue;
    assert.doesNotMatch(src, /x-nova-token|authorization:|\$\{TOKEN\}|'Bearer/, `${f} signs its requests through authHeaders()`);
  }
});

// ---------- the narrow layout: Home, Talk, Needs you and Menu along the bottom ----------

test('along the bottom: Home, Talk, Needs you and Menu; the menu has every page; Talk opens without the keyboard; Needs you counts what waits', async () => {
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState()) });
  await settle();
  const tabs = p.$('tabbar').querySelectorAll('button').map(b => b.dataset.tab);
  assert.deepEqual(tabs, ['home', 'talk', 'needs', 'menu']);
  assert.deepEqual(p.$('nav').querySelectorAll('.nav-item').map(b => b.dataset.page), ['home', 'board', 'tasks', 'pulls', 'projects', 'map', 'news', 'activity']);
  assert.equal(p.doc.querySelector('.side-foot .nav-item')!.dataset.page, 'settings');
  assert.equal(p.$('bTab').textContent, '2', 'an approval and a start wait on him');
  const tab = (t: string) => p.$('tabbar').querySelector(`[data-tab="${t}"]`)!;
  p.$('tabbar').onclick!({ target: tab('menu') });
  assert.ok(p.$('app').classList.contains('menu-open'), 'the sidebar slides in');
  click(p.$('nav').querySelector('[data-page="pulls"]')!);
  await settle();
  assert.equal(p.run('page'), 'pulls');
  assert.ok(!p.$('app').classList.contains('menu-open'));
  p.$('tabbar').onclick!({ target: tab('talk') });
  await new Promise(r => setTimeout(r, 50));
  assert.ok(p.$('app').classList.contains('dock-open'), 'Talk opens the chat');
  assert.notEqual(p.doc.activeElement, p.$('sayText'), 'without the keyboard: he reads first');
  p.$('tabbar').onclick!({ target: tab('needs') });
  await settle();
  assert.equal(p.run('page'), 'home');
  assert.ok(!p.$('app').classList.contains('dock-open'));
});

// ---------- what stays on the Mac shows nowhere on the phone ----------

test("on the phone no project's repository can be edited; on the project named nova neither can its branch, and it has no Remove", async () => {
  const project = (label: string, repo: string, base: string) => ({ path: `/Users/z/${label}`, label, repo, base, accounts: ['personal'] });
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState(), r => {
    if (r.path === '/api/settings') return { config: { port: 4747, claudePath: '/usr/local/bin/claude', novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { nova: project('Nova', 'owner/nova', 'trunk'), demo: project('Demo', 'owner/demo', 'dev') }, contexts: {} }, roles: [], models: [], efforts: [], auth: { personal: { loggedIn: true } }, projectChecks: { nova: { exists: true, git: true, remotes: [] }, demo: { exists: true, git: true, remotes: [] } }, home: '/Users/z/.nova' };
    return undefined;
  }) });
  await settle();
  p.run("go('settings/accounts')");
  await settle();
  await settle();
  const pane = p.$('paneAccounts'), inputs = pane.querySelectorAll('input');
  const field = (value: string) => inputs.find(i => i.value === value)!;
  assert.ok(field('owner/nova').disabled && field('owner/demo').disabled, 'the repository, on every project');
  assert.ok(field('trunk').disabled, "the branch Nova's updates come from");
  assert.ok(!field('dev').disabled, 'a branch on another project stays the phone\'s');
  assert.deepEqual(pane.querySelectorAll('details.pset').map(c => [c.querySelector('h3')!.textContent, c.querySelectorAll('button').some(b => b.textContent === 'Remove project')]), [['Nova', false], ['Demo', true]]);
  assert.match(pane.textContent, /Jobs push here and open their pull requests here\. Changed only on your Mac\./);
});

test("the Mac's controls don't show on the phone: Terminal, .env, keys, sign-ins, Pair a phone, Add a project; an account's row opens no terminal", async () => {
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState({ usage: [{ account: 'personal', label: 'Personal', sevenDay: 0.2, status: 'signed-out' }] }), r => {
    if (r.path === '/api/settings') return { config: { port: 4747, claudePath: '/usr/local/bin/claude', novaAccount: 'personal', accounts: { personal: { label: 'Personal', configDir: '/Users/z/.nova/accounts/personal' } }, projects: { demo: { path: '/Users/z/demo', label: 'Demo', accounts: ['personal'], setup: [{ cwd: '.', command: 'npm ci' }], requiredChecks: [{ cwd: '.', command: 'npm test' }] } }, contexts: {} }, roles: [], models: [], efforts: [], auth: { personal: { loggedIn: false } }, projectChecks: { demo: { exists: true, git: true, remotes: [] } }, home: '/Users/z/.nova' };
    if (r.path === '/api/connectors') return { services: [{ service: 'aws', label: 'AWS', own: true, enabled: true, where: [{ status: 'needs-auth', at: Date.now() }] }, { service: 'openrouter', label: 'OpenRouter', own: true, enabled: true, where: [] }, { service: 'linear', label: 'Linear', enabled: true, where: [{ account: 'personal', accountLabel: 'Personal', status: 'needs-auth', at: Date.now() }] }], accounts: [{ account: 'personal', label: 'Personal' }], checking: [], awsProfile: 'default', openRouterKey: true };
    if (r.path === '/api/phones') return { on: true, port: 4748, hosts: [], address: null, phones: [{ id: 3, name: 'Test iPhone', paired_at: Date.now(), last_seen: Date.now(), push: false }], pairing: null };
    return undefined;
  }) });
  await settle();
  // the page's own Mac-only parts are marked so, and the phone hides what is marked
  for (const id of ['envBtn', 'envPanel', 'projAddBtn', 'projAdd']) assert.ok(p.$(id).classList.contains('mac-only'), id);
  assert.ok(p.doc.querySelector('[data-page="term"]')!.classList.contains('mac-only'));
  assert.match(read('app.css'), /html\.phone-app \.mac-only \{ display: none !important; \}/);
  assert.ok(p.doc.documentElement.classList.contains('phone-app'));
  // the sidebar's account rows: usage, and no terminal
  const row = p.$('sideAccts').querySelector('.acct-row')!;
  assert.equal(row.tagName, 'DIV');
  assert.equal(row.onclick, undefined);
  assert.doesNotMatch(row.title, /terminal/i);
  // no terminal page, and ⌘K offers none
  p.run("go('term')");
  assert.equal(p.run('page'), 'home');
  assert.ok(!p.run('pages()').some((x: any) => /Terminal/.test(x.title)));
  // Needs you: a signed-out account says to sign in on the Mac, with no button for it
  const signin = p.$('needsBox').querySelectorAll('.nrow').find(r => r.dataset.key === 'spersonal')!;
  assert.deepEqual(signin.querySelector('.acts')!.querySelectorAll('button').map(b => b.textContent), []);
  assert.match(signin.querySelector('.acts')!.textContent, /Sign in on your Mac/);
  // Settings, each pane
  const pane = async (tab: string, id: string) => { p.run(`go('settings/${tab}')`); await settle(); await settle(); return p.$(id); };
  const general = await pane('general', 'paneGeneral');
  assert.equal(general.querySelectorAll('input').filter(i => i.type === 'password').length, 0, 'no key field');
  assert.match(general.textContent, /OpenAI key.*Saved on your Mac/);
  const disabled = general.querySelectorAll('input').filter(i => i.disabled).map(i => String(i.value));
  assert.ok(disabled.includes('/usr/local/bin/claude') && disabled.includes('4747'), 'the Claude program and the port, shown and not editable');
  const accounts = await pane('accounts', 'paneAccounts');
  const buttons = accounts.querySelectorAll('button').map(b => b.textContent);
  for (const b of ['Sign in', 'Sign in again', 'Check sign-in', 'Add account', 'Add a project']) assert.ok(!buttons.includes(b), b);
  assert.ok(buttons.includes('Refresh usage'));
  const inputs = accounts.querySelectorAll('input');
  assert.ok(inputs.find(i => i.value === '/Users/z/demo')!.disabled, "a project's folder, shown and not editable");
  assert.ok(inputs.find(i => i.value === '/Users/z/.nova/accounts/personal')!.disabled, "an account's login folder too");
  assert.ok(!inputs.some(i => i.value === 'npm ci' || i.value === 'npm test'), 'setup and checks as text, not fields');
  assert.match(accounts.textContent, /npm ci/);
  assert.ok(!buttons.includes('+ Add'));
  const conn = await pane('conn', 'paneConn');
  assert.ok(!conn.querySelectorAll('input').some(i => i.type === 'password' || /AWS CLI profile/.test(i.placeholder ?? '')), 'no OpenRouter key or AWS profile field');
  assert.ok(!conn.querySelectorAll('button').some(b => b.textContent === 'Sign in'), 'signing a connector in opens a terminal on the Mac');
  const phonesPane = await pane('phones', 'panePhones');
  const pb = phonesPane.querySelectorAll('button').map(b => b.textContent);
  assert.ok(!pb.some(b => /^Pair/.test(b)), 'pairing a new phone is the Mac\'s');
  assert.ok(pb.includes('Forget this phone') && pb.includes('Revoke'));
  // a link in Nova's words opens as a link: the Nova browser lives in Nova.app
  assert.equal(p.run("linkChips('see https://example.com/a')"), null);
});

// ---------- notifications, presence, the badge ----------

test('notifications on the phone: turned on with Nova\'s key from a tap, a test, turned off; a tap on one opens its page; presence while Nova is on screen; the badge counts what waits', async () => {
  let on = false;
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState(), r => {
    if (r.path === '/api/state') return phoneState({ push: { key: PUSH_KEY, on } });
    if (r.path === '/api/push' && r.method === 'POST') { on = true; return { on: true }; }
    if (r.path === '/api/push' && r.method === 'DELETE') { on = false; return { on: false }; }
    if (r.path === '/api/push/test') return { on: true, sent: 1 };
    return undefined;
  }) });
  await settle(); await settle();
  assert.deepEqual(p.w.badge.at(-1), 2, 'the Home Screen icon: an approval and a start');
  const presence = p.api().find(r => r.path === '/api/presence')!;
  assert.deepEqual([presence.body, presence.headers.authorization], [{ visible: true }, 'Bearer nvp_mine'], 'Nova is on screen: no pushes meanwhile');
  // off: Home says so above Needs you, with the one tap that turns them on
  const notice = p.$('needsBox').querySelector('.push-notice')!;
  assert.ok(notice, 'the notice');
  click(notice.querySelector('button')!);
  await settle(); await settle();
  assert.ok(p.w.subscribed, 'subscribed with the key Nova gave');
  assert.equal(p.w.subscribed!.key.length, 65);
  assert.deepEqual(p.api().filter(r => r.path === '/api/push').map(r => [r.method, r.body?.subscription?.endpoint]), [['POST', 'https://web.push.apple.com/QG-test']]);
  p.run('refresh()'); await settle(); await settle();
  assert.equal(p.$('needsBox').querySelector('.push-notice'), null, 'on: the notice goes');
  // Settings → Phones: this phone, a test, off
  p.run(`go('settings/phones')`); await settle(); await settle();
  const pane = p.$('panePhones');
  const button = (text: string) => pane.querySelectorAll('button').find(b => b.textContent === text)!;
  click(button('Send a test notification'));
  await settle();
  assert.ok(p.api().some(r => r.path === '/api/push/test' && r.method === 'POST'));
  click(button('Turn off notifications'));
  await settle(); await settle();
  assert.ok(p.api().some(r => r.path === '/api/push' && r.method === 'DELETE'));
  assert.equal(p.w.unsubscribed, 1);
  // a tapped notification opens the page it is about, Talk with no keyboard
  p.w.messages!({ data: { go: 'pulls' } });
  await settle();
  assert.equal(p.run('page'), 'pulls');
  p.w.messages!({ data: { go: 'talk' } });
  await new Promise(r => setTimeout(r, 50));
  assert.ok(p.$('app').classList.contains('dock-open'));
  assert.notEqual(p.doc.activeElement, p.$('sayText'));
  p.w.messages!({ data: { go: 'needs' } });
  await settle();
  assert.deepEqual([p.run('page'), p.$('app').classList.contains('dock-open')], ['home', false]);
});

test('the service worker caches nothing, shows each push, counts on the badge, and a tap opens the control center where it is about', async () => {
  const sw = readFileSync(new URL('../web/phone/sw.js', import.meta.url), 'utf8');
  assert.doesNotMatch(sw, /caches|cache\.put|addAll/, 'no page of it keeps working offline');
  const handlers = new Map<string, (e: any) => void>(), shown: any[] = [], opened: string[] = [], posted: unknown[] = [], badges: unknown[] = [];
  let clients: any[] = [];
  const self: any = {
    addEventListener: (t: string, f: any) => handlers.set(t, f), skipWaiting() {},
    registration: { showNotification: async (title: string, o: any) => { shown.push([title, o]); } },
    navigator: { setAppBadge: async (n: number) => { badges.push(n); }, clearAppBadge: async () => { badges.push(0); } },
    clients: { claim: async () => {}, matchAll: async () => clients, openWindow: async (u: string) => { opened.push(u); } },
  };
  runInContext(sw, createContext({ self }));
  const wait: Promise<unknown>[] = [];
  handlers.get('push')!({ data: { json: () => ({ title: 'Job 9 failed', body: 'Demo', view: 'board', tag: 'job-failed-9', badge: 3 }) }, waitUntil: (x: Promise<unknown>) => wait.push(x) });
  handlers.get('push')!({ data: { json: () => ({ title: 'x', view: 'javascript:alert(1)' }) }, waitUntil: (x: Promise<unknown>) => wait.push(x) });
  await Promise.all(wait);
  assert.deepEqual(shown.map(([t, o]) => [t, o.data.view]), [['Job 9 failed', 'board'], ['x', 'talk']], "a place of the control center's, else Talk");
  assert.deepEqual(badges, [3]);
  for (const view of ['needs', 'pulls', 'board', 'settings']) {
    wait.length = 0;
    handlers.get('notificationclick')!({ notification: { close() {}, data: { view } }, waitUntil: (x: Promise<unknown>) => wait.push(x) });
    await Promise.all(wait);
  }
  assert.deepEqual(opened, ['/#needs', '/#pulls', '/#board', '/#settings'], 'with no window open, the app opens there');
  clients = [{ postMessage: (m: unknown) => posted.push(m), focus: async () => {} }];
  wait.length = 0;
  handlers.get('notificationclick')!({ notification: { close() {}, data: { view: 'pulls' } }, waitUntil: (x: Promise<unknown>) => wait.push(x) });
  await Promise.all(wait);
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ go: 'pulls' }], 'an open app goes there');
});

test('Forget this phone asks first, then cuts it off: the Mac forgets its token, its notifications stop, and the pairing screen says so', async () => {
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState({ push: { key: PUSH_KEY, on: true } }), r => (r.path === '/api/phones' ? { on: true, phones: [], pairing: null } : undefined)) });
  p.w.subscribed = { key: new Uint8Array(65) };
  await settle(); await settle();
  p.run(`go('settings/phones')`); await settle(); await settle();
  click(p.$('panePhones').querySelectorAll('button').find(b => b.textContent === 'Forget this phone')!);
  await settle();
  const dialog = p.doc.body.querySelector('.modal')!;
  assert.match(dialog.textContent, /Forget this phone\?/);
  assert.ok(!p.api().some(r => r.path === '/api/unpair'), 'nothing before he says yes');
  click(dialog.querySelectorAll('button').find(b => b.textContent === 'Forget it')!);
  await settle(); await settle();
  const unpair = p.api().find(r => r.path === '/api/unpair')!;
  assert.deepEqual([unpair.method, unpair.headers.authorization], ['POST', 'Bearer nvp_mine']);
  assert.equal(p.w.unsubscribed, 1);
  assert.equal(p.storage.has('nova-phone-token'), false);
  assert.equal(p.$('pair').hidden, false);
  assert.match(p.$('pairErr').textContent, /This phone is forgotten/);
});

// ---------- calls ----------

test('during a call the phone keeps its screen awake, and lets it sleep again once the call ends; a call anywhere stops reading aloud', async () => {
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState()) });
  await settle();
  const awake = () => p.intervals.filter(([, ms]) => ms === 1000).forEach(([f]) => f());
  p.run('call = { pc: { close() {} }, mic: { getTracks: () => [] }, audio: {}, started: Date.now(), timer: 0 }');
  awake(); await settle();
  assert.equal(p.w.locks.length, 1, 'the screen stays on: an iPhone takes the microphone away when it locks');
  awake(); await settle();
  assert.equal(p.w.locks.length, 1, 'once');
  p.run('call = null');
  awake(); await settle();
  assert.equal(p.w.locks[0].released, true);
  // a call on the Mac speaks Nova's replies: the phone reads none by itself meanwhile, and what it was reading stops
  p.run("S.voice.call.live = { via: 'dashboard', phone: null, as: 'nubla' }; playing = { id: 1, audio: { pause() { this.paused = true; } }, url: null }; aloud.push(2); renderDock()");
  assert.equal(p.run('playing'), null);
  assert.equal(p.run('aloud.length'), 0);
  p.run('readAloud(5)');
  assert.equal(p.run('aloud.length'), 0, 'nothing waits to be read over the call');
});

// ---------- merging ----------

test('a typed "merge 12" answered on the phone: its button opens the merge dialog with the commit, how it lands and the failing check, and "Yes, merge" sends what he saw', async () => {
  const pr = { number: 12, title: 'Faster export', url: 'https://github.com/owner/name/pull/12', author: 'ziad', head: 'feat', base: 'main', headOid: 'a1b2c3d'.padEnd(40, '0'), draft: false, fork: false, ours: true, mergeable: 'MERGEABLE', checks: 'failure',
    checkList: [{ name: 'lint', state: 'failure', detail: 'eslint' }, { name: 'test', state: 'success' }], files: [], additions: 1, deletions: 0, changedFiles: 1, updatedAt: new Date().toISOString() };
  const offer = { id: 30, at: Date.now(), who: 'nova', persona: 'nubla', kind: 'reply', text: 'Merge #12 "Faster export" into main? Open its merge dialog to see the commit and the checks that failed or still run (lint) before it merges.', choices: { question: 'x', options: [], recommended: false, merge: { project: 'demo', pr: 12 } }, chosen: null };
  const p = phonePage({ token: 'nvp_mine', answer: answering(phoneState({ chat: [offer] }), r => {
    if (r.path === '/api/pulls') return { projects: [{ project: 'demo', label: 'Demo', base: 'main', mergeMethod: 'SQUASH', mergeMethodSet: null, open: [pr], recent: [], orders: [], noise: [] }], pollMinutes: 5 };
    if (r.path === '/api/pulls/demo/12/merge') return { text: 'Merged.' };
    return undefined;
  }) });
  await settle();
  p.run('openDock(false)'); await settle();
  const line = p.$('msgs').querySelectorAll('.m').find(m => m.dataset.id === '30')!;
  assert.ok(!line.querySelector('.choices'), 'no answer buttons: it is no question');
  const b = line.querySelector('.merge-offer button')!;
  assert.match(b.textContent, /Merge #12/);
  click(b);
  await settle(); await settle();
  const modal = p.doc.body.querySelector('.modal')!;
  assert.match(modal.textContent, /Merge #12 into main\?/);
  assert.match(modal.textContent, /a1b2c3d/, 'the exact commit');
  assert.match(modal.textContent, /one squashed commit/, 'how it lands');
  assert.match(modal.textContent, /lint: failed/, 'every failing check by name');
  assert.ok(!p.api().some(r => r.path.endsWith('/merge')), 'nothing merges before he says yes');
  click(modal.querySelectorAll('button').find(x => x.textContent === 'Yes, merge anyway')!);
  await settle();
  const merge = p.api().find(r => r.path === '/api/pulls/demo/12/merge')!;
  assert.deepEqual([merge.body, merge.headers.authorization], [{ head: pr.headOid, accept: ['lint'] }, 'Bearer nvp_mine']);
});

// ---------- a Linear team's issues ----------

test("the Tasks page on the phone: a Linear team's issues as on the Mac, the owner's own in All, the team's on its chip with Mine, each opening on Linear; Tasks opening and Refresh ask Nova on the phone's own token", async () => {
  const at = Date.now() - 5 * 60_000, token = 'nvp_' + 'x'.repeat(43);
  const issue = (key: string, status: string, title: string, mine: boolean) => ({ key, title, status, state: status === 'todo' ? 'Todo' : 'In Progress', priority: 2, due: null, late: false, labels: ['Bug'], assignee: mine ? 'Owner' : 'Alex', mine, project: null, url: `https://linear.app/example/issue/${key}/x`, endedAt: null });
  const copy = { team: 'ENG', at, tried: at, error: null, running: false, account: 'work-a', accountLabel: 'Work A', me: 'Owner', more: false,
    issues: [issue('ENG-1', 'in_progress', 'Fix the login <b>redirect</b>', true), issue('ENG-2', 'todo', 'Ship the export', false)] };
  const state = phoneState({ tracker: { tasks: [], contexts: [{ context: 'engineering', label: 'Engineering', prefix: null, linear: 'ENG' }], today: '2026-11-03', linear: { engineering: copy } } });
  const p = phonePage({ token, hash: '#tasks', answer: answering(state, r => (r.path === '/api/tracker/linear/refresh' ? { started: true, running: true } : undefined)) });
  await settle(); await settle();
  const asks = () => p.api().filter(r => r.path === '/api/tracker/linear/refresh');
  assert.deepEqual(asks().map(r => [r.method, r.body, r.headers.authorization]), [['POST', { why: 'open' }, `Bearer ${token}`]], 'a copy five minutes old: read again, on its own token');
  const keys = () => p.$('taskList').querySelectorAll('.trow').map(r => [r.querySelector('.tkey')!.textContent, r.tagName, r.href, r.target]);
  const link = (k: string) => `https://linear.app/example/issue/${k}/x`;
  assert.deepEqual(keys(), [['ENG-1', 'A', link('ENG-1'), '_blank']], "All: the owner's own");
  assert.equal(p.$('taskList').querySelector('.ttitle')!.textContent, 'Fix the login <b>redirect</b>', 'as written');
  click(p.$('taskChips').querySelectorAll('button').find(b => b.textContent!.startsWith('Engineering'))!);
  assert.deepEqual(keys(), [['ENG-1', 'A', link('ENG-1'), '_blank'], ['ENG-2', 'A', link('ENG-2'), '_blank']], "its chip: the team's");
  click(p.$('taskList').querySelector('.tlin button.tmine')!);
  assert.deepEqual(keys().map(k => k[0]), ['ENG-1'], 'Mine');
  click(p.$('taskList').querySelectorAll('.tlin button').find(b => b.textContent === 'Refresh')!);
  await settle();
  assert.deepEqual(asks().map(r => [r.body, r.headers.authorization]), [[{ why: 'open' }, `Bearer ${token}`], [{ why: 'press' }, `Bearer ${token}`]]);
  assert.equal(p.$('bTasks').textContent, '0', "nothing of the owner's is late");
});
