// Contexts on the screens, end to end: a real Nova (no agents) where Sample Client holds two projects and Globex one, and the
// dashboard's own scripts drawing what it serves. A context of two projects gets a chip that filters by both, one of a
// single project stays its project's chip; chat lines say their context; Home's Focus control switches Focus on the
// server; while Owner is focused on one context, another's work finishing makes no toast and a failure still does; and
// Settings edits a context's hours and takes a removed context off its projects.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, fire } from './page-dom.ts';

process.env.NOVA_NO_AGENTS = '1';
const home = mkdtempSync(join(tmpdir(), 'nova-contexts-screens-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadToken, startServer } = await import('../src/server.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function repo(name: string) {
  const root = mkdtempSync(join(tmpdir(), `nova-${name}-`));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}

const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const h = new Harness(parseConfig({
  port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } },
  contexts: { code: { label: 'Sample Client' }, globex: { label: 'Globex' } },
  projects: {
    orbit: { label: 'orbit_app', path: repo('orbit'), accounts: ['personal'], context: 'code' },
    cms: { label: 'Orbit CMS', path: repo('cms'), accounts: ['personal'], context: 'code' },
    globex: { label: 'globex.io', path: repo('globex'), accounts: ['personal'], context: 'globex' },
  },
}), new Store(':memory:'));
(h as any).tick = async () => {};
const server = startServer(h, { status: () => 'idle', thinking: false, live: null } as any, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const token = loadToken(home);
const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-nova-token': token } })).json() as Promise<any>;

// a new Nova's brief is paused: these screens hold news for one that is coming, until the test that pauses it
const brief = () => h.automations.list().find(a => a.kind === 'brief')!;
h.automations.setPaused(brief().id, false);

// one objective at work on each project
const started: Record<string, number> = {};
for (const p of ['orbit', 'cms', 'globex']) {
  const o = await h.objectives.propose({ project: p, title: `Work on ${p}`, objective: `Work on ${p}`, done_when: ['done'] });
  h.objectives.start(o.id, 'Owner', false);
  started[p] = o.id;
}

const STUBS = `'use strict';
function render() {}
function go(p) { page = p; }
var actOpen = null, actKind = null;
const goNeeds = () => {};
const newTask = () => {};
const dockVisible = () => true;
// after a change the page reads Nova again (shell.js's work); here each test shows the state it needs
function refresh() {}
var T = { show(s) { prev = S; S = s; } };
`;
const doc = new Doc();
const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = token; doc.documentElement.prepend(meta);
for (const id of ['topline', 'boardProjects', 'board', 'boardN', 'ended', 'toasts', 'saveBar', 'saveMsg', 'drawer']) { const e = doc.createElement('div'); e.id = id; doc.body.append(e); }
// the Map's page, as index.html has it
const add = (id: string, parent: El = doc.body, tag = 'div') => { const e = doc.createElement(tag); e.id = id; parent.append(e); return e; };
add('mapWins'); add('mapProjects'); add('mapSum', doc.body, 'span');
const mapGrid = add('mapGrid'), mapCanvas = add('mapCanvas', mapGrid);
mapCanvas.clientWidth = 1200;
const mapSvg = add('mapSvg', mapCanvas, 'svg');
for (const g of ['mapBack', 'mapEdges', 'mapTags', 'mapNodes', 'mapPulses']) add(g, mapSvg, 'g');
add('mapTip', mapCanvas); add('mapLegend', mapGrid); add('mapSide', mapGrid, 'aside').hidden = true; add('mapListSub'); add('mapList');
const sandbox: Record<string, any> = {
  document: doc, console, performance, setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0,
  location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }), navigator: { clipboard: { writeText: async () => {} } },
  localStorage: { getItem: () => null, setItem: () => {} }, confirm: () => true,
  fetch: (path: string, opts?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, opts),
};
sandbox.window = sandbox;
createContext(sandbox);
const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
load('core.js'); load('rich.js'); load('model.js');
runInContext(STUBS, sandbox, { filename: 'stubs.js' });
for (const f of ['home.js', 'thread.js', 'dock.js', 'settings.js', 'map.js']) load(f);
const run = (code: string) => runInContext(code, sandbox);
const $ = (id: string) => doc.getElementById(id) as El;
const show = (s: unknown) => run('T.show.bind(T)')(s);
/** A value from the page, as plain data: the page's objects are another realm's. */
const plain = (x: unknown) => JSON.parse(JSON.stringify(x ?? null));
const settle = async (ok: () => unknown, what: string) => { for (const t0 = Date.now(); Date.now() - t0 < 10_000; await new Promise(r => setTimeout(r, 20))) if (ok()) return; assert.fail(`timed out waiting for ${what}`); };

const state0 = await get('/api/state');
show(state0);

test('/api/state carries the contexts, each project\'s context, and no Focus while none is set', () => {
  assert.deepEqual(state0.contexts, [{ key: 'code', label: 'Sample Client', hours: null }, { key: 'globex', label: 'Globex', hours: null }]);
  assert.deepEqual(state0.projects.map((p: any) => [p.key, p.context]), [['orbit', 'code'], ['cms', 'code'], ['globex', 'globex']]);
  assert.equal(state0.focus, null);
  assert.equal(state0.focusSet, null);
  assert.ok(state0.board.every((c: any) => c.context), 'each card says its context');
});

test("the Board's chips: a context of two projects gets one that takes in both; a context of one stays its project's chip", () => {
  const cols = run('boardColumns(boardCards())');
  run('drawBoard')(cols);
  const chips = $('boardProjects').querySelectorAll('button.chip').map(b => b.textContent);
  assert.deepEqual(chips, ['All projects', 'Sample Client', 'orbit_app', 'Orbit CMS', 'globex.io']);
  run("boardProject = 'ctx:code'");
  const working = (run('boardColumns(boardCards())') as any).working.map((c: any) => c.objectiveId).sort();
  assert.deepEqual(working, [started.orbit, started.cms].sort(), 'Sample Client takes in both its projects and nothing else');
  run("boardProject = 'globex'");
  assert.deepEqual((run('boardColumns(boardCards())') as any).working.map((c: any) => c.objectiveId), [started.globex]);
  run("boardProject = 'all'");
});

test("the Map's chips are the same, and Sample Client's chip draws both its projects' lanes and no other", () => {
  run('MAIL = []');
  run("mapProject = 'ctx:code'");
  run('renderMap()');
  assert.deepEqual($('mapProjects').querySelectorAll('button.chip').map(b => b.textContent).slice(0, 5), ['All projects', 'Sample Client', 'orbit_app', 'Orbit CMS', 'globex.io']);
  assert.deepEqual($('mapTags').querySelectorAll('text').map(t => t.textContent).sort(), ['ORBIT CMS · MAIN', 'ORBIT_APP · MAIN']);
  run("mapProject = 'all'");
});

test('a chat line says its context before its project when the two names differ', () => {
  const lines = (state0.chat as any[]).filter(c => c.about?.project);
  const row = (p: string) => run('aboutRow')(lines.find(c => c.about.project === p)) as El;
  assert.equal(row('orbit').querySelector('.achip')!.textContent, 'Sample Client · orbit_app');
  assert.equal(row('globex').querySelector('.achip')!.textContent, 'Globex · globex.io');
  assert.equal(lines.find(c => c.about.project === 'cms').about.contextLabel, 'Sample Client');
});

test("Home's Focus control switches Focus on the server, and says what it holds", async () => {
  run('drawTopline')([], { working: [], review: [] });
  const sel = $('topline').querySelector('select')!;
  assert.equal(sel.getAttribute('aria-label'), 'Focus');
  assert.deepEqual(sel.querySelectorAll('option').map(o => [o.value, o.textContent]), [['', 'Focus: follow work hours'], ['code', 'Focus on Sample Client'], ['globex', 'Focus on Globex'], ['off', 'Focus off']]);
  assert.match($('topline').querySelector('.focus .faint')!.textContent, /No work hours now/);
  sel.value = 'code';
  fire(sel, 'change');
  await settle(() => h.store.getKv('focus') === 'code', 'the switch to reach Nova');
  const s = await get('/api/state');
  assert.deepEqual([s.focus, s.focusSet], [{ context: 'code', label: 'Sample Client', why: 'switch' }, 'code']);
  show(s);
  run('drawTopline')([], { working: [], review: [] });
  assert.equal($('topline').querySelector('.focus .faint')!.textContent, "On Sample Client, as you set it: the others' news waits for the brief");
  assert.equal(h.store.all<any>("SELECT text FROM events WHERE kind = 'focus'").at(-1).text, 'Focus is on Sample Client');
});

test("while Owner is focused on Sample Client, Globex's work finishing makes no toast, and a failure still does", async () => {
  h.store.setKv('focus', 'code');
  const done = h.store.createJob({ project: 'globex', account: 'personal', lead: 'globex/lead.personal', title: 'Tidy the docs', brief: { goal: 'g', done_when: [] }, kind: 'team' });
  const broke = h.store.createJob({ project: 'globex', account: 'personal', lead: 'globex/lead.personal', title: 'Fix the build', brief: { goal: 'g', done_when: [] }, kind: 'team' });
  const ours = h.store.createJob({ project: 'cms', account: 'personal', lead: 'cms/lead.personal', title: 'Add a page', brief: { goal: 'g', done_when: [] }, kind: 'team' });
  run('notice()');  // the first look only takes in what is there
  show(await get('/api/state'));
  run('notice()');
  h.store.updateJob(done, { status: 'done', phase: 'done' });
  h.store.updateJob(broke, { status: 'failed' });
  h.store.updateJob(ours, { status: 'done', phase: 'done' });
  show(await get('/api/state'));
  run('notice()');
  const toasts = $('toasts').querySelectorAll('.toast').map(t => t.textContent);
  assert.ok(!toasts.some(t => t.includes(`Job ${done} done`)), "Globex's finished job waits for the brief");
  assert.ok(toasts.some(t => t.includes(`Job ${broke} failed`)), "Globex's failure comes at once");
  assert.ok(toasts.some(t => t.includes(`Job ${ours} done`)), "Sample Client's own news comes");
});

test("Settings' project card says how its accounts are used, an expert per task, and that a config still on teams mode is worked by experts now", () => {
  const hint = (p: object) => run(`accountsHint(${JSON.stringify(p)})`);
  const GONE = ' Teams mode is gone: this project is worked by experts, and its "mode": "teams" no longer does anything.';
  assert.equal(hint({ accounts: ['personal'] }), 'Runs on one account: each task gets an expert of its own.');
  assert.equal(hint({ accounts: ['a', 'b'] }), "Runs on 2 accounts: each task's expert starts on the one with the most room.");
  assert.equal(hint({ accounts: ['personal'], mode: 'experts' }), 'Runs on one account: each task gets an expert of its own.', 'a mode of experts says nothing more');
  assert.equal(hint({ accounts: ['personal'], mode: 'teams' }), `Runs on one account: each task gets an expert of its own.${GONE}`);
  assert.equal(hint({ accounts: ['a', 'b'], mode: 'teams' }), `Runs on 2 accounts: each task's expert starts on the one with the most room.${GONE}`);
  assert.equal(hint({ accounts: [] }), 'Assign at least one account.');
  // and each project's card shows it
  run(`globalThis.SET_BEFORE = SET; SET = { config: { projects: {} }, projectChecks: {} }; draft = { accounts: { personal: { label: 'Personal' } }, contexts: {}, projects: { plain: { path: '/x', accounts: ['personal'] }, old: { path: '/y', accounts: ['personal'], mode: 'teams' } } }`);
  if (!$('projBox')) { const box = run("document.createElement('div')") as El; box.id = 'projBox'; run('document.body').append(box); }
  run('renderProjectsPane()');
  const cards = $('projBox').querySelectorAll('details');
  assert.deepEqual(cards.map(c => [c.textContent.includes('each task gets an expert of its own'), c.textContent.includes('Teams mode is gone')]), [[true, false], [true, true]]);
  assert.ok(!cards.some(c => /\blead\b/.test(c.textContent)), 'no card speaks of a lead');
  run('SET = globalThis.SET_BEFORE');
});

test("Settings' project card with no checkout says what to do about it, offers no git command that can't work there, and keeps a sentence from gh in a line of its own", () => {
  const box = () => $('projBox').querySelectorAll('details');
  run(`globalThis.SET_BEFORE = SET; SET = { config: { projects: { gone: { path: '/x/gone', repo: 'owner/gone' }, plain: { path: '/x/plain' } } }, projectChecks: { gone: { exists: false, git: false, remotes: null }, plain: { exists: true, git: false, remotes: null } } }; draft = { accounts: { personal: { label: 'Personal' } }, contexts: {}, projects: { gone: { path: '/x/gone', repo: 'owner/gone', base: 'main', accounts: ['personal'] }, plain: { path: '/x/plain', accounts: ['personal'] } } }`);
  run('renderProjectsPane()');
  const [gone, plain] = box();
  assert.ok(gone.querySelector('.pill.warn')!.textContent === 'folder not found');
  assert.equal(gone.querySelector('p.hint')!.textContent, 'Nothing is at /x/gone yet, and jobs start from a checkout there. Clone it with gh repo clone owner/gone /x/gone, or point Repository folder at your checkout.');
  assert.equal(plain.querySelector('p.hint')!.textContent, "/x/plain isn't a git checkout, and jobs start from one. Clone the repository there, or point Repository folder at your checkout.");
  // its body starts with it, before the fields it talks about
  assert.equal(gone.querySelector('.card-b')!.children[0], gone.querySelector('p.hint'));
  assert.ok(!gone.textContent.includes('remote add'));
  run('SET = globalThis.SET_BEFORE');
  assert.equal((run("repoProblem('GitHub has no such repository')") as El).className, 'pill bad');
  const line = run(`repoProblem("GitHub isn't signed in on this Mac: press Add a project on the Projects page and log in there, or run gh auth login in your own terminal app.")`) as El;
  assert.equal(line.tagName, 'SMALL', 'a pill never wraps, so a sentence would be cut off');
});

test("Settings: a context's work days give it hours, and a removed context comes off its projects", () => {
  run(`draft = { accounts: { personal: { label: 'Personal' } }, contexts: { code: { label: 'Sample Client' } }, projects: { orbit: { path: '/x', accounts: ['personal'], context: 'code' } } }`);
  let card = run('contextsCard()') as El;
  const day = (c: El, d: string) => c.querySelectorAll('.seg button').find(b => b.textContent === d)!;
  assert.deepEqual(card.querySelectorAll('input').filter(i => i.type === 'time').map(i => i.disabled), [true, true], 'no hours yet');
  click(day(card, 'Sun'));
  click(day(card, 'Mon'));
  assert.deepEqual(plain(run('draft.contexts.code.hours')), { start: '08:00', end: '16:00', days: ['sun', 'mon'] });
  card = run('contextsCard()') as El;
  const times = card.querySelectorAll('input').filter(i => i.type === 'time');
  times[1].value = '15:30'; fire(times[1], 'change');
  assert.equal(run('draft.contexts.code.hours.end'), '15:30');
  click(day(card, 'Sun')); click(day(card, 'Mon'));
  assert.equal(run('draft.contexts.code.hours'), undefined, 'no days, no hours');
  click(card.querySelectorAll('button').find(b => b.textContent === 'Remove')!);
  assert.deepEqual(plain(run('draft.contexts')), {});
  assert.equal(run('draft.projects.orbit.context'), undefined, 'its project keeps working, with no context');
});

test("with the brief paused, Home and Settings promise no next brief, and another context's finished job makes its toast", async () => {
  const words = () => (run('contextsCard()') as El).querySelector('.card-h .sub')!.textContent;
  run(`draft = { accounts: { personal: { label: 'Personal' } }, contexts: { code: { label: 'Sample Client' } }, projects: {} }`);
  h.store.setKv('focus', 'code');
  show(await get('/api/state'));
  run('drawTopline')([], { working: [], review: [] });
  assert.equal(run('S.briefPaused'), false);
  assert.equal($('topline').querySelector('.focus .faint')!.textContent, "On Sample Client, as you set it: the others' news waits for the brief");
  assert.match(words(), /During one's work hours, the others' routine news waits for your next brief/);

  h.automations.setPaused(brief().id, true);
  const s = await get('/api/state');
  assert.equal(s.briefPaused, true, 'the state says so');
  show(s);
  run('drawTopline')([], { working: [], review: [] });
  const line = $('topline').querySelector('.focus .faint')!.textContent;
  assert.equal(line, 'On Sample Client, as you set it: your brief is paused, so nothing is held');
  assert.equal(words(), "Your sides of work, such as a day job and a side business. Your brief is paused, so every side's news reaches you as it comes. Resume it in Automations, and during one's work hours the others' routine news waits for the next brief; decisions and failures still reach you.");
  assert.doesNotMatch(line, /waits for/);

  const done = h.store.createJob({ project: 'globex', account: 'personal', lead: 'globex/lead.personal', title: 'Tidy the notes', brief: { goal: 'g', done_when: [] }, kind: 'team' });
  show(await get('/api/state'));
  run('notice()');
  h.store.updateJob(done, { status: 'done', phase: 'done' });
  show(await get('/api/state'));
  run('notice()');
  assert.ok($('toasts').querySelectorAll('.toast').some(t => t.textContent.includes(`Job ${done} done`)), 'nothing waits for a brief that is not coming');
  h.automations.setPaused(brief().id, false);
});
