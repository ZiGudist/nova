import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { deepOnly } from './quick-turns.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'nova-chat-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { liveState } = await import('../src/runtime.ts');
const { novaTools } = await import('../src/tools.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type Step = import('../src/steps.ts').Step;

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-chat-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}
function setup() {
  const project = repo();
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] }, other: { label: 'Other', path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  const last = (who: string) => h.store.get<any>('SELECT * FROM chat WHERE who = ? ORDER BY id DESC LIMIT 1', who)!;
  return { h, nova, last };
}
/**
 * What the runtime does with a run's steps (runtime.ts), for a test that stands in for the run: the agent's row starts
 * afresh, then each step is kept there and announced.
 */
function runSteps(h: InstanceType<typeof Harness>, spec: RunSpec) {
  const live = liveState(h.store, spec);
  live.start();
  return (s: Step) => { live.step(s); spec.onStep?.(s); };
}

test('system lines carry the project and task they come from', async () => {
  const { h, last } = setup();
  const o = await h.objectives.propose({ project: 'demo', title: 'Add CSV export', objective: 'x', done_when: ['d'] });
  assert.deepEqual([last('system').project, last('system').objective_id, last('system').account], ['demo', o.id, 'personal']);
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Fix it', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'summary', project: 'demo', jobId: job, subject: 'Job started', body: 'b' });
  assert.deepEqual([last('system').text, last('system').project, last('system').job_id], ['demo/lead.personal: Job started', 'demo', job]);
});

test("Owner's words and Nova's quick replies say what they are about", async () => {
  const { h, nova, last } = setup();
  const job = h.store.createJob({ project: 'other', account: 'personal', lead: 'other/lead.personal', title: 'Tidy', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  assert.deepEqual(nova.aboutWords(`how is job ${job} going?`), { project: 'other', jobId: job, account: 'personal' });
  assert.deepEqual(nova.aboutWords('anything new on Demo?'), { project: 'demo' });
  assert.deepEqual(nova.aboutWords('demo or other, which first?'), {}, 'two projects named: no guess');

  const o = await h.objectives.propose({ project: 'demo', title: 'Add CSV export', objective: 'x', done_when: ['d'] });
  await nova.hear('go');
  assert.match(last('nova').text, /^Started objective/);
  assert.deepEqual([last('nova').project, last('nova').objective_id], ['demo', o.id]);
  assert.deepEqual([last('ziad').text, last('ziad').project, last('ziad').objective_id], ['go', 'demo', o.id], "Owner's go takes the context of what it started");
});

test("Nova's reply is about what it acted on in that turn, and Owner's message takes the same context", async () => {
  const { h, nova, last } = setup();
  const job = h.store.createJob({ project: 'other', account: 'personal', lead: 'other/lead.personal', title: 'Tidy the docs', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  // a turn that looks at the job with a tool, as the model would
  nova.runAgent = async spec => {
    const status = spec.tools!.find(t => t.name === 'job_status')!;
    await status.handler({ job_id: job } as any, {});
    return { sessionId: 's', text: 'It is in review.', structured: null, isError: false, usageLimited: false, costUsd: 0 };
  };
  await nova.hear('where are we with the docs?');
  for (let i = 0; i < 50 && nova.thinking; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual([last('nova').text, last('nova').project, last('nova').job_id], ['It is in review.', 'other', job]);
  assert.deepEqual([last('ziad').project, last('ziad').job_id], ['other', job]);

  // a turn without tools: the reply takes what Owner named
  nova.runAgent = async () => ({ sessionId: 's', text: 'Nothing new there.', structured: null, isError: false, usageLimited: false, costUsd: 0 });
  await nova.hear('anything new on Demo?');
  for (let i = 0; i < 50 && nova.thinking; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual([last('nova').text, last('nova').project, last('nova').job_id], ['Nothing new there.', 'demo', null]);

  // and nothing named, nothing acted on: no context at all, rather than a guess
  await nova.hear('good morning');
  for (let i = 0; i < 50 && nova.thinking; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(last('nova').project, null);
});

test('Nova has no shell and starts no look-up or errand agent: it reads, and looks things up and uses the connectors itself', () => {
  const { h } = setup();
  assert.deepEqual(h.role('nova').tools, ['Read', 'Grep', 'Glob', 'TodoWrite', 'WebFetch', 'WebSearch']);
  const names = novaTools(h, {}).map(t => t.name);
  for (const t of ['github', 'connector', 'linear_update', 'artifact']) assert.ok(names.includes(t), t);
  for (const t of ['research', 'use_connectors']) assert.ok(!names.includes(t), `${t} is gone`);
  for (const r of ['lookup', 'errand']) assert.equal(h.roles.get(r), undefined, `no ${r} card`);
});

// up to 20 s, and only while Nova thinks: a turn that hands work over runs real git, which takes seconds on a busy machine
const settle = async (nova: { thinking: boolean }) => { for (let i = 0; i < 2000 && nova.thinking; i++) await new Promise(r => setTimeout(r, 10)); };
const reply = (text: string) => ({ sessionId: 's', text, structured: null, isError: false, usageLimited: false, costUsd: 0 });

test("Nova's options are buttons under its reply, and a pressed button comes back as Owner's answer to that question", async () => {
  const { h, nova, last } = setup();
  const prompts: string[] = [];
  nova.runAgent = async spec => {
    prompts.push(spec.prompt);
    if (prompts.length > 1) return reply('Going with Postgres.');
    const offer = spec.tools!.find(t => t.name === 'offer_choices')!;
    const bad = await offer.handler({ question: 'Which store?', options: [{ label: 'Same' }, { label: 'same' }] } as any, {});
    assert.equal((bad as any).isError, true, 'two options with one label are refused');
    await offer.handler({ question: 'Which store for the exports?', options: [{ label: 'Postgres', description: 'what Demo already runs' }, { label: 'S3 files' }], recommended: true } as any, {});
    return reply('Two ways to keep the exports; Postgres is simpler.');
  };
  await nova.hear('where should demo keep the CSV exports?');
  await settle(nova);
  const asked = last('nova');
  assert.equal(asked.text, 'Two ways to keep the exports; Postgres is simpler.');
  assert.deepEqual(JSON.parse(asked.choices), { question: 'Which store for the exports?', options: [{ label: 'Postgres', description: 'what Demo already runs' }, { label: 'S3 files' }], recommended: true });

  // the press is his reply, in the chat as his words and to Nova with the question it answers
  assert.deepEqual(h.store.choose(asked.id, 'Postgres')?.question, 'Which store for the exports?');
  await nova.hear('Postgres', { answering: 'Which store for the exports?' });
  await settle(nova);
  assert.equal(last('ziad').text, 'Postgres');
  assert.match(prompts[1], /Owner: \(answering your question "Which store for the exports\?"\) Postgres/);
  assert.equal(h.store.get<any>('SELECT chosen FROM chat WHERE id = ?', asked.id).chosen, 'Postgres');
  assert.equal(h.store.choose(asked.id, 'S3 files'), null, 'a question is answered once');
  assert.equal(h.store.choose(last('ziad').id, 'x'), null, 'a line without buttons takes no answer');

  // a "Yes" pressed under Nova's question answers it, even with work waiting for Start: it starts nothing
  const waiting = await h.objectives.propose({ project: 'demo', title: 'Add CSV export', objective: 'x', done_when: ['d'] });
  await nova.hear('Yes', { answering: 'Keep the old exports too?' });
  await settle(nova);
  assert.equal(h.objectives.get(waiting.id)!.status, 'waiting');
  assert.match(prompts.at(-1)!, /Owner: \(answering your question "Keep the old exports too\?"\) Yes/);

  // with nothing else to say, the question itself carries the buttons
  nova.runAgent = async spec => { await spec.tools!.find(t => t.name === 'offer_choices')!.handler({ question: 'Demo or Other first?', options: [{ label: 'Demo' }, { label: 'Other' }] } as any, {}); return reply('SILENT'); };
  await nova.hear('fix the flaky test');
  await settle(nova);
  assert.deepEqual([last('nova').text, JSON.parse(last('nova').choices).recommended], ['Demo or Other first?', false]);
});

test("each hand-over becomes one of Owner's tasks, in his words, under its project, and its state follows the work", async () => {
  const { h, nova } = setup();
  const { taskList } = await import('../src/tasks.ts');
  nova.runAgent = deepOnly(async spec => {
    if (!spec.prompt.includes('Owner:')) return reply('SILENT');
    const call = (name: string, a: object) => spec.tools!.find(t => t.name === name)!.handler(a as any, {});
    if (spec.prompt.includes('export')) await call('give_objective', { project: 'demo', title: 'Add CSV export', objective: 'x', done_when: ['d'] });
    return reply('Handed over.');
  });
  await nova.hear('add a CSV export to demo');
  await settle(nova);
  // a look-up from before Nova looked things up itself still shows what became of it
  h.store.finishTask(h.store.addTask({ kind: 'lookup', project: 'other', title: 'When did hooks arrive?', words: 'when did hooks arrive? for other' }), 'answered');

  let [lookup, work] = taskList(h);
  assert.deepEqual([work.kind, work.project, work.title, work.words, work.state, work.status], ['work', 'demo', 'Add CSV export', 'add a CSV export to demo', 'waiting', 'waits for your Start']);
  assert.deepEqual([lookup.kind, lookup.project, lookup.state, lookup.status], ['lookup', 'other', 'done', 'answered']);

  // started, its job runs, then opens a pull request
  h.objectives.start(work.objectiveId!, 'Owner', false);
  [, work] = taskList(h);
  assert.equal(work.state, 'running');
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'CSV export', brief: { goal: 'g', done_when: ['d'] }, kind: 'team', objectiveId: work.objectiveId! });
  h.store.updateJob(job, { status: 'running', phase: 'review' });
  [, work] = taskList(h);
  assert.deepEqual([work.state, work.status, work.jobId], ['running', `job ${job}: in review`, job]);
  h.store.updateJob(job, { status: 'done', pr_url: 'https://github.com/o/r/pull/7' });
  [, work] = taskList(h);
  assert.deepEqual([work.state, work.status, work.prUrl], ['done', 'pull request opened', 'https://github.com/o/r/pull/7']);
});

test("while Nova works its steps show live, then fold into its reply with how long it worked", async () => {
  const { h, nova, last } = setup();
  const { reportSteps } = await import('../src/steps.ts');
  const { parseRole } = await import('../src/roles.ts');
  const { readFileSync } = await import('node:fs');
  const card = parseRole(readFileSync(new URL('../roles/nova.md', import.meta.url), 'utf8'));
  const announced: number[] = [];
  h.store.on('changed', (what: string) => { if (what === 'nova') announced.push(Date.now()); });
  let go!: () => void;
  const gate = new Promise<void>(r => (go = r));
  let seen: any;
  nova.runAgent = async spec => {
    seen = spec;
    // what the runtime does with each message from the model: a thinking summary, then a tool call and its long result
    const step = runSteps(h, spec);
    reportSteps({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '**Looking at job 3**\n\nIt may be stuck in review.' }] } }, step);
    reportSteps({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'mcp__nova__job_status', input: { job_id: 3 } }] } }, step);
    reportSteps({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'x'.repeat(10_000) }] } }, step);
    await gate;
    return reply('Job 3 is in review.');
  };
  const t0 = Date.now();
  await nova.hear('how is job 3?');
  for (let i = 0; i < 100 && !announced.length; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(announced.length && announced[0] - t0 < 1_000, 'the pages hear of the first step within a second');
  assert.ok(nova.thinking);
  assert.ok(nova.live && nova.live.since >= t0);
  assert.deepEqual(nova.live!.steps.map(s => [s.kind, s.label]), [['thought', 'Looking at job 3'], ['step', 'Checking job 3']]);
  assert.deepEqual(nova.live, h.store.agentSteps('nova'), "live is agent_state's nova row: when its run started, and its steps");
  // summarized thinking, with the model and effort of Nova's role card
  assert.deepEqual(seen.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual([seen.role.model, seen.role.effort], [card.model, card.effort]);
  await new Promise(r => setTimeout(r, 30));
  go();
  await settle(nova);
  assert.equal(nova.live, null);
  const row = last('nova');
  assert.equal(row.text, 'Job 3 is in review.');
  assert.deepEqual(JSON.parse(row.steps).map((s: any) => s.label), ['Looking at job 3', 'Checking job 3']);
  assert.deepEqual(JSON.parse(row.steps), h.store.agentSteps('nova')!.steps, 'the reply carries the steps the nova row held');
  assert.ok(row.worked_ms >= 30 && row.worked_ms < 5_000, String(row.worked_ms));
  assert.equal(last('ziad').steps, null, "Owner's own line carries no steps");
});

test('a turn without a reply stores no steps, and a failed turn ends its live steps too', async () => {
  const { h, nova, last } = setup();
  const step = (spec: any) => runSteps(h, spec)({ at: Date.now(), kind: 'step', label: 'Reading its mail' });
  nova.runAgent = async spec => { step(spec); return reply('SILENT'); };
  await nova.hear('ok');
  await settle(nova);
  assert.equal(h.store.get<any>("SELECT count(*) n FROM chat WHERE who = 'nova'").n, 0);
  assert.equal(h.store.get<any>('SELECT count(*) n FROM chat WHERE steps IS NOT NULL OR worked_ms IS NOT NULL').n, 0);
  assert.equal(nova.live, null);

  nova.runAgent = async spec => { step(spec); return { ...reply('boom'), isError: true }; };
  await nova.hear('again');
  await settle(nova);
  assert.match(last('system').text, /Nova hit an error/);
  assert.equal(last('system').steps, null);
  assert.equal(nova.live, null);

  // a question asked only with buttons is the reply, and carries the steps
  nova.runAgent = async spec => { step(spec); await spec.tools!.find(t => t.name === 'offer_choices')!.handler({ question: 'Demo or Other?', options: [{ label: 'Demo' }, { label: 'Other' }] } as any, {}); return reply('SILENT'); };
  await nova.hear('fix the flaky test');
  await settle(nova);
  assert.equal(last('nova').text, 'Demo or Other?');
  assert.deepEqual(JSON.parse(last('nova').steps).map((s: any) => s.label), ['Reading its mail']);
});

test('a burst of steps costs the turn nothing: a few announcements, and at most MAX_STEPS kept', async () => {
  const { h, nova, last } = setup();
  const { MAX_STEPS, ANNOUNCE_MS } = await import('../src/nova.ts');
  let announced = 0;
  h.store.on('changed', (what: string) => { if (what === 'nova') announced++; });
  let took = 0;
  nova.runAgent = async spec => {
    const step = runSteps(h, spec);
    const t = performance.now();
    for (let i = 0; i < 2_000; i++) step({ at: Date.now(), kind: 'step', label: `Reading file ${i}` });
    took = performance.now() - t;
    await new Promise(r => setTimeout(r, ANNOUNCE_MS * 3));
    return reply('Read them all.');
  };
  await nova.hear('read everything');
  await settle(nova);
  assert.ok(took < 100, `2000 steps took ${took} ms`);
  assert.ok(announced >= 2 && announced <= 6, `${announced} announcements`);
  const steps = JSON.parse(last('nova').steps);
  assert.equal(steps.length, MAX_STEPS);
  assert.equal(steps[0].label, 'Reading file 0');
  assert.deepEqual(steps, h.store.agentSteps('nova')!.steps, 'agent_state kept the same MAX_STEPS');
});

test("an older database gets the reply's steps columns", async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(mkdtempSync(join(tmpdir(), 'nova-chat-db-')), 'nova.db');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE chat (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL)');
  old.exec("INSERT INTO chat (at, who, text) VALUES (1, 'nova', 'hello')");
  old.close();
  const store = new Store(file);
  const cols = store.all<{ name: string }>('PRAGMA table_info(chat)').map(c => c.name);
  assert.ok(cols.includes('steps') && cols.includes('worked_ms'));
  assert.deepEqual({ ...store.get<any>('SELECT steps, worked_ms FROM chat WHERE id = 1') }, { steps: null, worked_ms: null });
  const id = store.say('nova', 'done', {}, 'reply', { steps: [{ at: 1, kind: 'step', label: 'Checking job 3' }], workedMs: 1234.4 });
  assert.deepEqual({ ...store.get<any>('SELECT steps, worked_ms FROM chat WHERE id = ?', id) }, { steps: '[{"at":1,"kind":"step","label":"Checking job 3"}]', worked_ms: 1234 });
  store.db.close();
});
