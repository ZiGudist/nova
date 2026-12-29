// How a person signs a Claude account in, on the pages: web/index.html and the dashboard's own scripts, run in a VM on
// test/page-dom.ts's document, with their requests going to a real Nova's Mac and phone listeners. Settings, Home, ⌘K
// and the Terminal page say the plain words (your own terminal app, outside Nova, the command with the account's folder)
// and offer no Claude sign-in. Home's card for a signed-out account has no Terminal button, and its chip shows the words
// instead of opening a Terminal, while the Terminal page and its ⌘K entries still open one. One press of Check sign-in
// clears the mark. A connector's own sign-in stays, and the phone keeps "Sign in on your Mac".
import { after, afterEach, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, fire } from './page-dom.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-signin-page-'));
process.env.NOVA_HOME = home;
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Settings } = await import('../src/settings.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');

// ---------- a real Nova, with a stand-in for the `claude` program and for the shells of the Terminal page ----------

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const workDir = join(home, 'accounts', 'work');
mkdirSync(workDir, { recursive: true });
const claudeLog = join(home, 'claude.log'), claudeAnswer = join(home, 'claude-answer.json'), claudePath = join(home, 'fake-claude');
writeFileSync(claudePath, `#!/bin/sh\necho "\${CLAUDE_CONFIG_DIR:-default}|$*" >> '${claudeLog}'\ncat '${claudeAnswer}'\n`);
chmodSync(claudePath, 0o755);
writeFileSync(claudeLog, '');
/** Whether `claude auth status` says the person has signed in, as it would once they did so in their own terminal app. */
let signedIn = false;
const claudeSays = (loggedIn: boolean) => { signedIn = loggedIn; writeFileSync(claudeAnswer, JSON.stringify(loggedIn ? { loggedIn: true, email: 'sam@example.com', authMethod: 'claude.ai' } : { loggedIn: false })); };
claudeSays(false);
const claudeCalls = () => readFileSync(claudeLog, 'utf8').trim().split('\n').filter(Boolean);

const raw = { port, novaAccount: 'personal', claudePath, accounts: { personal: { label: 'Personal' }, work: { label: 'Work', configDir: workDir } }, projects: {}, phone: { port: phonePort, hosts: ['mac.tail1234.ts.net'] } };
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
const usage = (status: string) => ({ fiveHour: 0.1, sevenDay: 0.2, fiveHourResets: null, sevenDayResets: null, status, at: Date.now() });
const refreshed: string[] = [];
const realRefresh = h.accounts.refresh.bind(h.accounts);
// reading an account's limits, as src/accounts.ts does: allowed once it is signed in, else signed out
h.accounts.refresh = (async (account: string) => { refreshed.push(account); const u = usage(signedIn ? 'allowed' : 'signed-out'); h.accounts.save(account, u); return u; }) as any;
const nova = { status: () => 'idle', thinking: false, live: null } as any;
/** The Terminal page's shells: real routes, with no real shell behind them. */
class FakeTerminals extends EventEmitter {
  opened: string[] = []; writes: [string, string][] = [];
  list() { return []; }
  busy() { return []; }
  open(account: string) { this.opened.push(account); return { info: { account, label: account, configDir: null, running: true, pid: 4242, startedAt: Date.now(), busy: null }, output: '' }; }
  write(account: string, data: string) { this.writes.push([account, data]); }
  resize() {}
  close() {}
}
const terms = new FakeTerminals();
const settings = new Settings(h);
const phones = new Phones(h.store);
const main = startServer(h, nova, settings, port, terms as any, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings });
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
/** The pages' requests still on their way, but for the Terminal's shell, whose stream stays open. */
let onTheWay = 0;
// a page's last requests land before the next test starts from its own accounts, and before the servers close
afterEach(async () => { for (let quiet = 0; quiet < 5; await new Promise(r => setTimeout(r, 10))) quiet = onTheWay ? 0 : quiet + 1; });
const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`, mainToken = loadToken(home);
const json = { 'content-type': 'application/json' };
const { code } = await (await fetch(`${M}/api/phones/pair`, { method: 'POST', headers: { 'x-nova-token': mainToken, ...json } })).json() as any;
const phoneToken = (await (await fetch(`${P}/api/pair`, { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Test iPhone' }) })).json() as any).token as string;

const until = async (ok: () => unknown, what: string, ms = 30_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 10))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

// ---------- the page, as each listener serves it ----------

const read = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');
const html = read('index.html');
const SCRIPTS = [...html.matchAll(/<script src="\/([^"]+)"><\/script>/g)].map(m => m[1]).filter(f => f !== 'theme.js');
const VOID = new Set(['meta', 'link', 'input', 'br', 'img', 'hr', 'source', 'wbr']);
/** web/index.html as a document of the fake's elements: tags, attributes and text, no scripts run. */
function pageDoc(where: 'mac' | 'phone') {
  const doc = new Doc();
  const page = html.replace('{{NOVA_TOKEN}}', where === 'mac' ? mainToken : '').replace('{{NOVA_WHERE}}', where);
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
/** A connector the owner switched on, which needs signing in again on Work: Connectors, as its route would say it. */
const CONNECTORS = () => ({ services: [{ service: 'linear', label: 'Linear', enabled: true, where: [{ account: 'work', accountLabel: 'Work', status: 'needs-auth', at: Date.now() }] }], accounts: [{ account: 'work', label: 'Work', checkedAt: Date.now() }], checking: [] });
class FakeXterm {
  cols = 100; rows = 30;
  loadAddon() {} open() {} reset() {} write() {} focus() {}
  onData() {} onResize() {}
}
/** The dashboard's scripts on the listener's own page, its requests going there, each kept. Connectors answer `connectors`. */
async function boot(where: 'mac' | 'phone', connectors: () => unknown = () => ({ services: [], accounts: [], checking: [] })) {
  const doc = pageDoc(where);
  const requests: { path: string; method: string }[] = [], copied: string[] = [];
  const location = { search: '', pathname: '/', hash: '' };
  const storage = new Map<string, string>(where === 'phone' ? [['nova-phone-token', phoneToken]] : []);
  const swReg = { pushManager: { getSubscription: async () => null, subscribe: async () => null } };
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder, TextEncoder, AbortController, URL, URLSearchParams, Uint8Array, atob, Blob,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout,
    setInterval: () => 0, clearInterval() {}, requestAnimationFrame: (f: () => void) => { setImmediate(f); return 1; },
    location, history: { replaceState: (_s: unknown, _t: string, url: string) => { const [p, hash] = url.split('#'); location.pathname = p || '/'; location.hash = hash ? `#${hash}` : ''; } },
    matchMedia: () => ({ matches: false, addEventListener() {} }), innerWidth: where === 'mac' ? 1400 : 390, innerHeight: 900, scrollTo() {},
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)), removeItem: (k: string) => void storage.delete(k) },
    navigator: {
      standalone: true, clipboard: { writeText: async (t: string) => { copied.push(t); }, readText: async () => '' },
      serviceWorker: { register: async () => swReg, addEventListener() {} }, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
    },
    Notification: { permission: 'default' }, PushManager: class {}, addEventListener() {},
    confirm: () => true, CSS: { escape: (s: string) => s }, getComputedStyle: () => ({}), ResizeObserver: class { observe() {} disconnect() {} }, structuredClone,
    Terminal: FakeXterm, FitAddon: { FitAddon: class { fit() {} } },
    fetch: async (path: string, init: any = {}) => {
      requests.push({ path, method: init.method ?? 'GET' });
      // the live stream stays quiet: a test says when the page reads the state again
      if (path === '/api/events') return { ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } };
      if (path === '/api/connectors') return new Response(JSON.stringify(connectors()), { status: 200 });
      if (path.includes('/stream')) return fetch(M + path, init);
      onTheWay++;
      return fetch((where === 'mac' ? M : P) + path, init).finally(() => { onTheWay--; });
    },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  runInContext(read('theme.js'), sandbox, { filename: 'theme.js' });
  for (const f of SCRIPTS) runInContext(read(f), sandbox, { filename: f });
  const run = (code: string) => runInContext(code, sandbox);
  // the terminal's own library comes from Nova's files in a browser; here its stand-ins are already there
  run('loadXterm = async () => {}');
  await until(() => run('!!S && !!CONN'), 'the first state');
  const p = {
    doc, run, requests, copied, $: (id: string) => doc.getElementById(id) as El,
    /** The page reads the state again, as it does on the live stream's "changed". */
    fresh: async () => { await run('refresh()'); run('render()'); },
    /** Needs you's row for a key. */
    row: (key: string) => (doc.getElementById('needsBox') as El).querySelectorAll('.nrow').find(r => r.dataset.key === key),
    /** An account's row in the sidebar. */
    chip: (label: string) => (doc.getElementById('sideAccts') as El).querySelectorAll('.acct-row').find(r => r.querySelector('.nm')?.textContent === label)!,
    /** The dialog on the page, if one is open. */
    modal: () => doc.querySelector('.modal') as El | null,
    settingsPane: async (tab: string, id: string) => { run(`go('settings/${tab}')`); await until(() => run('!!SET') && (doc.getElementById(id) as El)?.childElementCount, `Settings: ${tab}`); return doc.getElementById(id) as El; },
    /** The toast's words so far. */
    toasts: () => (doc.getElementById('toasts') as El).textContent,
  };
  return p;
}
type Page = Awaited<ReturnType<typeof boot>>;
/** The Terminal page on an account, its shell connected. */
async function openTerm(p: Page, account: string) {
  p.run(`openTerminal(${JSON.stringify(account)})`);
  await until(() => p.run(`TERMS[${JSON.stringify(account)}]?.live`), `the ${account} shell`);
}
const buttons = (e: El) => e.querySelectorAll('button').map(b => b.textContent.trim());
/** A Claude account's own sign-in button: any that says so, but a connector's on a card that names its service. */
const claudeSignIn = (names: string[]) => names.filter(n => /^(sign in|sign-in|log ?in)\b/i.test(n));

/** Starts each test from accounts as a test names them: `work` signed out, `personal` allowed, and Nova has asked Claude about both. */
async function accounts(work = 'signed-out') {
  claudeSays(false);
  h.accounts.save('work', usage(work));
  h.accounts.save('personal', usage('allowed'));
  await Promise.all([settings.checkAuth('work'), settings.checkAuth('personal')]);
}
const WORK_COMMAND = `CLAUDE_CONFIG_DIR=${workDir} claude`;
const WORK_WORDS = `Open your own terminal app, outside Nova, and run ${WORK_COMMAND}. Sign in there, then press Check sign-in.`;
const PERSONAL_WORDS = 'Open your own terminal app, outside Nova, and run claude. Sign in there, then press Check sign-in.';
const UNREAD = "Nova couldn't read its limits yet. It tries again within 5 minutes. Until then it can still show as not signed in, and its jobs can wait.";

// ---------- Home ----------

test("Home's card for a signed-out account: the plain words and Copy, 0 Terminal buttons and no Sign in; one press of Check sign-in clears it", async () => {
  await accounts();
  const p = await boot('mac');
  const row = p.row('swork')!;
  assert.ok(row, 'the signed-out account has its row');
  assert.equal(row.querySelector('.t b, .t .open')!.textContent, 'Work is not signed in');
  assert.ok(row.textContent.includes(WORK_WORDS), row.textContent);
  assert.equal(row.querySelector('.what code')!.textContent, WORK_COMMAND, 'the command, as code');
  assert.deepEqual(buttons(row), ['Copy', 'Check sign-in']);
  assert.ok(!buttons(row).includes('Terminal'));

  click(row.querySelectorAll('button').find(b => b.textContent === 'Copy')!);
  await until(() => p.copied.length, 'the copy');
  assert.deepEqual(p.copied, [WORK_COMMAND]);

  // the person signs in in their own terminal app: no process of Nova's ends. One press, and the mark is gone
  claudeSays(true);
  const calls = claudeCalls().length;
  refreshed.length = 0;
  click(row.querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
  await until(() => !p.row('swork'), 'the row to go');
  assert.deepEqual(claudeCalls().slice(calls), [`${workDir}|auth status`]);
  assert.deepEqual(refreshed, ['work']);
  assert.match(p.chip('Work').querySelector('.pc')!.textContent, /^wk /);
  await until(() => p.toasts().includes('Work is signed in'), "the toast's words");
  assert.ok(p.toasts().includes('sam@example.com'));
  assert.ok(!p.requests.some(r => /\/api\/accounts\/.*\/login/.test(r.path)), 'the page asks for no sign-in');
});

test('Check sign-in that finds no sign-in keeps the card and says so; one that fails says that too', async () => {
  await accounts();
  const p = await boot('mac');
  click(p.row('swork')!.querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
  await until(() => p.toasts().includes(`Work is not signed in${WORK_WORDS}`), 'its words');
  assert.ok(p.row('swork'), 'still signed out, so the card stays');
  await until(() => p.row('swork')!.querySelectorAll('button').some(x => x.textContent === 'Check sign-in'), 'the button back');
  const real = settings.checkAuth;
  settings.checkAuth = async () => { throw new Error('the Claude program did not answer'); };
  try {
    const b = p.row('swork')!.querySelectorAll('button').find(x => x.textContent === 'Check sign-in')!;
    click(b);
    await until(() => p.toasts().includes('the Claude program did not answer'), 'the failure');
    await until(() => !b.disabled, 'the button back');
  } finally { settings.checkAuth = real; }
});

test("Check sign-in when Claude says yes but the read of the limits fails: the wait shows, it says so instead of a plain signed in, the mark stays, Settings agrees with the mark, and a later read clears it", async () => {
  await accounts();
  claudeSays(true);
  const stub = h.accounts.refresh;
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  // the real read, on a program that answers nothing, ends as a hung one does after its 30 s: the mark stays as it was. It waits here, so the test sees the wait
  h.accounts.refresh = (async (a: string, path?: string) => { await held; return realRefresh(a, path); }) as any;
  try {
    const p = await boot('mac');
    const b = p.row('swork')!.querySelectorAll('button').find(x => x.textContent === 'Check sign-in')!;
    click(b);
    await until(() => b.textContent === 'Checking…', 'the wait to show');
    assert.equal(b.disabled, true);
    release();
    await until(() => p.toasts().includes(`Work is signed in${UNREAD}`), 'its words');
    assert.doesNotMatch(p.toasts(), /sam@example\.com/, 'not the plain signed in');
    await until(() => b.textContent === 'Check sign-in' && !b.disabled, 'the button back');
    assert.equal(h.accounts.usage('work')!.status, 'signed-out');
    assert.ok(p.row('swork'), 'still marked, so the card stays');
    assert.equal(p.chip('Work').querySelector('.pc')!.textContent, 'not signed in');

    // Settings says what the chip and Home say: only the toast, just after the press, knows Claude said yes
    const card = () => p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
    await p.settingsPane('accounts', 'paneAccounts');
    assert.equal(card().querySelector('.head .pill')!.textContent, 'not signed in');
    assert.ok(!card().textContent.includes(UNREAD), card().textContent);
    assert.ok(card().textContent.includes(WORK_WORDS));

    // the next read, every 5 minutes, clears it
    h.accounts.refresh = stub;
    await h.accounts.refresh('work', claudePath);
    await p.fresh();
    await until(() => card().querySelector('.head .pill')!.textContent === 'signed in · sam@example.com', 'the pill');
    p.run("go('home')");
    await until(() => !p.row('swork'), 'the row to go');
    assert.match(p.chip('Work').querySelector('.pc')!.textContent, /^wk /);
  } finally { h.accounts.refresh = stub; release(); }
});

test("Check sign-in when the first read of an account fails: it has no mark to keep, and says the same", async () => {
  await accounts();
  claudeSays(true);
  const stub = h.accounts.refresh;
  h.store.run('DELETE FROM usage WHERE account = ?', 'work');
  h.accounts.refresh = realRefresh;
  try {
    const p = await boot('mac');
    const pane = await p.settingsPane('accounts', 'paneAccounts');
    const card = pane.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
    click(card.querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
    await until(() => p.toasts().includes(`Work is signed in${UNREAD}`), 'its words');
    assert.equal(h.accounts.usage('work')!.status, 'unknown');
    // nothing here says it isn't signed in, so its card has nothing to explain
    await until(() => p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!.querySelector('.head .pill')!.textContent === 'signed in · sam@example.com', 'the pill');
    assert.ok(!p.$('paneAccounts').textContent.includes(UNREAD));
  } finally { h.accounts.refresh = stub; }
});

test("a login that lapsed: after a read answers signed-out, Settings says not signed in with the words unfolded and no signed-in pill, as the chip and Home do, whatever Claude said before; the phone says to sign in on the Mac", async () => {
  await accounts('allowed');
  claudeSays(true);
  await settings.checkAuth('work');
  const p = await boot('mac');
  const card = () => p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  await p.settingsPane('accounts', 'paneAccounts');
  assert.equal(card().querySelector('.head .pill')!.textContent, 'signed in · sam@example.com');
  assert.ok(card().querySelector('details'), 'the words folded, while it is signed in');

  // the read of its limits, every 5 minutes, answers signed-out: Claude's last word to Nova is still yes
  h.accounts.save('work', usage('signed-out'));
  await p.fresh();
  await until(() => card().querySelector('.head .pill')!.textContent === 'not signed in', 'the pill');
  assert.ok(card().querySelector('.head .pill')!.classList.contains('warn'));
  assert.equal(card().querySelector('details'), null, 'no fold around the words');
  assert.ok(card().querySelector('.signin')!.textContent.includes(WORK_WORDS), card().textContent);
  assert.equal(card().querySelector('.signin code')!.textContent, WORK_COMMAND);
  assert.ok(!card().textContent.includes(UNREAD), 'never that Nova is only waiting');
  assert.ok(!p.$('paneAccounts').querySelectorAll('.acct-card .head .pill').some(x => x.textContent.startsWith('signed in') && x === card().querySelector('.head .pill')));
  assert.deepEqual(buttons(card()).filter(b => /sign/i.test(b)), ['Check sign-in']);
  assert.equal(p.chip('Work').querySelector('.pc')!.textContent, 'not signed in');
  p.run("go('home')");
  await until(() => p.row('swork'), "Home's row");

  const phone = await boot('phone');
  const onPhone = await phone.settingsPane('accounts', 'paneAccounts');
  const there = onPhone.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  assert.equal(there.querySelector('.head .pill')!.textContent, 'not signed in');
  assert.ok(there.textContent.includes('Sign in on your Mac'), there.textContent);
  assert.ok(!there.textContent.includes(WORK_COMMAND), 'no command to run on a phone');
  phone.run("go('home')");
});

test("a failed read leaves an older mark, which never outweighs a newer check: Claude's own no, or no program, shows no green pill; a check that only couldn't ask says why beside the read that worked", async () => {
  await accounts('allowed');
  claudeSays(true);
  await settings.checkAuth('work');
  const p = await boot('mac');
  const card = () => p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  const pill = () => card().querySelector('.head .pill')!;
  /** Settings again, from what Nova knows now: the mark stays 'allowed' throughout, as a read that fails leaves it. */
  const again = async () => { await p.fresh(); await p.run('loadSettings()'); p.run('redrawPane()'); };
  await p.settingsPane('accounts', 'paneAccounts');
  assert.equal(pill().textContent, 'signed in · sam@example.com');

  // Claude says no
  claudeSays(false);
  await settings.checkAuth('work');
  await again();
  assert.equal(h.accounts.usage('work')!.status, 'allowed');
  assert.equal(pill().textContent, 'not signed in');
  assert.ok(pill().classList.contains('warn') && !pill().classList.contains('ok'));
  assert.equal(card().querySelector('details'), null, 'no fold around the words');
  assert.ok(card().querySelector('.signin')!.textContent.includes(WORK_WORDS));

  // no program where the config says: the same reason as Home and the chip, and no sign-in words, which couldn't work yet
  h.cfg.claudePath = join(home, 'nowhere', 'claude');
  try {
    await settings.checkAuth('work');
    const WORDS = `Nova can't run the Claude program (${h.cfg.claudePath}). Install Claude Code, or set its path in Settings, under General, Advanced.`;
    await again();
    assert.equal(h.accounts.usage('work')!.status, 'allowed');
    assert.equal(pill().textContent, 'no program');
    assert.ok(pill().classList.contains('warn') && !pill().classList.contains('ok'));
    assert.ok(card().textContent.includes(WORDS), card().textContent);
    assert.equal(card().querySelector('.signin'), null);
    assert.equal(p.chip('Work').querySelector('.pc')!.textContent, 'no program');
    assert.equal(p.chip('Work').title, WORDS);
    p.run("go('home')");
    await until(() => p.row('swork'), "Home's row");
    assert.equal(p.row('swork')!.querySelector('.t b, .t .open')!.textContent, 'No Claude program for Work');
    await p.settingsPane('accounts', 'paneAccounts');
  } finally { h.cfg.claudePath = claudePath; }

  // only this one check couldn't ask, and the read worked: it is signed in, and the card says what it couldn't do
  writeFileSync(claudeAnswer, 'claude: cannot load its config\n');
  await settings.checkAuth('work');
  await again();
  assert.equal(pill().textContent, 'signed in');
  assert.match(card().textContent, /Nova couldn't ask Claude: claude: cannot load its config/);
  p.run("go('home')");
});

test("no program on a phone: its card says to fix it on the Mac, not to sign in there", async () => {
  await accounts('allowed');
  h.cfg.claudePath = join(home, 'nowhere', 'claude');
  try {
    await settings.checkAuth('work');
    const phone = await boot('phone');
    const pane = await phone.settingsPane('accounts', 'paneAccounts');
    const card = pane.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
    assert.equal(card.querySelector('.head .pill')!.textContent, 'no program');
    assert.match(card.textContent, /Fix it on your Mac/);
    assert.doesNotMatch(card.textContent, /Sign in on your Mac/);
    phone.run("go('home')");
  } finally { h.cfg.claudePath = claudePath; await settings.checkAuth('work'); }
});

test("Refresh usage reads Claude's word as well as the limits, so a person who signed in outside sees the pill and the chip change together", async () => {
  await accounts();
  const p = await boot('mac');
  const card = () => p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  await p.settingsPane('accounts', 'paneAccounts');
  assert.equal(card().querySelector('.head .pill')!.textContent, 'not signed in');
  claudeSays(true);
  const calls = claudeCalls().length;
  refreshed.length = 0;
  click(card().querySelectorAll('button').find(b => b.textContent === 'Refresh usage')!);
  await until(() => card().querySelector('.head .pill')!.textContent === 'signed in · sam@example.com', 'the pill');
  assert.deepEqual(claudeCalls().slice(calls), [`${workDir}|auth status`]);
  assert.deepEqual(refreshed, ['work']);
  await until(() => /^wk /.test(p.chip('Work').querySelector('.pc')!.textContent), 'the chip');
  p.run("go('home')");
});

test("when `claude auth status` itself fails, Check sign-in says so and what it said, not to sign in; the card shows the same, and no fold hides the words", async () => {
  await accounts('allowed');
  writeFileSync(claudeAnswer, 'claude: cannot load its config\n');
  await settings.checkAuth('work');
  const p = await boot('mac');
  const card = () => p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  const pane = await p.settingsPane('accounts', 'paneAccounts');
  // the read worked: signed in, whatever this one check couldn't say
  assert.equal(card().querySelector('.head .pill')!.textContent, 'signed in');
  h.store.run('DELETE FROM usage WHERE account = ?', 'work');
  await p.fresh();
  await until(() => card().querySelector('.head .pill')!.textContent === 'not checked', 'the pill');
  assert.match(card().textContent, /Nova couldn't ask Claude: claude: cannot load its config/);
  click(pane.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!.querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
  await until(() => p.toasts().includes('Could not check the sign-in'), 'the toast');
  assert.match(p.toasts(), /claude: cannot load its config/);
  assert.doesNotMatch(p.toasts(), /Work is not signed in/);
  p.run("go('home')");
});

test("no Claude program where the config says: Home and the chip say so and what to do, on the account Nova itself runs on too, and Settings' card says it, not that the person signed out", async () => {
  await accounts('allowed');
  h.store.run('DELETE FROM usage WHERE account = ?', 'personal');
  h.cfg.claudePath = join(home, 'nowhere', 'claude');
  try {
    await settings.checkAuth('personal');
    const WORDS = `Nova can't run the Claude program (${h.cfg.claudePath}). Install Claude Code, or set its path in Settings, under General, Advanced.`;
    const p = await boot('mac');
    const row = p.row('spersonal')!;
    assert.ok(row, 'its row, on an account with no mark at all');
    assert.equal(row.querySelector('.t b, .t .open')!.textContent, 'No Claude program for Personal');
    assert.ok(row.textContent.includes(WORDS), row.textContent);
    assert.deepEqual(buttons(row), ['Open Settings', 'Check sign-in']);
    assert.equal(p.run('cantRunWords(S.usage.find(u => u.account === "personal"))'), WORDS, "and ⌘K says the same");
    assert.equal(p.chip('Personal').querySelector('.pc')!.textContent, 'no program');
    assert.equal(p.chip('Personal').title, WORDS);
    const pane = await p.settingsPane('accounts', 'paneAccounts');
    const card = pane.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Personal')!;
    assert.equal(card.querySelector('.head .pill')!.textContent, 'no program');
    assert.ok(card.textContent.includes(WORDS), card.textContent);
    p.run("go('home')");
    // the program back where it says: the press clears it
    h.cfg.claudePath = claudePath;
    claudeSays(true);
    click(p.row('spersonal')!.querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
    await until(() => !p.row('spersonal'), 'the row to go');

    // and the same for a name the shell looks for on the PATH, and a file that can't be run
    const notRun = join(home, 'not-a-program');
    writeFileSync(notRun, 'text\n', { mode: 0o644 });
    for (const path of ['no-such-claude-program', notRun]) {
      h.cfg.claudePath = path;
      const auth = await settings.checkAuth('personal');
      assert.equal(auth.noProgram, true, path);
      assert.equal(auth.error, `Nova can't run the Claude program (${path}). Install Claude Code, or set its path in Settings, under General, Advanced.`);
    }
  } finally { h.cfg.claudePath = claudePath; }
});

// ---------- the chip ----------

test("a signed-out account's chip says not signed in and shows the words instead of opening a Terminal; a signed-in one still opens a Terminal", async () => {
  await accounts();
  terms.opened.length = 0;
  const p = await boot('mac');
  const chip = p.chip('Work');
  assert.equal(chip.querySelector('.pc')!.textContent, 'not signed in');
  assert.ok(chip.title.includes(WORK_WORDS), chip.title);
  assert.doesNotMatch(chip.title, /opens a terminal/i);
  click(chip);
  assert.equal(p.run('page'), 'home', 'no Terminal page');
  const dialog = p.modal()!;
  assert.ok(dialog, 'the words, in a dialog');
  assert.ok(dialog.textContent.includes(WORK_WORDS), dialog.textContent);
  assert.equal(dialog.querySelector('code')!.textContent, WORK_COMMAND);
  assert.deepEqual(buttons(dialog).sort(), ['Check sign-in', 'Close', 'Copy']);
  click(dialog.querySelectorAll('button').find(b => b.textContent === 'Copy')!);
  await until(() => p.copied.length, 'the copy');
  assert.deepEqual(p.copied, [WORK_COMMAND]);
  click(dialog.querySelectorAll('button').find(b => b.textContent === 'Close')!);
  assert.equal(p.modal(), null);
  assert.deepEqual(terms.opened, [], 'no shell started');
  assert.ok(!p.requests.some(r => r.path.startsWith('/api/terminals/')), 'nothing asked of the terminals');

  // from the dialog too: one press, and the chip reads as any other
  claudeSays(true);
  refreshed.length = 0;
  click(chip);
  click(p.modal()!.querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
  await until(() => /^wk /.test(p.chip('Work').querySelector('.pc')!.textContent), 'the chip to read as signed in');
  assert.deepEqual(refreshed, ['work']);
  assert.equal(p.modal(), null);
  assert.ok(p.toasts().includes('Checking Work'), 'the press answers at once');
  assert.match(p.chip('Work').title, /Opens a terminal/);

  // the other account never was signed out: its chip opens its Terminal, as does this one's now
  click(p.chip('Personal'));
  assert.equal(p.run('page'), 'term');
  await until(() => terms.opened.includes('personal'), 'its shell');
  click(p.chip('Work'));
  await until(() => terms.opened.includes('work'), 'its shell');
  p.run("go('home')");
});

// ---------- ⌘K ----------

test("⌘K says the plain words for a signed-out account, offers no Sign in for it, keeps a connector's, and its Terminal entries still open a Terminal", async () => {
  await accounts();
  terms.opened.length = 0;
  const p = await boot('mac', CONNECTORS);
  p.run('openCmdk()');
  const items = () => p.$('cmdkList').querySelectorAll('.cmdk-it');
  const titled = (t: string) => items().find(i => i.querySelector('b')!.textContent === t);
  const it = titled('Work is not signed in')!;
  assert.ok(it, items().map(i => i.querySelector('b')!.textContent).join(' | '));
  assert.equal(it.querySelector('small')!.textContent, WORK_WORDS);
  assert.ok(it.querySelector('small')!.classList.contains('whole'), 'its words show whole, not cut to one line');
  assert.equal(titled('Sign in Work'), undefined);
  assert.ok(!items().some(i => /^Sign in (Work|Personal)\b/.test(i.querySelector('b')!.textContent)));
  // a connector's own sign-in keeps its label
  assert.ok(titled('Sign in to Linear on Work'));

  // typed: each account's Terminal entry opens its Terminal, the signed-out one's too
  p.$('cmdkIn').value = 'terminal work';
  p.run('renderCmdk()');
  const entry = titled('Terminal: Work')!;
  assert.ok(entry);
  click(entry);
  assert.equal(p.run('page'), 'term');
  await until(() => terms.opened.includes('work'), 'its shell');
  p.run("go('home')");
});

// ---------- Settings ----------

test('Settings: each account says the plain words with its own command, with Copy and Check sign-in, and no Sign in button', async () => {
  await accounts();
  const p = await boot('mac');
  const pane = await p.settingsPane('accounts', 'paneAccounts');
  const cards = pane.querySelectorAll('.acct-card');
  const card = (label: string) => cards.find(c => c.querySelector('.head b')!.textContent === label)!;
  assert.ok(card('Work').textContent.includes(WORK_WORDS), card('Work').textContent);
  assert.ok(card('Personal').textContent.includes(PERSONAL_WORDS), 'plain claude for an account with no folder of its own');
  assert.deepEqual(claudeSignIn(buttons(pane)), []);
  assert.ok(!/Sign-in in progress|Open the sign-in page/.test(pane.textContent));
  for (const label of ['Work', 'Personal']) assert.ok(buttons(card(label)).includes('Check sign-in'), label);

  click(card('Work').querySelectorAll('button').find(b => b.textContent === 'Copy')!);
  await until(() => p.copied.length, 'the copy');
  assert.deepEqual(p.copied, [WORK_COMMAND]);

  // Check sign-in asks `claude auth status` and the card says what it said
  claudeSays(true);
  const calls = claudeCalls().length;
  refreshed.length = 0;
  click(card('Work').querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
  await until(() => p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!.querySelector('.head .pill')!.textContent === 'signed in · sam@example.com', 'the card to say so');
  assert.deepEqual(claudeCalls().slice(calls), [`${workDir}|auth status`]);
  assert.deepEqual(refreshed, ['work']);
  // signed in, the way to sign in again stays, folded away
  const again = p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  assert.equal(again.querySelector('details summary')!.textContent, 'How to sign in again');
  assert.ok(again.querySelector('details')!.textContent.includes(WORK_WORDS));
  assert.deepEqual(claudeSignIn(buttons(again)), []);
});

test("Settings: an edit of the Login folder says to save first instead of a command for the folder being left; undone, the command is back", async () => {
  await accounts();
  const p = await boot('mac');
  const pane = await p.settingsPane('accounts', 'paneAccounts');
  const card = pane.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  const folder = card.querySelectorAll('input').find(i => i.value === workDir)!;
  assert.ok(card.textContent.includes(WORK_COMMAND));
  folder.value = join(home, 'accounts', 'renamed');
  fire(folder, 'input');
  assert.match(card.textContent, /Save first\. This card then says how to sign it in\./);
  assert.ok(!card.textContent.includes(WORK_COMMAND), 'no command for the old folder');
  assert.ok(p.run('dirty'), 'the edit stays a draft');
  folder.value = workDir;
  fire(folder, 'input');
  assert.ok(card.textContent.includes(WORK_COMMAND), 'the folder saved, the command back');
  assert.doesNotMatch(card.textContent, /Save first/);
  p.run('clearDirty(); go("home")');
});

test("Settings: an account the nova command added, before Nova restarts, says to restart, since nothing on the page needs saving; Check sign-in stays away until it does", async () => {
  await accounts();
  const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...onDisk, accounts: { ...onDisk.accounts, side: { label: 'Side', configDir: join(home, 'accounts', 'side') } } }, null, 2) + '\n');
  try {
    const p = await boot('mac');
    const pane = await p.settingsPane('accounts', 'paneAccounts');
    const card = pane.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Side')!;
    assert.match(card.textContent, /Restart Nova to apply\. This card then says how to sign it in\./);
    assert.doesNotMatch(card.textContent, /Save first/);
    assert.ok(!buttons(card).includes('Check sign-in'));
    p.run('go("home")');
  } finally { writeFileSync(configPath, JSON.stringify(onDisk, null, 2) + '\n'); }
});

test("a save that adds an account looks at it at once, Claude's word and its limits, so its card, its chip and Home don't wait 5 minutes", async () => {
  await accounts();
  const was = process.env.NOVA_NO_AGENTS, looks: string[] = [];
  const look = settings.look;
  settings.look = (async (a: string) => { looks.push(a); }) as any;
  // this file's process keeps every background read off with this; a real Nova has none of it
  delete process.env.NOVA_NO_AGENTS;
  const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
  try {
    settings.save({ ...onDisk, accounts: { ...onDisk.accounts, side: { label: 'Side', configDir: join(home, 'accounts', 'side') } } });
    assert.deepEqual(looks, ['side'], 'the account added, and no other');
    looks.length = 0;
    settings.save({ ...onDisk, accounts: { ...onDisk.accounts, side: { label: 'Side renamed', configDir: join(home, 'accounts', 'side') } } });
    assert.deepEqual(looks, [], 'a new name changes nothing it reads');
    settings.save({ ...onDisk, accounts: { ...onDisk.accounts, side: { label: 'Side', configDir: join(home, 'accounts', 'side2') } } });
    assert.deepEqual(looks, ['side'], 'another folder is another login');
  } finally {
    process.env.NOVA_NO_AGENTS = was;
    settings.look = look;
    settings.save(onDisk);
  }
});

test('Settings: an account added and not saved yet says to save first, with nothing to press; the words after Add no longer say to sign it in from Nova', async () => {
  await accounts();
  const p = await boot('mac');
  const pane = await p.settingsPane('accounts', 'paneAccounts');
  const inputs = pane.querySelectorAll('input');
  inputs.find(i => i.placeholder === 'short name, e.g. work')!.value = 'side';
  inputs.find(i => i.placeholder === 'shown as, e.g. Work')!.value = 'Side';
  click(pane.querySelectorAll('button').find(b => b.textContent === 'Add account')!);
  await until(() => p.$('paneAccounts').querySelectorAll('.acct-card').length === 3, 'its card');
  const card = p.$('paneAccounts').querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Side')!;
  assert.match(card.textContent, /Save first/);
  assert.ok(!card.textContent.includes('Open your own terminal app, outside Nova, and run'), 'no command until the folder is saved');
  assert.ok(!buttons(card).includes('Check sign-in'), 'Nova has no such account to check yet');
  assert.deepEqual(claudeSignIn(buttons(card)), []);
  assert.match(p.toasts(), /Save, then follow the words on its card to sign it in\./);
  p.run('clearDirty()');
});

// ---------- the Terminal page ----------

test("the Terminal page says the plain words and has no Sign in; it still opens a shell, and its Signed in as chip still runs claude auth status", async () => {
  await accounts();
  terms.opened.length = 0; terms.writes.length = 0;
  const p = await boot('mac');
  await openTerm(p, 'work');
  assert.deepEqual(terms.opened, ['work'], 'its tab opens a shell');
  const chips = () => p.$('termChips').querySelectorAll('button');
  assert.deepEqual(claudeSignIn(chips().map(b => b.textContent)), []);
  assert.deepEqual(chips().map(b => b.textContent), ['Signed in as', 'Installed plugins', 'Marketplaces', 'Add a marketplace', 'Install a plugin', 'My skills'], 'the other chips stay');
  const words = p.$('termSignIn');
  assert.equal(words.querySelector('b')!.textContent, 'To sign this account in');
  assert.ok(words.textContent.includes(WORK_WORDS), words.textContent);
  assert.equal(words.querySelector('code')!.textContent, WORK_COMMAND);
  assert.deepEqual(buttons(words), ['Copy', 'Check sign-in']);
  assert.doesNotMatch(p.doc.querySelector('[data-page="term"] .sub')!.textContent, /sign in/i, 'no word leads a person to sign in here');

  const status = chips().find(b => b.textContent === 'Signed in as')!;
  assert.equal(status.title, 'Runs: claude auth status');
  click(status);
  await until(() => terms.writes.length, 'the keystrokes');
  assert.deepEqual(terms.writes, [['work', 'claude auth status\r']]);

  click(words.querySelectorAll('button').find(b => b.textContent === 'Copy')!);
  await until(() => p.copied.length, 'the copy');
  assert.deepEqual(p.copied, [WORK_COMMAND]);

  // another tab, its own words, and Check sign-in from here clears the mark
  await openTerm(p, 'personal');
  assert.ok(p.$('termSignIn').textContent.includes(PERSONAL_WORDS), 'plain claude for an account with no folder of its own');
  await openTerm(p, 'work');
  claudeSays(true);
  refreshed.length = 0;
  click(p.$('termSignIn').querySelectorAll('button').find(b => b.textContent === 'Check sign-in')!);
  await until(() => /^wk /.test(p.chip('Work').querySelector('.pc')!.textContent), 'the chip to read as signed in');
  assert.deepEqual(refreshed, ['work']);
  p.run("go('home')");
});

// ---------- a connector's own sign-in stays ----------

test("a connector's own sign-in stays: its Sign in button on Home and in Settings → Connectors, which opens the account's Terminal and types claude", async () => {
  await accounts('allowed');
  terms.writes.length = 0;
  const p = await boot('mac', CONNECTORS);
  const row = p.row('clinear:work')!;
  assert.ok(row, 'its row on Home');
  assert.equal(row.querySelector('.t b')!.textContent, 'Sign in to Linear on Work');
  assert.deepEqual(buttons(row), ['Sign in', 'Dismiss']);
  const pane = await p.settingsPane('conn', 'paneConn');
  assert.ok(buttons(pane).includes('Sign in'), 'its card in Connectors');
  click(pane.querySelectorAll('button').find(b => b.textContent === 'Sign in')!);
  await until(() => terms.writes.length, 'the keystrokes');
  assert.deepEqual(terms.writes, [['work', 'claude\r']]);
  assert.equal(p.run('page'), 'term');
  p.run("go('home')");
  await until(() => p.run('page') === 'home', 'Home');
  terms.writes.length = 0;
  click(p.row('clinear:work')!.querySelectorAll('button').find(b => b.textContent === 'Sign in')!);
  await until(() => terms.writes.length, 'the keystrokes');
  assert.deepEqual(terms.writes, [['work', 'claude\r']]);
  p.run("go('home')");
});

test("a connector's Sign in on a signed-out account shows the plain words first: it types nothing, since `claude` would start Claude's own sign-in in Nova's Terminal", async () => {
  await accounts();
  terms.opened.length = 0; terms.writes.length = 0;
  const p = await boot('mac', CONNECTORS);
  click(p.row('clinear:work')!.querySelectorAll('button').find(b => b.textContent === 'Sign in')!);
  await until(() => p.modal(), 'the dialog');
  assert.ok(p.modal()!.textContent.includes(WORK_WORDS));
  assert.equal(p.run('page'), 'home');
  click(p.modal()!.querySelectorAll('button').find(b => b.textContent === 'Close')!);
  const pane = await p.settingsPane('conn', 'paneConn');
  click(pane.querySelectorAll('button').find(b => b.textContent === 'Sign in')!);
  await until(() => p.modal(), 'the dialog');
  assert.equal(p.run('page'), 'settings');
  click(p.modal()!.querySelectorAll('button').find(b => b.textContent === 'Close')!);
  assert.deepEqual([terms.opened, terms.writes], [[], []]);
});

// ---------- the phone ----------

test('the phone keeps "Sign in on your Mac": no words about a terminal, no button, and a chip that opens nothing', async () => {
  await accounts();
  const p = await boot('phone');
  assert.equal(p.run('PHONE_APP'), true);
  const row = p.row('swork')!;
  assert.equal(row.querySelector('.t b, .t .open')!.textContent, 'Work is not signed in');
  assert.deepEqual(buttons(row), []);
  assert.match(row.querySelector('.acts')!.textContent, /^Sign in on your Mac$/);
  assert.doesNotMatch(row.textContent, /terminal|CLAUDE_CONFIG_DIR/i);

  const chip = p.chip('Work');
  assert.equal(chip.tagName, 'DIV');
  assert.equal(chip.onclick, undefined);
  assert.equal(chip.querySelector('.pc')!.textContent, 'not signed in');
  assert.equal(chip.title, 'Work is not signed in. Sign in on your Mac.');

  p.run('openCmdk()');
  const it = p.$('cmdkList').querySelectorAll('.cmdk-it').find(i => i.querySelector('b')!.textContent === 'Work is not signed in')!;
  assert.equal(it.querySelector('small')!.textContent, 'Sign in on your Mac');
  p.run('closeCmdk()');

  const pane = await p.settingsPane('accounts', 'paneAccounts');
  const card = pane.querySelectorAll('.acct-card').find(c => c.querySelector('.head b')!.textContent === 'Work')!;
  assert.match(card.textContent, /Sign in on your Mac/);
  assert.doesNotMatch(card.textContent, /your own terminal app/);
  assert.deepEqual(buttons(card), ['Refresh usage', 'Remove']);
});
