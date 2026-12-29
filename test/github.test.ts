import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'nova-gh-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { readChecks, readPull, mergeBlocker, unsettledChecks } = await import('../src/pulls.ts');
const { Watch } = await import('../src/watch.ts');
const { Nova } = await import('../src/nova.ts');
const { novaTools } = await import('../src/tools.ts');
const { readDeviceLogin, findCheckouts } = await import('../src/settings.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A checkout whose origin is configured as github.com/owner/name but quietly redirected to a local bare repository, so nothing reaches GitHub. */
function githubLikeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-gh-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\ntwo\nthree\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return { project, bare: join(root, 'origin.git') };
}

function harness(project: string, extra: Record<string, unknown> = {}) {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'], ...extra } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {}; // no real agents in tests
  return h;
}

const fakePr = (over: Record<string, unknown> = {}) => ({
  number: 7, title: 'Feature', url: 'https://github.com/owner/name/pull/7', author: 'me', draft: false, createdAt: '', updatedAt: new Date().toISOString(),
  base: 'main', head: 'feat/pr', headOid: 'h1', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1,
  files: ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: true, trusted: true, nova: false, jobId: null, behindBy: 0, state: 'OPEN', ...over,
}) as any;

const brief = { goal: 'g', done_when: ['d'] };
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

test('GitHub check states, pull requests and the merge guard', () => {
  assert.deepEqual(readChecks(null), { checks: 'none', failing: [], count: 0, items: [] }, 'a repository without CI has no checks');
  const failed = readChecks({ state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'u' }, { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' }, { __typename: 'StatusContext', context: 'snyk', state: 'ERROR', targetUrl: null }] } });
  assert.equal(failed.checks, 'failure');
  assert.deepEqual(failed.failing.map(f => f.name), ['lint', 'snyk']);
  assert.deepEqual(failed.items.map(f => `${f.name}:${f.kind}:${f.state}`), ['lint:run:failure', 'docs:run:skipped', 'snyk:status:failure'], 'every check is kept, with its kind');
  assert.equal(readChecks({ state: 'PENDING', contexts: { nodes: [{ __typename: 'CheckRun', name: 't', status: 'IN_PROGRESS' }] } }).checks, 'pending');
  // a check the watcher stopped counting (an outside service out of quota): the rest decide, while it fails with the same message
  const scan = { state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'StatusContext', context: 'security/scan', state: 'ERROR', description: 'You have used your limit of private tests', targetUrl: null }] } };
  const noise = [{ name: 'security/scan', detail: 'You have used your limit of private tests', reason: 'the scanner is out of quota' }];
  const quiet = readChecks(scan, noise);
  assert.equal(quiet.checks, 'success');
  assert.deepEqual(quiet.failing, []);
  assert.equal(quiet.items.find(i => i.name === 'security/scan')?.notCounted, 'the scanner is out of quota', 'still listed, with the reason');
  assert.equal(quiet.items.find(i => i.name === 'security/scan')?.detail, 'You have used your limit of private tests');
  assert.equal(readChecks({ ...scan, contexts: { nodes: [scan.contexts.nodes[0], { ...scan.contexts.nodes[1], description: 'Vulnerabilities found' }] } }, noise).checks, 'failure', 'failing another way counts again');
  assert.equal(readChecks({ state: 'FAILURE', contexts: { nodes: [...scan.contexts.nodes, { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS' }] } }, noise).checks, 'pending');

  const p = readPull({ number: 3, url: 'https://github.com/o/n/pull/3', author: { login: 'me' }, headRefName: 'nova/3-x', headRefOid: 'abc', baseRefName: 'dev', mergeable: 'MERGEABLE', files: { nodes: [{ path: 'a' }] } }, 'me', new Map([['https://github.com/o/n/pull/3', 12]]));
  assert.equal(p.ours, true);
  assert.equal(p.nova, true);
  assert.equal(p.jobId, 12);
  assert.equal(readPull({ number: 4, author: { login: 'them' }, headRefName: 'x' }, 'me', new Map()).ours, false);

  const ok = { state: 'OPEN', draft: false, headOid: 'abc', mergeable: 'MERGEABLE' };
  assert.equal(mergeBlocker(ok, 'abc'), null, 'checks never block a merge');
  assert.match(mergeBlocker(ok, 'def')!, /new commits since you looked/);
  assert.match(mergeBlocker({ ...ok, mergeable: 'CONFLICTING' }, 'abc')!, /conflicts/);
  assert.match(mergeBlocker({ ...ok, mergeable: 'UNKNOWN' }, 'abc')!, /hasn't finished checking/);
  assert.match(mergeBlocker({ ...ok, draft: true }, 'abc')!, /draft/);
  assert.match(mergeBlocker({ ...ok, state: 'MERGED' }, 'abc')!, /merged/);
  assert.deepEqual(unsettledChecks({ checkList: [{ name: 'a', state: 'failure' }, { name: 'b', state: 'pending' }, { name: 'c', state: 'success' }, { name: 'd', state: 'failure', notCounted: 'out of quota' }] as any }), ['a', 'b'], 'failed and running checks need his OK; not-counted ones don\'t');
});

test('a fix task continues an open pull request on its own branch, fast-forward only', async () => {
  const { project, bare } = githubLikeRepo();
  sh('git checkout -qb feat/pr && echo pr > pr.txt && git add -A && git commit -qm pr && git push -q origin feat/pr && git checkout -q main', project);
  const headOid = sh('git rev-parse feat/pr', project);
  const h = harness(project);
  h.pulls.fetchOne = async () => fakePr({ headOid });

  const o = await h.objectives.propose({ project: 'demo', pr: 7, title: 'Fix the checks on #7', objective: 'x', done_when: ['d'] });
  assert.equal(o.pr, 7);
  const other = await h.objectives.propose({ project: 'demo', title: 'Something else', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  h.objectives.start(other.id, 'Owner');
  await assert.rejects(h.startTask(h.objectives.get(other.id)!, 'personal', 'fix', 7), /isn't part of objective/, "another objective can't push to someone's pull request");

  // its Start started its task on #7's own branch
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the objective's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  assert.equal(job.pr_number, 7);
  assert.equal(job.pr_head, 'feat/pr');
  assert.equal(job.head_start, headOid);
  assert.ok(existsSync(join(job.worktree!, 'pr.txt')), "the task starts from the pull request's branch");
  writeFileSync(join(job.worktree!, 'fix.txt'), 'fix\n');
  sh('git add -A && git commit -qm fix', job.worktree!);
  const fix = sh('git rev-parse HEAD', job.worktree!);
  // as its gates leave it: the commit its checks passed and its review read, the one publish pushes
  h.store.updateJob(job.id, { review: JSON.stringify({ judged: fix, reviewedHead: fix }) });
  await (h as any).publish(h.store.job(job.id));
  assert.equal(sh('git rev-parse feat/pr', bare), fix, 'the fix lands on the same pull request branch');
  assert.equal(h.store.job(job.id)!.pr_url, 'https://github.com/owner/name/pull/7', 'no new pull request');

  // someone else pushes to the branch meanwhile: the task's push fails instead of overwriting their commit
  h.pulls.fetchOne = async () => fakePr({ headOid: fix });
  const job2 = await h.startTask(h.objectives.get(o.id)!, 'personal', 'fix again', 7);
  sh('git fetch -q origin && git checkout -q -b theirs origin/feat/pr && echo theirs > theirs.txt && git add -A && git commit -qm theirs && git push -q origin theirs:feat/pr && git checkout -q main', project);
  writeFileSync(join(job2.worktree!, 'fix2.txt'), 'fix2\n');
  sh('git add -A && git commit -qm fix2', job2.worktree!);
  const fix2 = sh('git rev-parse HEAD', job2.worktree!);
  h.store.updateJob(job2.id, { review: JSON.stringify({ judged: fix2, reviewedHead: fix2 }) });
  await assert.rejects((h as any).publish(h.store.job(job2.id)), /failed/);
  assert.notEqual(sh('git log -1 --format=%s feat/pr', bare), 'fix2');
});

test('a task takes in the latest base before its checks, and a conflict goes back to its expert', async () => {
  const { project } = githubLikeRepo();
  const h = harness(project);
  const o = await h.objectives.propose({ project: 'demo', title: 't', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the objective's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  writeFileSync(join(job.worktree!, 'a.txt'), 'one\nTWO from the job\nthree\n');
  sh('git add -A && git commit -qm job', job.worktree!);

  writeFileSync(join(project, 'b.txt'), 'landed meanwhile\n');
  sh('git add -A && git commit -qm landed && git push -q origin main', project);
  assert.equal(await (h as any).catchUp(h.store.job(job.id)), true);
  assert.ok(existsSync(join(job.worktree!, 'b.txt')), 'the task has what landed on its base');

  writeFileSync(join(project, 'a.txt'), 'one\ntwo, changed on main\nthree\n');
  sh('git add -A && git commit -qm clash && git push -q origin main', project);
  assert.equal(await (h as any).catchUp(h.store.job(job.id)), false);
  assert.equal(h.store.job(job.id)!.phase, 'team', 'back at work');
  assert.match(h.store.steps(job.id)[0].next_message ?? '', /The latest origin\/main conflicts with your work in: a\.txt/);
});

/** Objective #N, started and worked by Nova, whose task's job opened a pull request: its id, and the job's. */
async function novaObjective(h: InstanceType<typeof Harness>) {
  const o = await h.objectives.propose({ project: 'demo', title: 'Feature', objective: 'x', done_when: ['d'] });
  h.store.run("UPDATE objectives SET status = 'started', lead = 'nova' WHERE id = ?", o.id);
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'Feature', brief, kind: 'expert', objectiveId: o.id });
  h.store.updateJob(job, { status: 'done', phase: 'done' });
  return { o: h.objectives.get(o.id)!, job };
}

test("the watch notes what is already there, sends each new problem on one of Nova's pull requests back to its expert once and three times at most, and keeps Nova's own current", async () => {
  const { project } = githubLikeRepo();
  const h = harness(project);
  const watch = new Watch(h);
  const told: { o: number; words: string; from: string }[] = [];
  h.tellTask = async (o, words, from) => { told.push({ o: o.id, words, from }); return 'Job 9 went back to its expert with it.'; };
  const updates: unknown[][] = [];
  h.pulls.updateBranch = async (...a: unknown[]) => { updates.push(a); return ''; };
  const { o, job } = await novaObjective(h);
  const read = (open: unknown[]) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: 'b1', baseChecks: [], open: open as any, recent: [], at: Date.now() });
  const lint = { name: 'lint', state: 'failure', url: 'https://ci/lint', detail: null };
  const ours = (over: Record<string, unknown>) => fakePr({ number: 8, nova: true, jobId: job, head: 'nova/8-x', ...over });
  // the pull request's own lines in the objective's thread
  const lines = () => h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'system' AND objective_id = ? ORDER BY id", o.id).map(c => c.text).filter(t => t.startsWith('#'));

  await watch.look(read([ours({ headOid: 'n1', checks: 'failure', failing: [lint] })]));
  assert.equal(told.length, 0, 'what was already there is not sent back');

  const now = read([
    ours({ headOid: 'n2', checks: 'failure', failing: [lint] }),
    // Owner's own and a teammate's: only read
    fakePr({ headOid: 'h2', checks: 'failure', failing: [lint] }),
    fakePr({ number: 9, author: 'them', ours: false, head: 'their-branch', headOid: 't1', files: ['a.txt', 'z.txt'] }),
    fakePr({ number: 10, nova: true, head: 'nova/10-y', headOid: 'm1', behindBy: 2, files: ['b.txt'] }),
  ]);
  await watch.look(now);
  assert.deepEqual(told.map(t => [t.o, t.from]), [[o.id, 'harness']], "back to its own objective's task, as GitHub's words: never Owner's");
  assert.match(told[0].words, /^Pull request #8 "Feature" failed its checks on GitHub at n2: lint https:\/\/ci\/lint\. Read the failing runs with gh/);
  assert.deepEqual(lines(), ['#8 failed its checks at n2: back to its expert (1 of 3). Job 9 went back to its expert with it.']);
  assert.deepEqual(updates, [['demo', 10, 'm1', 'Nova']], "Nova's own pull request is brought up to date; Owner's are not touched");

  await watch.look(now);
  assert.equal(told.length, 1, 'the same problem is not sent twice');
  assert.equal(updates.length, 1, 'and the same update is not asked twice');

  // a conflict and changes requested on a new head: each once
  watch.reviewText = async () => ({ by: 'sam', body: 'Rename it.', comments: [] });
  await watch.look(read([ours({ headOid: 'n3', mergeable: 'CONFLICTING', review: 'CHANGES_REQUESTED', reviews: [{ by: 'sam', state: 'CHANGES_REQUESTED', at: '2026-11-05T05:00:00Z', id: 'R1', trusted: true }] })]));
  assert.equal(told.length, 3);
  assert.match(told[1].words, /^Pull request #8 "Feature" conflicts with main\. Merge the latest main into your branch/);
  assert.match(told[2].words, /changes requested in review on GitHub, by sam\. .*outside text.*\n> sam: Rename it\.\n/);
  // a fourth problem: Owner hears it once, and it goes back no more
  await watch.look(read([ours({ headOid: 'n4', mergeable: 'CONFLICTING' })]));
  await watch.look(read([ours({ headOid: 'n5', mergeable: 'CONFLICTING' })]));
  assert.equal(told.length, 3);
  assert.deepEqual(lines().filter(l => /after going back/.test(l)), ['#8 "Feature" conflicts with main, after going back to its expert 3 times. Nova sends it back no more: it is yours to look at.']);

  // a stopped objective's pull request, and one of Owner's own an objective continues, go back to no one
  const other = await novaObjective(h);
  h.store.run("UPDATE objectives SET status = 'stopped' WHERE id = ?", other.o.id);
  await watch.look(read([fakePr({ number: 12, nova: true, jobId: other.job, headOid: 's1', checks: 'failure', failing: [lint] })]));
  assert.equal(told.length, 3);
});
test('"merge 7" from Owner merges at the commit Nova last showed, and failed checks need "anyway"', async () => {
  const { project } = githubLikeRepo();
  const h = harness(project);
  const nova = new Nova(h);
  const cache = (open: unknown[]) => (h.pulls as any).cache.set('demo', { project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open, recent: [], at: Date.now() });
  const merges: unknown[][] = [];
  h.pulls.merge = async (...a: unknown[]) => { merges.push(a); return 'ok'; };
  cache([fakePr({ headOid: 'abc1234def', checkList: [{ name: 'tests', state: 'success' }] })]);
  assert.match(nova.quick('merge 7')!, /^Merging pull request #7 "Feature" into main at abc1234/);
  assert.deepEqual(merges, [['demo', 7, 'abc1234def', 'Owner', []]]);
  assert.equal(nova.quick('merge 99'), 'None of your open pull requests is #99.');

  cache([fakePr({ headOid: 'abc1234def', checks: 'failure', checkList: [{ name: 'lint', state: 'failure' }, { name: 'tests', state: 'success' }] })]);
  assert.equal(nova.quick('merge 7'), '#7 has checks that failed or are still running: lint. Say "merge 7 anyway" to merge with them.');
  assert.equal(merges.length, 1, 'nothing merged without "anyway"');
  assert.match(nova.quick('merge 7 anyway')!, /with lint not passing/);
  assert.deepEqual(merges[1], ['demo', 7, 'abc1234def', 'Owner', ['lint']]);
});

test('a check failing the same way across pull requests is not counted, so no expert goes back over it, and counts again once it passes', async () => {
  const { project } = githubLikeRepo();
  const h = harness(project);
  h.pulls.refresh = async () => [];
  const watch = new Watch(h);
  const told: number[] = [];
  h.tellTask = async o => { told.push(o.id); return 'back'; };
  const { job } = await novaObjective(h);
  const scan = (pr: number) => ({ name: 'security/scan', kind: 'status', state: 'failure', url: 'https://scanner/x', detail: 'You have used your limit of private tests' });
  const read = (open: unknown[], baseChecks: unknown[] = []) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: 'b1', baseChecks: baseChecks as any, open: open as any, at: Date.now(),
    recent: [334, 333].map(n => ({ number: n, title: 't', url: '', state: 'MERGED', at: '', author: 'me', base: 'main', head: 'x', ours: true, trusted: true, fork: false, failing: [scan(n)] })) as any });
  const failingPr = (n: number, over: Record<string, unknown> = {}) => fakePr({ number: n, headOid: `h${n}`, checks: 'failure', failing: [scan(n)], checkList: [scan(n)], files: [`f${n}`], ...over });
  await watch.look(read([]));  // the first look only notes what's there
  await watch.look(read([failingPr(7), failingPr(8, { nova: true, jobId: job })]));
  const [n] = h.pulls.noise('demo');
  assert.deepEqual([n.name, n.by], ['security/scan', 'Nova']);
  assert.match(n.reason, /^it fails the same way on open pull requests #7, #8 and on 2 recently merged ones \(#334, #333\)/);
  assert.equal(told.length, 0, "Nova's own pull request isn't sent back over it");
  // the same set again: no second line
  await watch.look(read([failingPr(7), failingPr(8, { nova: true, jobId: job })]));
  assert.equal(h.store.all("SELECT id FROM chat WHERE text LIKE 'Nova stopped counting%'").length, 1);

  await watch.look(read([failingPr(7)], [{ ...scan(0), state: 'success' }]));
  assert.equal(h.pulls.noise('demo').length, 0, 'it passed on the base, so it counts again');
  await watch.look(read([failingPr(7)], [{ ...scan(0), state: 'success' }]));
  assert.equal(h.pulls.noise('demo').length, 0, 'and it stays counted while it passes there');
});
test('account limits are read the way claude.ai shows them: percent to share, each window on its own, resets in seconds', async () => {
  const { readLimits } = await import('../src/accounts.ts');
  // the shape Claude's usage call returned for an account on 31 October 2026, trimmed
  const raw = {
    five_hour: { utilization: 0, resets_at: '2026-10-31T06:19:59.822217+00:00' },
    seven_day: { utilization: 40, resets_at: '2026-10-31T22:59:59.822240+00:00' },
    seven_day_opus: { utilization: 90, resets_at: '2026-11-01T00:00:00+00:00' },
    limits: [
      { kind: 'session', group: 'session', percent: 0, resets_at: '2026-10-31T06:19:59.822217+00:00', is_active: false, scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 40, resets_at: '2026-10-31T22:59:59.822240+00:00', is_active: true, scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: 0, resets_at: '2026-10-31T23:00:00+00:00', is_active: false, scope: { model: { display_name: 'Fable', id: null }, surface: null } },
    ],
  };
  const u = readLimits(raw);
  assert.equal(u.fiveHour, 0);
  assert.equal(u.sevenDay, 0.4, '40 percent is a share of 0.4, and it is the week for all models, never the bigger per-model week');
  assert.equal(u.sevenDayResets, Math.floor(Date.parse('2026-10-31T22:59:59Z') / 1000));
  assert.deepEqual(u.limits!.map(l => [l.label, l.percent, l.active]), [['Current session', 0, false], ['This week, all models', 40, true], ['This week, Fable', 0, false]]);
  // without the list (an older Claude), the window fields stand in
  const old = readLimits({ five_hour: { utilization: 12, resets_at: null }, seven_day: { utilization: 55, resets_at: '2026-11-02T06:00:00Z' } });
  assert.equal(old.fiveHour, 0.12);
  assert.equal(old.sevenDay, 0.55);
  assert.equal(old.fiveHourResets, null);

  // a running session's rate-limit event changes only whether the account is allowed, never the figures
  const { project } = githubLikeRepo();
  const h = harness(project);
  h.accounts.save('personal', { ...u, status: 'allowed', at: Date.now() });
  h.accounts.record('personal', { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.41 });
  assert.equal(h.accounts.usage('personal')!.sevenDay, 0.4);
  h.accounts.record('personal', { status: 'rejected', rateLimitType: 'five_hour', utilization: 1 });
  assert.equal(h.accounts.usage('personal')!.status, 'rejected');
  assert.equal(h.accounts.usage('personal')!.fiveHour, 0);
  assert.equal(h.accounts.usage('personal')!.limits!.length, 3, 'the full list survives');
});

test("a standing order merges once green at the commit Owner asked about, and anything he didn't allow stops it", async () => {
  const { project } = githubLikeRepo();
  const h = harness(project);
  h.pulls.refresh = async () => [];
  h.pulls.fetchOne = async () => ({ ...fakePr({ headOid: 'h1', checkList: [{ name: 'tests', state: 'pending' }] }), state: 'OPEN' });
  const merges: unknown[][] = [];
  h.pulls.merge = async (...a: unknown[]) => { merges.push(a); return 'ok'; };
  const scan = { name: 'security/snyk', state: 'failure', detail: 'quota' };
  const passed = { name: 'tests', state: 'success' };
  const read = (open: unknown[], recent: unknown[] = []) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: 'b1', baseChecks: [], open: open as any, recent: recent as any, at: Date.now() });
  const said = () => h.store.get<any>("SELECT * FROM chat WHERE who = 'watcher' ORDER BY id DESC LIMIT 1")!;
  const status = (id: number) => h.store.get<{ status: string }>('SELECT status FROM merge_orders WHERE id = ?', id)!.status;
  // whose pull requests are whose comes from Nova's last read of GitHub
  (h.pulls as any).cache.set('demo', read([]));

  const o = await h.pulls.orderMerge('demo', 7, ['Security/'], 'merge 7 when it is green, snyk can fail', null, 'demo/watcher');
  assert.equal(o.head, 'h1');
  assert.match(said().text, /^demo pull requests: I'll merge #7 "Feature" into main as soon as its checks pass at h1, apart from Security\/, which may fail/);
  assert.equal(said().pr, 7);

  // checks still running, a draft, or GitHub still working out conflicts: it waits
  await h.pulls.advanceOrders(read([fakePr({ headOid: 'h1', checks: 'pending', checkList: [{ name: 'tests', state: 'pending' }, scan] })]));
  await h.pulls.advanceOrders(read([fakePr({ headOid: 'h1', draft: true, checkList: [passed, scan] })]));
  await h.pulls.advanceOrders(read([fakePr({ headOid: 'h1', mergeable: 'UNKNOWN', checkList: [passed, scan] })]));
  assert.equal(merges.length, 0);
  assert.equal(status(o.id), 'waiting');

  // green apart from the check he allowed (matched by the start of its name): it merges at his commit, confirming only that one
  await h.pulls.advanceOrders(read([fakePr({ headOid: 'h1', checks: 'failure', checkList: [passed, scan] })]));
  assert.deepEqual(merges, [['demo', 7, 'h1', 'Owner, through their standing order', ['security/snyk'], 'watcher']]);
  assert.equal(status(o.id), 'merged');
  assert.equal(h.pulls.orders().length, 0);

  // new commits since he asked, a conflict, or a failed check he didn't allow: it stops, and he is told why
  const moved = await h.pulls.orderMerge('demo', 7, [], 'merge it when green', null, 'demo/watcher');
  await h.pulls.advanceOrders(read([fakePr({ headOid: 'h2', checkList: [passed] })]));
  assert.equal(status(moved.id), 'cancelled');
  assert.match(said().text, /Stopped waiting to merge #7 "Feature": it has new commits since you asked \(h1 became h2\)/);
  await h.pulls.orderMerge('demo', 7, [], 'w', null, 'demo/watcher');
  await h.pulls.advanceOrders(read([fakePr({ headOid: 'h1', mergeable: 'CONFLICTING', checkList: [passed] })]));
  assert.match(said().text, /it conflicts with main\.$/);
  await h.pulls.orderMerge('demo', 7, ['security/snyk'], 'w', null, 'demo/watcher');
  await h.pulls.advanceOrders(read([fakePr({ headOid: 'h1', checks: 'failure', checkList: [{ name: 'lint', state: 'failure' }, scan, passed] })]));
  assert.match(said().text, /: lint failed\.$/);
  // merged by hand meanwhile: the order closes, with no second merge
  await h.pulls.orderMerge('demo', 7, [], 'w', null, 'demo/watcher');
  await h.pulls.advanceOrders(read([], [{ number: 7, state: 'MERGED' }]));
  assert.match(said().text, /it was merged already, outside this order\.$/);
  assert.equal(merges.length, 1);

  // a newer order replaces a waiting one; a restart mid-merge leaves it waiting again; "cancel merge 7" stops it
  const first = await h.pulls.orderMerge('demo', 7, [], 'first', null, 'demo/watcher');
  const second = await h.pulls.orderMerge('demo', 7, ['lint'], 'second', null, 'demo/watcher');
  assert.equal(status(first.id), 'cancelled');
  assert.deepEqual(h.pulls.orders().map(x => x.id), [second.id]);
  h.store.run("UPDATE merge_orders SET status = 'merging' WHERE id = ?", second.id);
  h.pulls.start(); h.pulls.stop();
  assert.equal(status(second.id), 'waiting');
  const nova = new Nova(h);
  assert.equal(nova.quick('cancel merge 7'), "Cancelled: #7 won't merge by itself.");
  assert.equal(h.pulls.orders().length, 0);
  assert.equal(nova.quick('cancel merge 7'), 'Nothing is waiting to merge #7.');
  assert.equal(merges.length, 1);
});

test("Nova records Owner's order to merge when green on his own typed words in this turn, never on a contributor's pull request", async () => {
  const { project } = githubLikeRepo();
  const h = harness(project);
  h.pulls.refresh = async () => [];
  h.pulls.fetchOne = async (_repo: string, n: number) => ({ ...fakePr({ number: n, author: n === 340 ? 'them' : 'me', headOid: 'abc1234', checkList: [{ name: 'tests', state: 'pending' }, { name: 'security/snyk', state: 'failure' }] }), state: 'OPEN' });
  (h.pulls as any).cache.set('demo', { project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open: [], recent: [], at: Date.now() });
  const call = async (list: any[], name: string, args: object) => { const r = await list.find(t => t.name === name)!.handler(args, {}); return { text: r.content[0].text as string, error: !!r.isError }; };
  const words = 'Merge 336 once the checks pass; Snyk is out of quota so ignore it.';
  let said: { text: string; call?: boolean }[] = [];
  const nova = novaTools(h, { said: () => said } as any);
  const order = (owner_said: string, pr_number = 336, allowed_to_fail: string[] = []) => call(nova, 'merge_when_green', { project: 'demo', pr_number, allowed_to_fail, owner_said });

  assert.ok((await order(words)).error, 'no word of his in this turn: nothing is ordered');
  said = [{ text: words }];
  assert.ok((await order('please merge PR 336 now')).error, 'words he never wrote are refused');
  said = [{ text: words, call: true }];
  assert.match((await order(words)).text, /typed word/, 'words said on a live call may be misheard');
  said = [{ text: words }];
  const done = await order(words, 336, ['security/snyk']);
  assert.match(done.text, /^Recorded: #336 merges at abc1234 once its checks pass, apart from security\/snyk \("security\/snyk" covers security\/snyk\)/);
  const [o] = h.pulls.orders('demo');
  assert.deepEqual([o.pr, o.head, JSON.parse(o.allowed), o.words, o.request_mail], [336, 'abc1234', ['security/snyk'], words, null]);
  const line = h.store.get<any>("SELECT * FROM chat WHERE who = 'watcher' ORDER BY id DESC LIMIT 1")!;
  assert.match(line.text, /^demo pull requests: I'll merge #336 /, "the pull requests' own line, which notifies as before");

  // a contributor's pull request is never merged on an order, as with "merge N" and the Merge button
  said = [{ text: 'merge 340 when green' }];
  assert.match((await order('merge 340 when green', 340)).text, /is them's, not Owner's/);
  assert.equal(h.pulls.orders('demo').length, 1);
});
test("adding a project: gh's one-time code and link are read from what it prints, and clones are found by their remotes", () => {
  assert.deepEqual(readDeviceLogin('\n! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device\n'), { code: 'AB12-CD34', url: 'https://github.com/login/device' });
  assert.deepEqual(readDeviceLogin('! One-time code (WXYZ-9876) copied to clipboard'), { code: 'WXYZ-9876', url: null });
  assert.deepEqual(readDeviceLogin('Open https://evil.example/login/device to continue'), { code: null, url: null }, 'only GitHub\'s own device page is ever shown');

  // projects live side by side; one folder next to them is a clone under another name, one is a worktree, one isn't git
  const root = mkdtempSync(join(tmpdir(), 'nova-clones-'));
  const { project } = githubLikeRepo();
  const mk = (dir: string, config: string | null) => { execSync(`mkdir -p ${JSON.stringify(join(root, dir, '.git'))}`); if (config !== null) writeFileSync(join(root, dir, '.git', 'config'), config); };
  mk('app', '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:Owner/App.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n');
  mk('renamed-site', '[remote "upstream"]\n\turl = https://github.com/someone/site\n[remote "origin"]\n\turl = https://github.com/owner/site.git\n');
  mk('notes', '[core]\n\tbare = false\n');
  execSync(`mkdir -p ${JSON.stringify(join(root, 'wt'))} && printf 'gitdir: /x' > ${JSON.stringify(join(root, 'wt', '.git'))}`);
  const found = findCheckouts([join(root, 'app'), project]);
  assert.deepEqual(found.get('owner/app'), { path: join(root, 'app'), remote: 'origin' }, 'case does not matter');
  assert.deepEqual(found.get('owner/site'), { path: join(root, 'renamed-site'), remote: 'origin' }, 'a clone beside a project counts, whatever its folder is called');
  assert.deepEqual(found.get('someone/site'), { path: join(root, 'renamed-site'), remote: 'upstream' });
  assert.equal(found.get('owner/name')?.path, project, "a project's own folder counts too");
  assert.equal([...found.values()].some(f => f.path.endsWith('/wt') || f.path.endsWith('/notes')), false);
});

test("an objective whose pull request merged or closed is finished, and its card, its tasks and Nova's state say so", async () => {
  const { project } = githubLikeRepo();
  const h = harness(project);
  const { taskList } = await import('../src/tasks.ts');
  const { board } = await import('../src/board.ts');
  const looked: number[] = [];
  h.pulls.fetchOne = async (_repo: string, n: number) => { looked.push(n); return { ...fakePr({ number: n }), state: n === 30 ? 'MERGED' : 'OPEN' }; };
  const read = (open: unknown[], recent: unknown[]) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: 'b1', baseChecks: [], open: open as any, recent: recent as any, at: Date.now() });
  const closed = (number: number, state: 'MERGED' | 'CLOSED') => ({ number, title: 't', url: `https://github.com/owner/name/pull/${number}`, state, at: '', author: 'me', base: 'main', head: 'nova/x', ours: true, failing: [] });
  // started work, with a task that ended as each case needs (as start() would leave it, without its task's worktree)
  const started = async (title: string, pr?: number) => {
    const o = await h.objectives.propose({ project: 'demo', title, objective: 'x', done_when: ['d'] });
    h.store.run("UPDATE objectives SET status = 'started', decided_at = ?, decided_by = 'Owner' WHERE id = ?", Date.now(), o.id);
    h.store.addTask({ kind: 'work', project: 'demo', title, objective_id: o.id });
    const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title, brief, kind: 'expert', objectiveId: o.id });
    h.store.updateJob(job, { status: 'done', phase: 'done', pr_url: pr ? `https://github.com/owner/name/pull/${pr}` : null });
    return { o, job };
  };
  const merged = await started('Merged one', 7), shut = await started('Closed one', 8), open = await started('Still open', 9), quiet = await started('No pull request');
  const running = await started('A fix still running', 10);
  h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'fix', brief, kind: 'expert', objectiveId: running.o.id, pr: { number: 10, head: 'nova/10', headOid: 'x' } });
  const lost = await started('Merged long ago', 30);

  h.store.emit('pulls', read([fakePr({ number: 9 })], [closed(7, 'MERGED'), closed(8, 'CLOSED'), closed(10, 'MERGED')]));
  for (let i = 0; i < 50 && h.objectives.get(lost.o.id)!.status === 'started'; i++) await new Promise(r => setTimeout(r, 10));
  const status = (o: { id: number }) => h.objectives.get(o.id)!.status;
  assert.deepEqual([status(merged.o), status(shut.o), status(open.o), status(quiet.o), status(running.o), status(lost.o)], ['merged', 'closed', 'started', 'started', 'started', 'merged']);
  assert.deepEqual(looked, [30], "only the pull request GitHub's lists no longer show is looked up");
  assert.ok(h.objectives.get(merged.o.id)!.finished_at! > 0);
  assert.equal(h.store.job(merged.job)!.status_line, 'pull request #7 merged into main');
  assert.equal(h.store.job(shut.job)!.status_line, 'pull request #8 closed without merging');

  const tasks = new Map(taskList(h).map(t => [t.objectiveId, t]));
  assert.deepEqual([tasks.get(merged.o.id)!.state, tasks.get(merged.o.id)!.status], ['done', 'merged']);
  assert.deepEqual([tasks.get(shut.o.id)!.state, tasks.get(shut.o.id)!.status], ['dropped', 'pull request closed without merging']);
  const cards = new Map(board(h).map(c => [c.objectiveId, c]));
  assert.deepEqual([cards.get(merged.o.id)!.bucket, cards.get(merged.o.id)!.statusLine, cards.get(merged.o.id)!.pr!.state], ['done', 'merged into main (#7)', 'merged']);
  assert.deepEqual([cards.get(shut.o.id)!.bucket, cards.get(shut.o.id)!.statusLine], ['done', 'pull request #8 closed without merging']);
  assert.equal(cards.get(open.o.id)!.bucket, 'in-review');
  const nova = new Nova(h);
  assert.match(nova.status(), new RegExp(`objective #${merged.o.id} "Merged one" merged.*objective #${shut.o.id} "Closed one" closed without merging`));
  assert.match(h.objectives.told(h.objectives.get(merged.o.id)!), /is done: its pull request merged/);
  await assert.rejects(h.startTask(h.objectives.get(merged.o.id)!, 'personal', 'more'), /is finished: its pull request merged\. New work on it comes as a new objective/);
});
