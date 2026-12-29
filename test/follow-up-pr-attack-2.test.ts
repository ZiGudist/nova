// A second attack on job 51: a follow-up task continues its objective's own open pull request, and words that come
// before an expert's next turn are added to what it has not read yet rather than replacing it. Same set-up as
// follow-up-pr.test.ts: origin says github.com/owner/name but is a local bare repository, gh pr create is a stand-in
// that opens the next number, and what GitHub says about each pull request is a fake each test sets.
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
const expertStep = (h: H, job: JobRow) => h.store.steps(job.id).find(s => s.role === 'expert')!;

test("words after a message Nova itself left for the expert (a usage limit, an attack's holes) are added after it: none is lost", async () => {
  const { h } = harness();
  const { o, job } = await task(h);
  // its run stopped at a usage limit: that message waits for its next turn
  const limit = 'You were stopped by a usage limit. Check your worktree and continue from where you were.';
  h.store.updateStep(expertStep(h, job).id, { status: 'pending', next_message: limit });
  assert.equal(await h.tellTask(o, 'One: the README.', NOVA), `Job ${job.id} went back to its expert with it.`);
  // an attack's holes come back to the expert the same way, then more words
  const holes = 'The attack on your change found holes, and committed failing tests for them.';
  (h as any).backToExpert(h.store.job(job.id), holes);
  assert.equal(await h.tellTask(o, 'Two: the docs.', NOVA), `Job ${job.id} went back to its expert with it.`);
  const next = expertStep(h, job).next_message ?? '';
  const at = [limit, 'One: the README.', holes, 'Two: the docs.'].map(m => next.indexOf(m));
  assert.ok(at.every(i => i >= 0), `each reaches it:\n${next}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, `in the order they came:\n${next}`);
  assert.equal(expertStep(h, job).status, 'pending');
});

test('words that differ only by a prefix are both kept: only the same message twice is kept once', async () => {
  const { h } = harness();
  const { o, job } = await task(h);
  for (const words of ['Rename the flag and update the docs.', 'Update the docs.', 'docs.', 'Rename the flag and update the docs.']) await h.tellTask(o, words, NOVA);
  const next = expertStep(h, job).next_message ?? '';
  for (const words of ['Rename the flag and update the docs.', 'Update the docs.', 'docs.']) {
    assert.equal(next.split(`Nova says, on this task:\n${words}\n`).length - 1, 1, `"${words}" reaches it once:\n${next}`);
  }
  // the owner's words and Nova's are different messages, even when the words are the same
  await h.tellTask(o, 'docs.', 'ziad');
  assert.equal((expertStep(h, job).next_message ?? '').split('on this task:\ndocs.\n').length - 1, 2);
});

test("one the last read shows open but GitHub says closed is skipped, and the objective's next still-open pull request is continued", async () => {
  const { h, origin, github, asked, created } = harness();
  const { o, job: a } = await task(h);
  await publish(h, a); // #41
  const b = await h.startTask(o, o.account, 'More of it.');
  const bHead = await publish(h, b); // #42, newer
  end(h, h.store.job(b.id)!);
  lastRead(h, github, [41, 42]); // both open when Nova last read
  github.get(42)!.state = 'CLOSED'; // closed since
  asked.prs.length = 0;
  const told = await h.tellTask(o, 'More.', NOVA);
  const follow = newest(h, o.id);
  assert.equal(told, `Started job ${follow.id} on pull request #41 for it.`);
  assert.deepEqual([follow.pr_number, follow.pr_head], [41, a.branch]);
  assert.deepEqual(asked.prs.slice(0, 2), [42, 41], 'GitHub was asked about the newest first');
  await publish(h, follow);
  assert.equal(remoteHead(origin, b.branch!), bHead, "the closed pull request's branch is left as it was");
  assert.equal(created.length, 2, 'no third pull request');
});

test("when the follow-up can't start, words that waited on it start the next one, and each caller hears what happened to theirs", async () => {
  const { h, github, created } = harness();
  const { o, job } = await task(h);
  await publish(h, job); // #41
  lastRead(h, github, [41]);
  // GitHub doesn't answer the first follow-up's two reads of #41, then is back
  let failures = 2;
  const fetchOne = h.pulls.fetchOne;
  h.pulls.fetchOne = async (repo: string, n: number) => { if (failures > 0) { failures--; throw new Error(`GitHub didn't return pull request #${n} of ${repo}: timeout`); } return fetchOne(repo, n); };
  const [one, two, three] = await Promise.allSettled([h.tellTask(o, 'One.', NOVA), h.tellTask(o, 'Two.', NOVA), h.tellTask(o, 'Three.', NOVA)]);
  assert.equal(one.status, 'rejected', 'the first caller hears its words started nothing');
  assert.match(String((one as PromiseRejectedResult).reason), /GitHub didn't return pull request #41/);
  const follow = newest(h, o.id);
  assert.equal(jobsOf(h, o.id).length, 2, 'one follow-up task');
  assert.deepEqual([two.status === 'fulfilled' && two.value, three.status === 'fulfilled' && three.value], [`Started job ${follow.id} on pull request #41 for it.`, `Job ${follow.id} went back to its expert with it.`]);
  const step = expertStep(h, follow);
  assert.match(step.brief, /Nova says:\nTwo\./);
  assert.match(step.next_message ?? '', /Nova says, on this task:\nThree\./);
  assert.doesNotMatch(`${step.brief}\n${step.next_message}`, /One\./, 'words whose caller heard they started nothing are not passed on as if they had');
  assert.equal(follow.pr_number, 41);
  assert.equal(created.length, 1);
});
