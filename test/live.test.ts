import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'nova-live-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { liveState, readState, runAgent, STALE_MS, IDLE_MS } = await import('../src/runtime.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'nova-live-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}
const row = (h: InstanceType<typeof Harness>, address: string) => h.store.get<any>('SELECT * FROM agent_state WHERE address = ?', address)!;

test("an agent's state is what its run shows: working, its latest line and tool, then done, failed or waiting on someone", () => {
  const h = setup();
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 't', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  const spec = { address: `demo/job${job}/expert`, role: h.role('expert'), jobId: job, stepId: 3 };
  const live = liveState(h.store, spec);
  live.start();
  assert.deepEqual([row(h, spec.address).state, row(h, spec.address).project, row(h, spec.address).job_id, row(h, spec.address).step_id, row(h, spec.address).role], ['working', 'demo', job, 3, 'expert']);
  live.text('Reading the export code.\n\nThen the tests.');
  live.tool('Bash', { command: 'npm test' });
  // only labelled forms are kept (src/steps.ts): a line said is its first sentence, a tool its step's label, never its input
  assert.deepEqual([row(h, spec.address).line, row(h, spec.address).tool], ['Reading the export code.', 'Running a command']);
  live.end({ isError: false, text: '', structured: { status: 'done', summary: 'Added it', checks: [] } }, false);
  assert.deepEqual([row(h, spec.address).state, row(h, spec.address).tool, row(h, spec.address).line], ['done', null, 'Reading the export code.']);

  live.start();
  assert.equal(row(h, spec.address).line, null, "a new run doesn't show the last run's line as if it were now");
  live.end({ isError: false, text: '', structured: { status: 'question', summary: 's', question: 'Which CSV library?', checks: [] } }, false);
  assert.deepEqual([row(h, spec.address).state, row(h, spec.address).line], ['needs-you', 'Which CSV library?']);
  live.start();
  live.end({ isError: false, text: 'stopped', structured: null }, true);
  assert.equal(row(h, spec.address).state, 'needs-you', 'an approval it asked for that is still pending leaves it waiting on Owner');
  live.start();
  live.end({ isError: true, text: 'Agent crashed\nbadly', structured: null }, false);
  assert.deepEqual([row(h, spec.address).state, row(h, spec.address).line], ['failed', 'Agent crashed badly']);
});

test('the read side ages what it was told: working with no sign of life for 15 minutes is stale, done for 30 is idle', () => {
  const now = Date.now();
  assert.equal(readState({ state: 'working', updated_at: now - STALE_MS + 1000 }, now), 'working');
  assert.equal(readState({ state: 'working', updated_at: now - STALE_MS - 1000 }, now), 'stale');
  assert.equal(readState({ state: 'done', updated_at: now - IDLE_MS + 1000 }, now), 'done');
  assert.equal(readState({ state: 'done', updated_at: now - IDLE_MS - 1000 }, now), 'idle');
  assert.equal(readState({ state: 'failed', updated_at: now - 3 * IDLE_MS }, now), 'failed', 'a failure stays one');
  assert.equal(readState({ state: 'needs-you', updated_at: now - 3 * IDLE_MS }, now), 'needs-you');
});

test('a run that never starts is recorded as failed, and a restart leaves no agent claiming to work', async () => {
  const h = setup();
  await runAgent(h, { address: 'nova', role: h.role('nova'), account: 'personal', cwd: home, prompt: 'hi', readRoots: [] });
  assert.deepEqual([row(h, 'nova').state, row(h, 'nova').line], ['failed', 'Agents are switched off here (NOVA_NO_AGENTS).']);

  h.store.agentState('demo/lead.personal', { role: 'lead', state: 'working', tool: 'Read a.txt' });
  h.store.agentState('demo/job1/old', { role: 'builder', state: 'done' });
  h.store.run("UPDATE agent_state SET updated_at = ? WHERE address = 'demo/job1/old'", Date.now() - 8 * 24 * 3600_000);
  h.recover();
  assert.deepEqual([row(h, 'demo/lead.personal').state, row(h, 'demo/lead.personal').tool], ['stale', null]);
  assert.equal(h.store.get('SELECT 1 FROM agent_state WHERE address = ?', 'demo/job1/old'), undefined, 'rows untouched for a week go');
});

test('a step the harness leaves waiting on Nova shows as needing someone, with why', async () => {
  const h = setup();
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 't', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.addStep(job, { key: 'expert', title: 'b', role: 'expert', brief: 'x' });
  const step = h.store.steps(job)[0];
  h.store.updateStep(step.id, { status: 'running', attempts: 2, session_id: 's' });
  h.store.agentState(`demo/job${job}/expert`, { role: 'expert', state: 'failed' });
  await (h as any).handleReport(job, step.id, { sessionId: 's', text: 'the model went away', structured: null, isError: true, usageLimited: false, costUsd: 0 });
  assert.equal(h.store.step(step.id)!.status, 'blocked');
  assert.deepEqual([row(h, `demo/job${job}/expert`).state, row(h, `demo/job${job}/expert`).line], ['needs-you', 'Stopped with an error; Nova decides: the model went away']);
  assert.match(h.mail.unread('nova').at(-1)!.body, /answer_task \(step \d+\) to have it try again with your answer/, 'and Nova hears how to answer it');
});

test("each job keeps one line on what is happening now: the harness writes it at every phase change, its steps at checkpoints", async () => {
  const h = setup();
  const { workerTools } = await import('../src/tools.ts');
  const { taskList } = await import('../src/tasks.ts');
  const lines = (job: number) => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'status' AND job_id = ? ORDER BY id", job).map(e => e.text);
  const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  h.store.addTask({ kind: 'work', project: 'demo', title: o.title, objective_id: o.id });
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id)!;
  assert.deepEqual(lines(job.id), ['getting ready', 'the expert is at work']);
  const [expert] = h.store.steps(job.id);
  h.store.updateStep(expert.id, { status: 'running' });
  h.store.updateStep(expert.id, { status: 'question' });
  assert.equal(h.store.job(job.id)!.status_line, 'the expert asks Nova');
  h.answerStep(expert.id, 'yes');
  assert.equal(h.store.job(job.id)!.status_line, 'the expert is at work');
  assert.equal(taskList(h)[0].status, `job ${job.id}: the expert is at work`, "Owner's tasks read the same line");

  // a step's own line holds until the next phase change; one line, at most 120 characters
  const call = async (list: any[], name: string, args: object) => { const r = await list.find((t: any) => t.name === name)!.handler(args, {}); return { text: r.content[0].text as string, error: !!r.isError }; };
  const mine = workerTools(h, { address: `demo/job${job.id}/expert`, jobId: job.id });
  assert.match((await call(mine, 'set_status', { text: 'x'.repeat(121) })).text, /120 characters; this is 121/);
  assert.match((await call(mine, 'set_status', { text: 'two\nlines' })).text, /One line only/);
  await call(mine, 'set_status', { text: 'found the off-by-one in the header row' });
  assert.equal(h.store.job(job.id)!.status_line, 'expert: found the off-by-one in the header row');
  h.store.updateStep(expert.id, { status: 'done' });

  for (const [phase, words] of [['verify', 'checks running'], ['review', 'in review'], ['publish', 'opening the pull request']]) {
    h.store.updateJob(job.id, { phase });
    assert.equal(h.store.job(job.id)!.status_line, words);
  }
  h.store.updateJob(job.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/o/r/pull/7' });
  assert.equal(h.store.job(job.id)!.status_line, 'pull request open, waiting for your merge');
  assert.match((await call(mine, 'set_status', { text: 'late' })).text, /is done/);

  const broken = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'b', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(broken, { phase: 'prepare' });
  h.store.updateJob(broken, { status: 'failed', result: 'Could not prepare the job worktree: git fetch failed\nmore detail' });
  assert.equal(h.store.job(broken)!.status_line, 'failed while preparing: Could not prepare the job worktree: git fetch failed');
  h.store.updateJob(broken, { status: 'waiting', result: 'Personal is at its usage limit' });
  assert.equal(h.store.job(broken)!.status_line, 'waiting for room: Personal is at its usage limit');
});
