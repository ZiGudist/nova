// Attacks on the follow-up task that continues its objective's own open pull request (job 51). Same set-up as
// follow-up-pr.test.ts: the project's origin says github.com/owner/name but is a local bare repository, gh pr create is
// a stand-in that opens the next number, and what GitHub says about each pull request is a fake each test sets.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobRow } from '../src/db.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-follow-up-attack-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { NOVA, agentAddress } = await import('../src/mailbox.ts');

type H = InstanceType<typeof Harness>;
interface Gh { state: 'OPEN' | 'MERGED' | 'CLOSED'; head: string; headOid: string; author?: string; files?: string[]; repo?: string }

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

const pull = (n: number, g: Gh) => ({
  number: n, title: `PR ${n}`, url: `https://github.com/${g.repo ?? 'owner/name'}/pull/${n}`, author: g.author ?? 'me', draft: false, createdAt: '', updatedAt: '',
  base: 'main', head: g.head, headOid: g.headOid, fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 0, checkList: [],
  files: g.files ?? ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: (g.author ?? 'me') === 'me', nova: g.head.startsWith('nova/'), jobId: null, behindBy: 0,
}) as any;

/** Nova's last read of GitHub, of `repo`: these pull requests, as `github` says they are. */
function lastRead(h: H, github: Map<number, Gh>, numbers: number[], repo = 'owner/name') {
  const shown = numbers.map(n => [n, github.get(n)!] as const);
  (h.pulls as any).cache.set('demo', {
    project: 'demo', repo, base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: null, baseChecks: [], at: Date.now(),
    open: shown.filter(([, g]) => g.state === 'OPEN').map(([n, g]) => pull(n, { ...g, repo })),
    recent: shown.filter(([, g]) => g.state !== 'OPEN').map(([n, g]) => ({ number: n, title: `PR ${n}`, url: `https://github.com/${repo}/pull/${n}`, state: g.state, at: '', author: g.author ?? 'me', base: 'main', head: g.head, ours: true, failing: [] })),
  });
}

function harness() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-follow-up-attack-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-follow-up-attack-repo-'));
  const origin = join(root, 'origin.git');
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${origin}.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'], mode: 'experts' } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {};
  const github = new Map<number, Gh>();
  const asked = { reads: 0, prs: [] as number[] };
  let next = 41;
  const created: string[] = [];
  h.runPrCreate = async (command: string, cwd: string) => {
    created.push(command);
    const n = next++;
    github.set(n, { state: 'OPEN', head: /--head '([^']+)'/.exec(command)![1], headOid: sh('git rev-parse HEAD', cwd) });
    return { code: 0, stdout: `https://github.com/owner/name/pull/${n}\n`, stderr: '', timedOut: false, ms: 1 };
  };
  h.pulls.refresh = async () => { asked.reads++; lastRead(h, github, [...github.keys()]); return []; };
  h.pulls.fetchOne = async (repo: string, n: number) => {
    asked.prs.push(n);
    const g = github.get(n);
    if (!g || (g.repo ?? 'owner/name') !== repo) throw new Error(`GitHub didn't return pull request #${n} of ${repo}: not found`);
    return { ...pull(n, g), state: g.state };
  };
  return { h, origin, github, asked, created };
}

const newest = (h: H, objective: number) => h.store.get<JobRow>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', objective)!;
const jobsOf = (h: H, objective: number) => h.store.all<JobRow>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id', objective);

async function task(h: H, title = 'Shorter lines', extra: Record<string, unknown> = {}) {
  const o = await h.objectives.propose({ project: 'demo', title, objective: title, done_when: ['done'], ...extra });
  h.objectives.start(o.id, 'the owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), `the task for ${title}`);
  return { o: h.objectives.get(o.id)!, job: newest(h, o.id) };
}

async function publish(h: H, job: JobRow) {
  writeFileSync(join(job.worktree!, 'a.txt'), `changed by job ${job.id}\n`);
  sh(`git add -A && git commit -qm 'job ${job.id}'`, job.worktree!);
  // as its gates leave it: the commit its checks passed and its review read, the one publish pushes
  const judged = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { review: JSON.stringify({ judged, reviewedHead: judged }) });
  await (h as any).publish(h.store.job(job.id));
  return judged;
}

/** Everything the task's expert will read: the step's next message and its unread mail. */
function heard(h: H, job: JobRow) {
  const step = h.store.steps(job.id).find(s => s.role === 'expert')!;
  const mail = h.store.all<{ body: string }>('SELECT body FROM mail WHERE to_addr = ? AND read_at IS NULL', agentAddress(job.project, job.id, 'expert'));
  return [step.brief, step.next_message ?? '', ...mail.map(m => m.body)].join('\n---\n');
}

test('BREAK: every set of words that comes while a follow-up task starts reaches its expert, not only the last', async () => {
  const { h, github } = harness();
  const { o, job } = await task(h);
  await publish(h, job); // #41
  lastRead(h, github, [41]);
  const answers = await Promise.all([h.tellTask(o, 'One: the README.', NOVA), h.tellTask(o, 'Two: the docs.', NOVA), h.tellTask(o, 'Three: the changelog.', NOVA)]);
  const follow = newest(h, o.id);
  assert.equal(jobsOf(h, o.id).length, 2, 'one follow-up task');
  assert.equal(answers[0], `Started job ${follow.id} on pull request #41 for it.`);
  // each caller was told its words reached the task, so each set of them must be there for its expert to read
  const all = heard(h, follow);
  for (const words of ['One: the README.', 'Two: the docs.', 'Three: the changelog.']) assert.ok(all.includes(words), `"${words}" never reaches job ${follow.id}'s expert (answers: ${answers.join(' | ')}). It reads:\n${all}`);
});

test("a last read of another repository (the project's moved since) doesn't stand for this one's: GitHub is asked, and the open pull request is continued", async () => {
  const { h, github, asked, created } = harness();
  const { o, job } = await task(h);
  await publish(h, job); // #41 of owner/name, open
  // Nova's last read is of the project's new repository, where #41 is some other, closed pull request
  github.set(41, { ...github.get(41)! });
  (h.pulls as any).cache.set('demo', {
    project: 'demo', repo: 'someone/else', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: null, baseChecks: [], at: Date.now(), open: [],
    recent: [{ number: 41, title: 'theirs', url: 'https://github.com/someone/else/pull/41', state: 'CLOSED', at: '', author: 'x', base: 'main', head: 'x', ours: false, failing: [] }],
  });
  h.pulls.refresh = async () => { asked.reads++; return []; }; // and reading again shows the same
  const told = await h.tellTask(o, 'More.', NOVA);
  assert.equal(told, `Started job ${newest(h, o.id).id} on pull request #41 for it.`);
  assert.ok(asked.prs.includes(41), 'GitHub was asked about owner/name#41 itself');
  assert.equal(created.length, 1, 'no second pull request');
});

test("a job's link to another repository's pull request never makes this repository's same number the objective's", async () => {
  const { h, origin, github, created } = harness();
  const { o, job } = await task(h);
  // its task's pull request is in another repository (a link only, as gh printed it)
  h.store.updateJob(job.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/someone/else/pull/41' });
  // owner/name#41 is open, but it is a teammate's
  github.set(41, { state: 'OPEN', head: 'their-branch', headOid: 'f'.repeat(40), author: 'teammate' });
  lastRead(h, github, [41]);
  const told = await h.tellTask(o, 'More.', NOVA).catch((e: Error) => `refused: ${e.message}`);
  assert.ok(!jobsOf(h, o.id).some(j => j.pr_number === 41), `no task continues the teammate's #41 (${told})`);
  assert.throws(() => sh('git rev-parse --verify refs/heads/their-branch', origin), 'nothing pushed to their branch');
  assert.ok(created.length <= 1);
});

test("the clash check still reports a pull request the objective only names in a note, or that another objective's task opened", async () => {
  const { h, github } = harness();
  const other = await task(h, 'Other', { files: ['a.txt'] });
  await publish(h, other.job); // #41, the other objective's, changes a.txt
  const { o, job } = await task(h, 'Shorter lines', { files: ['a.txt'] });
  h.store.updateJob(job.id, { status: 'done', phase: 'done', pr_url: 'pushed nova/9-x/pull/50' });
  github.set(50, { state: 'OPEN', head: 'their-branch', headOid: 'f'.repeat(40), author: 'teammate', files: ['a.txt'] });
  lastRead(h, github, [41, 50]);
  const clashes = await h.overlapsFor(h.objectives.get(o.id)!);
  assert.deepEqual(clashes.map(c => /^pull request #(\d+)/.exec(c)?.[1]).filter(Boolean).sort(), ['41', '50'], clashes.join('; '));
});

test("an objective that continues the owner's pull request: the follow-up goes onto it, and says so", async () => {
  const { h, origin, github, created } = harness();
  // the owner's own pull request #60, on a branch of owner/name
  const clone = mkdtempSync(join(tmpdir(), 'nova-follow-up-attack-owner-'));
  sh(`git clone -q ${origin} c && cd c && git checkout -q -b owner-branch && echo mine > b.txt && git add -A && git -c user.email=o@e -c user.name=O commit -qm mine && git push -q origin owner-branch`, clone);
  github.set(60, { state: 'OPEN', head: 'owner-branch', headOid: sh('git rev-parse refs/heads/owner-branch', origin) });
  lastRead(h, github, [60]);
  const { o, job } = await task(h, 'Fix #60', { pr: 60 });
  assert.equal(job.pr_number, 60);
  const pushed = await publish(h, job);
  assert.equal(sh('git rev-parse refs/heads/owner-branch', origin), pushed);
  github.get(60)!.headOid = pushed;
  lastRead(h, github, [60]);
  const told = await h.tellTask(o, 'More.', NOVA);
  const follow = newest(h, o.id);
  assert.equal(told, `Started job ${follow.id} on pull request #60 for it.`);
  assert.deepEqual([follow.pr_number, follow.pr_head], [60, 'owner-branch']);
  assert.equal(created.length, 0, 'no pull request opened at all');
});
