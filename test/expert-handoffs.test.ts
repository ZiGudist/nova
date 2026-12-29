// Hand-offs between Nova and an expert, both ways, as the Map and an objective's thread show them: a real Nova (no
// agents) with a project whose old rows are a lead's, from before team mode was cut. Code starts an expert's task and hands it Nova's
// answers and words through its step, so each hand-off is recorded as mail from Nova that is read already: the Map
// draws Nova → expert and the thread shows it, while the expert hears it once, from its step. The expert's questions,
// reports and failed notes still reach Nova once, delivered by the harness, and draw as expert → Nova. An old lead's mail
// still draws, read only.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { Doc, type El } from './page-dom.ts';

process.env.NOVA_NO_AGENTS = '1';
const home = mkdtempSync(join(tmpdir(), 'nova-handoffs-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { novaTools } = await import('../src/tools.ts');
const { threadItems } = await import('../src/thread.ts');
const { agentAddress, Mailbox } = await import('../src/mailbox.ts');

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

// ---------- a Nova with demo's experts at work, and thorn's rows from when a lead worked it ----------
const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const h = new Harness(parseConfig({
  port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } },
  projects: { demo: { label: 'Demo', path: repo('demo'), accounts: ['personal'] }, thorn: { label: 'Hawthorn', path: repo('thorn'), accounts: ['personal'] } },
}), new Store(':memory:'));
(h as any).tick = async () => {};
const server = startServer(h, { status: () => 'idle', thinking: false, live: null } as any, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const token = loadToken(home);
const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-nova-token': token } })).json() as Promise<any>;
const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'x-nova-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });

const tool = (name: string) => novaTools(h, {} as any).find((t: any) => t.name === name)! as any;
const mailTo = (to: string) => h.store.all<any>('SELECT * FROM mail WHERE to_addr = ? ORDER BY id', to);
/** Whether a mail was written as a file for its reader too, the mailbox's other way in. */
const filed = (m: { id: number; to_addr: string }) => { const dir = join(home, 'mail', ...m.to_addr.split('/')); return existsSync(dir) && readdirSync(dir).some(f => f.startsWith(`${String(m.id).padStart(6, '0')}-`)); };

/** An objective on demo, started: its task's job, its expert's step and its expert's address. */
async function task(title: string) {
  const o = await h.objectives.propose({ project: 'demo', title, objective: title, done_when: ['done'] });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), `the task for ${title}`);
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  const step = h.store.steps(job.id).find(s => s.role === 'expert')!;
  return { o: h.objectives.get(o.id)!, job, step, expert: agentAddress('demo', job.id, 'expert') };
}

// ---------- what happens: tasks start, ask, are answered, are told more, report and fail ----------
// a task that only starts
const wrap = await task('Wrap the long lines');
// a task whose expert asks Nova, and Nova answers: once with its own decision, once with Owner's words
const asks = await task('Two ways to wrap');
h.store.updateStep(asks.step.id, { status: 'running', attempts: 1 });
await (h as any).handleReport(asks.job.id, asks.step.id, { sessionId: 's1', text: '', structured: { status: 'question', summary: 'two ways', question: 'Wrap at 80 or 100?', checks: [] }, isError: false, usageLimited: false, costUsd: 0 });
await tool('answer_task').handler({ step_id: asks.step.id, answer: '80, as the design says.', whose: 'nova' }, {});
const firstAnswer = h.store.step(asks.step.id)!.next_message;
h.store.updateStep(asks.step.id, { status: 'question' });
await tool('answer_task').handler({ step_id: asks.step.id, answer: 'Keep tables as they are.' }, {});
// a task Nova tells more: while its expert works (Owner's words, then Nova's), back with it, and as a follow-up task
const told = await task('Shorter lines everywhere');
(h as any).busy.add(`step:${told.step.id}`);
await tool('tell_task').handler({ objective_id: told.o.id, words: 'Keep URLs whole too.' }, {});
await tool('tell_task').handler({ objective_id: told.o.id, words: 'And keep code blocks as they are.', whose: 'nova' }, {});
(h as any).busy.delete(`step:${told.step.id}`);
h.store.updateStep(told.step.id, { status: 'done' });
h.store.updateJob(told.job.id, { phase: 'review' });
await tool('tell_task').handler({ objective_id: told.o.id, words: 'Now the README.' }, {});
const backWith = h.store.step(told.step.id)!.next_message;
h.store.updateJob(told.job.id, { status: 'done', phase: 'done' });
await tool('tell_task').handler({ objective_id: told.o.id, words: 'Then the docs.', whose: 'nova' }, {});
const follow = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', told.o.id);
const followExpert = agentAddress('demo', follow.id, 'expert');
// Owner, typing into the thread himself while its follow-up's expert works: his own word, straight to it
(h as any).busy.add(`step:${h.store.steps(follow.id)[0].id}`);
assert.equal((await post(`/api/objectives/${told.o.id}/say`, { text: 'One more thing from me.' })).status, 200);
// a task that reports it has nothing to change, one whose run errored after its retry, one that failed its checks
const nothing = await task('Nothing to do');
h.store.updateStep(nothing.step.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'Already wrapped.', checks: [] }) });
h.store.updateJob(nothing.job.id, { phase: 'verify' });
await (h as any).runGates(nothing.job.id);
const errored = await task('Overloaded');
h.store.updateStep(errored.step.id, { status: 'running', attempts: 2, session_id: 's1' });
await (h as any).handleReport(errored.job.id, errored.step.id, { sessionId: 's1', text: 'API Error: overloaded', structured: null, isError: true, usageLimited: false, costUsd: 0 });
const failing = await task('Keeps failing');
for (let i = 0; i < 4; i++) {
  h.store.updateStep(failing.step.id, { status: 'done' });
  (h as any).sendBack(h.store.job(failing.job.id)!, 'fix_rounds', 'verify failed', '✗ npm test');
}
// thorn's lead got its objective, before team mode was cut, and planned a job that fails now: their rows as they were left
const thorn = await h.objectives.propose({ project: 'thorn', title: 'Fix the export', objective: 'Fix the export', done_when: ['done'] });
h.store.run("UPDATE objectives SET status = 'started', lead = 'thorn/lead.personal', decided_at = ? WHERE id = ?", Date.now(), thorn.id);
h.mail.send({ from: 'nova', to: 'thorn/lead.personal', kind: 'objective', project: 'thorn', objectiveId: thorn.id, subject: 'Fix the export', body: `Objective #${thorn.id}, started by Owner.` });
const thornJob = h.store.job(h.store.createJob({ project: 'thorn', account: 'personal', lead: 'thorn/lead.personal', title: 'Export fix', brief: { goal: 'g', done_when: ['d'] }, kind: 'team', objectiveId: thorn.id }))!;
h.store.addStep(thornJob.id, { key: 'build', title: 'b', role: 'builder', brief: 'x' });
(h as any).fail(h.store.job(thornJob.id)!, 'boom');

// ---------- the dashboard's scripts, drawing the Map from that server ----------
const STUBS = `'use strict';
function render() { if (S && page === 'map') once('map', mapSig(), renderMap); }
function go(p) { page = p; render(); }
var actOpen = null, actKind = null;
const choicesBox = () => el('div');
const send = () => {};
const goNeeds = () => {};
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
  add('mapListSub'); add('mapList'); add('drawer').hidden = true; add('drawerScrim').hidden = true; add('toasts');
  const sandbox: Record<string, any> = {
    document: doc, console, performance,
    CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&') },
    setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0, innerWidth: 1400, innerHeight: 900,
    navigator: { clipboard: { writeText: async () => {} } },
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} },
    matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: (path: string, opts?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, opts),
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(STUBS, sandbox, { filename: 'stubs.js' });
  for (const f of ['home.js', 'thread.js', 'map.js']) load(f);
  return { run: (code: string) => runInContext(code, sandbox), $: (id: string) => doc.getElementById(id) as El };
}
const page = boot();
// with Finished teams on, so a task that ended keeps its own expert on the Map
page.run('mapDone = true');
page.run('T.show.bind(T)')(await get('/api/state'), await get('/api/mail'), 'map');
const G = page.run('buildMap()') as { nodes: Map<string, any>; edges: Map<string, any> };
/** The Map's line between two, whichever way round. */
const line = (a: string, b: string) => G.edges.get(a < b ? `${a}|${b}` : `${b}|${a}`);
/** What went along that line, oldest first, in an array of this test's own (the page's arrays are another realm's). */
const along = (a: string, b: string): any[] => [...(line(a, b)?.items ?? [])].sort((x: any, y: any) => x.m.id - y.m.id);
const expertJobs = new Set([wrap, asks, told, nothing, errored, failing].map(t => t.job.id).concat(follow.id));

// ---------- Nova → expert ----------
test("an expert's task starts: one hand-off from Nova to its expert, read already, carrying the brief its step has", () => {
  // the project's other experts hear that it started, from the harness; from Nova it has its brief alone
  const rows = mailTo(wrap.expert).filter(m => m.from_addr === 'nova');
  assert.equal(rows.length, 1, 'one hand-off');
  const [m] = rows;
  assert.deepEqual([m.from_addr, m.kind, m.subject, m.project, m.job_id, m.objective_id, m.handed_by], ['nova', 'objective', `Objective #${wrap.o.id}: Wrap the long lines`, 'demo', wrap.job.id, wrap.o.id, null]);
  assert.equal(m.body, wrap.step.brief, 'it carries what its expert reads, from its step');
  assert.ok(m.read_at, 'read already: its expert has its brief from its step');
  assert.ok(!h.mail.unread(wrap.expert).some(x => x.id === m.id), 'never delivered again as mail');
  assert.ok(!filed(m), 'nor written to its mail folder');
});

test("the objective's thread shows Nova handing the task to its expert", () => {
  const items = threadItems(h, wrap.o).filter(i => i.kind === 'objective');
  assert.deepEqual(items.map(i => [i.who, i.from, i.text.split('\n')[0]]), [['nova', 'nova', `Objective #${wrap.o.id}: Wrap the long lines`]]);
});

test('the Map draws a line from Nova to the expert of a task that has only started, with nothing waiting to be read', () => {
  const e = line('nova', wrap.expert);
  assert.ok(e, 'a line between Nova and its expert');
  assert.deepEqual(along('nova', wrap.expert).map(it => [it.from, it.to, it.m.kind, it.family, it.unread]), [['nova', wrap.expert, 'objective', 'work', false]]);
  assert.equal(e.unread, 0);
  // what it has not read yet is the harness's news of the tasks that started after it, and nothing of Nova's
  const news = along('harness', wrap.expert).filter(it => it.unread).length;
  assert.ok(news > 0);
  assert.equal(G.nodes.get(wrap.expert).unread, news, 'the hand-off adds nothing for the expert to read');
  const drawn = page.$('mapSvg').querySelector(`[data-key="${e.key}"]`)!;
  assert.doesNotMatch(drawn.getAttribute('aria-label')!, /not read yet/);
});

test("answer_task: Nova → the expert that asked, read already; the expert hears each answer once, in its next turn", () => {
  const rows = mailTo(asks.expert).filter(m => m.kind === 'answer');
  assert.deepEqual(rows.map(m => [m.from_addr, m.subject, m.body, m.job_id, m.objective_id, m.handed_by]), [
    ['nova', `Nova's decision (job ${asks.job.id})`, '80, as the design says.', asks.job.id, asks.o.id, null],
    ['nova', `Owner's answer (job ${asks.job.id})`, 'Keep tables as they are.', asks.job.id, asks.o.id, null],
  ]);
  assert.ok(rows.every(m => m.read_at && !filed(m)), 'read already, and not filed');
  assert.ok(!h.mail.unread(asks.expert).some(m => m.kind === 'answer'), 'never delivered again as mail');
  assert.equal(firstAnswer, "The answer to your question:\nNova's decision:\n80, as the design says.\n\nCarry on.", 'its step carries it, as before');
  assert.equal(h.store.step(asks.step.id)!.next_message, "The answer to your question:\nOwner's answer:\nKeep tables as they are.\n\nCarry on.");
  assert.deepEqual(along('nova', asks.expert).filter(it => it.from === 'nova').map(it => it.m.kind), ['objective', 'answer', 'answer']);
});

test("tell_task: Nova → the expert on every path, whether the words are Nova's or Owner's", () => {
  const rows = mailTo(told.expert).filter(m => m.kind !== 'objective');
  assert.deepEqual(rows.map(m => [m.from_addr, m.kind, m.handed_by, m.subject, m.body, !!m.read_at]), [
    // its expert at work: real mail into its running conversation, unread until it reads it
    ['ziad', 'ziad', 'nova', 'Owner, on your task', 'Keep URLs whole too.', false],
    ['nova', 'message', null, 'Nova, on your task', 'And keep code blocks as they are.', false],
    // its expert between turns: the words go back with its step, so the mail is a record, read already
    ['ziad', 'ziad', 'nova', 'Owner, on your task', 'Now the README.', true],
  ]);
  assert.equal(h.mail.unread(told.expert).filter(m => /on your task/.test(m.subject)).length, 2, 'each delivered once, the third with its step');
  assert.ok(!filed(rows[2]), 'the record is not filed');
  assert.equal(backWith, "Owner says, on this task:\nNow the README.\n\nAct on it, commit, and report again.", 'its step carries the words, once');
  // no task open: a follow-up task, handed over as the first one was
  const f = mailTo(followExpert).filter(m => m.kind === 'objective');
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].from_addr, f[0].subject, f[0].job_id, f[0].objective_id, !!f[0].read_at], ['nova', `Objective #${told.o.id}: Shorter lines everywhere`, follow.id, told.o.id, true]);
  assert.match(f[0].body, /This task follows up the objective's earlier work\. Nova says:\nThen the docs\./);
  assert.equal(f[0].body, h.store.steps(follow.id)[0].brief);
  // on the Map: each of them from Nova
  assert.deepEqual(along('nova', told.expert).map(it => [it.from, it.m.kind]), [['nova', 'objective'], ['nova', 'ziad'], ['nova', 'message'], ['nova', 'ziad']]);
  assert.deepEqual(along('nova', followExpert).map(it => [it.from, it.m.kind]), [['nova', 'objective']]);
  assert.equal(line('ziad', told.expert), undefined, 'nothing Nova passed on draws from Owner');
});

test("Owner's own words typed into the thread still go to the expert as his, and the thread shows what Nova passed on", () => {
  const his = mailTo(followExpert).filter(m => m.kind === 'ziad');
  assert.deepEqual(his.map(m => [m.from_addr, m.handed_by, m.body]), [['ziad', null, 'One more thing from me.']]);
  assert.ok(line('ziad', followExpert), 'a line from Owner to the expert, as before');
  const items = threadItems(h, told.o);
  const passed = items.filter(i => i.from === 'nova' && /^Owner, on your task/.test(i.text)).map(i => i.text.split('\n\n')[1]);
  assert.deepEqual(passed, ['Keep URLs whole too.', 'Now the README.'], "Owner's words Nova passed on");
  assert.ok(items.some(i => i.who === 'nova' && i.text === 'Nova, on your task\n\nAnd keep code blocks as they are.'));
  assert.deepEqual(items.filter(i => i.text.includes('One more thing from me.')).map(i => [i.who, i.kind]), [['ziad', 'thread']], 'his own line once, as his chat line');
});

// ---------- expert → Nova ----------
test("the expert's question, report and failed notes reach Nova once, from the harness that delivers them, handed by the expert", () => {
  const toNova = (job: number) => mailTo('nova').filter(m => m.job_id === job).map(m => [m.from_addr, m.kind, m.handed_by]);
  assert.deepEqual(toNova(asks.job.id), [['harness', 'question', asks.expert]]);
  assert.deepEqual(toNova(nothing.job.id), [['harness', 'summary', nothing.expert]]);
  assert.deepEqual(toNova(errored.job.id), [['harness', 'failure', errored.expert]]);
  assert.deepEqual(toNova(failing.job.id), [['harness', 'failure', failing.expert]]);
  // each once, and unread until Nova takes it, as before
  for (const t of [asks, nothing, errored, failing]) assert.equal(h.mail.unread('nova').filter(m => m.job_id === t.job.id).length, 1);
  // what Nova reads still says the harness delivered it, as plain code's
  const q = mailTo('nova').find(m => m.job_id === asks.job.id)!;
  assert.match(Mailbox.render([q]), new RegExp(`^--- mail #${q.id} from harness \\(question\\), job ${asks.job.id}\n`));
});

test('the Map draws them from the expert to Nova, not from the harness, in their families, unread until Nova reads them', () => {
  const back = (t: { expert: string }) => along('nova', t.expert).filter(it => it.from === t.expert).map(it => [it.to, it.m.kind, it.family, it.unread]);
  assert.deepEqual(back(asks), [['nova', 'question', 'needs', true]]);
  assert.deepEqual(back(nothing), [['nova', 'summary', 'work', true]]);
  assert.deepEqual(back(errored), [['nova', 'failure', 'needs', true]]);
  assert.deepEqual(back(failing), [['nova', 'failure', 'needs', true]]);
  assert.deepEqual(along('harness', 'nova').filter(it => expertJobs.has(it.m.job_id)), [], "nothing of an expert's task draws from the harness to Nova");
  // the line's count of what isn't read yet is the real mail alone: the question, not the hand-off and answers recorded
  const e = line('nova', asks.expert);
  assert.deepEqual([e.n, e.unread, e.needsUnread], [4, 1, 1]);
  // the side panel names the expert as the one who asked
  const row = page.run('mapItem')(along('nova', asks.expert).find(it => it.m.kind === 'question')) as El;
  assert.deepEqual(row.querySelectorAll('.row-who').map(w => w.textContent), [page.run('addrName')(asks.expert), 'Nova']);
});

// ---------- an old lead's rows, from before team mode was cut ----------
test("an old lead's mail still draws, read only: Nova → its lead with the objective, and the harness → Nova with its job's failure", () => {
  const m = mailTo('thorn/lead.personal').find(x => x.kind === 'objective')!;
  assert.deepEqual([m.from_addr, m.handed_by, m.read_at], ['nova', null, null], 'its lead never read it');
  assert.deepEqual(along('thorn/lead.personal', 'nova').filter(it => it.m.kind === 'objective').map(it => [it.from, it.unread]), [['nova', false]], 'no lead reads mail now, so none of it waits to be read');
  const node = G.nodes.get('thorn/lead.personal');
  assert.deepEqual([node.kind, node.unread, page.run('mapWritable')(node)], ['lead', 0, false], 'a node of its old mail, which no one writes to');
  assert.match(page.run('mapAbout')(node), /from before team mode was cut: its old mail, read only\./);
  const failed = mailTo('nova').filter(x => x.job_id === thornJob.id);
  assert.deepEqual(failed.map(x => [x.from_addr, x.kind, x.handed_by]), [['harness', 'failure', null]]);
  assert.deepEqual(along('harness', 'nova').filter(it => it.m.job_id === thornJob.id).map(it => [it.from, it.m.kind]), [['harness', 'failure']]);
  assert.equal(h.store.get<{ n: number }>("SELECT count(*) n FROM mail WHERE to_addr LIKE 'thorn/job%'")!.n, 0, 'nothing recorded to a lead\'s team');
  assert.equal(h.mail.unread('thorn/lead.personal').length, 1, 'and its failure told no lead: only Nova');
});
