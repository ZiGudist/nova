// What a job publishes is exactly the commit its gates judged: the one its checks ran on. Another job's agent can move a
// job branch (nova/… branches are no owner's refs); a branch that moves while its gates run is judged again, and one that
// moves once they passed it is not published. Nothing here reaches GitHub: origin is a local bare repository and gh pr
// create a stand-in.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-publish-pin-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A checkout whose origin says github.com/owner/name but is a local bare repository. */
function githubLikeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-publish-pin-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return { project, bare: join(root, 'origin.git') };
}

function harness() {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-publish-pin-test-'));
  const { project, bare } = githubLikeRepo();
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'] } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {}; // the tests move each job themselves
  h.pulls.refresh = async () => [];
  const created: string[] = [];
  h.runPrCreate = async (command: string) => { created.push(command); return { code: 0, stdout: 'https://github.com/owner/name/pull/41\n', stderr: '', timedOut: false, ms: 1 }; };
  // the checks pass: what they find isn't what these tests are about
  h.verify = async () => [{ command: 'npm test', cwd: '.', passed: true, output: '' }];
  return { h, project, bare, created };
}

/** What another agent can do from its own worktree: point a job's branch at a commit no gate judged. */
function move(project: string, branch: string): string {
  const from = sh(`git rev-parse ${branch}`, project);
  const other = sh(`git commit-tree -p ${from} -m 'not judged' '${from}^{tree}'`, project);
  sh(`git update-ref refs/heads/${branch} ${other}`, project);
  return other;
}

const at = (repo: string, branch: string) => sh(`git branch --list --format='%(objectname)' ${branch}`, repo);
const until = async (ok: () => unknown, what: string) => {
  for (const t0 = Date.now(); Date.now() - t0 < 20_000; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** An expert's task on a started objective, with a commit of its own, its expert done and its checks next. */
async function expertTask(h: InstanceType<typeof Harness>) {
  const o = await h.objectives.propose({ project: 'demo', title: 'A change', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id)!;
  writeFileSync(join(job.worktree, 'b.txt'), 'two\n');
  sh('git add -A && git commit -qm change', job.worktree);
  for (const s of h.store.steps(job.id)) h.store.updateStep(s.id, { status: 'done' });
  h.store.updateJob(job.id, { phase: 'verify' });
  return h.store.job(job.id)!;
}

test('publish pushes exactly the commit its checks ran on, and opens the pull request on it', async () => {
  const { h, project, bare, created } = harness();
  const job = await expertTask(h);
  await (h as any).runGates(job.id);
  const done = h.store.job(job.id)!;
  assert.equal(done.status, 'done', done.result ?? '');
  assert.equal(done.pr_url, 'https://github.com/owner/name/pull/41');
  const rv = JSON.parse(done.review!);
  assert.match(rv.judged, /^[0-9a-f]{40}$/);
  assert.equal(at(bare, job.branch!), rv.judged, 'GitHub got exactly that commit');
  assert.equal(at(project, job.branch!), rv.judged);
  assert.equal(created.length, 1);
});

test("a branch moved once its checks passed is not published, and the job says why: Nova's own push never goes out", async () => {
  const { h, project, bare, created } = harness();
  const job = await expertTask(h);
  // as its gates leave it: its checks passed this commit; then another job's agent points its branch elsewhere
  const judged = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { phase: 'publish', review: JSON.stringify({ judged }) });
  const moved = move(project, job.branch!);
  await (h as any).runGates(job.id);
  const failed = h.store.job(job.id)!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.phase, 'publish');
  assert.match(failed.result!, new RegExp(`^The job branch ${job.branch} moved after its checks: it is at ${moved.slice(0, 7)}, not at ${judged.slice(0, 7)}, the commit its checks passed, so Nova published nothing\\.\\n`));
  assert.match(failed.status_line!, new RegExp(`^failed while opening the pull request: The job branch ${job.branch} moved after its checks`), 'its line says why');
  assert.equal(at(bare, job.branch!), '', 'nothing was pushed');
  assert.equal(created.length, 0, 'and no pull request opened');
  assert.ok(h.mail.unread('nova').some(m => m.kind === 'failure' && /moved after its checks/.test(m.body)), 'Nova hears it');
});

test('a fix onto an open pull request pushes exactly its judged commit onto that branch; one moved once its checks passed pushes nothing there', async () => {
  const { h, project, bare } = harness();
  sh('git checkout -qb feat/pr && echo pr > pr.txt && git add -A && git commit -qm pr && git push -q origin feat/pr && git checkout -q main', project);
  const headOid = sh('git rev-parse feat/pr', project);
  const pr = { number: 7, title: 'Feature', url: 'https://github.com/owner/name/pull/7', author: 'me', draft: false, createdAt: '', updatedAt: new Date().toISOString(), base: 'main', head: 'feat/pr', headOid, fork: false, state: 'OPEN', files: [] };
  h.pulls.fetchOne = async () => pr as any;
  const o = await h.objectives.propose({ project: 'demo', pr: 7, title: 'Fix #7', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the objective's task");
  const fixed = (j: { id: number; worktree: string | null }, file: string) => {
    writeFileSync(join(j.worktree!, file), 'fix\n');
    sh('git add -A && git commit -qm fix', j.worktree!);
    h.store.updateStep(h.store.steps(j.id)[0].id, { status: 'done' });
    h.store.updateJob(j.id, { phase: 'verify' });
    return h.store.job(j.id)!;
  };

  const first = fixed(h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!, 'fix.txt');
  assert.equal(first.pr_head, 'feat/pr');
  await (h as any).runGates(first.id);
  const done = h.store.job(first.id)!;
  assert.equal(done.status, 'done', done.result ?? '');
  const { judged } = JSON.parse(done.review!);
  assert.equal(at(bare, 'feat/pr'), judged, 'the pull request branch got exactly the judged commit');
  assert.equal(done.pr_url, 'https://github.com/owner/name/pull/7', 'no new pull request');

  // the next fix is judged, and then its branch moves before it goes out
  pr.headOid = judged;
  const second = fixed(await h.startTask(h.objectives.get(o.id)!, 'personal', 'fix again', 7), 'fix2.txt');
  const fix2 = sh('git rev-parse HEAD', second.worktree!);
  h.store.updateJob(second.id, { phase: 'publish', review: JSON.stringify({ judged: fix2 }) });
  move(project, second.branch!);
  await (h as any).runGates(second.id);
  const failed = h.store.job(second.id)!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.result!, /moved after its checks: .*so Nova published nothing\./);
  assert.equal(at(bare, 'feat/pr'), judged, 'the pull request branch is where the first fix left it');
});

test("a worktree whose HEAD left the judged commit is not published either, though its branch stayed", async () => {
  const { h, project, bare, created } = harness();
  const job = await expertTask(h);
  const judged = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { review: JSON.stringify({ judged }) });
  const other = sh(`git commit-tree -p ${judged} -m 'not judged' '${judged}^{tree}'`, project);
  sh(`git checkout -q --detach ${other}`, job.worktree!);
  await (h as any).publish(h.store.job(job.id));
  const failed = h.store.job(job.id)!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.result!, new RegExp(`^The job worktree's HEAD moved after its checks: it is at ${other.slice(0, 7)}, not at ${judged.slice(0, 7)}`));
  assert.equal(at(bare, job.branch!), '');
  assert.equal(created.length, 0);
});

test('a branch that moves while its checks run is judged again, and the commit that then goes out is one its checks passed', async () => {
  const { h, project, bare } = harness();
  const job = await expertTask(h);
  let moved = '';
  h.verify = async () => { if (!moved) moved = move(project, job.branch!); return [{ command: 'npm test', cwd: '.', passed: true, output: '' }]; };
  await (h as any).runGates(job.id);
  let now = h.store.job(job.id)!;
  assert.deepEqual([now.status, now.phase], ['running', 'verify'], 'not published: the gates start again');
  assert.equal(now.status_line, 'its branch moved while its checks ran; its checks run again');
  assert.ok(h.store.board(job.id).some(b => b.text === 'The gates judge it again from its checks: its branch moved while its checks ran.'));
  assert.equal(at(bare, job.branch!), '', 'nothing went out');

  // the next pass judges where the branch is now, and that is what is published
  await (h as any).runGates(job.id);
  now = h.store.job(job.id)!;
  assert.equal(now.status, 'done', now.result ?? '');
  assert.equal(JSON.parse(now.review!).judged, moved, 'the moved commit, judged this time');
  assert.equal(at(bare, job.branch!), moved);
});

test('a branch that keeps moving under its gates fails the job on the third move: after its checks, or while they run', async () => {
  const { h, project, bare, created } = harness();
  const job = await expertTask(h);
  // after its checks, while it is tried together with the other tasks
  (h as any).together = async () => { move(project, job.branch!); return null; };
  await (h as any).runGates(job.id);
  assert.equal(h.store.job(job.id)!.status_line, 'its branch moved after its checks; its checks run again');
  await (h as any).runGates(job.id);
  assert.equal(h.store.job(job.id)!.phase, 'verify');
  (h as any).together = async () => null;
  // while the checks run
  h.verify = async () => { move(project, job.branch!); return [{ command: 'npm test', cwd: '.', passed: true, output: '' }]; };
  await (h as any).runGates(job.id);
  const failed = h.store.job(job.id)!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result, 'Its branch moved under its gates 3 times, the last time while its checks ran, so Nova judges and publishes nothing from it.');
  assert.equal(at(bare, job.branch!), '');
  assert.equal(created.length, 0);
});

test('a job whose checks pinned no commit (from before Nova pinned it) is judged again, never published as it stands', async () => {
  const { h, bare, created } = harness();
  const job = await expertTask(h);
  // its gates ran before Nova pinned what they judge: it kept only what HEAD was when its review ended
  const head = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { phase: 'publish', review: JSON.stringify({ checks: [], reviewedHead: head }) });
  await (h as any).runGates(job.id);
  const now = h.store.job(job.id)!;
  assert.deepEqual([now.status, now.phase], ['running', 'verify']);
  assert.equal(now.status_line, 'its checks ran before Nova pinned the commit they judge; its checks run again');
  assert.equal(at(bare, job.branch!), '');
  assert.equal(created.length, 0);
});
