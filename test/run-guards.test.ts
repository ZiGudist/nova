// What stops a run going wrong when no one watches it. What an expert's run leaves running in its own folders stops
// when the run ends, and when its task ends; nothing is found by name. A free run that keeps failing the same way hears
// to step back, and a long one hears how long it has worked. Each task's shell gets a database prefix and ports of its
// own, and a fresh conversation on work begun before starts from the progress file it kept.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness, progressNote, taskEnv } = await import('../src/harness.ts');
const { leftovers, stopLeftovers } = await import('../src/leftovers.ts');
const { runAgent, LOOP_AT } = await import('../src/runtime.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** A process started in `dir` that outlives the shell that started it, as a dev server an agent left running does. */
const orphan = (dir: string) => Number(execSync(`cd ${JSON.stringify(dir)} && (sleep 47 >/dev/null 2>&1 & echo $!)`, { stdio: 'pipe' }).toString().trim());

test("what a run left running in its folders stops: found by folder, never by name, and nothing elsewhere is touched", { skip: process.platform !== 'darwin' && 'lsof -F on macOS' }, async () => {
  const mine = realpathSync(mkdtempSync(join(tmpdir(), 'nova-wt-'))), other = realpathSync(mkdtempSync(join(tmpdir(), 'nova-other-')));
  mkdirSync(join(mine, 'web'));
  const a = orphan(mine), b = orphan(join(mine, 'web')), c = orphan(other);
  try {
    const found = await leftovers([mine]);
    assert.deepEqual(found.map(f => f.pid).sort(), [a, b].sort(), 'the two in its folders, a subfolder included');
    assert.ok(found.every(f => f.command === 'sleep'));
    const stopped = await stopLeftovers([mine], { graceMs: 1500 });
    assert.deepEqual(stopped.map(s => s.pid).sort(), [a, b].sort());
    assert.ok(!alive(a) && !alive(b), 'both stopped');
    assert.ok(alive(c), 'the one working elsewhere is left alone');
    assert.deepEqual(await leftovers(['/']), [], 'never the whole disk');
    assert.deepEqual(await leftovers([]), []);
  } finally {
    for (const p of [a, b, c]) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  }
});

function harness() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return { h };
}
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
async function task(h: any) {
  const o = await h.objectives.propose({ project: 'demo', title: 'Tokens expire', objective: 'Make login tokens expire', done_when: ['an old token is refused'] });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  return { job, expert: h.store.steps(job.id)[0] };
}

test("an expert's run, once it ends, stops what it left in its worktree and the job's; a task's end stops what is left in all of its folders", async () => {
  const { h } = harness();
  const asked: string[][] = [];
  h.stopLeftovers = async dirs => { asked.push(dirs); return dirs.length === 2 ? [{ pid: 4242, command: 'vite', cwd: dirs[0] }] : []; };
  const runs: any[] = [];
  h.query = ((args: any) => { runs.push(args); return (async function* () {})(); }) as any;
  const { job, expert } = await task(h);
  await (h as any).runStep(job.id, expert.id);
  const step = h.store.step(expert.id)!;
  assert.deepEqual(asked[0], [step.worktree, h.store.job(job.id)!.worktree], 'its own worktree and the job worktree');
  assert.equal(h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'leftovers'")[0].text, "stopped 1 process left running by expert's run: vite");
  // its shell knows its own database prefix and ports
  const env = runs[0].options.env;
  assert.deepEqual([env.NOVA_TASK, env.NOVA_DB_PREFIX, env.NOVA_PORT_BASE], [String(job.id), `nova_t${job.id}_`, taskEnv(job.id).NOVA_PORT_BASE]);
  assert.ok(existsSync(join(step.worktree!, '.nova-tmp', '.gitignore')), 'the folder its progress file goes in, which git ignores');
  // a cancel stops what is left in the task's folders before they go
  h.cancelJob(job.id, 'Owner');
  await until(() => asked.some(d => d.length === 1 && d[0] === (h as any).worktreeRoot(h.store.job(job.id))), 'the cancel');
});

test('ports of their own for tasks at work at once, and a database prefix each', () => {
  const ports = [1, 2, 3, 399].map(id => Number(taskEnv(id).NOVA_PORT_BASE));
  assert.equal(new Set(ports).size, 4);
  for (let i = 1; i < 3; i++) assert.ok(ports[i] - ports[i - 1] >= 20, 'twenty ports each');
  assert.ok(ports.every(p => p >= 20_000 && p + 19 < 28_000), 'above the usual dev ports and below the ephemeral range');
  assert.equal(taskEnv(57).NOVA_DB_PREFIX, 'nova_t57_');
});

test("a free run that fails the same way again and again hears to step back, once; a long one hears how long it has worked", async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nova-free-wt-'));
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const said: (string | undefined)[] = [], later: (string | undefined)[] = [];
  const realNow = Date.now;
  (h as any).query = ((args: any) => (async function* () {
    const fail = args.options.hooks.PostToolUseFailure[0].hooks[0], post = args.options.hooks.PostToolUse[0].hooks[0];
    const npmTest = { tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'Exit code 1\nFAIL test/auth.test.ts' };
    for (let i = 0; i < LOOP_AT + 2; i++) said.push((await fail(npmTest))?.hookSpecificOutput?.additionalContext);
    said.push((await fail({ ...npmTest, error: 'Exit code 1\nFAIL test/other.test.ts' }))?.hookSpecificOutput?.additionalContext);
    // an hour and a bit later, then two hours
    Date.now = () => realNow() + 61 * 60_000;
    later.push((await post({ tool_name: 'Read', tool_input: {} }))?.hookSpecificOutput?.additionalContext);
    later.push((await post({ tool_name: 'Read', tool_input: {} }))?.hookSpecificOutput?.additionalContext);
    Date.now = () => realNow() + 125 * 60_000;
    later.push((await post({ tool_name: 'Read', tool_input: {} }))?.hookSpecificOutput?.additionalContext);
    Date.now = realNow;
  })()) as any;
  try {
    await runAgent(h, { address: 'demo/job1/expert', role: h.role('expert'), account: 'personal', cwd, prompt: 'x', readRoots: [] });
  } finally { Date.now = realNow; }
  assert.deepEqual(said.slice(0, LOOP_AT - 1), Array(LOOP_AT - 1).fill(undefined), 'a failure or three is work, not a loop');
  assert.match(said[LOOP_AT - 1]!, /^This call has failed the same way 4 times in this run\. Step back before you try it again/);
  assert.deepEqual([said[LOOP_AT], said[LOOP_AT + 1], said[LOOP_AT + 2]], [undefined, undefined, undefined], 'said once a call; another failure is another call');
  assert.match(later[0]!, /^You have worked 60 minutes in this run\. If you are not close to done, commit what works, bring \.nova-tmp\/progress\.md up to date/);
  assert.equal(later[1], undefined, 'once at each mark');
  assert.match(later[2]!, /^You have worked 120 minutes/);
  assert.deepEqual(h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'run-note' ORDER BY id").map(e => e.text), ['expert: a call failed the same way 4 times', 'expert has worked 60 minutes in this run', 'expert has worked 120 minutes in this run']);
  // a walled role's run has no such hook
  const runs: any[] = [];
  (h as any).query = ((args: any) => { runs.push(args); return (async function* () {})(); }) as any;
  await runAgent(h, { address: 'demo/auto/scout', role: h.role('scout'), account: 'personal', cwd, prompt: 'x', readRoots: [] });
  assert.equal(runs[0].options.hooks.PostToolUseFailure, undefined);
});

test('a fresh conversation on work begun before starts from the progress file its expert kept; a first run has none', async () => {
  const { h } = harness();
  const { job, expert } = await task(h);
  const wt = h.store.job(job.id)!.worktree!;
  assert.equal(progressNote(wt), '', 'no file, nothing to say');
  mkdirSync(join(wt, '.nova-tmp'), { recursive: true });
  writeFileSync(join(wt, '.nova-tmp', 'progress.md'), 'Task: tokens expire.\nChecked: auth.test.ts fails on main, as it should.\nNext: npm test -- auth');
  const step = { ...h.store.step(expert.id)!, session_id: null, next_message: 'This is its last attempt, in a fresh conversation.' };
  const first = (h as any).stepRunPrompt(h.store.job(job.id), { ...step, attempts: 0 }, wt);
  assert.doesNotMatch(first, /progress file/, 'a first run starts from its brief alone');
  const fresh = (h as any).stepRunPrompt(h.store.job(job.id), { ...step, attempts: 2 }, wt);
  assert.match(fresh, /This is its last attempt, in a fresh conversation\.\n\nYour progress file from an earlier run of this task \(\.nova-tmp\/progress\.md\), as you left it/);
  assert.match(fresh, /> Next: npm test -- auth/);
  // a resumed conversation has it already
  assert.equal((h as any).stepRunPrompt(h.store.job(job.id), { ...step, session_id: 's1', attempts: 2 }, wt), step.next_message);
});

test("the expert stops only what it started: by the exact pid, TaskStop or its own port, never by name or pattern", async () => {
  const { loadRoles } = await import('../src/roles.ts');
  const card = loadRoles(undefined, {}).get('expert')!.instructions;
  assert.match(card, /stop each one you started before you report, with TaskStop or by the exact pid you started \(or the process on your own port, once you checked it is yours\), never by name or pattern: no pkill or killall\./);
});
