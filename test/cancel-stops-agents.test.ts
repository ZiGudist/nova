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
const { Harness } = await import('../src/harness.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}

/** An objective Owner started, and the task code started for it: its expert's job, worktree ready. */
async function job(h: any) {
  const o = await h.objectives.propose({ project: 'demo', title: 'cancel me', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
  return h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id);
}

/** Claude Code as a run that goes on until it is stopped, as a long expert's run does. */
function endless(h: any) {
  const seen = { started: null as null | (() => void), aborted: false, controller: null as AbortController | null };
  const started = new Promise<void>(r => { seen.started = r; });
  h.query = ((args: any) => {
    seen.controller = args.options.abortController;
    const signal: AbortSignal = seen.controller!.signal;
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'run-1', tools: [], mcp_servers: [] };
      seen.started!();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      seen.aborted = true;
      throw Object.assign(new Error('Claude Code process aborted by user'), { name: 'AbortError' });
    })();
  }) as any;
  return { seen, started };
}

const within = <T>(p: Promise<T>, ms: number) => Promise.race([p.then(() => 'ended' as const), new Promise<'still running'>(r => setTimeout(() => r('still running'), ms))]);

test("cancelling a job stops its running agent at once: its run ends as stopped, not as an error, and it isn't recorded as a failure", async () => {
  const h = harness();
  const j = await job(h);
  const { seen, started } = endless(h);
  const [step] = h.store.steps(j.id);
  const running = (h as any).runStep(j.id, step.id);
  await started;
  h.cancelJob(j.id, 'Owner');
  const ended = await within(running, 5000);
  // were the cancel to miss it, the run would go on for its role's 90 minutes: end it here, so the test fails at once
  if (ended !== 'ended') { seen.controller?.abort(); await running; }
  assert.equal(ended, 'ended', 'the run ends when the job is cancelled, not when it would have finished');
  assert.ok(seen.aborted, 'Claude Code was told to stop');
  assert.equal(h.store.step(step.id)!.status, 'cancelled');
  const ends = h.store.all<{ kind: string; text: string }>("SELECT kind, text FROM events WHERE kind IN ('agent-end', 'agent-error') ORDER BY id");
  assert.equal(ends.length, 1, JSON.stringify(ends));
  assert.equal(ends[0].kind, 'agent-end', 'a stop is an ending, not an error');
  assert.match(ends[0].text, new RegExp(`Stopped: job ${j.id} was cancelled by Owner\\.`));
  assert.equal(h.store.get<{ outcome: string }>('SELECT outcome FROM runs ORDER BY id DESC LIMIT 1')!.outcome, 'cancelled');
  const live = h.store.get<{ state: string; line: string | null }>('SELECT state, line FROM agent_state WHERE address = ?', `demo/job${j.id}/expert`)!;
  assert.equal(live.state, 'done', 'the dashboard shows it ended, not failed');
  assert.match(live.line ?? '', new RegExp(`Stopped: job ${j.id} was cancelled by Owner`));
});

test('a job cancelled while its checks run never goes on to publish, and is never failed for a gate the cancel broke', async () => {
  const h = harness();
  const j = await job(h);
  for (const s of h.store.steps(j.id)) h.store.updateStep(s.id, { status: 'done' });
  h.store.updateJob(j.id, { phase: 'verify', status: 'running' });
  const went: string[] = [];
  (h as any).catchUp = async () => true;
  (h as any).finishWithoutChanges = async () => { went.push('finished'); };
  sh('git -c user.email=t@e -c user.name=T commit -q --allow-empty -m change', j.worktree!);
  h.verify = async () => { h.cancelJob(j.id, 'Owner'); return [{ command: 'npm test', cwd: '.', passed: true, output: '' }]; };
  (h as any).publish = async () => { went.push('publish'); };
  await (h as any).runGates(j.id);
  assert.deepEqual(went, [], 'nothing after the checks ran');
  assert.equal(h.store.job(j.id)!.status, 'cancelled');

  // a check stopped by the cancel throws in the gates (here, trying it together with other tasks): that is no gate error,
  // and three of them never fail the job
  const k = await job(h);
  for (const s of h.store.steps(k.id)) h.store.updateStep(s.id, { status: 'done' });
  h.store.updateJob(k.id, { phase: 'verify', status: 'running' });
  sh('git -c user.email=t@e -c user.name=T commit -q --allow-empty -m change', k.worktree!);
  h.verify = async () => [{ command: 'npm test', cwd: '.', passed: true, output: '' }];
  (h as any).together = async () => { h.cancelJob(k.id, 'Owner'); throw new Error('the checks together were stopped: cancelled'); };
  for (let i = 0; i < 3; i++) await (h as any).runGates(k.id);
  assert.equal(h.store.job(k.id)!.status, 'cancelled');
  assert.equal(h.store.all("SELECT id FROM events WHERE kind = 'gate-error' AND job_id = ?", k.id).length, 0);
});
