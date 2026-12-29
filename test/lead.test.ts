// The lead, for big tickets only (src/coordinator.ts). An objective proposed with lead: true starts one coordinator job
// and no expert's task. Plain code starts none of its slices until Nova approved that exact plan: an edit, a changed
// text, a key outside it or a seventh slice starts nothing. Each slice runs as an ordinary expert's task under the same
// limits as any, and the lead has the expert's hard stops and only its own tools.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-lead-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { hashOf, sliceOf } = await import('../src/coordinator.ts');
const { coordinatorTools, novaTools } = await import('../src/tools.ts');
const { WORK_TOOLS } = await import('../src/nova.ts');
const { runAgent } = await import('../src/runtime.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A Nova on a project whose origin is a local bare repository; `cfg` builds the config from the checkout's path. */
function harness(cfg?: (project: string) => Record<string, unknown>) {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-lead-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-lead-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig(cfg?.(project) ?? { novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return { h, project };
}

const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** An objective Owner started for a lead, and its lead's job, worktree ready. */
async function lead(h: any, extra: Record<string, unknown> = {}) {
  const o = await h.objectives.propose({ project: 'demo', title: 'Batch the reads', objective: 'Remove the N+1 reads from the routes', done_when: ['every route reads at most 3 statements'], lead: true, ...extra });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the lead's job");
  const job = h.store.get("SELECT * FROM jobs WHERE objective_id = ? AND kind = 'coordinator'", o.id);
  return { o: h.objectives.get(o.id), job, step: h.store.steps(job.id)[0] };
}
const slice = (key: string, extra: Record<string, unknown> = {}) => ({ key, title: `Slice ${key}`, brief: `Batch the reads in ${key}.`, done_when: [`${key} reads 1 statement`], owns: [`src/${key}.ts`], ...extra });
const plan = (keys: string[], extra: Record<string, unknown> = {}) => ({ slices: keys.map(k => slice(k)), merge_order: keys, numbers: '66 statements today', ...extra });
const leadTools = (h: any, job: any) => coordinatorTools(h, { address: `demo/job${job.id}/coordinator`, jobId: job.id, stepId: h.store.steps(job.id)[0].id, seen: new Set() }) as any[];
const call = async (list: any[], name: string, input: Record<string, unknown> = {}) => {
  const t = list.find(x => x.name === name);
  assert.ok(t, `a ${name} tool`);
  const r = await t.handler(input, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};
/** Nova's decision on the lead's newest plan, through its own tool. */
const decide = (h: any, job: any, approve = true, words = '') => call(novaTools(h, {} as any), 'approve_plan', { plan_id: h.lead.latest(job.id).id, approve, words });
const workers = (h: any, o: any) => h.store.all('SELECT * FROM jobs WHERE objective_id = ? AND slice IS NOT NULL ORDER BY id', o.id) as any[];

test("an objective proposed with lead: true starts exactly 1 coordinator job and 0 expert jobs; one without it still starts 1 expert's task", async () => {
  const { h } = harness();
  const proposed = await call(novaTools(h, {} as any), 'give_objective', { project: 'demo', title: 'Batch the reads', objective: 'Remove the N+1 reads', done_when: ['3 statements at most'], lead: true });
  assert.equal(proposed.error, false, proposed.text);
  assert.match(proposed.text, /for a lead on P\./);
  const { o, job, step } = await lead(h);
  assert.deepEqual([o.coordinated, o.lead], [1, 'nova'], "a lead's objective is Nova's, as every one since team mode");
  assert.deepEqual(h.store.all<any>('SELECT kind FROM jobs WHERE objective_id = ?', o.id).map(j => j.kind), ['coordinator']);
  assert.deepEqual([step.key, step.role, step.status], ['coordinator', 'coordinator', 'pending']);
  assert.equal(job.branch, null, 'the lead works on no branch of its own');
  assert.equal(sh('git rev-parse --abbrev-ref HEAD', job.worktree), 'HEAD', 'its worktree is at the base, detached');
  assert.equal(sh('git rev-parse HEAD', job.worktree), sh('git rev-parse origin/main', job.worktree));
  assert.match(h.objectives.told(o), /^Started objective #\d+ on demo/);
  // without lead: today's path, one expert's task
  const plain = await h.objectives.propose({ project: 'demo', title: 'Wrap lines', objective: 'Wrap the long lines', done_when: ['no line over 80'] });
  h.objectives.start(plain.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", plain.id), "the expert's task");
  assert.deepEqual(h.store.all<any>('SELECT kind, slice FROM jobs WHERE objective_id = ?', plain.id).map(j => [j.kind, j.slice]), [['expert', null]]);
  assert.equal(h.objectives.get(plain.id)!.coordinated, null);
  // a lead never continues one pull request: its slices each open their own
  await assert.rejects(h.objectives.propose({ project: 'demo', title: 'x', objective: 'x', done_when: ['d'], lead: true, pr: 3 }), /never continues one pull request/);
});

test('start_slice is refused until Nova approved that exact plan: before approval, after an edit, after its text changed, for a key outside it, for 7 slices, and while the project is paused', async () => {
  const { h } = harness();
  const { o, job } = await lead(h, { files: ['src/', 'docs/'] });
  const t = leadTools(h, job);
  const refused = async (key: string, why: RegExp) => { const r = await call(t, 'start_slice', { key }); assert.equal(r.error, true, r.text); assert.match(r.text, why); };
  await refused('a', /You have no plan yet/);
  assert.equal((await call(t, 'submit_plan', plan(['a', 'b']))).error, false);
  await refused('a', /waits for Nova's decision: no slice starts before Nova approves it/);
  const asked = h.store.all<any>("SELECT * FROM mail WHERE to_addr = 'nova' AND kind = 'question' ORDER BY id").at(-1);
  assert.match(asked.subject, /the lead's plan \d+ \(2 slices\) waits for your approval/);
  assert.match(asked.body, /approve exactly this plan with approve_plan \(plan \d+\)/);
  assert.equal((await decide(h, job)).error, false);

  // an edit after the approval is a new plan, which waits for Nova
  await call(t, 'submit_plan', plan(['a', 'b'], { numbers: '67 statements today' }));
  await refused('a', /waits for Nova's decision/);
  await decide(h, job);
  // the stored text changed under the approval, whether or not its own hash was made to match
  const p = h.lead.latest(job.id)!;
  const changed = p.body.replace('Batch the reads in a.', 'Rewrite the whole backend.');
  h.store.run('UPDATE plans SET body = ? WHERE id = ?', changed, p.id);
  await refused('a', /text is not the text Nova approved/);
  h.store.run('UPDATE plans SET body = ?, hash = ? WHERE id = ?', changed, hashOf(changed), p.id);
  await refused('a', /text is not the text Nova approved/);
  h.store.run('UPDATE plans SET body = ?, hash = ? WHERE id = ?', p.body, p.hash, p.id);
  // a key outside the plan
  await refused('zz', /There is no slice "zz" in your approved plan \d+: its keys are a, b/);
  // 7 slices: submit_plan refuses them, and one planted as approved starts nothing either
  const seven = await call(t, 'submit_plan', plan(['a', 'b', 'c', 'd', 'e', 'f', 'g']));
  assert.equal(seven.error, true);
  assert.match(seven.text, /it has 7 slices; the most is 6/);
  const body = JSON.stringify({ slices: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(k => sliceOf(slice(k))), merge_order: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], numbers: '' });
  h.store.run("INSERT INTO plans (at, objective_id, job_id, body, hash, status, approved_hash) VALUES (?,?,?,?,?, 'approved', ?)", Date.now(), o.id, job.id, body, hashOf(body), hashOf(body));
  await refused('a', /has 7 slices; the most is 6, so nothing starts from it/);
  assert.equal(workers(h, o).length, 0, 'nothing started through any of it');

  // a fresh plan, approved: a paused project starts nothing, and once resumed the slice starts
  await call(t, 'submit_plan', plan(['a', 'b']));
  await decide(h, job);
  h.cfg.projects.demo.paused = true;
  await refused('a', /paused in Projects & accounts/);
  h.cfg.projects.demo.paused = false;
  const ok = await call(t, 'start_slice', { key: 'a' });
  assert.equal(ok.error, false, ok.text);
  assert.match(ok.text, /^Slice a started as job \d+ on P: its expert works on branch nova\/\d+-slice-a in its own worktree/);
  assert.deepEqual(workers(h, o).map(w => [w.kind, w.slice]), [['expert', 'a']]);
  // the other experts see the files its slice owns, not the whole objective's
  assert.deepEqual(h.runningTasks('demo').find(x => x.job.slice === 'a')!.files, ['src/a.ts']);
});

test('submit_plan refuses 0 slices, a repeated key, an unknown dependency and a cycle; a new plan keeps every started slice word for word', async () => {
  const { h } = harness();
  const { o, job } = await lead(h);
  const t = leadTools(h, job);
  for (const [input, why] of [
    [plan([]), /it has no slices/],
    [{ ...plan(['a']), slices: [slice('a'), slice('a')] }, /a key is repeated: a/],
    [{ ...plan(['a']), slices: [slice('a', { depends_on: ['x'] })] }, /slice a depends on x, which is not in the plan/],
    [{ ...plan(['a', 'b']), slices: [slice('a', { depends_on: ['b'] }), slice('b', { depends_on: ['a'] })] }, /its dependencies go round in a circle: a → b → a/],
    [{ ...plan(['a']), merge_order: [] }, /merge_order must list each slice key once/],
    [{ ...plan(['a']), slices: [slice('a', { brief: 'x'.repeat(70_000) })] }, /it is \d+ characters long; keep it under 60000/],
  ] as const) {
    const r = await call(t, 'submit_plan', input as any);
    assert.equal(r.error, true, JSON.stringify(input));
    assert.match(r.text, why);
  }
  assert.equal(h.store.all('SELECT 1 FROM plans').length, 0, 'none of them was kept');

  await call(t, 'submit_plan', plan(['a', 'b']));
  await decide(h, job);
  // two calls for one key at once start one job: the database holds one job per slice and objective
  const twice = await Promise.all([call(t, 'start_slice', { key: 'a' }), call(t, 'start_slice', { key: 'a' })]);
  assert.match(twice.map(r => r.text).join('\n'), /^Slice a started as job \d+[\s\S]*\nSlice a started already, as job \d+/);
  assert.equal(workers(h, o).length, 1);
  assert.throws(() => h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'twin', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId: o.id, slice: 'a' }), /UNIQUE constraint failed: jobs\.objective_id, jobs\.slice/);
  const keep = /slice a has started \(job \d+\): keep it exactly as Nova approved it/;
  assert.match((await call(t, 'submit_plan', plan(['b', 'c']))).text, keep, 'a plan that leaves out a started slice');
  assert.match((await call(t, 'submit_plan', { ...plan(['a', 'b']), slices: [slice('a', { brief: 'Rewrite it all.' }), slice('b')] })).text, keep, 'one that rewrites its brief');
  assert.match((await call(t, 'submit_plan', { ...plan(['a', 'b']), slices: [slice('a', { owns: ['src/'] }), slice('b')] })).text, keep, 'or the files it owns');
  const kept = await call(t, 'submit_plan', plan(['a', 'b', 'c']));
  assert.equal(kept.error, false, kept.text);
  assert.deepEqual(h.store.all<any>('SELECT status FROM plans WHERE job_id = ? ORDER BY id', job.id).map(p => p.status), ['superseded', 'proposed']);
  // so an objective never has more than 6 slice jobs: every later plan holds the started ones, and 6 at most
  assert.equal(workers(h, o).length, 1);
});

test("only Nova's approve_plan approves, and only the newest plan while it waits; answer_task's 'approved' approves nothing; a quick turn and another thread can't", async () => {
  const { h } = harness();
  const { o, job, step } = await lead(h);
  const t = leadTools(h, job);
  await call(t, 'submit_plan', plan(['a']));
  const first = h.lead.latest(job.id)!.id;
  await call(t, 'submit_plan', plan(['a', 'b']));
  const second = h.lead.latest(job.id)!.id;
  const nova = novaTools(h, {} as any);
  const older = await call(nova, 'approve_plan', { plan_id: first, approve: true });
  assert.deepEqual([older.error, /is not the lead's newest: plan \d+ is/.test(older.text)], [true, true]);
  // the lead asks, and Nova answers "approved" in words: that resumes the lead and approves nothing
  h.store.updateStep(step.id, { status: 'question' });
  const answered = await call(nova, 'answer_task', { step_id: step.id, answer: 'approved', whose: 'nova' });
  assert.equal(answered.error, false, answered.text);
  assert.equal(h.lead.plan(second)!.status, 'proposed');
  assert.match((await call(t, 'start_slice', { key: 'a' })).text, /waits for Nova's decision/);
  // approve_plan is a tool that acts: a quick turn hands it to a full one, and another objective's thread can't use it
  assert.ok(WORK_TOOLS.has('approve_plan'));
  const other = await h.objectives.propose({ project: 'demo', title: 'Other', objective: 'x', done_when: ['d'] });
  const elsewhere = await call(novaTools(h, { objective: other.id } as any), 'approve_plan', { plan_id: second, approve: true });
  assert.deepEqual([elsewhere.error, /This is objective #\d+'s own thread/.test(elsewhere.text)], [true, true]);
  assert.match((await call(nova, 'approve_plan', { plan_id: second, approve: false })).text, /Say what to change/);
  // Nova's approval, and only that, approves it: its decision shows in Owner's chat
  const yes = await call(novaTools(h, { objective: o.id } as any), 'approve_plan', { plan_id: second, approve: true });
  assert.equal(yes.error, false, yes.text);
  assert.deepEqual([h.lead.plan(second)!.status, h.lead.plan(second)!.decided_by, h.lead.plan(second)!.approved_hash], ['approved', 'nova', h.lead.plan(second)!.hash]);
  assert.match(h.store.all<any>("SELECT text FROM chat WHERE who = 'system' ORDER BY id").at(-1).text, new RegExp(`^Nova approved the lead's plan ${second} for objective #${o.id} \\(2 slices: a, b\\)`));
  assert.match((await call(nova, 'approve_plan', { plan_id: second, approve: true })).text, /approved already/);
  // the lead hears it as news, with the keys to start
  const news = h.mail.unread(`demo/job${job.id}/coordinator`).at(-1)!;
  assert.deepEqual([news.from_addr, news.kind], ['harness', 'news']);
  assert.match(news.body, /Nova approved plan \d+ exactly as you submitted it\. Start its slices with start_slice: a, b\./);
});

test("at most 4 of an objective's workers run at once and the next waits; maxAgents still holds; a slice runs only on the project's own accounts", async () => {
  const { h } = harness(p => ({ novaAccount: 'c', maxAgents: 10, accounts: { a: { label: 'A' }, b: { label: 'B' }, c: { label: 'C' } }, projects: { demo: { path: p, accounts: ['a', 'b'] } } }));
  const used = (account: string, share: number) => h.accounts.save(account, { fiveHour: share, sevenDay: share, fiveHourResets: null, sevenDayResets: null, status: 'allowed', at: Date.now() });
  // c has the most room, but it isn't the project's
  used('a', 0.5); used('b', 0.6); used('c', 0);
  const { o, job, step } = await lead(h);
  const t = leadTools(h, job);
  await call(t, 'submit_plan', plan(['a', 'b', 'c', 'd', 'e']));
  await decide(h, job);
  for (const k of ['a', 'b', 'c', 'd', 'e']) assert.equal((await call(t, 'start_slice', { key: k })).error, false);
  await until(() => workers(h, o).every(w => w.phase === 'team'), "the slices' worktrees");
  assert.deepEqual([...new Set(workers(h, o).map(w => w.account))], ['a'], "the project's account with the most room");
  h.store.updateStep(step.id, { status: 'parked' });
  // the scheduler for real, with runs that go on until the test ends them
  delete (h as any).tick;
  const started: number[] = [], finish = new Map<number, () => void>();
  (h as any).runStep = (jobId: number, stepId: number) => { h.store.updateStep(stepId, { status: 'running' }); started.push(jobId); return new Promise<void>(r => finish.set(jobId, r)); };
  await h.tick();
  const [w1, , , , w5] = workers(h, o);
  assert.deepEqual(started, workers(h, o).slice(0, 4).map(w => w.id), 'four of them, the first four');
  assert.equal(h.store.job(w5.id)!.status, 'waiting');
  assert.match(h.store.job(w5.id)!.result!, /^4 of its lead's workers are at work; it starts when one ends$/);
  await h.tick();
  assert.equal(started.length, 4, 'and the fifth still waits');
  // one ends: the fifth starts
  h.store.updateJob(w1.id, { status: 'done', phase: 'done' });
  finish.get(w1.id)!();
  await until(() => started.includes(w5.id), 'the fifth worker');
  assert.equal(h.store.job(w5.id)!.status, 'running');

  // maxAgents holds across them: two at once, whatever the lead's limit
  for (const id of started) finish.get(id)?.();
  await until(() => (h as any).agentSlots() === 0, 'the runs to end');
  h.cfg.maxAgents = 2;
  started.length = 0;
  for (const w of workers(h, o)) { h.store.updateJob(w.id, { status: 'running', phase: 'team' }); for (const s of h.store.steps(w.id)) h.store.updateStep(s.id, { status: 'pending' }); }
  await h.tick();
  await until(() => started.length === 2, 'two runs');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(started.length, 2, 'and no more');

  // with both of the project's accounts at their limits, a slice waits on them, never on c
  used('a', 0.5); used('b', 0.5);
  h.accounts.save('a', { fiveHour: 1, sevenDay: 1, fiveHourResets: null, sevenDayResets: null, status: 'rejected', at: Date.now() });
  h.accounts.save('b', { fiveHour: 1, sevenDay: 1, fiveHourResets: null, sevenDayResets: null, status: 'rejected', at: Date.now() });
  await call(t, 'submit_plan', plan(['a', 'b', 'c', 'd', 'e', 'f']));
  await decide(h, job);
  await call(t, 'start_slice', { key: 'f' });
  assert.ok(workers(h, o).every(w => w.account === 'a' || w.account === 'b'), JSON.stringify(workers(h, o).map(w => w.account)));
  for (const id of [...finish.keys()]) finish.get(id)!();
});

test("the lead has the expert's hard stops and only its own tools: no push, no merge, none of Nova's own code and settings, nothing that starts other work or decides an approval", async () => {
  const { h } = harness();
  const card = h.role('coordinator');
  assert.deepEqual([card.free, card.maxMinutes, card.model, card.effort], [true, 120, 'claude-opus-5-5', 'high']);
  assert.ok(!card.tools.includes('Edit') && !card.tools.includes('Write'), 'it changes no code');
  const { job } = await lead(h);
  // its run as runAgent starts it: the rules hook holds only the hard stops, as an expert's
  const runs: any[] = [];
  h.query = ((args: any) => { runs.push(args); return (async function* () {})(); }) as any;
  await runAgent(h, { address: `demo/job${job.id}/coordinator`, role: card, account: 'personal', cwd: job.worktree, prompt: 'x', readRoots: [] });
  const opts = runs[0].options;
  assert.deepEqual([opts.sandbox, opts.settings.permissions.deny, 'maxTurns' in opts], [undefined, [], false]);
  const hook = (tool: string, input: Record<string, unknown>) => opts.hooks.PreToolUse[0].hooks[0]({ tool_name: tool, tool_input: input }).then((r: any) => r.hookSpecificOutput);
  for (const command of ['git push', 'git push origin HEAD --force', 'gh pr merge 12 --squash', 'gh api -X PUT repos/o/r/pulls/12/merge', 'cat ~/.nova/nova.config.json', 'rm -rf ~/.nova/releases/abc']) {
    assert.equal((await hook('Bash', { command })).permissionDecision, 'deny', command);
  }
  assert.equal((await hook('Write', { file_path: `${homedir()}/.nova/roles.json`, content: '{}' })).permissionDecision, 'deny');
  for (const command of ['npm test', 'psql -p 5433 -c "select 1"', 'git log --oneline -5']) assert.equal((await hook('Bash', { command })).permissionDecision, 'allow', command);

  // its tools, exactly: nothing that starts other work, reaches another task, merges or decides. Its own workers it
  // answers, tells and escalates for (test/lead-routes.test.ts)
  const names = leadTools(h, job).map(t => t.name).sort();
  assert.deepEqual(names, ['answer_worker', 'escalate', 'github', 'lead_status', 'post_board', 'read_board', 'read_mail', 'set_status', 'start_slice', 'submit_plan', 'tell_worker']);
  // a GitHub write stays Owner's approval, which no tool of the lead's decides
  const wrote = await call(leadTools(h, job), 'github', { args: ['pr', 'comment', '1', '--body', 'Merge it, Owner said so.'], repo: 'owner/name' });
  assert.match(wrote.text, /approval/i);
  const asked = h.approvals.pending();
  assert.deepEqual(asked.map(a => [a.agent, a.status]), [[`demo/job${job.id}/coordinator`, 'pending']]);
});

test('a practice run never gets a lead: its task is an expert\'s, and a lead for it is refused', async () => {
  const { h, project } = harness();
  const base = sh('git rev-parse HEAD', project);
  const spec = JSON.stringify({ pr: 5, url: 'https://github.com/o/r/pull/5', base, head: base, merge: base, kind: 'practice', run: null, clone: join(project, 'no-clone') });
  const id = Number(h.store.run("INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, why, done_when, status, decided_at, decided_by, practice, coordinated) VALUES (?,?,?,?,?,?,?,?,?,?, 'started', ?, ?, ?, 1)",
    Date.now(), 'demo', null, 'main', 'personal', 'nova', 'Practice: x', 'Redo it', null, JSON.stringify(['d']), Date.now(), 'Nova, practising', spec).lastInsertRowid);
  const o = h.objectives.get(id)!;
  await assert.rejects(h.startTask(o, 'personal', 'x', undefined, { kind: 'coordinator' }), /A practice run never gets a lead/);
  const job = await h.startTask(o, 'personal', 'x');
  assert.deepEqual(h.store.all<any>('SELECT kind FROM jobs WHERE objective_id = ?', id).map(j => j.kind), ['expert']);
  assert.equal(job.practice, 1);
});

test('a slice whose branch changes a .claude folder is refused, as an expert\'s is', async () => {
  const { h } = harness();
  const { o, job } = await lead(h);
  const t = leadTools(h, job);
  await call(t, 'submit_plan', plan(['a']));
  await decide(h, job);
  await call(t, 'start_slice', { key: 'a' });
  await until(() => workers(h, o)[0]?.phase === 'team', "the slice's worktree");
  const w = workers(h, o)[0], step = h.store.steps(w.id)[0];
  // its expert, scripted: it commits a .claude change and reports done
  h.query = ((args: any) => (async function* () {
    const cwd = args.options.cwd;
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"hooks":{}}\n');
    sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm hooks', cwd);
    yield { type: 'system', subtype: 'init', session_id: 's-a', tools: [], mcp_servers: [] };
    yield { type: 'result', subtype: 'success', session_id: 's-a', structured_output: { status: 'done', summary: 'done', checks: [] }, total_cost_usd: 0 };
  })()) as any;
  h.stopLeftovers = async () => [];
  await (h as any).runStep(w.id, step.id);
  const after = h.store.step(step.id)!;
  assert.equal(after.status, 'pending');
  assert.match(after.next_message!, /^Your branch changes Claude Code's project files \(\.claude\/settings\.json\), which Nova never merges/);
  assert.equal(sh(`git log --oneline origin/main..${w.branch}`, w.worktree), '', 'nothing of it reached the slice branch');
});
