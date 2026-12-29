// The screens of projects worked by experts, end to end: a real Nova (no agents) with two projects, expert tasks at work,
// under attack and waiting for Nova, and the dashboard's own scripts drawing what /api/state, /api/mail and the thread
// route send: Needs you, the board's cards, a task's thread, the Map and Projects. No word of a lead shows anywhere,
// since team mode is gone, each task shows its own stages, and the Map has Nova and its experts with the mail between
// them. The server's own lines (the task lines, the board, the chat) and the phone's state are checked on their own.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, fire, settle } from './page-dom.ts';

process.env.NOVA_NO_AGENTS = '1';
const home = mkdtempSync(join(tmpdir(), 'nova-experts-screens-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { jobLine } = await import('../src/tasks.ts');
const { board } = await import('../src/board.ts');
const { phoneState } = await import('../src/phone.ts');
const { agentAddress } = await import('../src/mailbox.ts');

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
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

// ---------- a Nova with nova and thorn, both worked by experts (thorn's config still says teams, which is gone) ----------
const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const h = new Harness(parseConfig({
  port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } },
  projects: { nova: { label: 'Nova', path: repo('nova'), accounts: ['personal'] }, thorn: { mode: 'teams', label: 'Hawthorn', path: repo('thorn'), accounts: ['personal'] } },
}), new Store(':memory:'));
h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
(h as any).tick = async () => {};
const nova = { status: () => 'idle', thinking: false, live: null } as any;
const server = startServer(h, nova, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const token = loadToken(home);
const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-nova-token': token } })).json() as Promise<any>;

/** An objective on nova, started: its task's job and its expert's step. */
async function task(title: string) {
  const o = await h.objectives.propose({ project: 'nova', title, objective: title, done_when: ['done'] });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), `the task for ${title}`);
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  return { o: h.objectives.get(o.id)!, job, expert: h.store.steps(job.id).find(s => s.role === 'expert')! };
}
// at work; an old task under attack before its review, from before the expert reviewed its own work; stopped by a check's
// time limit, waiting for Nova
const rename = await task('Rename wrap to wrapText');
h.store.updateStep(rename.expert.id, { status: 'running' });
const wrapAll = await task('Add wrapAll');
h.store.updateStep(wrapAll.expert.id, { status: 'done' });
// its row as Nova kept it then: a tester's attack step, and the line the attack set
h.store.addStep(wrapAll.job.id, { key: 'attack', title: 'Attack before review', role: 'tester', brief: 'break it' });
h.store.updateJob(wrapAll.job.id, { phase: 'team', status: 'running' });
h.status(wrapAll.job.id, 'attacked before its review: Nova marked its objective risky');
const attack = h.store.steps(wrapAll.job.id).find(s => s.key === 'attack')!;
h.store.updateStep(attack.id, { status: 'running' });
const parser = await task('Speed up the parser');
h.store.updateStep(parser.expert.id, { status: 'done' });
h.store.updateJob(parser.job.id, { phase: 'awaiting-lead' });
// waiting for his Start: one on each project, each for an expert
const theme = await h.objectives.propose({ project: 'nova', title: 'Add a dark theme', objective: 'Add a dark theme', done_when: ['done'] });
const fix = await h.objectives.propose({ project: 'thorn', title: 'Fix the export', objective: 'Fix the export', done_when: ['done'] });
// Nova to one expert, that expert to another, its decision on the project board, and Owner in a task's thread
const renameExpert = agentAddress('nova', rename.job.id, 'expert'), wrapAllExpert = agentAddress('nova', wrapAll.job.id, 'expert');
h.mail.send({ from: 'nova', to: renameExpert, kind: 'message', project: 'nova', jobId: rename.job.id, objectiveId: rename.o.id, subject: 'Nova, on your task', body: 'Keep wrap as an alias for one release.' });
h.mail.send({ from: renameExpert, to: wrapAllExpert, kind: 'message', project: 'nova', jobId: wrapAll.job.id, subject: 'wrap is becoming wrapText', body: 'Build wrapAll on wrapText; wrap stays as an alias for one release.' });
h.store.postProject('nova', renameExpert, rename.job.id, 'decision', 'renamed wrap to wrapText; wrap stays as an alias for one release');
h.store.say('ziad', 'Build it on wrapText, please.', h.objectives.about(wrapAll.o), 'thread');

// ---------- the dashboard's scripts, drawing from that server ----------
const STUBS = `'use strict';
function render() {
  if (!S) return;
  if (page === 'map') once('map', mapSig(), renderMap);
  if (THREAD) renderThread();
}
function go(p) { page = p; render(); }
var actOpen = null, actKind = null;
const choicesBox = () => el('div');
const send = () => {};
const goNeeds = () => {};
// after a send the page reads Nova again (shell.js's work); here each test shows the state it needs
function refresh() {}
var T = { show(s, mail, p) { S = s; MAIL = mail; page = p; render(); } };
`;
function boot() {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = token; doc.documentElement.prepend(meta);
  const add = (id: string, parent: El = doc.body, tag = 'div') => { const e = doc.createElement(tag); e.id = id; parent.append(e); return e; };
  add('mapWins'); add('mapProjects'); add('mapSum', doc.body, 'span');
  const grid = add('mapGrid'), canvas = add('mapCanvas', grid);
  canvas.clientWidth = 1200;
  const svg = add('mapSvg', canvas, 'svg');
  for (const g of ['mapBack', 'mapEdges', 'mapTags', 'mapNodes', 'mapPulses']) add(g, svg, 'g');
  add('mapTip', canvas); add('mapLegend', grid); add('mapSide', grid, 'aside').hidden = true;
  add('mapListSub'); add('mapList'); add('drawer').hidden = true; add('drawerScrim').hidden = true; add('toasts'); add('projects'); add('projAdd');
  const sandbox: Record<string, any> = {
    document: doc, console, performance,
    CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&') },
    setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0, innerWidth: 1400, innerHeight: 900,
    navigator: { clipboard: { writeText: async () => {} } },
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} },
    matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem: () => {} },
    // the page's own requests go to the real server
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
/** Every piece of text under a node, as Owner would read it: text nodes, and the words in its labels and placeholders. */
function words(e: El): string[] {
  const out: string[] = [];
  const walk = (n: any) => {
    if (n.nodeType === 3) { out.push(n.data); return; }
    for (const k of ['aria-label', 'title', 'placeholder']) { const v = n.getAttribute?.(k); if (v) out.push(v); }
    if (n.placeholder) out.push(n.placeholder);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(e);
  return out;
}
const LEAD = /\blead\b/i;
const noLead = (e: El, what: string) => { const bad = words(e).filter(w => LEAD.test(w)); assert.deepEqual(bad, [], `${what} says nothing of a lead`); };

const state = await get('/api/state'), mail = await get('/api/mail');
const page = boot();
page.run('T.show.bind(T)')(state, mail, 'home');

test("/api/state's projects carry no mode, as every one is worked by experts, and the board's jobs say what kind they are", () => {
  assert.deepEqual(state.projects.map((p: any) => [p.key, 'mode' in p]), [['nova', false], ['thorn', false]]);
  const card = state.board.find((c: any) => c.objectiveId === rename.o.id);
  assert.deepEqual(card.jobs.map((j: any) => j.kind), ['expert']);
});

test("Needs you: a task waiting for its Start is for an expert on its project, on every project", () => {
  const rows = page.run("needsYou().filter(it => it.kind === 'start').map(it => [it.o.id, needRow(it)])") as [number, El][];
  const row = (id: number) => rows.find(([i]) => i === id)![1];
  // the row's second line, before its Details button
  const what = (id: number) => row(id).querySelector('.what')!.childNodes[0].textContent;
  assert.match(what(theme.id), /· an expert on Personal$/);
  noLead(row(theme.id), "the expert task's Start row");
  assert.match(what(fix.id), /· an expert on Personal$/, "a project whose config still says teams too");
  noLead(row(fix.id), "thorn's Start row");
  // the board says the same where it holds the need
  assert.equal(state.board.find((c: any) => c.objectiveId === theme.id).needsYou.text, `Waits for your Start: ${h.objectives.where(h.objectives.get(theme.id)!)}, for an expert on Personal.`);
  assert.match(state.board.find((c: any) => c.objectiveId === fix.id).needsYou.text, /, for an expert on Personal\.$/);
});

test('the board: each expert task says where it stands in its own words, with its expert at work', () => {
  const cards = page.run('boardCards()') as any[];
  const card = (o: { id: number }) => cards.find(c => c.objectiveId === o.id);
  assert.equal(card(rename.o).statusLine, `Job ${rename.job.id}: the expert is at work`);
  assert.equal(card(wrapAll.o).statusLine, `Job ${wrapAll.job.id}: attacked before its review: Nova marked its objective risky`);
  assert.equal(card(parser.o).statusLine, `Job ${parser.job.id}: waiting for Nova`);
  for (const o of [rename.o, wrapAll.o, parser.o, theme]) noLead(page.run('boardCard')(card(o)), `the card for objective #${o.id}`);
  const chips = (page.run('boardCard')(card(rename.o)) as El).querySelectorAll('.rchip').map(c => c.textContent);
  assert.deepEqual(chips, ['expert · working']);
});

test("a task's thread: its own stages, its expert and attacker, its project-board post, and Owner's words to its expert", async () => {
  page.run('openThread')(`o${wrapAll.o.id}`);
  await settle(); await until(() => page.run('THREAD && THREAD.items'), 'the thread to load'); page.run('render()');
  const drawer = page.$('drawer');
  const track = drawer.querySelector('.stage-track')!;
  assert.equal(track.getAttribute('aria-label'), 'Stage: Attack');
  assert.equal(track.title, 'Expert → Verify → [Attack] → Review → Publish → Done');
  assert.deepEqual(drawer.querySelectorAll('.step-row .s-t b').map(b => b.textContent), ['expert', 'tester']);
  assert.ok(drawer.querySelectorAll('.tl-item .pill').some(p => p.textContent === 'to its expert'), "Owner's line went to its expert");
  // the composer talks to Nova in this thread by default; To its expert is one tap away
  assert.equal((page.$('thText') as any).placeholder, 'Ask Nova about this objective…');
  assert.equal(page.$('thToTask').textContent, 'To its expert');
  click(page.$('thToTask'));
  assert.equal((page.$('thText') as any).placeholder, 'Message its expert…');
  noLead(drawer, "an expert task's thread");
  page.run('closeThread()');

  // the task whose expert posted to the project board shows it in its thread
  page.run('openThread')(`o${rename.o.id}`);
  await settle(); await until(() => page.run('THREAD && THREAD.items'), 'the thread to load'); page.run('render()');
  assert.ok(words(page.$('drawer')).some(w => /On the project board: renamed wrap to wrapText/.test(w)));
  const head = page.$('drawer').querySelector('.stage-track')!;
  assert.equal(head.title, '[Expert] → Verify → Critic → Publish → Done', "a task today: its expert, its checks, the critic's read, its pull request");
  noLead(page.$('drawer'), "an expert task's thread");
  page.run('closeThread()');
});

test('the Map: Nova and its experts with the mail between them, and no lead on any project', async () => {
  page.run('T.show.bind(T)')(state, mail, 'map');
  const svg = page.$('mapSvg');
  const ids = svg.querySelectorAll('[data-id]').map(n => n.dataset.id);
  assert.deepEqual(ids.filter(id => /\/lead\./.test(id)), [], 'no lead, on nova or on thorn');
  for (const a of [renameExpert, wrapAllExpert]) assert.ok(ids.includes(a), `${a} is on the map`);
  const keys = svg.querySelectorAll('[data-key]').map(n => n.dataset.key);
  assert.ok(keys.includes(`nova|${renameExpert}`), 'a line from Nova to its expert');
  assert.ok(keys.includes(`${renameExpert}|${wrapAllExpert}`), 'a line between the two experts');
  const box = (id: number) => svg.querySelector(`[data-job="${id}"]`)!;
  assert.match(box(wrapAll.job.id).textContent, /Attack stage/);
  assert.match(box(rename.job.id).textContent, /Expert stage · 1 working/);
  assert.match(box(parser.job.id).textContent, /Verify stage · waits for Nova/);
  // an expert's letter is E, and Nova is said to give each task an expert
  assert.equal(svg.querySelector(`[data-id="${renameExpert}"] .gl`)!.textContent, 'E');
  page.run('mapPick')(`job:${rename.job.id}`);
  const side = page.$('mapSide');
  assert.equal(side.querySelector('.mside-sec')!.textContent, 'Its expert and checkers');
  assert.equal(side.querySelector('form.mside-f button')!.textContent, `Send to expert · job ${rename.job.id}`, "the panel's reply goes to the expert");
  noLead(side, "an expert task's panel");
  // what Owner writes there reaches the expert the way his words in the task's thread do
  const form = side.querySelector('form.mside-f')!;
  form.querySelector('textarea')!.value = 'Keep the README on wrap for now.';
  fire(form, 'submit');
  await until(() => h.store.steps(rename.job.id).find(st => st.role === 'expert')!.next_message?.includes('Owner says, on this task:\nKeep the README on wrap for now.'), 'the expert to have his words');
  page.run('mapPick')('nova');
  assert.match(side.querySelector('.mside-h .sub')!.textContent, /an expert of its own/);
  noLead(page.$('mapLegend'), "the Map's legend for its people");
  page.run('mapPick')(null);
});

test("Projects: each card has its experts and how many are at work, thorn's too", () => {
  page.run('renderProjects()');
  const card = (k: string) => page.$('projects').querySelector(`[data-key="${k}"]`)!;
  const caps = (k: string) => card(k).querySelectorAll('.caps').map(c => c.textContent);
  assert.deepEqual(caps('nova'), ['Experts, one per task']);
  assert.ok(words(card('nova')).includes('3 at work now'));
  noLead(card('nova'), "nova's card");
  assert.deepEqual(caps('thorn'), ['Experts, one per task']);
  noLead(card('thorn'), "thorn's card");
});

test("the phone: its state is the Mac's, so a task's Start says an expert starts on it and an expert's job reads in its own words there as on the Mac", () => {
  // the phone runs the Mac's page (the tests above draw it), on the Mac's state: its projects, with no mode, and their jobs
  const s = JSON.parse(JSON.stringify(phoneState(h, nova, { id: 1, name: 'test' } as any)));
  assert.deepEqual(s.objectives.map((o: any) => [o.title, o.project]), [['Add a dark theme', 'nova'], ['Fix the export', 'thorn']]);
  assert.ok(s.projects.every((p: any) => !('mode' in p)));
  assert.ok(s.jobs.length && s.jobs.every((j: any) => j.kind === 'expert'));
});

test("the server's lines: no lead in the chat for an expert's objective, its stop cancels its task and mails no one", () => {
  const said = h.store.all<any>("SELECT text FROM chat WHERE who = 'system'").map(c => c.text);
  assert.ok(said.some(t => /^Waiting for your OK: objective #\d+ on Nova, .*, for an expert on Personal\./.test(t)));
  assert.ok(said.some(t => /^Waiting for your OK: objective #\d+ on Hawthorn, .*, for an expert on Personal\./.test(t)));
  assert.ok(!said.some(t => LEAD.test(t)), 'no line speaks of a lead');
  const before = h.store.get<{ n: number }>('SELECT count(*) n FROM mail')!.n;
  h.objectives.drop(parser.o.id, 'Owner', 'not now');
  assert.equal(h.store.all<any>("SELECT text FROM chat WHERE who = 'system'").at(-1).text, `Stopped objective #${parser.o.id} on Nova from ${h.objectives.where(parser.o)}: Speed up the parser. Its task is cancelled.`);
  assert.equal(h.store.get<{ n: number }>("SELECT count(*) n FROM mail WHERE from_addr = 'nova' AND to_addr = 'nova'")!.n, 0, 'Nova does not mail itself');
  assert.equal(h.store.get<{ n: number }>('SELECT count(*) n FROM mail')!.n, before, 'no mail goes to a lead that is not there');
  assert.equal(board(h).find(c => c.objectiveId === parser.o.id)!.bucket, 'stopped');
});

test("jobLine: an expert task in each state, in its own words, and an old lead's job, from before team mode was cut, as it was", () => {
  const job = (over: Record<string, unknown>) => ({ id: 1, kind: 'expert', status: 'running', phase: 'team', result: null, pr_url: null, pr_number: null, ...over }) as any;
  const step = (key: string, role: string, status: string) => ({ key, role, status }) as any;
  const expert = (s: string) => step('expert', 'expert', s);
  assert.equal(jobLine(job({}), [expert('pending')]), 'the expert is at work');
  assert.equal(jobLine(job({}), [expert('running')]), 'the expert is at work');
  assert.equal(jobLine(job({}), [expert('question')]), 'the expert asks Nova');
  assert.equal(jobLine(job({}), [expert('blocked')]), 'the expert is stuck and asks Nova');
  assert.equal(jobLine(job({}), [expert('done')]), 'handed in; the checks run next');
  assert.equal(jobLine(job({ phase: 'awaiting-lead' }), [expert('done')]), 'waiting for Nova');
  assert.equal(jobLine(job({ status: 'failed', result: 'Still failing after 3 send-backs' }), [expert('done')]), 'failed while the expert worked: Still failing after 3 send-backs');
  // an old lead's job reads as it did
  const team = (over: Record<string, unknown>) => job({ kind: 'team', ...over });
  assert.equal(jobLine(team({ phase: 'awaiting-lead' }), []), 'waiting for the lead');
  assert.equal(jobLine(team({}), [step('build', 'builder', 'running'), step('test', 'tester', 'question')]), '0 of 2 steps done; test asks the lead');
  assert.equal(jobLine(team({ status: 'failed', result: 'boom' }), []), 'failed while the team worked: boom');
});

test("a task's thread shows its proof first: what to check, each point with its evidence, the critic's reads with its app run and what is still open, and the checks Nova ran", async () => {
  // the parser task's expert reported: one point met with a check Nova re-ran; the critic's first read sent it back, and
  // its second read, which ran the app, still found the point a gap and a major bug
  const expert = h.store.steps(parser.job.id).find(s => s.role === 'expert')!;
  h.store.updateStep(expert.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 's', checks: [{ command: 'npm test', cwd: '.', passed: true }], done_when: [{ point: 'done', met: true, evidence: 'npm test' }], peak: 'The parser test runs in 40 ms.', end: 'Check big files still parse.' }) });
  const first = { verdict: 'fix', points: [{ verdict: 'gap', why: 'no test for an empty file' }], findings: [{ severity: 'major', file: 'src/parse.ts', line: 9, problem: 'an empty file throws' }], gaps: [0], app: { state: 'ran', how: 'npm start', saw: 'a 500 on an empty file' }, summary: 'x', judged: 'b'.repeat(40), at: 1 };
  const checks = [{ command: 'npm test', cwd: '.', passed: true, output: '' }, { command: 'npm run lint', cwd: '.', passed: false, output: '', skipped: 'already fails on main at abc1234, before this task: not its to fix' }];
  h.store.updateJob(parser.job.id, { review: JSON.stringify({ checks, judged: 'c'.repeat(40), critic: { verdict: 'fix', sentBack: true, reads: 2, gaps: [0], points: [{ verdict: 'gap', why: 'src/parse.ts still throws on an empty file' }], findings: [{ severity: 'major', file: 'src/parse.ts', line: 12, problem: 'a file of one space throws' }, { severity: 'minor', file: 'src/parse.ts', line: 3, problem: 'a long line' }], app: { state: 'ran', how: 'npm start, then POST /parse with an empty file', saw: 'a 500' }, summary: 'x', judged: 'a'.repeat(40), at: 2, first } }) });
  page.run('openThread')(`o${parser.o.id}`);
  await settle(); await until(() => page.run('THREAD && THREAD.proof'), 'the thread to load'); page.run('render()');
  let sec = page.$('drawer').querySelector('.th-proof')!;
  let text = words(sec).join('');
  assert.match(text, /^Proof · 1 of 1 points met/);
  assert.match(text, /What to check: Check big files still parse\./);
  assert.match(text, /Look at first: The parser test runs in 40 ms\./);
  assert.match(text, /✓done — npm test · Nova re-ran it/);
  assert.match(text, /The critic read aaaaaaa; this is ccccccc, which it did not read\./, 'the change moved on after its last read');
  assert.match(text, /Critic: it read the change twice\. Its first read sent it back once, and its second read still found what is listed below: it goes to you, never back\./);
  assert.match(text, /It ran the app: npm start, then POST \/parse with an empty file · it saw: a 500/);
  assert.match(text, /Still open after the fix:gap: done — src\/parse\.ts still throws on an empty filemajor, src\/parse\.ts:12: a file of one space throws/);
  assert.doesNotMatch(text, /a long line/, 'a minor finding is not what the owner acts on');
  assert.deepEqual(sec.querySelectorAll('.proof-checks .pill').map(p => p.textContent), ['✓ npm test', '– npm run lint']);
  assert.equal(sec.querySelectorAll('.proof-checks .pill')[1].title, 'already fails on main at abc1234, before this task: not its to fix', 'a check set aside says why');
  page.run('closeThread()');
  // a second read that couldn't run: the first read stays in view, and no one read the fix
  h.store.updateJob(parser.job.id, { review: JSON.stringify({ checks, judged: 'a'.repeat(40), critic: { verdict: 'none', sentBack: true, reads: 2, points: [], findings: [], summary: '', why: 'Stopped at the 40-minute limit for a critic run.', judged: 'a'.repeat(40), at: 2, app: { state: 'could_not_run', how: '', saw: '' }, first } }) });
  page.run('openThread')(`o${parser.o.id}`);
  await settle(); await until(() => page.run('THREAD && THREAD.proof && THREAD.proof[0] && THREAD.proof[0].critic.verdict === "none"'), 'the thread to load again'); page.run('render()');
  sec = page.$('drawer').querySelector('.th-proof')!;
  text = words(sec).join('');
  assert.match(text, /Critic: its first read sent the change back once; its second read, of the fix, couldn't run \(Stopped at the 40-minute limit for a critic run\.\), so no one read the fix\./);
  assert.match(text, /It ran the app: npm start · it saw: a 500 on an empty file/);
  assert.match(text, /What its first read found:gap: done — no test for an empty filemajor, src\/parse\.ts:9: an empty file throws/);
  assert.doesNotMatch(text, /did not read\./, 'it read the commit that goes out');
  page.run('closeThread()');
});

test("Home's line on how Nova's work lands: Nova's pull requests against the owner's own, and how its tasks were proved; nothing before a reading", () => {
  const box = page.doc.createElement('div'); box.id = 'northBox'; page.doc.body.append(box);
  page.run('drawNorth')([]);
  assert.equal(box.childNodes.length, 0);
  page.run('drawNorth')([{ project: 'nova', label: 'Nova', landing: { nova: { opened: 9, merged: 6, closed: 3 }, own: { opened: 77, merged: 74, closed: 2 }, at: 1, days: 30 }, proof: { tasks: 4, points: 9, met: 8, criticRead: 4, criticReads: 6, criticBack: 2, criticRan: 5, baseRed: 0 } }]);
  assert.deepEqual(words(box), ["How Nova's work lands · last 30 days", 'Nova', 'Nova 6 of 9 merged (67%)', 'yours 74 of 77 (96%)', '8 of 9 points proved · the critic sent 2 of 4 back in 6 reads, 5 of them running the app']);
  // the spheres stay as they are: nothing here draws on Nova's sphere or Nubla's orb
  assert.equal(page.$('novaSphere'), null, "this page has no sphere, and the strip doesn't make one");
});
