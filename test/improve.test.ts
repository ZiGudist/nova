// Nova improving itself (src/improve.ts): each night plain code reads what went wrong in Nova's work, and when there is
// something, Nova starts a check on itself on its own repository, with no Start. Its pull request merges by itself once
// Nova's own full checks passed and it changes no safety code; otherwise it waits for the owner's merge. The owner hears
// only what needs them: such a merge, the week's budget spent, or two checks in a row that didn't land.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-improve-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { findings, isProtected, nextItem, NOTHING, SELF_CHECKS, SELF_ORDER } = await import('../src/improve.ts');

const KEY = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A Nova whose own repository is a real one with a remote, so objectives propose as they do live; no task really starts. */
function harness(o: { weeklyUsd?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nova-improve-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git nova', root);
  const path = join(root, 'nova');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/nova.git && git remote set-url origin https://github.com/owner/nova.git`, path);
  writeFileSync(join(path, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', path);
  const h = new Harness(parseConfig({
    novaAccount: 'personal', accounts: { personal: { label: 'P' } }, improve: { weeklyUsd: o.weeklyUsd ?? 250 },
    projects: { nova: { path, repo: 'owner/nova', accounts: ['personal'] } },
  }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {};
  const tasks: unknown[] = [];
  (h as any).startTask = async (started: unknown) => { tasks.push(started); return 0; };
  (h as any).overlapsFor = async () => [];
  // by default its research is up to date and it has no backlog: the tests that want either set them up
  h.improve.root = mkdtempSync(join(tmpdir(), 'nova-improve-root-'));
  h.improve.visibility = async () => 'private';
  h.store.setKv('improve-research-at', String(Date.now()));
  return { h, tasks };
}
/** A backlog in the release Nova runs, as docs/trust-backlog.md has it. */
const backlog = (h: InstanceType<typeof Harness>, text: string) => { execSync('mkdir -p docs', { cwd: h.improve.root }); writeFileSync(join(h.improve.root, 'docs/trust-backlog.md'), text); };
const watcher = (h: InstanceType<typeof Harness>) => h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'watcher' ORDER BY id").map(c => c.text);
const self = (h: InstanceType<typeof Harness>, status: string, why: string | null = null) => {
  const r = h.store.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status, stopped_why, finished_at, self) VALUES (?, 'nova', 'main', 'personal', 'nova', 'Check', 'x', '[]', ?, ?, ?, 1)",
    Date.now(), status, why, status === 'started' ? null : Date.now());
  return Number(r.lastInsertRowid);
};
const jobOf = (h: InstanceType<typeof Harness>, objectiveId: number) => h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'Check', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId });

test("findings: what failed, ended without merging, was sent back or broke since the last look, redacted; time and cost are only information", () => {
  const { h } = harness();
  assert.equal(findings(h, 0).act, false, 'nothing yet');
  const job = h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'Fix the gate', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(job, { status: 'failed', phase: 'verify', result: `npm test failed with ${KEY} in its output` });
  h.store.event('sent-back', "Your branch changes Claude Code's project files (.claude/skills/x/SKILL.md), which Nova never merges", { job });
  h.store.event('agent-error', 'Claude Code exited with code 1', { job });
  h.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome, effort, first_text_ms) VALUES (?, 'nova', 'nova', NULL, 'personal', 2.5, 0.4, 'done', 'max', 77000)", Date.now());
  const f = findings(h, 0);
  assert.equal(f.act, true);
  assert.match(f.text, /^Work that failed or was cancelled \(1\):\n- job \d+ on nova: "Fix the gate", failed in its verify phase after 0 min, \$0\.00\. Why: npm test failed with /m);
  assert.match(f.text, /Work Nova's gates sent back or refused:\n- job \d+, sent back to its expert: Your branch changes Claude Code's project files/);
  assert.match(f.text, /Errors:\n- agent-error \(job \d+\): Claude Code exited with code 1/);
  assert.match(f.text, /Nova's own turns: 1 \(1 full\)\. A full turn's first words came after 77 s and it took 2\.5 min/);
  assert.doesNotMatch(f.text, new RegExp(KEY), 'a secret in what an agent wrote never reaches the brief');
  assert.equal(findings(h, Date.now() + 1000).act, false, 'only what came after the last look');

  // slowness alone starts nothing; five refusals do
  const { h: quiet } = harness();
  quiet.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome, effort, first_text_ms) VALUES (?, 'nova', 'nova', NULL, 'personal', 9, 2, 'done', 'max', 300000)", Date.now());
  assert.equal(findings(quiet, 0).act, false);
  for (let i = 0; i < 5; i++) quiet.store.event('denied', 'Running a command — a push');
  assert.equal(findings(quiet, 0).act, true);
});

test('findings: a check that passed only when run again is listed by its test, what its output said stays redacted, and once starts no check', () => {
  const { h } = harness();
  const job = h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'Fix the gate', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.event('flaky', `together with job 7: test at test/a.test.ts:3:1 ✖ reads ${KEY} too soon (npm test in .)`, { job });
  const stored = h.store.get<{ text: string }>("SELECT text FROM events WHERE kind = 'flaky'")!.text;
  assert.match(stored, /^together with job 7: test at test\/a\.test\.ts:3:1 ✖ reads /);
  assert.doesNotMatch(stored, new RegExp(KEY), 'what a test named or printed never reaches the records');
  const f = findings(h, 0);
  assert.equal(f.act, false, 'one flaky row starts no check on itself');
  assert.match(f.text, new RegExp(`Checks that failed once and passed when run again[^\\n]*:\\n- job ${job}: together with job 7: test at test/a\\.test\\.ts:3:1 ✖ reads `));
  assert.doesNotMatch(f.text, new RegExp(KEY));
});

test('findings: a flaky test starts a check only when the same test comes back within the period', () => {
  const { h } = harness();
  const job = (project = 'nova') => h.store.createJob({ project, account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  const row = (test: string, project?: string) => h.store.event('flaky', `together with job 7: ${test} (npm test in .)`, { job: job(project) });

  row('test at test/a.test.ts:3:1\n✖ reads too soon (12.5ms)\n  Error: timed out');
  assert.equal(findings(h, 0).act, false);
  row('test at test/b.test.ts:3:1\n✖ reads too soon (12.5ms)\n  Error: timed out');
  assert.equal(findings(h, 0).act, false, 'the same name in another file is another test');
  row('test at test/a.test.ts:9:1\n✖ writes too late (12.5ms)\n  Error: timed out');
  assert.equal(findings(h, 0).act, false, 'another test in the same file is another test');
  assert.equal(h.store.all("SELECT 1 FROM events WHERE kind = 'flaky'").length, 3);
  assert.equal(findings(h, 0).text.match(/^- job \d+: together with job 7: /gm)?.length, 3, 'all of them are listed');

  const before = Date.now();
  row('test at test/a.test.ts:30:5\n✖ reads too soon (9000.25ms)\n  Error: another message');
  const back = findings(h, 0);
  assert.equal(back.act, true, 'the same test, though its line moved and its time and message changed');
  assert.equal(findings(h, before + 1000).act, false, 'and only within the period');

  // with a name the rows cut at a blank, as they keep every line
  const { h: cut } = harness();
  const cutJob = () => cut.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  for (let i = 0; i < 2; i++) cut.store.event('flaky', `together with job ${i}: test at test/a.test.ts:3:1 ✖ reads ${KEY} too soon (${i}ms)`, { job: cutJob() });
  assert.equal(findings(cut, 0).act, true);
});

test('findings: a flaky row that names no test, as another runner leaves, is listed and never counts as the same test', () => {
  const { h } = harness();
  const job = h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  for (let i = 0; i < 3; i++) h.store.event('flaky', 'together with job 7: 3 tests failed in 2.4s (pytest in .)', { job });
  for (let i = 0; i < 3; i++) h.store.event('flaky', 'together with job 7: src/a.js 1:1 error no ✖ 1 problem (1 error, 0 warnings) (npm run lint in .)', { job });
  const f = findings(h, 0);
  assert.equal(f.act, false);
  assert.match(f.text, /3 tests failed in 2\.4s/);
});

test("findings: the same test name in another project's file is another test, and more rows than are listed still count", () => {
  const { h } = harness();
  const job = (project: string) => h.store.createJob({ project, account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.event('flaky', 'together with job 7: test at test/a.test.ts:3:1 ✖ reads too soon (1ms)', { job: job('nova') });
  h.store.event('flaky', 'together with job 7: test at test/a.test.ts:3:1 ✖ reads too soon (2ms)', { job: job('elsewhere') });
  assert.equal(findings(h, 0).act, false);
  // the same test twice, then more other tests than the list shows: the oldest row isn't listed, and it still counts
  const { h: many } = harness();
  const one = many.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  for (let i = 0; i < 2; i++) many.store.event('flaky', `together with job 7: test at test/a.test.ts:3:1 ✖ the old one (${i}ms)`, { job: one });
  for (let i = 0; i < 20; i++) many.store.event('flaky', `together with job 7: test at test/b.test.ts:3:1 ✖ other number ${i} (1ms)`, { job: one });
  const f = findings(many, 0);
  assert.equal(f.act, true);
  assert.doesNotMatch(f.text, /the old one/);
});

test("Nova's look at itself starts one check on its own repository, with no Start and no headline, carrying the findings and the owner's words", async () => {
  const { h, tasks } = harness();
  assert.deepEqual(await h.improve.check(), { started: null, note: 'nothing went wrong since its last look, its research is up to date, and its backlog holds nothing of its own' });
  // the next look starts a millisecond after this one's: an error in that same millisecond would fall before it
  await new Promise(r => setTimeout(r, 5));
  h.store.event('agent-error', 'Claude Code exited with code 1');
  const r = await h.improve.check(false, 'Leave the voice code alone.');
  assert.ok(r.started, r.note);
  const o = h.store.get<any>('SELECT * FROM objectives WHERE id = ?', r.started!.id);
  assert.deepEqual([o.project, o.self, o.status, o.decided_by], ['nova', 1, 'started', 'Nova, checking itself']);
  assert.equal(tasks.length, 1, 'its task starts at once');
  assert.match(o.objective, /What plain code found in Nova's records:\n\nErrors:\n- agent-error: Claude Code exited with code 1/);
  assert.match(o.objective, /What Owner asks of these checks: Leave the voice code alone\./);
  assert.match(o.objective, /Never weaken a safety rule/);
  assert.match(o.objective, /Report `npm run typecheck` and `npm test` in \. among your checks/);
  assert.match(o.objective, /leave out the names, people and details of the other projects you read about/);
  // no card and no line in the main chat: one in its own thread
  assert.equal(h.objectives.waiting().length, 0);
  const line = h.store.get<any>("SELECT stream, headline FROM chat WHERE text LIKE 'Nova started a check on itself%'");
  assert.deepEqual([line.stream, line.headline], [`o${o.id}`, null]);
  assert.deepEqual(watcher(h), [], 'the owner is not told');
  // one at a time: while it is under way, nothing else starts, whatever goes wrong
  h.store.event('agent-error', 'again');
  assert.deepEqual(await h.improve.check(), { started: null, note: `its check #${o.id} is still under way` });
});

test("the week's budget and two checks in a row that didn't land stop the route, and the owner hears each once; a check that found nothing to fix is no failure", async () => {
  const { h } = harness({ weeklyUsd: 50 });
  h.store.event('agent-error', 'Claude Code exited with code 1');
  // a landed check of this week spent $60 of the $50
  const landed = self(h, 'merged');
  h.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome) VALUES (?, 'nova/job1/expert', 'expert', ?, 'personal', 30, 60, 'done')", Date.now(), jobOf(h, landed));
  assert.equal(h.improve.spent(), 60);
  const r = await h.improve.check();
  assert.deepEqual([r.started, r.note], [null, "the week's budget is spent: $60.00 of $50.00"]);
  await h.improve.check();
  assert.equal(watcher(h).length, 1, 'told once');
  assert.match(watcher(h)[0], /^Nova improving itself: this week's budget for improving itself is spent \(\$60\.00 of \$50\.00\)/);

  const { h: h2 } = harness();
  h2.store.event('agent-error', 'Claude Code exited with code 1');
  self(h2, 'stopped', NOTHING);
  self(h2, 'stopped', 'Owner stopped it');
  assert.ok((await h2.improve.check()).started, "one that found nothing to fix doesn't count against it");
  h2.store.run("UPDATE objectives SET status = 'closed', finished_at = ? WHERE status = 'started'", Date.now());
  const auto = h2.automations.list().find(a => a.kind === 'improve')!;
  h2.automations.setPaused(auto.id, false);
  assert.deepEqual(await h2.improve.check(), { started: null, note: "its last two checks on itself didn't land" });
  assert.equal(h2.automations.get(auto.id)!.paused, 1, 'the route pauses');
  assert.match(watcher(h2).at(-1)!, /^Nova improving itself: its last two checks on itself \(#\d+ and #\d+\) didn't land, so it stopped checking itself\./);
  await h2.improve.check();
  assert.equal(watcher(h2).length, 1, 'told once');
  assert.ok((await h2.improve.check(true)).started, "the owner's Run now starts one all the same");
});

test("a check on itself merges by itself when it changes no safety code and Nova's own full checks passed; otherwise it waits for the owner, who hears once why", async () => {
  const { h } = harness();
  const orders: unknown[][] = [];
  (h.pulls as any).orderMerge = async (...a: unknown[]) => { orders.push(a); return {}; };
  const job = h.store.job(jobOf(h, self(h, 'started')))!;
  const passed = SELF_CHECKS.map(c => ({ ...c, passed: true, output: '' }));
  h.improve.files = async () => ['src/notes.ts', 'roles/nova.md', 'web/app/core.js', 'test/nova.test.ts'];
  await h.improve.land(job, 81, '/wt', 'origin/main', 'abc', passed);
  assert.deepEqual(orders.map(o => [o[0], o[1], o[3], o[6]]), [['nova', 81, SELF_ORDER, { quiet: true }]]);
  assert.deepEqual(watcher(h), []);

  h.improve.files = async () => ['src/notes.ts', 'src/policy.ts', '.claude/settings.json'];
  await h.improve.land(job, 82, '/wt', 'origin/main', 'abd', passed);
  await h.improve.land(job, 82, '/wt', 'origin/main', 'abd', passed);
  assert.equal(orders.length, 1, 'no merge order for safety code');
  assert.deepEqual(watcher(h), ['Nova improving itself: its fix #82 waits for your merge: it changes safety code (src/policy.ts, .claude/settings.json). Read it on GitHub, then merge it or close it.']);

  h.improve.files = async () => ['src/notes.ts'];
  await h.improve.land(job, 83, '/wt', 'origin/main', 'abe', [{ command: 'npm test', cwd: '.', passed: true, output: '' }, { command: 'npm run typecheck', cwd: '.', passed: false, output: 'x' }]);
  assert.equal(orders.length, 1);
  assert.match(watcher(h).at(-1)!, /its fix #83 waits for your merge: Nova's own `npm run typecheck` didn't pass on it\./);

  for (const f of ['src/policy.ts', 'src/harness.ts', 'src/improve.ts', 'src/nova.ts', 'src/objectives.ts', 'src/steps.ts', 'src/call.ts', 'mac/Sources/Nova/NovaApp.swift', '.claude/hooks/x.sh', 'web/.claude/settings.json', 'package.json']) assert.ok(isProtected(f), f);
  for (const f of ['src/notes.ts', 'src/tasks.ts', 'src/board.ts', 'roles/nova.md', 'roles/expert.md', 'web/app/core.js', 'test/policy.test.ts']) assert.ok(!isProtected(f), f);
});

test("the critic's card is safety code: it is all that keeps a free critic from paid calls, resets and pkill, so a check on itself that changes it waits for the owner", async () => {
  const { h } = harness();
  const orders: unknown[][] = [];
  (h.pulls as any).orderMerge = async (...a: unknown[]) => { orders.push(a); return {}; };
  assert.ok(isProtected('roles/critic.md'));
  const job = h.store.job(jobOf(h, self(h, 'started')))!;
  h.improve.files = async () => ['roles/critic.md', 'test/critic.test.ts'];
  await h.improve.land(job, 86, '/wt', 'origin/main', 'abf', SELF_CHECKS.map(c => ({ ...c, passed: true, output: '' })));
  assert.equal(orders.length, 0, 'no merge order');
  assert.match(watcher(h).at(-1)!, /its fix #86 waits for your merge: it changes safety code \(roles\/critic\.md\)\./);
});

test('a check on itself that any read of the critic sent back waits for the owner, even when its second read passed the fix', async () => {
  const { h } = harness();
  const orders: unknown[][] = [];
  (h.pulls as any).orderMerge = async (...a: unknown[]) => { orders.push(a); return {}; };
  const id = jobOf(h, self(h, 'started'));
  const passed = SELF_CHECKS.map(c => ({ ...c, passed: true, output: '' }));
  h.improve.files = async () => ['src/notes.ts'];
  const critic = (extra: Record<string, unknown>) => JSON.stringify({ judged: 'abc', critic: { points: [], findings: [], summary: '', judged: 'abc', at: 1, ...extra } });
  // a record from before the loop: sent back, and its fix never read
  h.store.updateJob(id, { review: critic({ verdict: 'fix', sentBack: true }) });
  await h.improve.land(h.store.job(id)!, 84, '/wt', 'origin/main', 'abc', passed);
  assert.equal(orders.length, 0, 'no merge order');
  assert.match(watcher(h).at(-1)!, /its fix #84 waits for your merge: the critic sent it back once, and no one has read the fix since\./);
  // sent back by read 1, its fix passed by read 2: still the owner's to judge
  h.store.updateJob(id, { review: critic({ verdict: 'pass', sentBack: true, reads: 2, first: { verdict: 'fix', points: [], findings: [], summary: '', judged: 'abb', at: 1 } }) });
  await h.improve.land(h.store.job(id)!, 87, '/wt', 'origin/main', 'abc', passed);
  assert.equal(orders.length, 0, 'still no merge order');
  assert.match(watcher(h).at(-1)!, /its fix #87 waits for your merge: the critic sent it back once, and its second read passed the fix, which is yours to judge\./);
  // read 2 still found something, or couldn't run
  h.store.updateJob(id, { review: critic({ verdict: 'fix', sentBack: true, reads: 2 }) });
  await h.improve.land(h.store.job(id)!, 88, '/wt', 'origin/main', 'abc', passed);
  assert.match(watcher(h).at(-1)!, /its fix #88 waits for your merge: the critic sent it back once, and its second read still found something open in the fix\./);
  h.store.updateJob(id, { review: critic({ verdict: 'none', sentBack: true, reads: 2 }) });
  await h.improve.land(h.store.job(id)!, 89, '/wt', 'origin/main', 'abc', passed);
  assert.match(watcher(h).at(-1)!, /its fix #89 waits for your merge: the critic sent it back once, and its second read of the fix couldn't run\./);
  assert.equal(orders.length, 0);
  // one the critic passed on its first read merges by itself as before
  h.store.updateJob(id, { review: critic({ verdict: 'pass', sentBack: false, reads: 1 }) });
  await h.improve.land(h.store.job(id)!, 85, '/wt', 'origin/main', 'abd', passed);
  assert.equal(orders.length, 1);
});

test("a check on itself must pass Nova's own full checks, whatever its expert reports; other work keeps its project's", () => {
  const { h } = harness();
  const own = h.store.job(jobOf(h, self(h, 'started')))!;
  const other = h.store.job(h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'Other', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' }))!;
  const required = (j: unknown) => (h as any).requiredChecks(j).map((c: { command: string; cwd: string }) => [c.command, c.cwd]);
  assert.deepEqual(required(own), [['npm run typecheck', '.'], ['npm test', '.']]);
  assert.deepEqual(required(other), []);
});

test("through the gates: a check whose expert changed nothing ends quietly, as nothing to fix, and the next night's check isn't held up by it", async () => {
  const { h } = harness();
  (h as any).startTask = Object.getPrototypeOf(h).startTask.bind(h);
  h.store.event('agent-error', 'Claude Code exited with code 1');
  const { started } = await h.improve.check();
  const until = async (ok: () => unknown) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise(r => setTimeout(r, 50)); assert.ok(ok()); };
  await until(() => h.store.get("SELECT 1 FROM jobs WHERE objective_id = ? AND phase = 'team'", started!.id));
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', started!.id);
  // its expert looked, changed nothing, and said why
  h.store.updateStep(h.store.steps(job.id)[0].id, { status: 'done', report: JSON.stringify({ status: 'done', summary: "Nothing found is Nova's to fix.", checks: [] }) });
  h.store.updateJob(job.id, { phase: 'verify' });
  const mailBefore = h.store.all('SELECT id FROM mail').length;
  await (h as any).runGates(job.id);
  const o = h.objectives.get(started!.id)!;
  assert.deepEqual([h.store.job(job.id)!.status, o.status, o.stopped_why], ['done', 'stopped', NOTHING]);
  assert.equal(h.store.all('SELECT id FROM mail').length, mailBefore, 'no mail for Nova');
  assert.equal(h.store.get<any>("SELECT stream FROM chat WHERE text LIKE '%found nothing of its own to fix%'").stream, `o${o.id}`);
  assert.equal(h.store.get("SELECT 1 FROM chat WHERE stream IS NULL AND headline IS NULL AND who = 'system' AND text LIKE '%#" + o.id + "%'"), undefined, 'nothing in the main chat');
  assert.deepEqual(watcher(h), []);
  // the next look starts a check of its own: this one is neither under way nor a miss
  h.store.event('agent-error', 'again');
  assert.ok((await h.improve.check()).started);
});

test("Nova's look at itself is a kept automation at 06:00, and its Run now starts a check even with nothing wrong", async () => {
  const { h, tasks } = harness();
  const a = h.automations.list().find(x => x.kind === 'improve')!;
  assert.deepEqual([a.name, h.automations.times(a), a.paused], ['Nova improving itself', ['06:00'], 1]);
  assert.throws(() => h.automations.remove(a.id), /Nova's look at itself stays; pause it instead\./);
  const run = await h.automations.run(a.id, 'manual');
  assert.deepEqual([run.status, run.note], ['done', `started its check on itself, objective #${h.store.get<any>('SELECT max(id) id FROM objectives').id}`]);
  assert.equal(tasks.length, 1);
  const again = await h.automations.run(a.id, 'schedule');
  assert.equal(again.status, 'skipped');
});

// ---------- its merge order ----------

const fakePr = (over: Record<string, unknown> = {}) => ({
  number: 81, title: 'Fix the gate', url: 'https://github.com/owner/nova/pull/81', author: 'me', draft: false, createdAt: '', updatedAt: new Date().toISOString(),
  base: 'main', head: 'nova/90-check', headOid: 'h1', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'none', failing: [], checkCount: 0,
  checkList: [], files: ['src/nova.ts'], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: true, jobId: null, behindBy: 0, state: 'OPEN', ...over,
}) as any;
const read = (open: unknown[]) => ({ project: 'nova', repo: 'owner/nova', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: 'b1', baseChecks: [], open: open as any, recent: [], at: Date.now() });

test("its own merge order says nothing to the owner, merges as Nova's own, and keeps the pull request off Ready to merge", async () => {
  const { h } = harness();
  const merges: unknown[][] = [];
  (h.pulls as any).refresh = async () => [];
  (h.pulls as any).fetchOne = async () => fakePr();
  (h.pulls as any).repoOf = async () => 'owner/nova';
  (h.pulls as any).merge = async (...a: unknown[]) => { merges.push(a); return 'ok'; };
  (h.pulls as any).cache.set('nova', read([fakePr()]));
  assert.equal(h.pulls.ready().length, 1, 'before any order, it is ready for the owner');
  await h.pulls.orderMerge('nova', 81, [], SELF_ORDER, null, 'Nova, merging its own check', { quiet: true });
  assert.deepEqual(watcher(h), [], 'no line for the owner');
  assert.deepEqual(h.pulls.ready(), [], 'with a standing order it waits on no one');
  await (h.pulls as any).advanceOrders(read([fakePr()]));
  assert.deepEqual(merges.map(m => [m[1], m[2], m[3], m[5]]), [[81, 'h1', 'Nova, merging its own check on itself', 'system']]);
});

// ---------- quiet nights: its research and its trust backlog ----------

test('the backlog: the first open item that is Nova\'s own, skipping what the owner decides or planned with Nova; the real backlog parses', () => {
  const md = `# Backlog\n\n## Open\n\n- [ ] **Faster replies.** Owner's call. **(owner decides)**\n- [ ] **A test of a whole ticket, end to end.** Done when it runs.\n- [ ] **Second.** Later.\n\n## Waiting for the owner\n\n- [ ] **Per-job chats.** **(planned with the owner)**\n\n## Done\n\n- [x] **Old.** #80\n`;
  assert.deepEqual(nextItem(md), { title: 'A test of a whole ticket, end to end', text: '**A test of a whole ticket, end to end.** Done when it runs.' });
  assert.equal(nextItem('## Open\n\n- [x] **Done.**\n\n## Done\n'), null, 'nothing open');
  assert.equal(nextItem('## Open\n\n- [ ] **Hers.** **(Owner decides)**\n'), null, "the owner's marks, in any case");
  assert.equal(nextItem('no sections at all'), null);
  // the backlog this repository ships starts with Nova's own items, and the owner's wait under their own heading
  const shipped = new URL('../docs/trust-backlog.md', import.meta.url);
  if (existsSync(shipped)) assert.equal(nextItem(readFileSync(shipped, 'utf8'))!.title, 'A test of a whole ticket, end to end');
});

test('a quiet night researches once a week from the trusted sources, then works the backlog; what went wrong always comes first', async () => {
  const { h, tasks } = harness();
  h.store.setKv('improve-research-at', '0');
  backlog(h, '## Open\n\n- [ ] **Experts stop only the processes they started.** Done when the card says so.\n');
  // nothing went wrong, and it never researched: its research
  const r1 = await h.improve.check();
  const o1 = h.objectives.get(r1.started!.id)!;
  assert.match(o1.title, /^Nova's research, \d{4}-\d{2}-\d{2}$/);
  assert.match(o1.objective, /from the sources in docs\/research-sources\.md only, and add what you find to docs\/trust-backlog\.md/);
  assert.match(o1.objective, /\(this is the first research: read what bears on agents like Nova\)/);
  assert.match(o1.objective, /at most five items/);
  assert.match(o1.objective, /this pull request changes only docs\/trust-backlog\.md and docs\/research-log\.md/);
  assert.match(o1.objective, /Never weaken a safety rule/);
  assert.ok(Number(h.store.getKv('improve-research-at')) > 0);
  h.store.run("UPDATE objectives SET status = 'merged', finished_at = ? WHERE id = ?", Date.now(), o1.id);
  // the next quiet night: research is up to date, so the backlog's item
  const r2 = await h.improve.check();
  const o2 = h.objectives.get(r2.started!.id)!;
  assert.match(o2.title, /^Nova's backlog: Experts stop only the processes they started, \d{4}-\d{2}-\d{2}$/);
  assert.match(o2.objective, /^Work the first open item of docs\/trust-backlog\.md that is Nova's own to decide:\n\n\*\*Experts stop only the processes they started\.\*\* Done when the card says so\./);
  assert.match(o2.objective, /Tick it in docs\/trust-backlog\.md/);
  assert.equal(r2.note, `started its backlog item, objective #${o2.id}`);
  h.store.run("UPDATE objectives SET status = 'merged', finished_at = ? WHERE id = ?", Date.now(), o2.id);
  // something went wrong: that comes before the backlog (a few ms apart, as a night's looks are hours apart)
  const tick = () => new Promise(r => setTimeout(r, 5));
  await tick();
  h.store.event('agent-error', 'Claude Code exited with code 1');
  await tick();
  const r3 = await h.improve.check();
  await tick();
  assert.match(h.objectives.get(r3.started!.id)!.title, /^Nova's check on itself, /);
  assert.equal(tasks.length, 3);
  // and with nothing of its own left in the backlog, a quiet night starts nothing
  h.store.run("UPDATE objectives SET status = 'merged', finished_at = ? WHERE id = ?", Date.now(), r3.started!.id);
  backlog(h, '## Open\n\n- [ ] **Hers.** **(owner decides)**\n');
  assert.equal((await h.improve.check()).started, null);
});

test("a quiet night practises on work that already shipped after the week's research and before the backlog; a run by hand doesn't", async () => {
  const { h } = harness();
  backlog(h, '## Open\n\n- [ ] **An item of its own.** Done when it is.\n');
  let tries = 0;
  h.practice.once = (async () => { tries++; return tries === 1 ? ({ id: 77 } as any) : null; }) as any;
  assert.deepEqual(await h.improve.check(), { started: { id: 77 }, note: 'started practice on work that already shipped, objective #77' });
  // nothing left to practise this week: the backlog's item
  assert.match((await h.improve.check()).note, /^started its backlog item, objective #\d+$/);
  assert.equal(tries, 2);
  // Run now starts a check on itself, never practice
  h.store.run("UPDATE objectives SET status = 'merged', finished_at = ? WHERE self = 1", Date.now());
  await h.improve.check(true);
  assert.equal(tries, 2);
});
