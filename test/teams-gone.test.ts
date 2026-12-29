// Team mode is gone: every project is worked by experts. A config that still says "mode": "teams" loads all the same and
// runs as experts, and Settings says teams mode is gone. What team mode left behind in the database (a lead's objectives,
// its team jobs and quick fixes, its mail, its sessions and its agent_state rows) still reads everywhere it shows, and
// nothing of it runs again: no lead wakes, and an old job still open ends at the next start instead of running steps whose
// roles have no cards.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-teams-gone-'));
process.env.NOVA_HOME = home;
const { goneSettings, parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { board } = await import('../src/board.ts');
const { taskList } = await import('../src/tasks.ts');
const { streamRows, threadItems } = await import('../src/thread.ts');
const { novaTools } = await import('../src/tools.ts');
const { loadToken, startServer } = await import('../src/server.ts');
type H = InstanceType<typeof Harness>;

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-teams-gone-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}
/** A config as the owner's could still be: one project on teams mode, one saying experts, one saying nothing. */
const raw = (project: string) => ({
  novaAccount: 'personal', accounts: { personal: { label: 'Personal' } },
  projects: { old: { label: 'Old', path: project, accounts: ['personal'], mode: 'teams' }, said: { path: project, accounts: ['personal'], mode: 'experts' }, plain: { path: project, accounts: ['personal'] } },
});
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

test('a config that still says teams loads, and every project in it is worked by experts', () => {
  const cfg = parseConfig(raw(repo()));
  assert.deepEqual(Object.values(cfg.projects).map(p => p.mode), ['experts', 'experts', 'experts']);
  assert.throws(() => parseConfig({ ...raw('/x'), projects: { odd: { path: '/x', accounts: ['personal'], mode: 'lead' } } }), /projects\.odd\.mode/, 'anything but the two old values is still refused');
  // what Settings says about it, and only about the project that says teams
  assert.deepEqual(goneSettings(raw('/x')), ['old: teams mode is gone, so it is worked by experts, one per task. Its "mode": "teams" no longer does anything; you can take it out.']);
  assert.deepEqual(goneSettings({ projects: { a: { mode: 'experts' } } }), []);
  assert.deepEqual(goneSettings(null), []);
});

test("an objective on a project whose config says teams starts one expert's task, and no lead hears of it", async () => {
  const h = new Harness(parseConfig(raw(repo())), new Store(':memory:'));
  (h as any).tick = async () => {};
  const o = await h.objectives.propose({ project: 'old', title: 'Wrap lines', objective: 'Wrap the long lines', done_when: ['no line over 80'] });
  assert.equal(o.lead, 'nova');
  assert.match(h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'system'").at(-1)!.text, /, for an expert on Personal\./);
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the objective's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id)!;
  assert.deepEqual([job.kind, job.lead], ['expert', 'nova']);
  assert.deepEqual(h.store.steps(job.id).map(s => [s.key, s.role]), [['expert', 'expert']]);
  assert.equal(h.objectives.get(o.id)!.lead, 'nova');
  assert.equal(h.store.all("SELECT 1 FROM mail WHERE to_addr LIKE '%/lead.%'").length, 0, 'no lead hears of it');
});

test('Settings saves a config that still says teams, and says teams mode is gone', async () => {
  const project = repo();
  const file = join(mkdtempSync(join(tmpdir(), 'nova-teams-gone-cfg-')), 'nova.config.json');
  writeFileSync(file, JSON.stringify(raw(project)));
  process.env.NOVA_CONFIG = file;
  try {
    const { Settings } = await import('../src/settings.ts');
    const h = new Harness(parseConfig(raw(project)), new Store(':memory:'));
    const r = new Settings(h).save(raw(project));
    assert.equal(r.ok, true);
    assert.ok(r.warnings.includes('old: teams mode is gone, so it is worked by experts, one per task. Its "mode": "teams" no longer does anything; you can take it out.'), r.warnings.join('\n'));
    assert.ok(!r.warnings.some(w => w.startsWith('said:') || w.startsWith('plain:')));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).projects.old.mode, 'teams', "the owner's file is left as they wrote it");
    assert.equal(h.cfg.projects.old.mode, 'experts');
  } finally { delete process.env.NOVA_CONFIG; }
});

// ---------- what team mode left in the database ----------

/** A Nova whose database holds what team mode left: a lead's objective with a team job, a quick fix, its mail and its rows. */
function leftovers() {
  const project = repo();
  const h = new Harness(parseConfig(raw(project)), new Store(':memory:'));
  (h as any).tick = async () => {};
  const lead = 'old/lead.personal';
  const objective = (title: string, status = 'started') => Number(h.store.run('INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, why, done_when, status, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    Date.now() - 3 * 86400_000, 'old', null, 'main', 'personal', lead, title, `The objective of ${title}.`, null, JSON.stringify(['it works']), status, Date.now() - 3 * 86400_000).lastInsertRowid);
  // a team job still at work, its researcher waiting to run and its builder done; a quick fix whose hands wait; one that ended
  const o = objective('CSV export');
  const team = h.store.createJob({ project: 'old', account: 'personal', lead, title: 'Export route', brief: { goal: 'g', done_when: ['d'] }, kind: 'team', objectiveId: o });
  h.store.addStep(team, { key: 'research', title: 'Find the writer', role: 'researcher', brief: 'b' });
  h.store.addStep(team, { key: 'build', title: 'Build the route', role: 'builder', brief: 'b', depends_on: ['research'] });
  h.store.updateJob(team, { phase: 'team', status: 'running', status_line: '0 of 2 steps done' });
  h.store.post(team, lead, 'plan', 'Export route\n\nSteps:\n- research (researcher)\n- build (builder)');
  const quick = h.store.createJob({ project: 'old', account: 'personal', lead, title: 'Typo', brief: { goal: 'g', done_when: ['d'] }, kind: 'quick', objectiveId: o });
  h.store.addStep(quick, { key: 'hands', title: 'Fix the typo', role: 'hands', brief: 'b' });
  h.store.updateJob(quick, { phase: 'signoff', status: 'running' });
  const ended = h.store.createJob({ project: 'old', account: 'personal', lead, title: 'Old work', brief: { goal: 'g', done_when: ['d'] }, kind: 'team', objectiveId: o });
  h.store.updateJob(ended, { status: 'done', phase: 'done', pr_url: 'https://github.com/o/r/pull/3' });
  h.mail.send({ from: 'nova', to: lead, kind: 'objective', project: 'old', objectiveId: o, subject: 'CSV export', body: `Objective #${o}, started by Owner.` });
  h.mail.send({ from: lead, to: 'nova', kind: 'summary', project: 'old', jobId: team, subject: 'Job planned with two steps', body: 'b' });
  h.mail.send({ from: `old/job${team}/build`, to: lead, kind: 'question', project: 'old', jobId: team, subject: 'Which CSV library?', body: 'b' });
  h.store.saveSession(lead, 'lead', 'old', 'personal', 'sess-lead');
  h.store.agentState(lead, { project: 'old', role: 'lead', state: 'working', line: 'Planning the export.', tool: 'Running a command' });
  // an objective handed to the lead that never got a job, and one the lead was still to plan when the owner started it
  const unplanned = objective('Never planned');
  return { h, project, lead, o, team, quick, ended, unplanned };
}

test("at the next start an old team job or quick fix still open ends, cancelled, and no step of a role with no card runs", async () => {
  const { h, team, quick, ended } = leftovers();
  const expert = h.store.createJob({ project: 'old', account: 'personal', lead: 'nova', title: 'An expert at work', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.addStep(expert, { key: 'expert', title: 'e', role: 'expert', brief: 'b' });
  h.store.updateJob(expert, { phase: 'team', status: 'running' });
  h.recover();
  for (const id of [team, quick]) {
    const j = h.store.job(id)!;
    assert.equal(j.status, 'cancelled', j.title);
    assert.match(j.result!, /^Cancelled by Nova, as team mode is gone and no lead runs its jobs any more/);
    assert.ok(h.store.steps(id).every(s => s.status === 'cancelled' || s.status === 'done'), `${j.title}: its open steps are cancelled`);
  }
  assert.equal(h.store.job(ended)!.status, 'done', 'a job that ended is left as it is');
  assert.equal(h.store.job(expert)!.status, 'running', "an expert's task goes on");
  // the real scheduler, with no agents: nothing of the old jobs is started, and it does not throw on their roles
  delete (h as any).tick;
  h.accounts.save('personal', { fiveHour: 0.1, sevenDay: 0.1, fiveHourResets: null, sevenDayResets: null, status: 'allowed', at: Date.now() } as any);
  const started: number[] = [];
  (h as any).runStep = async (_job: number, step: number) => { started.push(step); };
  await h.tick();
  assert.deepEqual(started, [h.store.steps(expert)[0].id], "only the expert's step runs");
  assert.equal(h.store.all("SELECT 1 FROM mail WHERE to_addr LIKE '%/lead.%' AND read_at IS NULL AND from_addr = 'harness'").length, 0, 'no lead is told anything');
});

test("what team mode left still reads: the board, the tasks, the streams, its thread and Nova's own view, with no lead woken", async () => {
  const { h, lead, o, team, quick, unplanned } = leftovers();
  h.recover();
  const card = board(h).find(c => c.objectiveId === o)!;
  assert.deepEqual(card.jobs.map(j => [j.kind, j.status]), [['team', 'cancelled'], ['quick', 'cancelled'], ['team', 'done']]);
  assert.deepEqual(card.jobs[0].steps.map(s => [s.key, s.status]), [['research', 'cancelled'], ['build', 'cancelled']]);
  assert.equal(board(h).find(c => c.objectiveId === unplanned)!.statusLine, "a lead's, from before team mode was cut: no lead plans it any more");
  const tasks = taskList(h);
  assert.ok(tasks.every(t => typeof t.status === 'string'));
  const items = threadItems(h, h.objectives.get(o)!);
  const who = (subject: string) => items.find(i => i.text.includes(subject))?.who;
  assert.equal(who('Job planned with two steps'), 'lead', "the lead's mail reads as the lead's");
  assert.equal(who('Which CSV library?'), 'step', "its builder's, as its team's");
  assert.equal(who('Steps:'), 'lead', 'its plan, on the job board');
  assert.ok(items.some(i => i.kind === 'status' && /cancelled by Nova, as team mode is gone/.test(i.text)), "the thread says why its jobs ended");
  assert.ok(streamRows(h).some(r => r.id === o));
  const nova = new Nova(h);
  const status = nova.status();
  assert.doesNotMatch(status, /In a turn right now/);
  assert.match(nova.threadStatus(h.objectives.get(o)!), new RegExp(`a lead's \\(${lead.replace('.', '\\.')}\\), from before team mode was cut`));
  // the old lead's agent_state row is no longer at work, and its session and mail stay to read
  assert.equal(h.store.get<{ state: string }>('SELECT state FROM agent_state WHERE address = ?', lead)!.state, 'stale');
  assert.equal(h.store.sessionId(lead), 'sess-lead');
  void quick; void team;
});

test("a lead's objective that never got a job ends a day after it started, saying why; one with work keeps it until that ends", async () => {
  const { h, o, unplanned } = leftovers();
  h.recover();
  h.objectives.lapse('old');
  const gone = h.objectives.get(unplanned)!;
  assert.deepEqual([gone.status, gone.stopped_why], ['stopped', "it was a lead's, from before team mode was cut, and no lead ever planned a job for it"]);
  assert.match(h.objectives.told(gone), /ended with no pull request: it was a lead's, from before team mode was cut/);
  assert.equal(h.objectives.get(o)!.status, 'started', 'its jobs were cancelled just now: it waits its day, as any');
  assert.equal(h.store.all("SELECT 1 FROM mail WHERE to_addr LIKE '%/lead.%' AND subject LIKE '%ended%'").length, 0, 'and no lead is mailed about it');
});

test("no one talks to an old lead now: the thread's words, Nova's tools and the Map's mail all refuse it, and nothing wakes it", async () => {
  const { h, lead, o } = leftovers();
  const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  const nova = new Nova(h);
  const server = startServer(h, nova, {} as any, port);
  await new Promise(resolve => server.once('listening', resolve));
  after(() => { server.close(); server.closeAllConnections(); });
  const token = loadToken(home);
  const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { 'x-nova-token': token, 'content-type': 'application/json' } });
  const unread = h.mail.unread(lead).length;

  // his words in its thread: refused, saying why and where they go instead
  const said = await api(`/api/objectives/${o}/say`, { method: 'POST', body: JSON.stringify({ text: 'Use the existing CSV writer.' }) });
  assert.equal(said.status, 409);
  assert.match((await said.json() as any).error, /was a lead's, from before team mode was cut, and no lead runs any more\. Ask Nova for more work on it/);
  // the Map's and Activity's composer
  const mailed = await api('/api/mail', { method: 'POST', body: JSON.stringify({ to: lead, subject: 's', body: 'b' }) });
  assert.equal(mailed.status, 400);
  assert.match((await mailed.json() as any).error, /team mode is gone, and no lead reads its mail/);
  // the lead layer's routes are gone, and the state carries no lead turns
  assert.equal((await api(`/api/leads/${encodeURIComponent(lead)}/teams`)).status, 404);
  const state = await (await api('/api/state')).json() as any;
  assert.ok(!('leadsBusy' in state));
  assert.ok(state.projects.every((p: any) => !('mode' in p)));
  assert.equal(h.mail.unread(lead).length, unread, 'no new mail reached it');

  // Nova's tools: no send_mail or answer_lead, and tell_task refuses an old lead's objective with what to do instead
  const tools = novaTools(h, {} as any);
  assert.deepEqual(tools.filter(t => ['send_mail', 'answer_lead', 'plan_job', 'quick_fix', 'add_steps'].includes(t.name)), []);
  const r = await tools.find(t => t.name === 'tell_task')!.handler({ objective_id: o, words: 'more' } as any, {}) as { content: { text: string }[]; isError?: boolean };
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /was a lead's, from before team mode was cut.*give_objective, with pr_number/);
});

test("no role card of team mode's is left, and no agent of the experts' path loads one", () => {
  const { h } = leftovers();
  for (const gone of ['lead', 'researcher', 'writer', 'operator', 'hands']) assert.equal(h.roles.get(gone), undefined, gone);
  for (const kept of ['expert', 'nova']) assert.ok(h.roles.get(kept), kept);
  // the expert tests and reviews its own work, and plain code watches the pull requests: no tester, builder, reviewer or watcher
  for (const gone of ['tester', 'builder', 'reviewer', 'watcher']) assert.equal(h.roles.get(gone), undefined, gone);
});
