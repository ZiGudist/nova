// An API-key account on the pages: web/index.html's own scripts on test/page-dom.ts's document, with fetch forwarded to a real
// Nova's Mac listener and phone listener. Settings has its write-only key field, says the usage is billed to the key with the
// spend Nova recorded and no limit bars, and sets how an account reaches Claude; the phone only reads all that. The sidebar,
// Projects, Connectors and the Terminal say the same in their own places. No page ever holds the key.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, fire, settle } from './page-dom.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-public-login-page-'));
process.env.NOVA_HOME = home;
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;
delete process.env.ANTHROPIC_API_KEY;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Settings } = await import('../src/settings.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { readSecrets, writeSecrets } = await import('../src/secrets.ts');

const newKey = () => `${'sk-'}${'ant-'}page-${randomBytes(18).toString('hex')}`;
const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const checkout = join(home, 'demo');
mkdirSync(checkout);
const raw = {
  port, novaAccount: 'plain',
  accounts: { plain: { label: 'Plain' }, keyed: { label: 'Keyed', auth: 'apiKey', configDir: join(home, 'accounts', 'keyed') } },
  projects: { demo: { label: 'Demo', path: checkout, accounts: ['plain', 'keyed'] } },
  connectors: { enabled: ['linear'] },
  phone: { port: phonePort, hosts: [] },
};
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
writeSecrets({});
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
h.pulls.refresh = (async () => []) as any;
const nova = { status: () => 'idle', thinking: false, live: null } as any;
const settings = new Settings(h);
settings.checkAuth = async () => ({ loggedIn: true, checkedAt: Date.now() });
settings.githubAuth = async () => ({ loggedIn: false, login: null, flow: null });
const phones = new Phones(h.store);
const main = startServer(h, nova, settings, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings });
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`, token = loadToken(home);
const pair = (await (await fetch(`${M}/api/phones/pair`, { method: 'POST', headers: { 'x-nova-token': token } })).json()) as { code: string };
const phoneToken = ((await (await fetch(`${P}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pair.code, name: 'Test iPhone' }) })).json()) as { token: string }).token;

const read = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');
const html = read('index.html');
const SCRIPTS = [...html.matchAll(/<script src="\/([^"]+)"><\/script>/g)].map(m => m[1]).filter(f => f !== 'theme.js');
const VOID = new Set(['meta', 'link', 'input', 'br', 'img', 'hr', 'source', 'wbr']);
/** web/index.html as a document of the fake's elements, as each listener fills it in. */
function pageDoc(where: 'mac' | 'phone') {
  const doc = new Doc();
  const page = html.replace('{{NOVA_TOKEN}}', where === 'mac' ? token : '').replace('{{NOVA_WHERE}}', where);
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
/** The whole dashboard on one listener, its requests forwarded there; the live stream stays quiet, and a confirm answers from `answers`. */
function boot(where: 'mac' | 'phone') {
  const doc = pageDoc(where);
  (doc as any).removeEventListener = () => {};
  const storage = new Map<string, string>(where === 'phone' ? [['nova-phone-token', phoneToken]] : []);
  const asked: string[] = [];
  const sent: { path: string; body: string }[] = [];
  const base = where === 'mac' ? M : P;
  const sandbox: Record<string, any> = {
    document: doc, console, performance, TextDecoder, TextEncoder, AbortController, URL, URLSearchParams, Uint8Array, atob, Blob,
    setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout,
    setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: (f: () => void) => { setImmediate(f); return 1; },
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }), innerWidth: where === 'mac' ? 1400 : 390, innerHeight: 800, scrollTo() {},
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)), removeItem: (k: string) => void storage.delete(k) },
    navigator: { standalone: true, clipboard: { writeText: async () => {} }, serviceWorker: { register: async () => ({ pushManager: { getSubscription: async () => null } }), addEventListener() {} } },
    Notification: { permission: 'default' }, PushManager: class {}, addEventListener() {},
    confirm: (q: string) => { asked.push(q); return true; }, CSS: { escape: (s: string) => s }, getComputedStyle: () => ({}), ResizeObserver: class { observe() {} disconnect() {} }, structuredClone,
    fetch: (path: string, init: any = {}) => {
      if (typeof init.body === 'string') sent.push({ path, body: init.body });
      if (path === '/api/events') return Promise.resolve({ ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } });
      return fetch(base + path, init);
    },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  runInContext(read('theme.js'), sandbox, { filename: 'theme.js' });
  for (const f of SCRIPTS) runInContext(read(f), sandbox, { filename: f });
  return { doc, asked, sent, run: (code: string) => runInContext(code, sandbox), $: (id: string) => doc.getElementById(id) as El };
}
type Page = ReturnType<typeof boot>;
const until = async (ok: () => unknown, what: string, ms = 60_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await settle()) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
/** Settings → Projects & accounts, drawn afresh from what the server says now. */
async function accounts(p: Page) {
  await p.run('refresh()');
  await p.run('loadSettings()');
  p.run('draft = structuredClone(SET.config); clearDirty()');
  p.run("go('settings/accounts')");
  await until(() => p.$('acctBox')?.querySelector('.acct-card'), 'the account cards');
  p.run('redrawPane()');
  return p.$('acctBox');
}
const card = (box: El, label: string) => box.querySelectorAll('.acct-card').find(c => c.querySelector('b')?.textContent === label)!;
const buttons = (e: El) => e.querySelectorAll('button').map(b => b.textContent);
const everything = (p: Page) => JSON.stringify(p.doc.documentElement, (k, v) => (k === 'parentNode' || k === 'ownerDocument' ? undefined : v));
const chosen = (select: El) => select.querySelectorAll('option').find(o => (o as any).selected)?.value;

test("Settings on an API-key account: the plain words, the spend Nova recorded, a write-only key field, and no limit bars or sign-in; a login account's card keeps them", async () => {
  h.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome) VALUES (?, 'x', 'expert', NULL, 'keyed', 1, 1.5, 'done')", Date.now());
  h.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome) VALUES (?, 'x', 'expert', NULL, 'keyed', 1, 10, 'done')", Date.now() - 8 * 86400_000);
  const p = boot('mac');
  const box = await accounts(p);
  const k = card(box, 'Keyed');
  assert.match(k.textContent, /API key: usage is billed to your key/);
  assert.match(k.textContent, /\$1\.50 in the last 7 days/);
  assert.match(k.textContent, /\$11\.50 in all/);
  assert.equal(k.querySelector('.ucard'), null, 'no limit bars');
  assert.equal(k.querySelector('.meter'), null);
  for (const b of ['Sign in', 'Sign in again', 'Check sign-in', 'Refresh usage']) assert.ok(!buttons(k).includes(b), b);
  const field = k.querySelectorAll('input').find(i => i.type === 'password')!;
  assert.ok(field, 'a write-only field');
  assert.ok(!field.value, 'nothing in it');
  assert.match(k.textContent, /No key yet/);
  const kind = k.querySelector('select')!;
  assert.equal(chosen(kind), 'apiKey');
  assert.ok(!kind.disabled);
  const l = card(box, 'Plain');
  assert.ok(l.querySelector('.ucard'), 'a login account keeps its limit bars');
  assert.equal(l.querySelectorAll('input').filter(i => i.type === 'password').length, 0, 'and has no key field');
  assert.equal(chosen(l.querySelector('select')!), 'login');
  assert.ok(buttons(l).includes('Refresh usage'));
});

test('pasting a key saves it to secrets.json and the page holds nothing of it after; Remove takes it away', async () => {
  const p = boot('mac'), key = newKey();
  let k = card(await accounts(p), 'Keyed');
  const field = k.querySelectorAll('input').find(i => i.type === 'password')!;
  field.value = `  ${key}  `;
  assert.ok(everything(p).includes(key), 'the look at the page sees a field\'s value');
  const form = k.querySelector('form.keyform')!;
  fire(form, 'submit', { preventDefault() {} });
  await until(() => readSecrets().anthropic?.keyed === key, 'the key saved');
  await until(() => card(p.$('acctBox'), 'Keyed').querySelectorAll('input').find(i => i.type === 'password')!.placeholder?.startsWith('Saved'), 'the field to say so');
  k = card(p.$('acctBox'), 'Keyed');
  const after = k.querySelectorAll('input').find(i => i.type === 'password')!;
  assert.ok(!after.value, 'the field is empty again');
  assert.ok(!everything(p).includes(key), 'nothing on the page holds it');
  assert.ok(!JSON.stringify(p.run('S')).includes(key), 'nor what the page keeps');
  assert.ok(!JSON.stringify(p.run('SET')).includes(key));
  assert.deepEqual(p.sent.filter(s => s.body.includes(key)).map(s => s.path), ['/api/accounts/keyed/key'], 'it went to one route, once');
  assert.ok(buttons(k).includes('Remove key'));
  click(k.querySelectorAll('button').find(b => b.textContent === 'Remove key')!);
  await until(() => readSecrets().anthropic === undefined, 'the key gone');
  await until(() => card(p.$('acctBox'), 'Keyed').textContent.includes('No key yet'), 'the card to say so');
});

test('the Mac sets how an account reaches Claude: it saves as auth in the config, and going back to login writes no field', async () => {
  const p = boot('mac');
  const box = await accounts(p);
  const select = card(box, 'Plain').querySelector('select')!;
  select.value = 'apiKey';
  select.onchange!({} as any);
  assert.equal(p.run('draft.accounts.plain.auth'), 'apiKey');
  assert.equal(p.run('dirty'), true);
  assert.ok(card(p.$('acctBox'), 'Plain').querySelectorAll('input').some(i => i.type === 'password'), 'its key field shows at once');
  const back = card(p.$('acctBox'), 'Plain').querySelector('select')!;
  back.value = 'login';
  back.onchange!({} as any);
  assert.equal('auth' in p.run('draft.accounts.plain'), false, 'login is what no field means');
  p.run('clearDirty()');
});

test('Remove on an API-key account says its saved key goes with it', async () => {
  const p = boot('mac');
  const box = await accounts(p);
  p.run("draft.novaAccount = 'plain'; draft.projects.demo.accounts = ['plain']");
  p.run('redrawPane()');
  click(card(p.$('acctBox'), 'Keyed').querySelectorAll('button').find(b => b.textContent === 'Remove')!);
  assert.match(p.asked.at(-1)!, /saved API key goes with it/);
  assert.ok(box);
  p.run('clearDirty()');
});

test("the phone only reads all that: no key field, no way to change or remove it, and whether a key is saved in words", async () => {
  h.accounts.setKey('keyed', newKey());
  const p = boot('phone');
  await until(() => p.run('typeof S !== "undefined" && S && S.usage'), 'the state');
  const k = card(await accounts(p), 'Keyed');
  assert.equal(k.querySelectorAll('input').filter(i => i.type === 'password').length, 0, 'no key field');
  assert.match(k.textContent, /saved on your Mac/);
  assert.equal(k.querySelector('select')!.disabled, true);
  assert.ok(!buttons(k).includes('Remove'));
  assert.ok(!buttons(k).includes('Remove key'));
  assert.match(k.textContent, /API key: usage is billed to your key/);
  h.accounts.setKey('keyed', null);
});

test('the sidebar, Projects, Connectors and the Terminal say an API-key account is one', async () => {
  h.accounts.setKey('keyed', newKey());
  h.store.run('INSERT OR REPLACE INTO connector_status (account, server, service, status, config, tools, error, at) VALUES (?,?,?,?,?,?,?,?)', 'plain', 'claude.ai Linear', 'linear', 'connected', '{}', '[]', null, Date.now());
  const p = boot('mac');
  await p.run('refresh()');
  p.run('drawn.sideAccts = null; renderSide()');
  const row = p.$('sideAccts').querySelectorAll('.acct-row').find(r => r.querySelector('.nm')!.textContent === 'Keyed')!;
  assert.equal(row.querySelector('.pc')!.textContent, 'API key');
  assert.match(row.title, /billed to your key/);
  assert.notEqual(p.$('sideAccts').querySelectorAll('.acct-row').find(r => r.querySelector('.nm')!.textContent === 'Plain')!.querySelector('.pc')!.textContent, 'API key');

  p.run("go('projects')");
  await until(() => p.$('projects')?.querySelector('.lead'), 'the Projects page');
  const leads = p.$('projects').querySelectorAll('.lead').map(l => l.textContent);
  assert.ok(leads.some(t => /Keyed account/.test(t) && /API key/.test(t)), leads.join(' | '));

  p.run("go('settings/conn')");
  await until(() => p.$('paneConn')?.querySelector('.ccard'), 'the Connectors page');
  const conn = p.$('paneConn');
  assert.match(conn.querySelector('.caccts')!.textContent, /Keyed[^]*API key: connectors need a Claude login/);
  const linear = conn.querySelectorAll('.ccard').find(c => c.querySelector('h3')!.textContent === 'Linear')!;
  assert.match(linear.textContent, /Keyed[^]*needs a Claude login/);
  assert.equal(buttons(linear).filter(b => b === 'Sign in').length, 0, 'the key account offers no connector sign-in');

  p.run("termAcct = 'keyed'; page = 'term'; loadSettings().then(drawTermHead)");
  await until(() => p.$('termWhere').textContent.includes('API key'), "the Terminal's line");
  assert.equal(p.$('termSignIn').childElementCount, 0, 'and no words on signing it in');
  assert.match(p.$('termWhere').textContent, /Keyed runs on an API key/);
  p.run("termAcct = 'plain'; drawTermHead()");
  assert.match(p.$('termWhere').textContent, /Plain's Claude login/, 'a login account as it was');
  p.run("page = 'home'");
  h.accounts.setKey('keyed', null);
  await p.run('refresh()');
  p.run('drawn.sideAccts = null; renderSide()');
  assert.equal(p.$('sideAccts').querySelectorAll('.acct-row').find(r => r.querySelector('.nm')!.textContent === 'Keyed')!.querySelector('.pc')!.textContent, 'no key');
});

test("an account with no key stands in Home's Needs you and opens Settings → Projects & accounts; its key saved, the row goes; a phone is sent to the Mac", async () => {
  h.accounts.setKey('keyed', null);
  const p = boot('mac');
  await p.run('refresh()');
  const row = () => p.$('needsBox').querySelectorAll('.nrow').find(r => r.dataset.key === 'skeyed');
  p.run("go('home')");
  await until(row, 'its row');
  assert.equal(row()!.querySelector('.t b, .t .open')!.textContent, 'Keyed has no API key yet');
  assert.match(row()!.textContent, /Nothing can run on this account until it has one\./);
  assert.deepEqual(buttons(row()!), ['Add its key']);
  assert.ok(p.run('needsYou().some(n => n.key === "skeyed")'), 'it counts in the number on Needs you');
  // ⌘K calls it the same, and says what to do about it, not how to sign in
  p.run('openCmdk()');
  const inPalette = p.$('cmdkList').querySelectorAll('.cmdk-it').find(i => i.querySelector('b')!.textContent === 'Keyed has no API key yet')!;
  assert.equal(inPalette.querySelector('small')!.textContent, 'Add it in Settings, under Projects & accounts');
  p.run('closeCmdk()');
  // a project card left open would scroll the page away from the key's field
  p.run("projOpen = 'demo'");
  click(row()!.querySelector('button')!);
  await until(() => p.run('page') === 'settings' && p.run('settingsTab') === 'accounts' && p.$('acctBox')?.querySelector('.acct-card'), 'Settings → Projects & accounts');
  assert.equal(p.run('projOpen'), null);
  assert.match(card(p.$('acctBox'), 'Keyed').textContent, /No key yet: paste it here/);

  // its row in the sidebar goes to the same place, not to a terminal
  p.run("go('home'); drawn.sideAccts = null; renderSide()");
  click(p.$('sideAccts').querySelectorAll('.acct-row').find(r => r.querySelector('.nm')!.textContent === 'Keyed')!);
  await until(() => p.run('page') === 'settings', 'Settings again');
  assert.equal(p.run('settingsTab'), 'accounts');

  // a job that waits on the account is told under its row, not on a row of its own
  const job = h.store.createJob({ project: 'demo', account: 'keyed', lead: 'nova', title: 'Add a route', brief: { goal: 'g', done_when: [] }, kind: 'expert' });
  h.store.updateJob(job, { status: 'waiting', result: 'Keyed has no API key yet' });
  await p.run('refresh()');
  p.run("go('home'); drawn.needs = null; render()");
  await until(() => row()?.textContent.includes(`Job ${job}, Add a route can't start until it has one.`), 'the job under its row');
  assert.ok(!p.run(`needsYou().some(n => n.key === "w${job}")`), 'no second row');
  h.store.updateJob(job, { status: 'cancelled' });

  const phone = boot('phone');
  await phone.run('refresh()');
  phone.run("go('home')");
  const onPhone = () => phone.$('needsBox').querySelectorAll('.nrow').find(r => r.dataset.key === 'skeyed');
  await until(onPhone, 'its row on the phone');
  assert.deepEqual(buttons(onPhone()!), []);
  assert.match(onPhone()!.textContent, /Add it in Settings on your Mac/);

  h.accounts.setKey('keyed', newKey());
  await p.run('refresh()');
  p.run('render()');
  await until(() => !row(), 'the row to go');
  assert.ok(!p.run('needsYou().some(n => n.key === "skeyed")'));
  h.accounts.setKey('keyed', null);
});
