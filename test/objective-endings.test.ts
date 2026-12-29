// Objectives end even when they never got a pull request. Nova's cancel of an objective's last job stops it, as
// stop_objective would; a day after its last job ended with no new job after it, it ends by itself. However an objective
// ends, the worktrees of its jobs that failed go with it, and a cancelled job's a day after its cancel, when nothing of
// it can still be running there; their branches stay, and work that goes on keeps all its worktrees.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execSync } from 'node:child_process';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-endings-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { novaTools } = await import('../src/tools.ts');
const { QUIET_MS, SETTLE_MS } = await import('../src/objectives.ts');
const { board } = await import('../src/board.ts');
const { streamRows } = await import('../src/thread.ts');
const { taskList } = await import('../src/tasks.ts');
const git = await import('../src/git.ts');
type Harness = InstanceType<typeof Harness>;

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const brief = { goal: 'g', done_when: ['d'] };
const HOUR = 3_600_000;

/** A project on a real repository, in a Nova home of its own. */
function harness() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-endings-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-endings-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {};
  return { h, project };
}

/** An objective Owner started, with the task Nova recorded for it: as start() leaves it, before its task's job is made. */
async function started(h: Harness, title: string): Promise<number> {
  const o = await h.objectives.propose({ project: 'demo', title, objective: 'x', done_when: ['d'] });
  h.store.run("UPDATE objectives SET status = 'started', decided_at = ?, decided_by = 'Owner' WHERE id = ?", Date.now(), o.id);
  h.store.addTask({ kind: 'work', project: 'demo', title, objective_id: o.id });
  return o.id;
}
/** A task's job of an objective, without its worktree. */
const job = (h: Harness, objective: number, title: string) => h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title, brief, kind: 'expert', objectiveId: objective });
/** A task with its worktree and branch, as startTask makes it (its job named after its objective). */
const planned = (h: Harness, objective: number) => h.startTask(h.objectives.get(objective)!, 'personal', 'x');
/** Nova's cancel_job, as its model calls it. */
const cancel = (h: Harness, jobId: number) => novaTools(h, {} as any).find(t => t.name === 'cancel_job')!.handler({ job_id: jobId } as any, {}) as Promise<{ content: { text: string }[]; isError?: boolean }>;
/** A read of the project's pull requests from GitHub. */
const read = (over: Record<string, unknown> = {}) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open: [], recent: [], at: Date.now(), ...over }) as any;
/** When a job last changed, moved back: updateJob would make it now. */
const endedAgo = (h: Harness, jobId: number, ms: number) => h.store.run('UPDATE jobs SET updated_at = ? WHERE id = ?', Date.now() - ms, jobId);
const status = (h: Harness, id: number) => h.objectives.get(id)!.status;
const headlines = (h: Harness, id: number) => h.store.all<{ text: string }>('SELECT text FROM chat WHERE headline = 1 AND objective_id = ? ORDER BY id', id).map(c => c.text);
const until = async (ok: () => unknown, what: string, ms = 15_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

test("Nova's cancel of an objective's last open job stops it too, as stop_objective would; a job still running or waiting for room keeps it going", async () => {
  const { h } = harness();
  const o = await started(h, 'CSV export');
  const route = job(h, o, 'Export route'), button = job(h, o, 'Export button'), docs = job(h, o, 'Export docs');
  h.store.updateJob(docs, { status: 'waiting', result: 'Personal is at its limit' });

  let r = await cancel(h, route);
  assert.deepEqual([r.content[0].text, h.store.job(route)!.status], ['Cancelled.', 'cancelled']);
  assert.equal(status(h, o), 'started', 'another job is still running');
  r = await cancel(h, button);
  assert.equal(r.content[0].text, 'Cancelled.');
  assert.equal(status(h, o), 'started', 'a job waiting for room is work still to come');
  assert.deepEqual(streamRows(h).map(s => s.id), [o], 'its thread is live while it goes on');

  r = await cancel(h, docs);
  assert.equal(r.isError, undefined);
  const stopped = h.objectives.get(o)!;
  assert.deepEqual([stopped.status, stopped.stopped_why], ['stopped', 'its last job was cancelled']);
  assert.ok(stopped.stopped_at && stopped.finished_at);
  assert.match(r.content[0].text, new RegExp(`^Cancelled\\. It was objective #${o}'s last open job and the objective has no pull request, so it stopped too: Stopped objective #${o} on Demo .* Owner sees it in the chat\\.$`));
  // as stop_objective stops one: a headline, and no one else to tell, as its task's expert stopped with its job
  assert.ok(headlines(h, o).some(t => t.startsWith(`Stopped objective #${o} on Demo`)), JSON.stringify(headlines(h, o)));
  assert.equal(h.store.all('SELECT 1 FROM mail WHERE subject LIKE ?', `Objective #${o} stopped%`).length, 0);
  await assert.rejects(h.startTask(h.objectives.get(o)!, 'personal', 'more'), /was stopped/);

  // it leaves the live threads; its card and its task say why it stopped, and nothing about it waits on Owner
  assert.deepEqual(streamRows(h).map(s => s.id), []);
  const card = board(h).find(c => c.objectiveId === o)!;
  assert.deepEqual([card.bucket, card.statusLine, card.needsYou], ['stopped', 'stopped: its last job was cancelled', null]);
  const task = taskList(h).find(t => t.objectiveId === o)!;
  assert.deepEqual([task.state, task.status], ['dropped', 'stopped: its last job was cancelled']);
});

test("Nova's cancel leaves an objective with a pull request going: an open one waits for Owner's merge, and a merged one ends it as merged at the next read", async () => {
  const { h } = harness();
  const o = await started(h, 'Hardening');
  const published = job(h, o, 'Rules');
  h.store.updateJob(published, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/7' });
  const fix = job(h, o, 'Fix the rules');
  assert.equal((await cancel(h, fix)).content[0].text, 'Cancelled.');
  assert.equal(status(h, o), 'started', 'pull request #7 is still there to merge');
  await h.objectives.archive(read({ open: [{ number: 7 }] }));
  assert.equal(status(h, o), 'started', 'while #7 is open');
  await h.objectives.archive(read({ recent: [{ number: 7, state: 'MERGED', base: 'main' }] }));
  assert.equal(status(h, o), 'merged', 'merged, not stopped');

  // work on one of Owner's own pull requests goes on while that pull request does
  const own = await started(h, 'Fix the checks on #12');
  h.store.run('UPDATE objectives SET pr = 12 WHERE id = ?', own);
  assert.equal((await cancel(h, job(h, own, 'Fix the checks'))).content[0].text, 'Cancelled.');
  assert.equal(status(h, own), 'started');

  // and a job cancelled with no objective is only cancelled
  const loose = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'No objective', brief, kind: 'expert' });
  assert.equal((await cancel(h, loose)).content[0].text, 'Cancelled.');
});

test('started work that never got a pull request ends a day after its last job ended with nothing after it, and not before', async () => {
  const { h } = harness();
  const failed = await started(h, 'Failed prepare');
  const f = job(h, failed, 'Install');
  h.store.updateJob(f, { phase: 'prepare' });
  h.store.updateJob(f, { status: 'failed', result: 'Could not prepare the job worktree: pnpm install --frozen-lockfile failed' });
  const calledOff = await started(h, 'Called off');
  const c = job(h, calledOff, 'Stop the agents');
  h.cancelJob(c, 'Owner');
  const unchanged = await started(h, 'Nothing to change');
  const u = job(h, unchanged, 'Look into it');
  h.store.updateJob(u, { status: 'done', phase: 'done', result: 'No changes were made, so there is nothing to review or publish.' });
  // what goes on: a job still running however old, a pull request of its own, no job yet, and a retry after a failure
  const running = await started(h, 'Still running');
  const rj = job(h, running, 'Long build');
  const inReview = await started(h, 'In review');
  const pj = job(h, inReview, 'Palette');
  h.store.updateJob(pj, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/9' });
  const planning = await started(h, 'Being planned');
  const retried = await started(h, 'Retried');
  const first = job(h, retried, 'First try'), second = job(h, retried, 'Second try');
  h.store.updateJob(first, { status: 'failed', result: 'verify failed' });
  h.store.updateJob(second, { status: 'failed', result: 'verify failed' });
  const waiting = await h.objectives.propose({ project: 'demo', title: 'Not started', objective: 'x', done_when: ['d'] });
  // one handed to a lead before team mode was cut that never got a job: no lead plans it any more
  const leads = await started(h, "An old lead's"), fresh = await started(h, "A lead's from this morning");
  h.store.run("UPDATE objectives SET lead = 'demo/lead.personal' WHERE id IN (?, ?)", leads, fresh);

  // 23 hours on, all of it goes on
  for (const j of [f, c, u, rj, pj, first, second]) endedAgo(h, j, QUIET_MS - HOUR);
  await h.objectives.archive(read({ open: [{ number: 9 }] }));
  for (const o of [failed, calledOff, unchanged, running, inReview, planning, retried, leads, fresh]) assert.equal(status(h, o), 'started');

  // 25 hours on, what never got a pull request and had nothing after its last job ends; the retry ended an hour ago
  for (const j of [f, c, u, rj, pj, first]) endedAgo(h, j, QUIET_MS + HOUR);
  endedAgo(h, second, HOUR);
  h.store.run('UPDATE objectives SET at = ?, decided_at = ? WHERE id IN (?, ?)', Date.now() - 3 * QUIET_MS, Date.now() - 3 * QUIET_MS, planning, leads);
  await h.objectives.archive(read({ open: [{ number: 9 }] }));
  const ended = [failed, calledOff, unchanged, leads].map(id => h.objectives.get(id)!);
  assert.deepEqual(ended.map(o => [o.status, o.stopped_why]), [
    ['stopped', 'its last job failed and nothing followed for a day'],
    ['stopped', 'its last job was cancelled and nothing followed for a day'],
    ['stopped', 'its last job finished with no pull request and nothing followed for a day'],
    ['stopped', "it was a lead's, from before team mode was cut, and no lead ever planned a job for it"],
  ]);
  assert.ok(ended.every(o => o.stopped_at && o.finished_at));
  assert.deepEqual([running, inReview, planning, retried, fresh].map(id => status(h, id)), ['started', 'started', 'started', 'started', 'started'], "an expert's task with no job yet is starting; a lead's waits a day from its start");
  assert.equal(status(h, waiting.id), 'waiting');

  // its end is a headline that says why, no one stopped it; there is no lead to tell
  assert.equal(headlines(h, failed).at(-1), `Objective #${failed} on Demo from ${h.objectives.where(ended[0])} ended with no pull request: its last job failed and nothing followed for a day. Failed prepare.`);
  assert.match(headlines(h, leads).at(-1)!, /ended with no pull request: it was a lead's, from before team mode was cut, and no lead ever planned a job for it\./);
  assert.equal(h.store.all("SELECT 1 FROM mail WHERE subject LIKE '%ended with no pull request'").length, 0);

  // it leaves the live threads; its card and its task say why it ended, and nothing about it waits on Owner any more
  assert.deepEqual(streamRows(h).map(s => s.id).sort(), [running, inReview, planning, retried, fresh].sort());
  const card = board(h).find(c => c.objectiveId === failed)!;
  assert.deepEqual([card.bucket, card.statusLine, card.needsYou], ['stopped', 'stopped: its last job failed and nothing followed for a day', null]);
  const task = taskList(h).find(t => t.objectiveId === failed)!;
  assert.deepEqual([task.state, task.status], ['dropped', 'stopped: its last job failed and nothing followed for a day']);

  // another read ends nothing twice
  await h.objectives.archive(read({ open: [{ number: 9 }] }));
  assert.equal(headlines(h, failed).filter(t => t.includes('ended with no pull request')).length, 1);

  // it needs nothing from GitHub: a project with no GitHub repository ends it too
  const local = await started(h, 'Local only');
  const l = job(h, local, 'Try it');
  h.store.updateJob(l, { status: 'failed', result: 'verify failed' });
  endedAgo(h, l, QUIET_MS + HOUR);
  await h.objectives.archive(read({ repo: null, error: 'This project has no GitHub repository.' }));
  assert.equal(status(h, local), 'stopped');
  assert.equal(h.store.all('SELECT 1 FROM mail WHERE subject = ?', `Objective #${local} ended with no pull request`).length, 0);
});

test("when an objective ends, its failed jobs' worktrees go at once and a cancelled job's a day after its cancel; branches stay, and work that goes on keeps its worktrees", async () => {
  const { h, project } = harness();
  const o = await started(h, 'Login'), other = await started(h, 'Signup');
  const failed = await planned(h, o), longAgo = await planned(h, o), running = await planned(h, o);
  const elsewhere = await planned(h, other), otherFailed = await planned(h, other);
  // the failed task's expert had a worktree of its own, as a writing step has
  const [build] = h.store.steps(failed.id);
  const buildWt = join(h.worktreeRoot(failed), 'expert'), buildBranch = `${failed.branch}--expert`;
  await git.addWorktree(project, buildWt, buildBranch, failed.branch!);
  h.store.updateStep(build.id, { status: 'done', worktree: buildWt, branch: buildBranch });
  // a step that names a worktree outside its job's own folder (Owner's own, say) is never touched
  const owners = join(dirname(project), 'owners-worktree');
  sh(`git worktree add -q -b owners-branch ${owners}`, project);
  h.store.addStep(failed.id, { key: 'stray', title: 's', role: 'tester', brief: 'x' });
  h.store.updateStep(h.store.steps(failed.id).find(s => s.key === 'stray')!.id, { status: 'done', worktree: owners });
  h.store.updateJob(failed.id, { status: 'failed', result: 'verify failed' });
  h.store.updateJob(otherFailed.id, { status: 'failed', result: 'verify failed' });
  // cancelled more than a day ago: nothing of it can still be running
  h.cancelJob(longAgo.id, 'Owner');
  endedAgo(h, longAgo.id, SETTLE_MS + HOUR);
  const all = [failed.worktree!, buildWt, longAgo.worktree!, running.worktree!, elsewhere.worktree!, otherFailed.worktree!, owners];
  for (const wt of all) assert.ok(existsSync(wt), wt);

  // while its objective goes on, a read's sweep leaves every worktree of it, a failed job's too
  await h.objectives.sweep('demo');
  for (const wt of all) assert.ok(existsSync(wt), `${wt} stays while its objective goes on`);

  // Owner stops it, which cancels its running job: the failed job's worktrees go and so does the one cancelled long
  // ago; the job cancelled just now keeps its own, as its install or its checks may still be running there
  h.objectives.drop(o, 'Owner', 'you said stop');
  assert.equal(h.store.job(running.id)!.status, 'cancelled');
  await until(() => !existsSync(failed.worktree!) && !existsSync(buildWt) && !existsSync(longAgo.worktree!), "the failed job's worktrees and the long-cancelled one's");
  assert.ok(existsSync(running.worktree!), 'the job cancelled just now keeps its worktree');
  assert.ok(existsSync(owners), "a worktree outside the job's own folder stays");
  assert.ok(existsSync(elsewhere.worktree!) && existsSync(otherFailed.worktree!), 'the other objective goes on, with all its worktrees');
  const listed = sh('git worktree list --porcelain', project);
  for (const gone of [`${failed.id}-login/main`, `${failed.id}-login/expert`, `${longAgo.id}-login/main`]) assert.ok(!listed.includes(gone), `git no longer lists ${gone}`);
  // their branches stay, so their commits are still there
  for (const b of [failed.branch!, buildBranch, longAgo.branch!]) assert.ok(sh(`git rev-parse --verify --quiet refs/heads/${b}`, project), b);

  // a day on, a read of GitHub takes the last of it; the other objective's stay
  endedAgo(h, running.id, SETTLE_MS + HOUR);
  h.store.emit('pulls', read());
  await until(() => !existsSync(running.worktree!), "the stopped job's worktree, a day after its cancel");
  assert.ok(sh(`git rev-parse --verify --quiet refs/heads/${running.branch}`, project));
  assert.ok(existsSync(elsewhere.worktree!) && existsSync(otherFailed.worktree!));
});

test("however it ends (Nova's cancel, a day with no pull request, its pull request merged, or before this), its failed and cancelled jobs' worktrees go", async () => {
  const { h } = harness();
  // Nova cancels its last job: the objective stops, and the job's worktree goes a day after the cancel
  const cancelledBy = await started(h, 'Cancelled by Nova');
  const a = await planned(h, cancelledBy);
  await cancel(h, a.id);
  assert.equal(status(h, cancelledBy), 'stopped');
  await h.objectives.sweep('demo');
  assert.ok(existsSync(a.worktree!), 'cancelled just now: its install or its checks may still be running there');
  endedAgo(h, a.id, SETTLE_MS + HOUR);
  h.store.emit('pulls', read());
  await until(() => !existsSync(a.worktree!), "the cancelled job's worktree, a day on");

  // its job failed a day ago and nothing followed: it ends, and the failed job's worktree goes with it
  const lapsed = await started(h, 'Failed and left');
  const b = await planned(h, lapsed);
  h.store.updateJob(b.id, { status: 'failed', result: 'verify failed' });
  endedAgo(h, b.id, QUIET_MS + HOUR);
  await h.objectives.archive(read());
  assert.equal(status(h, lapsed), 'stopped');
  await until(() => !existsSync(b.worktree!), "the failed job's worktree");

  // a failed try, then a pull request that merged: it is done, and the failed try's worktree goes with it; the published
  // job's is publish's own to remove
  const merged = await started(h, 'Merged in the end');
  const c = await planned(h, merged), d = await planned(h, merged);
  h.store.updateJob(c.id, { status: 'failed', result: 'verify failed' });
  h.store.updateJob(d.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/5' });
  await h.objectives.archive(read({ recent: [{ number: 5, state: 'MERGED', base: 'main' }] }));
  assert.equal(status(h, merged), 'merged');
  await until(() => !existsSync(c.worktree!), "the merged objective's failed try's worktree");
  assert.ok(existsSync(d.worktree!));

  // an objective that ended before this and left a failed job's worktree: the next read of GitHub takes it, failed or not
  const old = await started(h, 'Ended long ago');
  const e = await planned(h, old);
  h.store.updateJob(e.id, { status: 'failed', result: 'verify failed' });
  h.store.run("UPDATE objectives SET status = 'stopped', stopped_at = ?, stopped_why = 'you said stop', finished_at = ? WHERE id = ?", Date.now() - 5 * QUIET_MS, Date.now() - 5 * QUIET_MS, old);
  h.store.emit('pulls', read({ error: "GitHub didn't answer: timeout" }));
  await until(() => !existsSync(e.worktree!), 'what an earlier ending left');
});
