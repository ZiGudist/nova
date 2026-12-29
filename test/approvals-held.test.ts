// The owner's decisions on a step's approvals all reach it. One made while the step is still at work, or while it waits
// on another approval, or asks its lead something, is kept until the step stops to wait or runs again; several reach it
// in one message. Before, any decision that came while the step wasn't waiting was dropped, so approved commands were
// never run and steps waited on decisions already made. No model runs here: a scripted stand-in plays the step.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-approvals-held-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

function harness() {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-approvals-held-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-approvals-held-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {}; // the tests run the step themselves
  return h;
}

/** A task's expert at work in its conversation, and what its shell asks the owner for: a command, as an approval of that step's. */
async function builder(h: InstanceType<typeof Harness>) {
  const o = await h.objectives.propose({ project: 'demo', title: 'Deps', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  const stepId = h.store.steps(job.id)[0].id;
  h.store.updateStep(stepId, { status: 'running', session_id: 's1' });
  const ask = (command: string) => h.approvals.request({ agent: `demo/job${job.id}/expert`, tool: 'Bash', input: { command }, reason: 'it installs packages', jobId: job.id, stepId });
  // the step's report: it stopped to wait for an approval
  const waits = (approvalId: number) => (h as any).handleReport(job.id, stepId, { sessionId: 's1', text: '', structured: { status: 'waiting_approval', summary: 'waiting', checks: [], approval_id: approvalId }, isError: false, usageLimited: false, costUsd: 0 });
  return { job, stepId, ask, waits };
}

/** The step's runs, scripted: each prompt it was given is kept, and each run ends as `ends` says. */
function runs(h: InstanceType<typeof Harness>, ends: ('waits' | 'error')[], approvalId: () => number) {
  const prompts: string[] = [];
  h.query = ((args: { prompt: string }) => {
    prompts.push(args.prompt);
    const end = ends[prompts.length - 1] ?? 'waits';
    return (async function* () {
      yield end === 'error'
        ? { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: overloaded', session_id: 's1', total_cost_usd: 0 }
        : { type: 'result', subtype: 'success', is_error: false, result: '', session_id: 's1', total_cost_usd: 0, structured_output: { status: 'waiting_approval', summary: 'waiting', checks: [], approval_id: approvalId() } };
    })();
  }) as any;
  return prompts;
}

const approved = (id: number, command: string) => `Owner approved #${id}: \`${command}\`. You may now run that exact command once. Carry on.`;
const rejected = (id: number, command: string) => `Owner rejected #${id}: \`${command}\`. Do not run it. Carry on without it, or report status "blocked" if you can't.`;

test('a decision made while the step is still at work is applied when it stops to ask, and heard once', async () => {
  const h = harness();
  const { stepId, ask, waits } = await builder(h);
  const a = ask('npm install left-pad');
  h.approvals.decide(a.id, true);
  assert.equal(h.store.step(stepId)!.status, 'running', 'it keeps working');
  assert.equal(h.store.step(stepId)!.next_message, null);
  await waits(a.id);
  const s = h.store.step(stepId)!;
  assert.equal(s.status, 'pending', 'it carries on at once: the decision is already made');
  assert.equal(s.next_message, approved(a.id, 'npm install left-pad'));
  // heard once: stopping to wait again waits for a new decision
  h.store.updateStep(stepId, { status: 'running' });
  await waits(a.id);
  assert.equal(h.store.step(stepId)!.status, 'waiting_approval');
});

test('two decisions made while it works reach it together, in one message, when it stops to wait: a yes and a no', async () => {
  const h = harness();
  const { stepId, ask, waits } = await builder(h);
  const a = ask('npm install left-pad'), b = ask('npm run e2e -- --update-snapshots');
  h.approvals.decide(a.id, true);
  h.approvals.decide(b.id, false);
  await waits(b.id);
  const s = h.store.step(stepId)!;
  assert.equal(s.status, 'pending');
  assert.equal(s.next_message, `${approved(a.id, 'npm install left-pad')}\n\n${rejected(b.id, 'npm run e2e -- --update-snapshots')}`);
});

test('a step waiting on two approvals resumes on the first decision, and the second, decided before its run starts, goes with that run', async () => {
  const h = harness();
  const { job, stepId, ask, waits } = await builder(h);
  const a = ask('npm install left-pad'), b = ask('npm install right-pad');
  await waits(b.id);
  assert.equal(h.store.step(stepId)!.status, 'waiting_approval', 'nothing decided yet: it waits');
  h.approvals.decide(a.id, true);
  assert.deepEqual([h.store.step(stepId)!.status, h.store.step(stepId)!.next_message], ['pending', approved(a.id, 'npm install left-pad')], 'the first decision resumes it');
  h.approvals.decide(b.id, true);
  assert.equal(h.store.step(stepId)!.status, 'pending', 'the second is kept, not dropped');
  const prompts = runs(h, ['waits'], () => b.id);
  await (h as any).runStep(job.id, stepId);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0], `${approved(a.id, 'npm install left-pad')}\n\n${approved(b.id, 'npm install right-pad')}`, 'both reach it in its one run');
  assert.equal(h.store.step(stepId)!.status, 'waiting_approval', 'and only once: its next wait waits');
});

test("a decision made while the expert asks Nova goes with Nova's answer, and again after a run that ended in an error", async () => {
  const h = harness();
  const { job, stepId, ask } = await builder(h);
  const a = ask('npm install left-pad');
  h.store.updateStep(stepId, { status: 'question', attempts: 0 });
  h.approvals.decide(a.id, true);
  h.answerStep(stepId, 'Use left-pad.');
  // its first run ends in an error before it reads anything; the next one resumes it
  const prompts = runs(h, ['error', 'waits'], () => a.id);
  await (h as any).runStep(job.id, stepId);
  assert.equal(prompts[0], `The answer to your question:\nUse left-pad.\n\nCarry on.\n\n${approved(a.id, 'npm install left-pad')}`);
  assert.equal(h.store.step(stepId)!.status, 'pending', 'the error is retried');
  await (h as any).runStep(job.id, stepId);
  assert.match(prompts[1], /^Your run ended with an error: API Error: overloaded\nCheck your worktree and continue\.\n\n/);
  assert.ok(prompts[1].endsWith(approved(a.id, 'npm install left-pad')), `the decision again: ${prompts[1]}`);
});

test('a decision for a step that is done or cancelled is not kept for it', async () => {
  const h = harness();
  const { stepId, ask, waits } = await builder(h);
  for (const status of ['done', 'cancelled']) {
    const a = ask(`npm install ${status}-pad`);
    h.store.updateStep(stepId, { status });
    h.approvals.decide(a.id, true);
    h.store.updateStep(stepId, { status: 'running' });
    await waits(a.id);
    assert.equal(h.store.step(stepId)!.status, 'waiting_approval', status);
  }
});
