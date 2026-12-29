// A public install holds none of the files that stay private (public-exclude.txt): the code works without them. Nova's
// look at itself and its evaluation skip with a note and don't crash, and a check on itself names no file it hasn't got.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-public-install-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { BACKLOG, RESEARCH_LOG } = await import('../src/improve.ts');
const { EVAL_SET } = await import('../src/practice.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A Nova with its own project, a real repository with a remote, running a release that has none of the private files. */
function harness(nova = true) {
  const root = mkdtempSync(join(tmpdir(), 'nova-public-install-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git nova', root);
  const path = join(root, 'nova');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/nova.git && git remote set-url origin https://github.com/owner/nova.git`, path);
  writeFileSync(join(path, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', path);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: nova ? { nova: { path, repo: 'owner/nova', accounts: ['personal'] } } : {} }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const tasks: unknown[] = [];
  (h as any).startTask = async (started: unknown) => { tasks.push(started); return 0; };
  (h as any).overlapsFor = async () => [];
  h.improve.root = mkdtempSync(join(tmpdir(), 'nova-public-install-root-'));
  h.improve.visibility = async () => 'private';
  return { h, tasks };
}
const automation = (h: InstanceType<typeof Harness>, kind: string) => h.automations.list().find(a => a.kind === kind)!;
const objectives = (h: InstanceType<typeof Harness>) => h.store.all<{ title: string; objective: string }>('SELECT title, objective FROM objectives');
const failedJob = (h: InstanceType<typeof Harness>) => {
  const job = h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'Fix the gate', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(job, { status: 'failed', phase: 'verify', result: 'it failed' });
};

test('with none of the private files, the nightly look skips with a note that says why, and starts nothing', async () => {
  const { h, tasks } = harness();
  // never researched: on a Nova with the files, this is a research night
  assert.equal(h.store.getKv('improve-research-at'), undefined);
  const r = await h.improve.check();
  assert.equal(r.started, null);
  assert.equal(r.note, `nothing went wrong since its last look, and this copy of Nova has no ${BACKLOG}, so it has no research or backlog to work from`);
  assert.deepEqual(tasks, []);
  assert.deepEqual(objectives(h), []);
  assert.equal(h.improve.item(), null);
});

test('with none of them, the evaluation skips with a note, by hand or by the clock', async () => {
  const { h } = harness();
  for (const manual of [false, true]) {
    const r = await h.practice.evaluate(manual);
    assert.equal(r.run, null);
    assert.equal(r.note, `there are no tickets in ${EVAL_SET} to evaluate on`);
  }
  assert.deepEqual(h.practice.tasks(), []);
  assert.equal(h.store.all('SELECT id FROM eval_runs').length, 0);
});

test('an evaluation set that is no JSON, or holds no tickets, is the same skip', async () => {
  const { h } = harness();
  mkdirSync(join(h.improve.root, 'evals'));
  for (const body of ['{ not json', '{}', '{"tasks":"none"}', '{"tasks":[{"project":1}]}']) {
    writeFileSync(join(h.improve.root, EVAL_SET), body);
    assert.equal((await h.practice.evaluate(true)).run, null, body);
  }
});

test('run as the automations they are, both end as skipped with their note, and no error', async () => {
  const { h, tasks } = harness();
  const improve = await h.automations.run(automation(h, 'improve').id, 'schedule');
  assert.equal(improve.status, 'skipped', improve.error ?? '');
  assert.match(improve.note ?? '', /this copy of Nova has no docs\/trust-backlog\.md/);
  const evaluate = await h.automations.run(automation(h, 'evaluate').id, 'schedule');
  assert.equal(evaluate.status, 'skipped', evaluate.error ?? '');
  assert.equal(evaluate.note, `there are no tickets in ${EVAL_SET} to evaluate on`);
  assert.deepEqual(tasks, []);
});

test('what went wrong still starts a fix, which needs none of the files and names none of them', async () => {
  const { h, tasks } = harness();
  failedJob(h);
  const r = await h.improve.check();
  assert.ok(r.started, r.note);
  assert.equal(tasks.length, 1);
  const [o] = objectives(h);
  assert.match(o.title, /^Nova's check on itself, /);
  assert.ok(!o.objective.includes(BACKLOG) && !o.objective.includes(RESEARCH_LOG), o.objective);
  assert.match(o.objective, /Something worth doing that you can't finish here goes in your report\./);
});

test('Run now still starts a check when nothing went wrong, as it always has, and that one names none of the files either', async () => {
  const { h } = harness();
  const r = await h.improve.check(true);
  assert.ok(r.started, r.note);
  assert.ok(!objectives(h)[0].objective.includes(BACKLOG));
});

test('research needs only the backlog: with it and no research log, a quiet night researches, and a fix names it again', async () => {
  const withBacklog = () => {
    const w = harness();
    mkdirSync(join(w.h.improve.root, 'docs'));
    writeFileSync(join(w.h.improve.root, BACKLOG), '## Open\n');
    return w;
  };
  const quiet = withBacklog();
  assert.match((await quiet.h.improve.check()).note, /^started its research, objective #\d+$/);
  const fix = withBacklog();
  fix.h.store.setKv('improve-research-at', String(Date.now()));
  failedJob(fix.h);
  await fix.h.improve.check();
  assert.ok(objectives(fix.h)[0].objective.includes(`goes into ${BACKLOG}, where it belongs`));
});

test('with no project named nova at all, the look skips with its own note, and the evaluation with its', async () => {
  const { h } = harness(false);
  assert.match((await h.improve.check()).note, /there is no "nova" project/);
  assert.equal((await h.improve.check(true)).started, null);
  assert.equal((await h.practice.evaluate(true)).run, null);
});
