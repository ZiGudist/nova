// Practice and evaluation (src/practice.ts): Nova redoes a merged pull request of one of the owner's projects at the
// commit that change started from, with no GitHub tool, never taking in its base's later commits, never published, and
// graded against what merged. Nobody else sees it: not the project's other experts, the board, the brief's work, Nova's
// state or the phone. The weekly evaluation redoes a fixed set; a lower score than the last one's holds Nova's merges of
// its own fixes until one recovers.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-practice-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { board } = await import('../src/board.ts');
const { briefFacts } = await import('../src/automations.ts');
const { PRACTICE_PER_WEEK, VERDICT_SCORE } = await import('../src/practice.ts');
const { SELF_CHECKS } = await import('../src/improve.ts');
type MergedPr = import('../src/practice.ts').MergedPr;

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const until = async (ok: () => unknown, what: string) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise(r => setTimeout(r, 50)); assert.ok(ok(), what); };

/**
 * A project whose history has one merged pull request: base commit B, the change H on its branch, merge commit M into
 * main, then a later commit L on main. GitHub's refs/pull/7/head is H, in a local origin the checkout reaches as GitHub.
 */
function harness() {
  const root = mkdtempSync(join(tmpdir(), 'nova-practice-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git demo', root);
  const path = join(root, 'demo');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/demo.git && git remote set-url origin https://github.com/owner/demo.git`, path);
  writeFileSync(join(path, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm base && git push -q origin main', path);
  const B = sh('git rev-parse HEAD', path);
  sh('git checkout -q -b feature/greet', path);
  writeFileSync(join(path, 'greet.txt'), 'hello\n');
  sh('git add -A && git commit -qm "greet people" && git push -q origin feature/greet', path);
  const H = sh('git rev-parse HEAD', path);
  sh('git checkout -q main && git merge -q --no-ff -m "Merge #7" feature/greet && git push -q origin main', path);
  const M = sh('git rev-parse HEAD', path);
  writeFileSync(join(path, 'later.txt'), 'later\n');
  sh('git add -A && git commit -qm later && git push -q origin main', path);
  sh(`git update-ref refs/pull/7/head ${H}`, join(root, 'origin.git'));
  const h = new Harness(parseConfig({
    novaAccount: 'personal', accounts: { personal: { label: 'P' } },
    projects: { demo: { label: 'Demo', path, repo: 'owner/demo', accounts: ['personal'] }, nova: { path, repo: 'owner/nova', accounts: ['personal'] } },
  }), new Store(':memory:'));
  (h as any).tick = async () => {};
  h.improve.root = mkdtempSync(join(tmpdir(), 'nova-practice-root-'));
  const pr = (over: Partial<MergedPr> = {}): MergedPr => ({
    number: 7, title: 'Greet people', body: 'People should be greeted when they open the app. Add a greeting file with hello in it, and keep a.txt as it is.',
    url: 'https://github.com/owner/demo/pull/7', author: 'teammate', headRefName: 'feature/greet', baseRefName: 'main', mergeCommit: M, headRefOid: H,
    additions: 30, deletions: 2, changedFiles: 1, mergedAt: new Date().toISOString(), ...over,
  });
  h.practice.fetchPr = async () => pr();
  h.practice.merged = async () => [pr()];
  const graded: any[] = [];
  h.practice.judge = async spec => { graded.push(spec); return { sessionId: 'g', text: '', structured: { verdict: 'solved', why: 'It adds greet.txt as the reference does.', lesson: 'none', novaAtFault: false }, isError: false, usageLimited: false, costUsd: 0.4 }; };
  return { h, path, B, H, M, pr, graded };
}

test("a practice run starts where the change started, with no GitHub or teammates' tools; its gates never take in the base and never publish; it is graded against what merged and ends unseen", async () => {
  const { h, path, B, graded } = harness();
  const went: string[] = [];
  (h as any).catchUp = async () => { went.push('catchUp'); return true; };
  (h as any).together = async () => { went.push('together'); return null; };
  (h as any).publish = async () => { went.push('publish'); };
  h.verify = async () => { went.push('verify'); return [{ command: 'npm test', cwd: '.', passed: true, output: '' }]; };
  const mailBefore = h.store.all('SELECT id FROM mail').length;

  const o = await h.practice.start('demo', await h.practice.fetchPr('owner/demo', 7), 'practice', null);
  const spec = JSON.parse(o.practice!);
  assert.deepEqual([spec.pr, spec.base, o.status, o.decided_by], [7, B, 'started', 'Nova, practising']);
  assert.match(o.objective, /^This is practice, not live work\./);
  assert.match(o.objective, /> Greet people\n>\n> People should be greeted/, "the ticket is quoted as its author's words");
  await until(() => h.store.get("SELECT 1 FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), 'its task');
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id);
  assert.deepEqual([job.practice, job.head_start], [1, B]);
  // the copy is the repository as the change found it: not the change, not what came after
  assert.equal(readFileSync(join(job.worktree, 'a.txt'), 'utf8'), 'one\n');
  assert.ok(!existsSync(join(job.worktree, 'greet.txt')) && !existsSync(join(job.worktree, 'later.txt')));
  // nobody else sees it: the project's experts, the board, the brief's work
  assert.deepEqual(h.runningTasks('demo').map(t => t.job.id), []);
  assert.ok(!board(h).some(c => c.objectiveId === o.id));
  assert.doesNotMatch(briefFacts(h, 0), /Practice: Greet people/);
  // its expert's tools: no GitHub, none of the project's experts' tools
  const tools = (await import('../src/tools.ts')).workerTools(h, { address: 'demo/job1/expert', jobId: job.id, role: job.practice ? undefined : 'expert' }).map(t => t.name);
  for (const t of ['github', 'running_tasks', 'tell_expert', 'post_project']) assert.ok(!tools.includes(t), t);

  // its expert does the work
  writeFileSync(join(job.worktree, 'greet.txt'), 'hello\n');
  sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm greet', job.worktree);
  h.store.updateStep(h.store.steps(job.id)[0].id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'added the greeting', checks: [] }) });
  h.store.updateJob(job.id, { phase: 'verify' });
  await (h as any).runGates(job.id);

  assert.deepEqual(went, ['verify'], 'verify ran; no catch-up, no together, no publish');
  const row = h.store.get<any>('SELECT * FROM practice_runs WHERE objective_id = ?', o.id);
  assert.deepEqual([row.verdict, row.score, row.nova_fault, row.overlap, row.checks_passed], ['solved', VERDICT_SCORE.solved, 0, 1, 1]);
  assert.equal(row.lesson, null, '"none" is no lesson');
  assert.match(graded[0].prompt, /The reference, the change that merged:[\s\S]*greet\.txt/);
  assert.match(graded[0].prompt, /Nova's change:[\s\S]*greet\.txt/);
  assert.deepEqual([graded[0].role.name, graded[0].role.tools], ['grader', []], 'the grader reads; it runs nothing');
  const ended = h.objectives.get(o.id)!;
  assert.deepEqual([ended.status, ended.stopped_why], ['stopped', 'practice: solved']);
  // nothing of it stays, and no one was told
  assert.ok(!existsSync(job.worktree));
  assert.equal(sh(`git branch --list ${job.branch}`, path), '');
  assert.equal(sh('git for-each-ref refs/nova/practice', path), '');
  assert.equal(h.store.all('SELECT id FROM mail').length, mailBefore, 'no mail for Nova');
  assert.equal(h.store.get("SELECT 1 FROM chat WHERE who IN ('system', 'watcher', 'nova')"), undefined, 'no line anywhere');
  assert.equal(sh('git ls-remote origin', path).includes('nova/'), false, 'nothing pushed');
});

test('a practice run that changes nothing, or fails, is one Nova missed, through its own fault, told to no one', async () => {
  const { h } = harness();
  const o = await h.practice.start('demo', await h.practice.fetchPr('owner/demo', 7), 'practice', null);
  await until(() => h.store.get("SELECT 1 FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), 'its task');
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id);
  h.store.updateStep(h.store.steps(job.id)[0].id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'nothing to do', checks: [] }) });
  h.store.updateJob(job.id, { phase: 'verify' });
  const mailBefore = h.store.all('SELECT id FROM mail').length;
  await (h as any).runGates(job.id);
  await until(() => h.objectives.get(o.id)!.status === 'stopped', 'its end');
  const row = h.store.get<any>('SELECT * FROM practice_runs WHERE objective_id = ?', o.id);
  assert.deepEqual([row.verdict, row.score, row.nova_fault, row.why], ['missed', 0, 1, 'it changed nothing']);
  assert.equal(h.store.all('SELECT id FROM mail').length, mailBefore);
  // its end goes on after its objective stops: a second run of #7 starts once the first's refs are gone, or the first
  // removes refs/nova/practice/7/start while the second fetches it
  await until(() => !execSync('git for-each-ref refs/nova/practice/7', { cwd: h.cfg.projects.demo.path }).toString().trim(), "the first run's refs to go");

  const o2 = await h.practice.start('demo', await h.practice.fetchPr('owner/demo', 7), 'practice', null);
  await until(() => h.store.get("SELECT 1 FROM jobs WHERE objective_id = ? AND phase = 'team'", o2.id), 'its task');
  const job2 = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o2.id);
  (h as any).fail(job2, 'Still failing after 3 send-backs');
  await until(() => h.objectives.get(o2.id)!.status === 'stopped', 'its end');
  assert.equal(h.store.get<any>('SELECT verdict FROM practice_runs WHERE objective_id = ?', o2.id).verdict, 'missed');
  assert.equal(h.store.get("SELECT 1 FROM mail WHERE kind = 'failure'"), undefined, 'no failure mail');
  // Nova's look at its own work reads a miss of its own as something to fix
  const { findings } = await import('../src/improve.ts');
  assert.match(findings(h, 0).text, /Practice on work that already shipped, where Nova fell short through how it works[\s\S]*demo#7: missed\. it changed nothing/);
});

test('practice picks a person\'s small, described change it never practised, at most twice a week, and the budget counts it', async () => {
  const { h, pr } = harness();
  const small = pr(), nova = pr({ number: 8, headRefName: 'nova/12-x' }), huge = pr({ number: 9, additions: 900 }), bare = pr({ number: 10, body: 'fix' });
  assert.ok(h.practice.fits(small));
  for (const x of [nova, huge, bare]) assert.ok(!h.practice.fits(x), `#${x.number}`);
  h.practice.merged = async () => [nova, huge, bare, small];
  let starts: number[] = [];
  h.practice.start = (async (_p: string, x: MergedPr) => { starts.push(x.number); h.store.run("INSERT INTO practice_runs (at, kind, project, pr, title, finished_at) VALUES (?, 'practice', 'demo', ?, 't', ?)", Date.now(), x.number, Date.now()); return { id: 1 } as any; }) as any;
  await h.practice.once();
  assert.deepEqual(starts, [7]);
  // practised already: none is left to pick
  assert.equal(await h.practice.once(), null);
  assert.deepEqual(starts, [7]);
  // a week's cap
  h.practice.merged = async () => [pr({ number: 11 }), pr({ number: 12 }), pr({ number: 13 })];
  starts = [];
  for (let i = 0; i < 4; i++) await h.practice.once();
  assert.equal(starts.length, PRACTICE_PER_WEEK - 1, 'two a week, counting the first');
  // what practice spends is in the week's budget
  const o = h.store.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status, practice) VALUES (?, 'demo', 'main', 'personal', 'nova', 'P', 'x', '[]', 'stopped', '{}')", Date.now());
  const j = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'P', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId: Number(o.lastInsertRowid) });
  h.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome) VALUES (?, 'demo/job1/expert', 'expert', ?, 'personal', 10, 12.5, 'done')", Date.now(), j);
  assert.equal(h.improve.spent(), 12.5);
});

test('the weekly evaluation redoes its fixed set one ticket at a time; a lower score holds Nova\'s merges of its own fixes and the owner hears it once; a recovery lifts the hold', async () => {
  const { h } = harness();
  mkdirSync(join(h.improve.root, 'evals'), { recursive: true });
  writeFileSync(join(h.improve.root, 'evals/tasks.json'), JSON.stringify({ tasks: [{ project: 'demo', pr: 7 }, { project: 'demo', pr: 8 }] }));
  const started: number[] = [];
  h.practice.start = (async (_p: string, x: MergedPr, _k: string, run: number) => {
    started.push(x.number);
    h.store.run("INSERT INTO practice_runs (at, kind, run_id, project, pr, title) VALUES (?, 'eval', ?, 'demo', ?, 't')", Date.now(), run, x.number);
    return { id: 1 } as any;
  }) as any;
  h.practice.fetchPr = async (_r, n) => ({ number: n } as any);
  /** The ticket under way gets its grade, and the evaluation goes on. */
  const grade = async (run: number, score: number) => {
    const r = h.store.get<any>('SELECT * FROM practice_runs WHERE run_id = ? AND finished_at IS NULL', run);
    const verdict = score === 1 ? 'solved' : score === 0.5 ? 'partly' : 'missed';
    h.store.run('UPDATE practice_runs SET verdict = ?, score = ?, finished_at = ? WHERE id = ?', verdict, score, Date.now(), r.id);
    await h.practice.advance(run);
  };
  const evaluate = async (manual: boolean, scores: number[]) => {
    const { run } = await h.practice.evaluate(manual);
    for (const s of scores) await grade(run!.id, s);
    return h.store.get<any>('SELECT * FROM eval_runs WHERE id = ?', run!.id);
  };
  const watcherLines = () => h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'watcher'").map(c => c.text);

  const first = await evaluate(false, [1, 0.5]);
  assert.deepEqual([first.status, first.score, first.prev_score, first.total], ['done', 0.75, null, 2]);
  assert.deepEqual(started, [7, 8], 'one ticket at a time, in order');
  assert.equal(h.practice.hold(), null);
  // once a week: a slot within 7 days does nothing
  assert.deepEqual(await h.practice.evaluate(false), { run: null, note: 'the last evaluation started 0 days ago' });

  const worse = await evaluate(true, [0.5, 0.5]);
  assert.deepEqual([worse.score, worse.prev_score], [0.5, 0.75]);
  assert.deepEqual(h.practice.hold(), { run: worse.id, score: 0.5, prev: 0.75 });
  assert.equal(watcherLines().length, 1);
  assert.match(watcherLines()[0], /^Nova improving itself: evaluation #\d+ scored 50%, lower than the last one's 75%, so Nova's fixes to itself wait for your merge until an evaluation recovers\. Worse: demo#7 \(partly\)\./);
  // while it holds, a fix that would merge by itself waits for the owner
  const orders: unknown[] = [];
  (h.pulls as any).orderMerge = async (...a: unknown[]) => { orders.push(a); return {}; };
  h.improve.files = async () => ['src/notes.ts'];
  h.improve.visibility = async () => 'private';
  const o = h.store.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status, self) VALUES (?, 'nova', 'main', 'personal', 'nova', 'Check', 'x', '[]', 'started', 1)", Date.now());
  const job = h.store.job(h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'Check', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId: Number(o.lastInsertRowid) }))!;
  await h.improve.land(job, 90, '/wt', 'origin/main', 'abc', SELF_CHECKS.map(c => ({ ...c, passed: true, output: '' })));
  assert.equal(orders.length, 0);
  assert.match(watcherLines().at(-1)!, /its fix #90 waits for your merge: evaluation #\d+ scored lower than the one before \(50% against 75%\)/);

  // a recovery to the score it fell from lifts the hold
  await evaluate(true, [1, 0.5]);
  assert.equal(h.practice.hold(), null);
  assert.match(h.store.get<any>("SELECT text FROM chat WHERE who = 'system' ORDER BY id DESC LIMIT 1").text, /back to 75% or better: Nova merges its own fixes by itself again\./);
  assert.match(h.practice.summary(0), /^Practice on work that already shipped: demo#7 solved; demo#8 partly;/);
});

test("Nova's evaluation is a kept automation at 10:00, and the budget stops one from starting", async () => {
  const { h } = harness();
  const a = h.automations.list().find(x => x.kind === 'evaluate')!;
  assert.deepEqual([a.name, h.automations.times(a)], ["Nova's evaluation", ['10:00']]);
  assert.throws(() => h.automations.remove(a.id), /Nova's evaluation stays; pause it instead\./);
  assert.deepEqual((await h.practice.evaluate(false)).note, 'there are no tickets in evals/tasks.json to evaluate on');
  // the set this repository ships parses, with tickets from the owner's projects
  const set = new URL('../evals/tasks.json', import.meta.url);
  if (existsSync(set)) {
    const shipped = JSON.parse(readFileSync(set, 'utf8'));
    assert.ok(shipped.tasks.length >= 5 && shipped.tasks.every((t: any) => typeof t.project === 'string' && Number.isInteger(t.pr)));
  }
  h.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome) VALUES (?, 'x', 'expert', NULL, 'personal', 1, 999, 'done')", Date.now());
  mkdirSync(join(h.improve.root, 'evals'), { recursive: true });
  writeFileSync(join(h.improve.root, 'evals/tasks.json'), JSON.stringify({ tasks: [{ project: 'demo', pr: 7 }] }));
  assert.equal((await h.practice.evaluate(true)).run !== null, true, "spend outside Nova's own work isn't its budget");
});

test("a practice run's worktree can't reach the change it redoes: its clone holds history only up to where the change started, and nothing of it stays", async () => {
  // a home of its own: job ids start again in each test's store, and an earlier test's job 1 may have left its worktree
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-practice-iso-'));
  const { h, path, B, H, M } = harness();
  const o = await h.practice.start('demo', await h.practice.fetchPr('owner/demo', 7), 'practice', null);
  await until(() => h.store.get("SELECT 1 FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), 'its task');
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id);
  const spec = h.practice.spec(job)!;
  assert.ok(spec.clone && spec.clone.startsWith(join(process.env.NOVA_HOME!, 'practice', 'repos')), 'a clone in Nova\'s own folder');
  const has = (sha: string) => { try { sh(`git cat-file -e ${sha}^{commit}`, job.worktree); return true; } catch { return false; } };
  assert.ok(has(B), 'the commit its change started from');
  assert.ok(!has(H) && !has(M), 'not the change, nor its merge');
  assert.equal(sh("git for-each-ref --format='%(refname)' refs/nova", job.worktree), '', "none of Nova's refs");
  assert.doesNotMatch(sh('git log --all --oneline', job.worktree), /greet people|Merge #7|later/, 'nothing later in any history it can read');
  // its own step's worktree comes from the clone too
  const step = h.store.steps(job.id)[0];
  h.query = ((args: any) => (async function* () {})()) as any;
  await (h as any).runStep(job.id, step.id);
  const stepWt = h.store.step(step.id)!.worktree!;
  assert.ok(!(() => { try { sh(`git cat-file -e ${H}^{commit}`, stepWt); return true; } catch { return false; } })(), "the expert's own worktree can't reach it either");
  // graded against what merged, from the checkout; then the clone goes
  writeFileSync(join(job.worktree, 'greet.txt'), 'hello\n');
  sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm greet', job.worktree);
  h.store.updateStep(step.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'added the greeting', checks: [] }) });
  h.store.updateJob(job.id, { phase: 'verify' });
  h.verify = async () => [{ command: 'npm test', cwd: '.', passed: true, output: '' }];
  (h as any).critic = async () => ({ sessionId: 'c', text: '', structured: { points: [], findings: [], summary: '' }, isError: false, usageLimited: false, costUsd: 0 });
  await (h as any).runGates(job.id);
  await until(() => h.objectives.get(o.id)!.status === 'stopped', 'its end');
  assert.equal(h.store.get<any>('SELECT verdict FROM practice_runs WHERE objective_id = ?', o.id).verdict, 'solved');
  assert.ok(!existsSync(spec.clone!), 'its clone is gone');
  assert.equal(sh('git for-each-ref refs/nova/practice', path), '', 'and its refs in the checkout');
});
