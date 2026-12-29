import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness, prSummary } = await import('../src/harness.ts');
const { novaTools } = await import('../src/tools.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const commit = (msg: string, cwd: string) => sh(`git -c user.email=t@e -c user.name=T commit -qam ${JSON.stringify(msg)}`, cwd);

function harness() {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\ntwo\nthree\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], requiredChecks: [{ cwd: '.', command: 'grep -q one a.txt' }] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return { h, project, root };
}

const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
const mailTo = (h: any, to: string) => h.store.all('SELECT * FROM mail WHERE to_addr = ? ORDER BY id', to) as { kind: string; subject: string; body: string }[];

/** An objective Owner started on the experts project, and the task code started for it. */
async function task(h: any, extra: Record<string, unknown> = {}) {
  const o = await h.objectives.propose({ project: 'demo', title: 'Shorter lines', objective: 'Wrap the long lines', done_when: ['no line over 80'], ...extra });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  return { o: h.objectives.get(o.id)!, job, expert: h.store.steps(job.id)[0] };
}

test('every project is worked by experts: one that names no mode, and one whose config still says teams, which is gone', async () => {
  const cfg = parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { plain: { path: '/x', accounts: ['personal'] }, old: { path: '/y', accounts: ['personal'], mode: 'teams' } } });
  assert.deepEqual([cfg.projects.plain.mode, cfg.projects.old.mode], ['experts', 'experts']);
  assert.throws(() => parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { odd: { path: '/z', accounts: ['personal'], mode: 'solo' } } }), /projects\.odd\.mode/, 'anything else is still refused');
});

test("an objective starts its task in code: one expert, Nova its owner, no lead mail", async () => {
  const { h } = harness();
  const { o, job, expert } = await task(h, { design: 'Wrap at 80, keep words whole.' });
  assert.equal(o.status, 'started');
  assert.equal(o.lead, 'nova', "the objective's work is Nova's, with no lead");
  assert.deepEqual([job.kind, job.lead, h.store.steps(job.id).length], ['expert', 'nova', 1]);
  assert.deepEqual([expert.key, expert.role, expert.status], ['expert', 'expert', 'pending']);
  assert.match(expert.brief, /Wrap the long lines/);
  assert.match(expert.brief, /- no line over 80/);
  assert.match(expert.brief, /THE DESIGN, agreed by Nova and Owner[\s\S]*Wrap at 80, keep words whole\./);
  assert.equal(h.store.all("SELECT id FROM mail WHERE to_addr LIKE '%/lead.%'").length, 0, 'no lead hears of it');
});

test("an expert's run starts fresh from the project's notes, not as a fork of anything, free as plain Claude Code is, and with a stop switch", async () => {
  const { h } = harness();
  h.store.post(1, 'demo/job1/expert', 'lesson', 'The tests need LANG=C.');
  const runs: any[] = [];
  h.query = ((args: any) => { runs.push(args); return (async function* () {})(); }) as any;
  const { job, expert } = await task(h);
  await (h as any).runStep(job.id, expert.id);
  const opts = runs[0].options;
  assert.equal(opts.resume, undefined, 'a fresh conversation');
  assert.ok(!opts.forkSession, "never a copy of another conversation");
  assert.match(opts.systemPrompt.append, /How verify works: after you report/, "the project's notes");
  assert.match(opts.systemPrompt.append, /The tests need LANG=C\./, "and its lessons");
  assert.match(opts.systemPrompt.append, /A question goes to Nova/);
  assert.deepEqual([opts.sandbox, opts.settings.permissions.deny, 'maxTurns' in opts], [undefined, [], false], 'no sandbox, no read-deny rules, no turn limit');
  assert.ok(opts.abortController, 'with the stop switch a cancel uses');
});

test("verify's and the review's send-backs go to the expert, three in all and the third fresh; after that the task fails and Nova hears it", async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'done', session_id: 's1' });
  const back = (counter: 'fix_rounds' | 'review_rounds', why: string) => (h as any).sendBack(h.store.job(job.id)!, counter, why, `✗ ${why}`);
  back('fix_rounds', 'verify failed');
  assert.deepEqual([h.store.step(expert.id)!.status, h.store.step(expert.id)!.session_id], ['pending', 's1'], 'the first goes on in its conversation');
  h.store.updateStep(expert.id, { status: 'done' });
  back('review_rounds', 'review asked for changes');
  assert.equal(h.store.step(expert.id)!.session_id, 's1', 'the second too, though from the review: the rounds are counted together');
  h.store.updateStep(expert.id, { status: 'done' });
  back('fix_rounds', 'verify failed again');
  assert.equal(h.store.step(expert.id)!.session_id, null, 'the third starts afresh');
  assert.match(h.store.step(expert.id)!.next_message ?? '', /last attempt, in a fresh conversation/);
  h.store.updateStep(expert.id, { status: 'done' });
  back('review_rounds', 'review still asks');
  assert.equal(h.store.job(job.id)!.status, 'failed', 'a fourth fails the task');
  assert.equal(mailTo(h, 'nova').filter(m => m.kind === 'failure').length, 1, 'and Nova hears it once');
  assert.equal(mailTo(h, 'demo/lead.personal').length, 0);
});

test('a check stopped by its time limit goes to Nova to rerun, costing no send-back', async () => {
  const { h, project } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'done' });
  writeFileSync(join(job.worktree!, 'b.txt'), 'new\n'); sh('git add b.txt', job.worktree!); commit('b', job.worktree!);
  h.store.updateJob(job.id, { phase: 'verify' });
  h.verify = async () => [{ command: 'npm test', cwd: '.', passed: false, output: '', timedOut: true }];
  await (h as any).runGates(job.id);
  assert.equal(h.store.job(job.id)!.phase, 'awaiting-lead');
  assert.equal(h.store.job(job.id)!.fix_rounds, 0);
  const asked = mailTo(h, 'nova').at(-1)!;
  assert.equal(asked.kind, 'question');
  assert.match(asked.body, new RegExp(`call rerun_checks for job ${job.id}`));
  const rerun = novaTools(h, {} as any).find((t: any) => t.name === 'rerun_checks')! as any;
  await rerun.handler({ job_id: job.id, reason: 'Owner raised the limit' }, {});
  assert.equal(h.store.job(job.id)!.phase, 'verify', 'rerun_checks runs the checks again');
  void project;
});

test("a conflict with the latest base goes back to the expert to merge, and no one else", async () => {
  const { h, project } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'done' });
  writeFileSync(join(job.worktree!, 'a.txt'), 'one\nTWO from the task\nthree\n'); commit('task', job.worktree!);
  writeFileSync(join(project, 'a.txt'), 'one\nTWO from main\nthree\n'); commit('main', project); sh('git push -q origin main', project);
  h.store.updateJob(job.id, { phase: 'verify' });
  await (h as any).runGates(job.id);
  const step = h.store.step(expert.id)!;
  assert.equal(step.status, 'pending');
  assert.match(step.next_message ?? '', /The latest origin\/main conflicts with your work in: a\.txt\. Merge origin\/main into your branch/);
  assert.equal(h.store.job(job.id)!.phase, 'team');
  assert.deepEqual([mailTo(h, 'nova').length, mailTo(h, 'demo/lead.personal').length], [0, 0]);
});

test('work the expert can do itself goes back to it with what to do, and Nova hears nothing of it', async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'blocked' });
  (h as any).backToExpert(h.store.job(job.id)!, 'Take those changes out of your branch and commit, then report again.');
  assert.deepEqual([h.store.step(expert.id)!.status, h.store.step(expert.id)!.next_message], ['pending', 'Take those changes out of your branch and commit, then report again.']);
  assert.equal(h.store.job(job.id)!.phase, 'team');
  assert.equal(mailTo(h, 'nova').length, 0);
});

test("an expert's question goes to Nova, whose answer it carries on with; an error after its retry goes to Nova too", async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'running', attempts: 1 });
  await (h as any).handleReport(job.id, expert.id, { sessionId: 's1', text: '', structured: { status: 'question', summary: 'two ways', question: 'Wrap at 80 or 100?', checks: [] }, isError: false, usageLimited: false, costUsd: 0 });
  const q = mailTo(h, 'nova').at(-1)!;
  assert.equal(q.kind, 'question', 'Nova takes a turn for it');
  assert.match(q.body, new RegExp(`answer_task \\(step ${expert.id}\\)`));
  const answer = novaTools(h, {} as any).find((t: any) => t.name === 'answer_task')! as any;
  await answer.handler({ step_id: expert.id, answer: '80, as the design says.', whose: 'nova' }, {});
  assert.deepEqual([h.store.step(expert.id)!.status, h.store.step(expert.id)!.next_message], ['pending', "The answer to your question:\nNova's decision:\n80, as the design says.\n\nCarry on."]);
  assert.ok(h.store.all("SELECT id FROM chat WHERE text LIKE 'Nova decided for job%'").length, "Nova's decision shows in Owner's chat");

  h.store.updateStep(expert.id, { status: 'running', attempts: 2, session_id: 's1' });
  await (h as any).handleReport(job.id, expert.id, { sessionId: 's1', text: 'API Error: overloaded', structured: null, isError: true, usageLimited: false, costUsd: 0 });
  assert.equal(h.store.step(expert.id)!.status, 'blocked');
  assert.equal(mailTo(h, 'nova').at(-1)!.kind, 'failure', 'after its retry, Nova hears it failed');
});

test("verify is a task's last gate: no review and no sign-off, straight to its pull request; one that changes nothing reports to Nova", async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'done' });
  writeFileSync(join(job.worktree!, 'b.txt'), 'new\n'); sh('git add b.txt', job.worktree!); commit('b', job.worktree!);
  h.store.updateJob(job.id, { phase: 'verify' });
  const went: string[] = [];
  h.verify = async () => { went.push('verify'); return [{ command: 'npm test', cwd: '.', passed: true, output: '' }]; };
  (h as any).publish = async () => { went.push('publish'); };
  await (h as any).runGates(job.id);
  assert.deepEqual(went, ['verify', 'publish']);

  const second = await task(h, { title: 'Nothing to do' });
  h.store.updateStep(second.expert.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'Already wrapped.', checks: [] }) });
  h.store.updateJob(second.job.id, { phase: 'verify' });
  await (h as any).runGates(second.job.id);
  assert.equal(h.store.job(second.job.id)!.status, 'done');
  const told = mailTo(h, 'nova').at(-1)!;
  assert.equal(told.kind, 'summary', 'its findings reach Nova as a line');
  assert.match(told.body, /Already wrapped\./);
  h.notify(h.store.job(job.id)!, 'job-done', `Job ${job.id} published`, 'https://github.com/owner/name/pull/9');
  assert.match(mailTo(h, 'nova').at(-1)!.subject, /^Job \d+ published \(an expert's task\): https:\/\/github\.com\/owner\/name\/pull\/9$/, "the chat line carries the pull request's link");
});

test("Owner's words on an expert's objective reach its task: at once while it runs, back to it while open, a follow-up task once it ended", async () => {
  const { h } = harness();
  const { o, job, expert } = await task(h);
  (h as any).busy.add(`step:${expert.id}`);
  assert.match(await h.tellTask(o, 'Keep URLs whole too.', 'ziad'), /hears it now/);
  assert.equal(mailTo(h, `demo/job${job.id}/expert`).at(-1)!.kind, 'ziad', 'into its running conversation');
  (h as any).busy.delete(`step:${expert.id}`);
  h.store.updateStep(expert.id, { status: 'done' });
  h.store.updateJob(job.id, { phase: 'review' });
  assert.match(await h.tellTask(o, 'And tables.', 'ziad'), /went back to its expert/);
  assert.match(h.store.step(expert.id)!.next_message ?? '', /^Owner says, on this task:\nAnd tables\./);
  assert.equal(h.store.job(job.id)!.phase, 'team');
  h.store.updateJob(job.id, { status: 'done', phase: 'done' });
  assert.match(await h.tellTask(o, 'Now the README.', 'ziad'), /^Started job \d+ for it\.$/);
  const follow = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  assert.notEqual(follow.id, job.id);
  assert.match(h.store.steps(follow.id)[0].brief, /follows up the objective's earlier work\. Owner says:\nNow the README\./);
});

test("an expert's lesson is kept for the project's next tasks", async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'running' });
  await (h as any).handleReport(job.id, expert.id, { sessionId: 's1', text: '', structured: { status: 'done', summary: 'Wrapped.', checks: [], lesson: 'a.txt is generated: change its template.' }, isError: false, usageLimited: false, costUsd: 0 });
  assert.match(h.projectNotes('demo'), /a\.txt is generated: change its template\./, "the next task's notes carry it");
});

test("a step's failing checks never hold a task: verify takes them, and the expert hears", async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  const gates: number[] = [];
  (h as any).runGates = async (id: number) => { gates.push(id); };
  h.store.updateStep(expert.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 's', checks: [{ command: 'npm test', cwd: '.', passed: false }] }) });
  await (h as any).advanceTeam(h.store.job(job.id)!);
  assert.deepEqual(gates, [job.id]);
});

test("an expert's task's pull request says what the expert reported; an old lead's job, from before team mode was cut, keeps its sign-off", () => {
  const step = (role: string, summary: string) => ({ role, report: JSON.stringify({ status: 'done', summary, checks: [] }) }) as any;
  assert.equal(prSummary({ kind: 'expert', result: null }, [step('expert', 'Added wrap() with 7 tests.')], 'the goal'), 'Added wrap() with 7 tests.');
  assert.equal(prSummary({ kind: 'team', result: 'Signed off: done.' }, [step('builder', 'x')], 'the goal'), 'Signed off: done.');
  assert.equal(prSummary({ kind: 'quick', result: null }, [step('hands', 'x')], 'the goal'), 'the goal', 'a quick fix as before');
});
