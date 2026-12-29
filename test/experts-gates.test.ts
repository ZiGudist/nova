// One agent per task: its expert does the work and tests it, verify re-runs its checks, a critic reads its change and
// runs the app, at most twice (test/critic.test.ts), and its pull request opens. No tester attacks it. A job an update finds waiting for a review
// goes on to publish, and an attack an update finds still waiting to start is cancelled with a note, never failing it.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadRoles } = await import('../src/roles.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

function harness() {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], mode: 'experts' } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  // the gates run for real; the checks and publish are stand-ins that record they ran
  const went: string[] = [];
  h.verify = async () => { went.push('verify'); return [{ command: 'npm test', cwd: '.', passed: true, output: '' }]; };
  (h as any).publish = async () => { went.push('publish'); };
  return { h, went };
}

const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** A started task whose expert has done its work: a commit on the task branch, the step done, the job at verify. */
async function built(h: any, extra: Record<string, unknown> = {}, file = 'b.txt') {
  const o = await h.objectives.propose({ project: 'demo', title: 'Tokens expire', objective: 'Make login tokens expire after an hour', done_when: ['an old token is refused'], ...extra });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  const expert = h.store.steps(job.id)[0];
  mkdirSync(join(job.worktree, file, '..'), { recursive: true });
  writeFileSync(join(job.worktree, file), 'change\n');
  sh(`git add -A && git -c user.email=t@e -c user.name=T commit -qm work`, job.worktree);
  h.store.updateStep(expert.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'built', checks: [] }) });
  h.store.updateJob(job.id, { phase: 'verify' });
  return { o: h.objectives.get(o.id), job, expert };
}

const steps = (h: any, id: number) => h.store.steps(id).map((s: any) => `${s.key}:${s.status}`);

test('verify, the critic, then the pull request: no attack, even for work Nova once called risky', async () => {
  const { h, went } = harness();
  const plain = await built(h, { title: 'Wording' });
  await (h as any).runGates(plain.job.id);
  assert.deepEqual(went, ['verify', 'publish']);
  assert.deepEqual(steps(h, plain.job.id), ['expert:done'], 'no tester was added');
  // an objective marked risky before the change, as old rows are: the same way out
  went.length = 0;
  const marked = await built(h, { title: 'Tokens expire' });
  h.store.run('UPDATE objectives SET risky = 1 WHERE id = ?', marked.o.id);
  await (h as any).runGates(marked.job.id);
  assert.deepEqual(went, ['verify', 'publish']);
  assert.deepEqual(steps(h, marked.job.id), ['expert:done']);
});

test('a job an update finds waiting for its review goes on to publish, with the commit its checks passed', async () => {
  const { h, went } = harness();
  const { job } = await built(h);
  await (h as any).runGates(job.id);
  went.length = 0;
  // as it stood under the old gates: checked and pinned, its reviewer yet to read it
  const judged = sh('git rev-parse HEAD', job.worktree);
  h.store.updateJob(job.id, { phase: 'review', status: 'running', review: JSON.stringify({ checks: [], judged }) });
  await (h as any).runGates(job.id);
  assert.deepEqual(went, ['publish']);
});

test('an attack an update finds still waiting to start is cancelled with a note, and the task goes on to its checks', async () => {
  const { h } = harness();
  const { job } = await built(h);
  h.store.addStep(job.id, { key: 'attack', title: 'Attack before review', role: 'tester', brief: 'break it' });
  h.store.updateJob(job.id, { phase: 'team', status: 'running' });
  await (h as any).advanceTeam(h.store.job(job.id));
  assert.deepEqual(steps(h, job.id), ['expert:done', 'attack:cancelled']);
  assert.ok(h.store.all("SELECT text FROM board WHERE job_id = ? AND kind = 'note'", job.id).some((r: any) => /attack \(tester\) is cancelled: Nova no longer has that role/.test(r.text)));
  assert.equal(h.store.job(job.id)!.phase, 'verify', 'with every step done or cancelled, the gates run');
});

test("the expert's card has it test its change and prove each point by running it, a critic reads it and runs the app after, and no card is a tester's, builder's or reviewer's", () => {
  const roles = loadRoles(undefined, {});
  const expert = roles.get('expert')!;
  assert.match(expert.instructions, /No one else tests your change, so you test it before you report/);
  assert.match(expert.instructions, /a critic who sees only the brief, your done_when and your diff reads your change and runs the app on a copy of it\. It can send it back to you once; it then reads your fix a second time, with your answers, and what it still finds goes on the pull request\./);
  assert.match(expert.instructions, /Before you report, prove each point by running it \(its test, a check, the app\), not by re-reading your code/);
  assert.doesNotMatch(expert.instructions, /attack|independent reviewer|as a strict reviewer would/i);
  for (const gone of ['tester', 'builder', 'reviewer']) assert.equal(roles.get(gone), undefined, gone);
  // the critic runs the app in a throwaway copy, with a free shell as the expert's, and changes no file: no Edit or Write
  const critic = roles.get('critic')!;
  assert.deepEqual([critic.writes, critic.canAsk, critic.free, critic.tools], [false, false, true, ['Read', 'Grep', 'Glob', 'Bash', 'Skill', 'Monitor', 'TaskStop', 'ToolSearch']]);
});
