// The base's own health: a required check a task fails is run once on the tip of its base, and when the base fails it
// too, it is the base's to fix: the task isn't sent back over it, its pull request says so, and the owner hears once
// per base commit. A check the base passes still sends the task back, and so does a check its expert reported, which
// names its own new tests and can't be judged on the base.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
// checks run under sandbox-exec, which can't start inside another sandbox (an agent's shell, say)
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
const needsSeatbelt = { skip: !seatbelt && 'sandbox-exec is not usable here' };

function harness(requiredChecks: { cwd: string; command: string }[]) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, label: 'Demo', accounts: ['personal'], requiredChecks } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const went: string[] = [];
  (h as any).publish = async () => { went.push('publish'); };
  return { h, went };
}
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
/** A task whose expert changed `file` (or a.txt to `aTxt`) and reported `checks`; the job at verify. */
async function built(h: any, change: (wt: string) => void, checks: unknown[] = []) {
  const o = await h.objectives.propose({ project: 'demo', title: 'Change', objective: 'Change it', done_when: ['it changed'] });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  change(job.worktree);
  sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm work', job.worktree);
  const expert = h.store.steps(job.id)[0];
  h.store.updateStep(expert.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'changed', checks, done_when: [{ point: 'it changed', met: true, evidence: 'git log' }] }) });
  h.store.updateJob(job.id, { phase: 'verify' });
  return { job, expert };
}
const told = (h: any) => h.store.all("SELECT text FROM chat WHERE who = 'watcher' ORDER BY id").map((c: any) => c.text);

test("a required check its base fails too sends no one back: the task goes on, its result says so, and the owner hears once per base commit", needsSeatbelt, async () => {
  const { h, went } = harness([{ cwd: '.', command: 'test -f ok.txt' }]);
  const first = await built(h, wt => writeFileSync(join(wt, 'b.txt'), 'b\n'));
  await (h as any).runGates(first.job.id);
  assert.deepEqual(went, ['publish'], 'it went on to its pull request');
  assert.equal(h.store.job(first.job.id)!.fix_rounds, 0, 'no send-back');
  const checks = JSON.parse(h.store.job(first.job.id)!.review!).checks;
  assert.match(checks.find((c: any) => c.command === 'test -f ok.txt').skipped, /^already fails on main at [0-9a-f]{7}, before this task: not its to fix$/);
  assert.deepEqual(told(h).length, 1);
  assert.match(told(h)[0], /^Demo: `test -f ok\.txt` fails on main itself, at [0-9a-f]{7}, before any of Nova's work\./);
  // a second task on the same base: the base's result is kept, and the owner isn't told again
  const checksRun = () => h.store.all("SELECT 1 FROM events WHERE kind = 'check' AND text LIKE '%on main at%'").length;
  const before = checksRun();
  const second = await built(h, wt => writeFileSync(join(wt, 'c.txt'), 'c\n'));
  await (h as any).runGates(second.job.id);
  assert.deepEqual(went, ['publish', 'publish']);
  assert.equal(checksRun(), before, 'the base ran that check once for its commit');
  assert.equal(told(h).length, 1);
});

test("a required check the base passes still sends the task back, and so does a reported one, which the base can't judge", needsSeatbelt, async () => {
  const { h, went } = harness([{ cwd: '.', command: 'grep -q one a.txt' }]);
  const broke = await built(h, wt => writeFileSync(join(wt, 'a.txt'), 'two\n'));
  await (h as any).runGates(broke.job.id);
  assert.deepEqual(went, [], 'no pull request');
  assert.equal(h.store.job(broke.job.id)!.fix_rounds, 1, 'back to its expert: the base passes it');
  assert.deepEqual(told(h), []);
  // an expert's own check that names a test the base doesn't have
  const own = await built(h, wt => writeFileSync(join(wt, 'b.txt'), 'b\n'), [{ command: 'test -f new.test.txt', cwd: '.', passed: true }]);
  await (h as any).runGates(own.job.id);
  assert.equal(h.store.job(own.job.id)!.fix_rounds, 1, "its own check isn't the base's to judge");
});
