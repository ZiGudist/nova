// Auto mode's switch on the Projects page (web/app/projects.js): each project's card has it beside Active/Paused, Off
// by default. Pressing On shows its warning first (merges into the base branch then happen without the owner, and CI on
// that branch may publish or deploy), and only "Turn it on" there turns it on; Off takes effect at once. A real Nova
// (no agents) serves the page's requests, and the dashboard's own scripts draw the card.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, settle } from './page-dom.ts';

process.env.NOVA_NO_AGENTS = '1';
const home = mkdtempSync(join(tmpdir(), 'nova-auto-page-'));
process.env.NOVA_HOME = home;
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Settings } = await import('../src/settings.ts');
const { loadToken, startServer } = await import('../src/server.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function repo(name: string) {
  const root = mkdtempSync(join(tmpdir(), `nova-auto-page-${name}-`));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}
const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const raw = { port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: repo('demo'), base: 'dev', accounts: ['personal'], requiredChecks: [{ cwd: '.', command: 'npm test' }] } } };
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
h.pulls.refresh = (async () => []) as any;
const nova = { status: () => 'idle', thinking: false, live: null } as any;
const server = startServer(h, nova, new Settings(h), port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const token = loadToken(home);
const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-nova-token': token } })).json() as Promise<any>;

const STUBS = `'use strict';
function render() {}
function go(p) { page = p; }
const goNeeds = () => {};
function refresh() {}
var T = { show(s, mail, p) { S = s; MAIL = mail; page = p; } };
`;
function boot() {
  const doc = new Doc();
  // the scripts find their elements by id as the page's HTML has them: here each is made on first ask
  doc.autoIds = true;
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = token; doc.documentElement.prepend(meta);
  for (const id of ['toasts', 'projects', 'projAdd', 'drawer', 'drawerScrim']) { const e = doc.createElement('div'); e.id = id; doc.body.append(e); }
  const sandbox: Record<string, any> = {
    document: doc, console, performance,
    CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&') },
    setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0, innerWidth: 1400, innerHeight: 900,
    navigator: { clipboard: { writeText: async () => {} } }, location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} },
    matchMedia: () => ({ matches: true }), localStorage: { getItem: () => null, setItem: () => {} },
    fetch: (path: string, opts?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, opts),
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(STUBS, sandbox, { filename: 'stubs.js' });
  for (const f of ['home.js', 'thread.js', 'map.js', 'projects.js']) load(f);
  return { doc, run: (code: string) => runInContext(code, sandbox), $: (id: string) => doc.getElementById(id) as El };
}
const page = boot();
/** Shows the Projects page as the server's state has it now, and gives the switch on Demo's card. */
async function show() {
  page.run('T.show.bind(T)')(await get('/api/state'), await get('/api/mail'), 'projects');
  page.run('renderProjects()');
  const card = page.$('projects').querySelector('[data-key="demo"]')!;
  const sw = card.querySelector('.auto-switch')!;
  const [off, on] = sw.querySelectorAll('button');
  return { sw, off, on };
}
const modal = () => page.doc.body.querySelector('.modal');
const text = (e: El | null) => (e ? e.textContent : '');
const until = async (ok: () => unknown, what: string) => {
  for (const t0 = Date.now(); Date.now() - t0 < 5_000; await settle()) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

test("the Projects page shows each project's auto switch beside Active/Paused, Off by default", async () => {
  const { sw, off, on } = await show();
  assert.equal(sw.getAttribute('aria-label'), 'Auto mode for Demo');
  assert.deepEqual([text(off), off.getAttribute('aria-pressed'), text(on), on.getAttribute('aria-pressed')], ['Off', 'true', 'On', 'false']);
  const head = sw.parentNode!.childNodes.filter((n: any) => n.classList?.contains('seg')).map((n: any) => n.querySelectorAll('button').map((b: El) => text(b)).join('/'));
  assert.deepEqual(head, ['Active/Paused', 'Off/On'], 'beside Active/Paused, in the card head');
});

test('pressing On shows the warning first, and the switch stays off until "Turn it on"; Off takes effect at once', async () => {
  let { on } = await show();
  click(on);
  await until(modal, 'the warning');
  const m = modal()!;
  assert.equal(text(m.querySelector('h3')), 'Turn on auto mode for Demo?');
  assert.equal(text(m.querySelector('.failed-box b')), 'Merges into dev then happen without you.');
  assert.deepEqual(m.querySelectorAll('li').map(li => text(li)), ['CI on dev may publish or deploy what merges.', "Deploys, releases, spending, secrets and other people's pull requests stay yours.", 'Say "auto off demo" or press Off to stop it at once.']);
  assert.equal(h.cfg.projects.demo.auto, false, 'still off while the warning shows');
  // "Keep it off" keeps it off
  const [keep] = m.querySelectorAll('button');
  assert.equal(text(keep), 'Keep it off');
  click(keep);
  await settle();
  assert.equal(modal(), null);
  assert.equal(h.cfg.projects.demo.auto, false);
  // "Turn it on" turns it on, through the Projects page's own route
  ({ on } = await show());
  click(on);
  await until(modal, 'the warning again');
  const yes = modal()!.querySelectorAll('button').find(b => text(b) === 'Turn it on')!;
  click(yes);
  await until(() => h.cfg.projects.demo.auto === true, 'the switch to turn on');
  assert.match(h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'system'").map(c => c.text).join('\n'), /Auto mode is on for Demo, as Owner asked:/);
  const now = await show();
  assert.deepEqual([now.off.getAttribute('aria-pressed'), now.on.getAttribute('aria-pressed')], ['false', 'true']);
  // Off: no warning, at once
  click(now.off);
  await until(() => h.cfg.projects.demo.auto === false, 'the switch to turn off');
  assert.equal(modal(), null, 'no warning to turn it off');
});
