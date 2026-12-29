// Verified done: an expert's report accounts for each point of its brief's "Done when", met with what proves it or not
// met with why, and a report that leaves one out is refused in the same run. A run that ends without a report is never
// "done". The pull request opens with its proof: what to check, then each point with its evidence, marked where Nova
// re-ran that check itself, and the line in the chat says how many points were met.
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
const { Harness, donePointGaps, doneTally, doneWhenLines, prBody, REPORT_SCHEMA } = await import('../src/harness.ts');
const { loadRoles } = await import('../src/roles.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

function harness() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], requiredChecks: [{ cwd: '.', command: 'grep -q one a.txt' }] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return { h };
}

const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

const POINTS = ['an old token is refused', 'a fresh token still works'];

async function task(h: any) {
  const o = await h.objectives.propose({ project: 'demo', title: 'Tokens expire', objective: 'Make login tokens expire after an hour', done_when: POINTS });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  return { o, job, expert: h.store.steps(job.id)[0] };
}

const DONE = (extra: Record<string, unknown> = {}) => ({ status: 'done', summary: 'Tokens expire after an hour.', checks: [{ command: 'grep -q one a.txt', cwd: '.', passed: true }], ...extra });
const FULL = [
  { point: POINTS[0], met: true, evidence: 'grep -q one a.txt' },
  { point: POINTS[1], met: false, evidence: '', note: 'the refresh path needs the session table, a follow-up' },
];

test('a report that leaves a "Done when" point out is named point by point; one that accounts for each, met or not, has no gaps', () => {
  assert.deepEqual(donePointGaps([], undefined), [], 'a brief with no points asks for none');
  assert.match(donePointGaps(POINTS, undefined)[0], /no done_when entries; the brief has 2 points/);
  assert.deepEqual(donePointGaps(POINTS, [FULL[0]]), ['- point 2 ("a fresh token still works") has no entry']);
  assert.deepEqual(donePointGaps(POINTS, [{ point: POINTS[0], met: true, evidence: '  ' }, FULL[1]]), ['- point 1 ("an old token is refused") is met, but nothing is named that proves it']);
  assert.deepEqual(donePointGaps(POINTS, [FULL[0], { point: POINTS[1], met: false, evidence: '' }]), ['- point 2 ("a fresh token still works") is not met, with no reason']);
  assert.deepEqual(donePointGaps(POINTS, FULL), [], 'a point not met, with its reason, is honest, not a gap');
  assert.match(donePointGaps(POINTS, [...FULL, FULL[0]]).join('\n'), /3 entries for 2 points/);
  assert.deepEqual(doneTally(POINTS, FULL), { met: 1, total: 2, unmet: ['a fresh token still works'] });
  // the schema asks for them, but only the report gate holds an expert to them: every other report keeps its shape
  assert.ok(REPORT_SCHEMA.properties.done_when && REPORT_SCHEMA.properties.peak && REPORT_SCHEMA.properties.end);
  assert.deepEqual([...REPORT_SCHEMA.required], ['status', 'summary', 'checks']);
});

test("the report gate refuses a done report with a point left out before its checks run, and takes one that accounts for each", async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  const checksRun = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'check' AND job_id = ?", job.id).length;
  const refused = await h.reportCheck(job, expert, job.worktree, DONE() as any);
  assert.match(refused!, /^Not handed in yet\. Your report doesn't account for each "Done when" point:\n- it has no done_when entries; the brief has 2 points/);
  assert.equal(checksRun(), 0, 'its checks wait for a report that accounts for each point: they can take minutes');
  assert.match(h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'report-refused'")[0].text, /^Your report doesn't account for each "Done when" point:$/, 'the event keeps only the fixed first line');
  assert.equal(await h.reportCheck(job, expert, job.worktree, DONE({ done_when: FULL }) as any), null, 'a point not met, with why, is taken: the pull request says so');
  assert.ok(checksRun() > 0, 'and then its checks ran');
  // other statuses and roles are not held to it
  assert.equal(await h.reportCheck(job, expert, job.worktree, { status: 'question', summary: 'which way?', checks: [] } as any), null);
});

test('a run that ends without its report is never done: it hears so in its own conversation, then Nova decides', async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { attempts: 1 });
  await (h as any).handleReport(job.id, expert.id, { sessionId: 's1', text: 'All done, the tests pass.', structured: null, isError: false, usageLimited: false, costUsd: 0 });
  let step = h.store.step(expert.id)!;
  assert.equal(step.status, 'pending', 'not done: its words alone are not a report');
  assert.match(step.next_message!, /Your run ended without your report, so none of your work counts as done yet/);
  assert.equal(step.report, null, 'nothing was recorded as its report');
  assert.equal(h.store.all("SELECT 1 FROM events WHERE kind = 'report-missing'").length, 1);
  // its third run without a report goes to Nova, with no work counted
  h.store.updateStep(expert.id, { attempts: 3 });
  await (h as any).handleReport(job.id, expert.id, { sessionId: 's1', text: 'Finished.', structured: null, isError: false, usageLimited: false, costUsd: 0 });
  step = h.store.step(expert.id)!;
  assert.equal(step.status, 'blocked');
  assert.match(JSON.parse(step.report!).summary, /ended without a report/);
  const mail = h.store.all<{ subject: string; body: string }>("SELECT subject, body FROM mail WHERE to_addr = 'nova' ORDER BY id DESC LIMIT 1")[0];
  assert.match(mail.subject, /Step expert gave no report/);
  assert.match(mail.body, /Answer it with answer_task \(step \d+\)/);
});

test('the pull request opens with its proof: what to check, then each point with its evidence and whether Nova re-ran it', () => {
  const report = DONE({ done_when: FULL, peak: 'A token from yesterday gets a 401 in tokens.test.ts.', end: 'Old sessions now sign in again; check the mobile app keeps its refresh.' });
  const steps = [{ role: 'expert', report: JSON.stringify(report) }] as any;
  const checks = [{ command: 'grep -q one a.txt', cwd: '.', passed: true, output: '' }, { command: 'npm run lint', cwd: '.', passed: false, output: '', skipped: 'not re-run: x' }];
  const body = prBody({ job: { id: 7, kind: 'expert', result: null }, steps, goal: 'Make login tokens expire after an hour', brief: { goal: 'Make login tokens expire after an hour', why: 'Stolen tokens live forever', done_when: POINTS }, checks });
  const order = ['**What to check:** Old sessions', '**Look at first:** A token from yesterday', '## Done when', '## Summary', '## Brief', '## Checks re-run by Nova', 'Opened by Nova (job 7'];
  const at = order.map(s => body.indexOf(s));
  assert.ok(at.every(i => i >= 0), `every part is there:\n${body}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'its proof comes first, the summary after');
  assert.match(body, /- ✅ an old token is refused — grep -q one a\.txt \(Nova re-ran it: passed\)/);
  assert.match(body, /- ❌ a fresh token still works — not met: the refresh path needs the session table, a follow-up/);
  assert.match(body, /\*\*Why:\*\* Stolen tokens live forever/);
  // a report from before, with no entries, shows each point as not accounted for
  assert.deepEqual(doneWhenLines(POINTS, undefined, []), POINTS.map(p => `- ⬜ ${p} — not accounted for in the expert's report`));
  // evidence that names a check Nova didn't re-run, or that failed, isn't marked
  assert.deepEqual(doneWhenLines([POINTS[0]], [{ point: POINTS[0], met: true, evidence: 'npm run lint' }], checks), ['- ✅ an old token is refused — npm run lint']);
});

test("the line that says a pull request opened says how many points were met, which weren't, and what to check", async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  h.store.updateStep(expert.id, { status: 'done', report: JSON.stringify(DONE({ done_when: FULL, end: 'Check the mobile app keeps its refresh.' })) });
  assert.equal(h.proofLine(h.store.job(job.id)!), '1 of 2 "done when" points met. Not met: a fresh token still works. Check the mobile app keeps its refresh.');
  h.store.updateStep(expert.id, { report: JSON.stringify(DONE({ done_when: [FULL[0], { ...FULL[1], met: true, evidence: 'tokens.test.ts' }] })) });
  assert.equal(h.proofLine(h.store.job(job.id)!), 'All 2 "done when" points met.');
  h.store.updateJob(job.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/o/r/pull/9' });
  const line = h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'system' ORDER BY id DESC LIMIT 1")[0].text;
  assert.equal(line, `Objective #${job.objective_id}: pull request #9 opened: https://github.com/o/r/pull/9\nAll 2 "done when" points met.`);
});

test("the expert's card holds it to its points, a peak and an end, plain Claude Code's way of reporting, and the tools its sessions have", () => {
  const expert = loadRoles(undefined, {}).get('expert')!;
  assert.match(expert.instructions, /Account for every "done when" point in your report's done_when, one entry each, in order/);
  assert.match(expert.instructions, /never hide a gap in your summary's words/);
  assert.match(expert.instructions, /Give your report a peak and an end/);
  assert.match(expert.instructions, /then report once: your report is final once you hand it in/);
  assert.match(expert.instructions, /never only in your summary's words/);
  assert.match(expert.instructions, /are yours to use with the Skill tool, as in plain Claude Code/);
  for (const t of ['Skill', 'Monitor', 'TaskStop', 'ToolSearch']) assert.ok(expert.tools.includes(t), t);
});
