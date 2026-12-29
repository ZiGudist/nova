// A follow-up task on an expert's objective (tell_task with no task open) goes onto the objective's own open pull
// request: one an earlier task of it opened as well as one it pushed onto. The follow-up gets that pull request's
// number and branch, pushes onto it fast-forward only, and opens no second pull request. Nothing here reaches GitHub:
// the project's origin says github.com/owner/name but is a local bare repository, gh pr create is a stand-in that opens
// the next number, and what GitHub says about each pull request is a fake each test sets.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobRow } from '../src/db.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-follow-up-pr-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { NOVA } = await import('../src/mailbox.ts');
const { novaTools } = await import('../src/tools.ts');

type H = InstanceType<typeof Harness>;
/** A pull request as GitHub has it now. */
interface Gh { state: 'OPEN' | 'MERGED' | 'CLOSED'; head: string; headOid: string; author?: string; files?: string[] }

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** One pull request, read into what Nova keeps of it. */
const pull = (n: number, g: Gh) => ({
  number: n, title: `PR ${n}`, url: `https://github.com/owner/name/pull/${n}`, author: g.author ?? 'me', draft: false, createdAt: '', updatedAt: '',
  base: 'main', head: g.head, headOid: g.headOid, fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 0, checkList: [],
  files: g.files ?? ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: (g.author ?? 'me') === 'me', nova: g.head.startsWith('nova/'), jobId: null, behindBy: 0,
}) as any;

/** Nova's last read of GitHub: these pull requests, as GitHub says they are now. */
function lastRead(h: H, github: Map<number, Gh>, numbers: number[]) {
  const shown = numbers.map(n => [n, github.get(n)!] as const);
  (h.pulls as any).cache.set('demo', {
    project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: null, baseChecks: [], at: Date.now(),
    open: shown.filter(([, g]) => g.state === 'OPEN').map(([n, g]) => pull(n, g)),
    recent: shown.filter(([, g]) => g.state !== 'OPEN').map(([n, g]) => ({ number: n, title: `PR ${n}`, url: `https://github.com/owner/name/pull/${n}`, state: g.state, at: '', author: g.author ?? 'me', base: 'main', head: g.head, ours: true, failing: [] })),
  });
}

/** A Nova whose demo project is worked by experts, on a checkout whose origin says github.com/owner/name. */
function harness() {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-follow-up-pr-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-follow-up-pr-repo-'));
  const origin = join(root, 'origin.git');
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${origin}.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'], mode: 'experts' } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {}; // no real agents
  const github = new Map<number, Gh>();
  /** What was asked of GitHub: reads of the list, and pull requests read on their own. `down`: GitHub doesn't answer. */
  const asked = { reads: 0, prs: [] as number[], down: false };
  // gh pr create: the next number opens on the branch it names, and GitHub knows it at once (Nova's last read doesn't)
  let next = 41;
  const created: string[] = [];
  h.runPrCreate = async (command: string, cwd: string) => {
    created.push(command);
    const n = next++;
    github.set(n, { state: 'OPEN', head: /--head '([^']+)'/.exec(command)![1], headOid: sh('git rev-parse HEAD', cwd) });
    return { code: 0, stdout: `https://github.com/owner/name/pull/${n}\n`, stderr: '', timedOut: false, ms: 1 };
  };
  // a read of the list puts what GitHub says now into Nova's last read; one pull request is read on its own, fresh
  h.pulls.refresh = async () => { asked.reads++; if (!asked.down) lastRead(h, github, [...github.keys()]); return []; };
  h.pulls.fetchOne = async (_repo: string, n: number) => {
    asked.prs.push(n);
    const g = github.get(n);
    if (asked.down || !g) throw new Error(`GitHub didn't return pull request #${n} of owner/name: timeout`);
    return { ...pull(n, g), state: g.state };
  };
  return { h, origin, github, asked, created };
}

const newest = (h: H, objective: number) => h.store.get<JobRow>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', objective)!;
const jobsOf = (h: H, objective: number) => h.store.all<JobRow>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id', objective);

/** An objective started on the experts project, and the task code started for it. */
async function task(h: H, title = 'Shorter lines', extra: Record<string, unknown> = {}) {
  const o = await h.objectives.propose({ project: 'demo', title, objective: title, done_when: ['done'], ...extra });
  h.objectives.start(o.id, 'the owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), `the task for ${title}`);
  return { o: h.objectives.get(o.id)!, job: newest(h, o.id) };
}

/**
 * The task's expert commits a change, its gates judge that commit, and the task publishes it: a pull request of its own,
 * or onto the one it continues. Returns the judged commit, the one publish pushes.
 */
async function publish(h: H, job: JobRow) {
  writeFileSync(join(job.worktree!, 'a.txt'), `changed by job ${job.id}\n`);
  sh(`git add -A && git commit -qm 'job ${job.id}'`, job.worktree!);
  // as its gates leave it: the commit its checks passed and its review read, the one publish pushes
  const judged = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { review: JSON.stringify({ judged, reviewedHead: judged }) });
  await (h as any).publish(h.store.job(job.id));
  return judged;
}

/** Where a branch is on GitHub: the bare repository behind origin. */
const remoteHead = (origin: string, branch: string) => sh(`git rev-parse refs/heads/${branch}`, origin);
/** A task that ended, so the next words on its objective start a follow-up. */
const end = (h: H, job: JobRow) => h.store.updateJob(job.id, { status: 'cancelled', phase: 'done' });

const tellTask = async (h: H, objective: number, words: string) => {
  const r = await (novaTools(h, {} as any).find((t: any) => t.name === 'tell_task') as any).handler({ objective_id: objective, words, whose: 'nova' }, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};

test('a follow-up after a task that opened a pull request goes onto it: its number and branch, a fast-forward push, and no second pull request', async () => {
  const { h, origin, github, asked, created } = harness();
  const { o, job: first } = await task(h);
  await publish(h, first);
  assert.equal(h.store.job(first.id)!.pr_url, 'https://github.com/owner/name/pull/41', 'the first task opened #41');
  assert.equal(h.store.job(first.id)!.pr_number, null, 'which it records as its link, not as a number it continues');
  const opened = github.get(41)!;
  lastRead(h, github, [41]);

  const told = await tellTask(h, o.id, 'Now the README.');
  assert.equal(told.error, false, told.text);
  const follow = newest(h, o.id);
  assert.notEqual(follow.id, first.id);
  assert.equal(told.text, `Started job ${follow.id} on pull request #41 for it.`);
  assert.deepEqual([follow.pr_number, follow.pr_head, follow.head_start], [41, first.branch, opened.headOid], "the pull request's number, branch and commit");
  assert.equal(sh('git rev-parse HEAD', follow.worktree!), opened.headOid, "its work starts from the pull request's branch");
  assert.match(h.store.steps(follow.id)[0].brief, /This task follows up the objective's earlier work, on its open pull request #41\. Nova says:\nNow the README\./);
  assert.equal(asked.reads, 0, "Nova's last read knew #41: GitHub's list isn't read again");

  const pushed = await publish(h, follow);
  assert.equal(created.length, 1, 'no second pull request opened');
  assert.equal(remoteHead(origin, first.branch!), pushed, "its commit went onto #41's branch");
  assert.equal(sh(`git merge-base --is-ancestor ${opened.headOid} ${pushed} && echo ff`, origin), 'ff', 'a fast-forward of what #41 had');
  assert.equal(h.store.job(follow.id)!.pr_url, 'https://github.com/owner/name/pull/41');
  assert.ok(h.store.board(follow.id).some(b => b.text.startsWith(`Pushed onto pull request #41 (${first.branch})`)));

  // the next follow-up, after one that pushed onto it, goes onto it too
  github.get(41)!.headOid = pushed;
  lastRead(h, github, [41]);
  assert.match((await tellTask(h, o.id, 'And the docs.')).text, /^Started job \d+ on pull request #41 for it\.$/);
  assert.equal(newest(h, o.id).pr_number, 41);
});

test("the follow-up never force-pushes: when the pull request's branch has commits it lacks, its publish fails and they stay", async () => {
  const { h, origin, github, created } = harness();
  const { o, job: first } = await task(h);
  await publish(h, first);
  lastRead(h, github, [41]);
  await tellTask(h, o.id, 'Now the README.');
  const follow = newest(h, o.id);
  assert.equal(follow.pr_number, 41);
  // meanwhile someone else pushes onto #41's branch
  const other = mkdtempSync(join(tmpdir(), 'nova-follow-up-pr-other-'));
  sh(`git clone -q ${origin} c && cd c && git checkout -q ${first.branch} && echo theirs > b.txt && git add -A && git -c user.email=o@e -c user.name=O commit -qm theirs && git push -q origin ${first.branch}`, other);
  const theirs = remoteHead(origin, first.branch!);
  await assert.rejects(publish(h, follow), /rejected|fetch first|non-fast-forward/, "GitHub's side refuses the push: #41's branch moved");
  // its gates had judged its commit, so the push was tried: it wasn't sent back to be judged again
  const now = h.store.job(follow.id)!;
  assert.equal(JSON.parse(now.review!).judged, sh('git rev-parse HEAD', follow.worktree!), 'the commit it tried to push is the judged one');
  assert.notEqual(now.phase, 'verify', 'not sent back to its checks');
  assert.ok(!h.store.board(follow.id).some(b => b.text.startsWith('The gates judge it again')), 'no word of judging it again');
  assert.equal(remoteHead(origin, first.branch!), theirs, 'their commit is still there');
  assert.equal(created.length, 1, 'and no pull request opened instead');
});

test("a follow-up's gates judge one commit, and publish pushes exactly it onto the pull request's branch (pr_head), not the follow-up's own", async () => {
  const { h, origin, github, created } = harness();
  const { o, job: first } = await task(h);
  await publish(h, first); // #41
  lastRead(h, github, [41]);
  await tellTask(h, o.id, 'Now the README.');
  const follow = newest(h, o.id);
  assert.deepEqual([follow.pr_number, follow.pr_head], [41, first.branch]);
  // meanwhile main moves on GitHub, so the gates' catch-up merges it: what they judge isn't the commit its expert made
  const other = mkdtempSync(join(tmpdir(), 'nova-follow-up-pr-main-'));
  sh(`git clone -q ${origin} c && cd c && echo later > c.txt && git add -A && git -c user.email=o@e -c user.name=O commit -qm later && git push -q origin main`, other);
  // its expert commits and reports; then its gates run for real, with checks that pass
  writeFileSync(join(follow.worktree!, 'a.txt'), 'the README\n');
  sh(`git add -A && git commit -qm 'job ${follow.id}'`, follow.worktree!);
  const made = sh('git rev-parse HEAD', follow.worktree!);
  for (const s of h.store.steps(follow.id)) h.store.updateStep(s.id, { status: 'done' });
  h.store.updateJob(follow.id, { phase: 'verify' });
  h.verify = async () => [{ command: 'npm test', cwd: '.', passed: true, output: '' }];
  await (h as any).runGates(follow.id);

  const done = h.store.job(follow.id)!;
  assert.equal(done.status, 'done', done.result ?? '');
  const { judged } = JSON.parse(done.review!);
  assert.match(judged, /^[0-9a-f]{40}$/);
  assert.equal(remoteHead(origin, first.branch!), judged, "#41's branch on GitHub is exactly the judged commit");
  assert.notEqual(judged, made, "the gates judged its commit with main's latest merged in");
  assert.equal(sh(`git merge-base --is-ancestor ${made} ${judged} && echo in`, origin), 'in', "the judged commit holds its expert's");
  assert.equal(sh(`git merge-base --is-ancestor ${follow.head_start} ${judged} && echo ff`, origin), 'ff', 'a fast-forward of what #41 had');
  assert.throws(() => remoteHead(origin, follow.branch!), "the follow-up's own branch never went to GitHub");
  assert.equal(done.pr_url, 'https://github.com/owner/name/pull/41');
  assert.ok(h.store.board(follow.id).some(b => b.text.startsWith(`Pushed onto pull request #41 (${first.branch})`)));
  assert.equal(created.length, 1, 'no second pull request');
});

test('with several pull requests the newest still open is continued; with none open, the follow-up opens a new one', async () => {
  const { h, github, created } = harness();
  const { o, job: a } = await task(h);
  await publish(h, a); // #41
  // a second pull request for the same objective, as a follow-up opened before this fix
  const b = await h.startTask(o, o.account, 'More of it.');
  assert.equal(b.pr_number, null);
  await publish(h, b); // #42
  assert.equal(h.store.job(b.id)!.pr_url, 'https://github.com/owner/name/pull/42');

  lastRead(h, github, [41, 42]);
  assert.match((await tellTask(h, o.id, 'One.')).text, /^Started job \d+ on pull request #42 for it\.$/, 'both open: the newest');
  end(h, newest(h, o.id));

  github.get(42)!.state = 'CLOSED';
  lastRead(h, github, [41, 42]);
  assert.match((await tellTask(h, o.id, 'Two.')).text, /^Started job \d+ on pull request #41 for it\.$/, '#42 closed: the newest still open');
  assert.equal(newest(h, o.id).pr_head, a.branch);
  end(h, newest(h, o.id));

  github.get(41)!.state = 'MERGED';
  lastRead(h, github, [41, 42]);
  const three = await tellTask(h, o.id, 'Three.');
  const fresh = newest(h, o.id);
  assert.equal(three.text, `Started job ${fresh.id} for it.`, 'none open: a new pull request, as before');
  assert.deepEqual([fresh.pr_number, fresh.pr_head, fresh.head_start], [null, null, null]);
  assert.doesNotMatch(h.store.steps(fresh.id)[0].brief, /open pull request #/);
  await publish(h, fresh);
  assert.equal(created.length, 3);
  assert.equal(h.store.job(fresh.id)!.pr_url, 'https://github.com/owner/name/pull/43');
});

test("a pull request Nova's last read doesn't know yet is read from GitHub before deciding", async () => {
  const { h, github, asked, created } = harness();
  lastRead(h, github, []); // read before the task's pull request opened
  const { o, job } = await task(h);
  await publish(h, job); // #41 opens: GitHub knows it, Nova's last read doesn't
  assert.equal(h.pulls.get('demo')!.open.length, 0);
  assert.match((await tellTask(h, o.id, 'More.')).text, /^Started job \d+ on pull request #41 for it\.$/);
  assert.equal(asked.reads, 1, "GitHub's list was read again first");
  assert.equal(newest(h, o.id).pr_number, 41);
  assert.equal(created.length, 1);

  // GitHub's list doesn't show it even then (more open pull requests than one read lists): it is read on its own
  const second = harness();
  lastRead(second.h, second.github, []);
  const t = await task(second.h);
  await publish(second.h, t.job);
  second.h.pulls.refresh = async () => { second.asked.reads++; return []; };
  assert.match((await tellTask(second.h, t.o.id, 'More.')).text, /^Started job \d+ on pull request #41 for it\.$/);
  assert.equal(second.asked.reads, 1);
  assert.ok(second.asked.prs.includes(41), 'it asked GitHub about #41 itself');
});

test('one merged or closed since the last read is not continued: GitHub says so before the task starts, and a new pull request opens', async () => {
  const { h, origin, github, created } = harness();
  const { o, job } = await task(h);
  const pushed = await publish(h, job);
  lastRead(h, github, [41]); // the last read: open
  github.get(41)!.state = 'MERGED'; // merged since
  const told = await tellTask(h, o.id, 'More.');
  const fresh = newest(h, o.id);
  assert.equal(told.text, `Started job ${fresh.id} for it.`);
  assert.equal(fresh.pr_number, null);
  await publish(h, fresh);
  assert.equal(remoteHead(origin, job.branch!), pushed, "the merged pull request's branch is left as it was");
  assert.equal(created.length, 2, 'a new pull request opened');
});

test("when GitHub can't say whether it is still open, the follow-up doesn't start, rather than open a second pull request", async () => {
  const { h, github, asked, created } = harness();
  lastRead(h, github, []);
  const { o, job } = await task(h);
  await publish(h, job);
  asked.down = true;
  const told = await tellTask(h, o.id, 'More.');
  assert.equal(told.error, true);
  assert.match(told.text, /GitHub didn't return pull request #41/);
  assert.deepEqual(jobsOf(h, o.id).map(j => j.id), [job.id], 'no follow-up task');
  assert.equal(created.length, 1);
});

test("a follow-up never goes onto a pull request that isn't its objective's own", async () => {
  const { h, github, asked } = harness();
  const mine = await task(h, 'Mine');
  await publish(h, mine.job); // #41, objective Mine's
  github.set(50, { state: 'OPEN', head: 'their-branch', headOid: 'f'.repeat(40), author: 'teammate' });
  github.set(60, { state: 'OPEN', head: 'owner-branch', headOid: 'e'.repeat(40) }); // the owner's own, which no objective continues
  // another objective whose tasks ended without a pull request: a note, never a link, even one that ends like one
  const other = await task(h, 'Other');
  h.store.updateJob(other.job.id, { status: 'done', phase: 'done', pr_url: `pushed ${other.job.branch} (the remote is not on GitHub, so no PR)` });
  const again = await h.startTask(other.o, other.o.account, 'More.');
  h.store.updateJob(again.id, { status: 'done', phase: 'done', pr_url: 'pushed nova/9-x/pull/50' });
  lastRead(h, github, [41, 50, 60]);
  asked.prs.length = 0;

  const told = await tellTask(h, other.o.id, 'Then the docs.');
  const follow = newest(h, other.o.id);
  assert.equal(told.text, `Started job ${follow.id} for it.`);
  assert.deepEqual([follow.pr_number, follow.pr_head], [null, null]);
  assert.deepEqual(asked.prs, [], 'no pull request was even looked at for it');
});

test("the clash check counts the pull requests the objective's own tasks opened as its own", async () => {
  const { h, github } = harness();
  const { o, job } = await task(h, 'Shorter lines', { files: ['a.txt'] });
  await publish(h, job); // #41 changes a.txt
  github.set(50, { state: 'OPEN', head: 'their-branch', headOid: 'f'.repeat(40), author: 'teammate', files: ['a.txt'] });
  lastRead(h, github, [41, 50]);
  const clashes = await h.overlapsFor(h.objectives.get(o.id)!);
  assert.deepEqual(clashes.map(c => /^pull request #(\d+)/.exec(c)?.[1]), ['50'], `its own #41 is no clash: ${clashes.join('; ')}`);
});

test("words told one after another before the expert's next turn all reach it: none replaces another", async () => {
  const { h } = harness();
  const { o, job } = await task(h);
  const step = () => h.store.steps(job.id).find(s => s.role === 'expert')!;
  assert.equal(step().status, 'pending', 'its expert has not run yet');
  for (const words of ['One.', 'Two.', 'Two.', 'Three.']) assert.equal(await h.tellTask(o, words, NOVA), `Job ${job.id} went back to its expert with it.`);
  const next = step().next_message ?? '';
  for (const words of ['One.', 'Two.', 'Three.']) assert.equal(next.split(`Nova says, on this task:\n${words}`).length - 1, 1, `"${words}" reaches it once:\n${next}`);
  assert.ok(next.indexOf('One.') < next.indexOf('Two.') && next.indexOf('Two.') < next.indexOf('Three.'), 'in the order they came');
  // once its expert has reported, the next words start afresh
  h.store.updateStep(step().id, { status: 'done', next_message: null });
  await h.tellTask(o, 'Four.', NOVA);
  assert.equal(step().next_message, 'Nova says, on this task:\nFour.\n\nAct on it, commit, and report again.');
});

test('words that come while a follow-up task starts reach it, rather than starting a second', async () => {
  const { h, github } = harness();
  const { o, job } = await task(h);
  await publish(h, job);
  lastRead(h, github, [41]);
  const [one, two] = await Promise.all([h.tellTask(o, 'One.', NOVA), h.tellTask(o, 'Two.', NOVA)]);
  const follow = newest(h, o.id);
  assert.equal(one, `Started job ${follow.id} on pull request #41 for it.`);
  assert.equal(two, `Job ${follow.id} went back to its expert with it.`);
  assert.equal(jobsOf(h, o.id).length, 2, 'one follow-up task');
  assert.match(h.store.steps(follow.id)[0].next_message ?? '', /^Nova says, on this task:\nTwo\./);
});
