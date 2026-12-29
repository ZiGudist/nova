import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
// installs run under sandbox-exec, which can't start inside another sandbox (an agent's shell, say)
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
const needsSeatbelt = { skip: !seatbelt && 'sandbox-exec is not usable here' };

/** A project that names no setup, with a package-lock.json for a dependency kept in the repository, so npm ci needs no network. */
function makeRepo(lock: 'in sync' | 'out of sync' | 'none' = 'in sync') {
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  mkdirSync(join(project, 'pkg'));
  writeFileSync(join(project, 'pkg/package.json'), JSON.stringify({ name: 'pkg', version: '1.0.0' }));
  writeFileSync(join(project, 'pkg/index.js'), 'module.exports = 1;\n');
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: { pkg: 'file:./pkg' } }));
  if (lock !== 'none') sh('npm install --package-lock-only --ignore-scripts --no-audit --no-fund --silent', project);
  // a dependency the lockfile doesn't have: npm ci refuses at once
  if (lock === 'out of sync') writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: { pkg: 'file:./pkg', other: '1.0.0' } }));
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}

function harness(project: string, setup?: { cwd: string; command: string }[]) {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], ...(setup ? { setup } : {}) } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}

const installs = (h: any) => h.store.all("SELECT text FROM events WHERE kind = 'setup' ORDER BY id").map((e: { text: string }) => e.text) as string[];

/** An objective Owner started, and the task code started for it, once its worktree is ready or failed to be. */
async function job(h: any) {
  const o = await h.objectives.propose({ project: 'demo', title: 'deps', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  for (let i = 0; i < 2400 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND (phase = 'team' OR status = 'failed')", o.id); i++) await new Promise(r => setTimeout(r, 25));
  return h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id);
}

test("a project that names no setup installs what its root lockfile means; one that names one keeps its own", () => {
  const project = makeRepo('none');
  const h = harness(project);
  assert.deepEqual(h.setupOf(h.project('demo'), project), [], 'no lockfile: nothing to install');
  writeFileSync(join(project, 'package-lock.json'), '{}');
  assert.deepEqual(h.setupOf(h.project('demo'), project), [{ cwd: '.', command: 'npm ci' }]);
  writeFileSync(join(project, 'pnpm-lock.yaml'), '');
  assert.deepEqual(h.setupOf(h.project('demo'), project), [{ cwd: '.', command: 'pnpm install --frozen-lockfile' }], 'in the order the checks look for lockfiles');
  const own = harness(project, [{ cwd: 'web', command: 'npm ci' }]);
  assert.deepEqual(own.setupOf(own.project('demo'), project), [{ cwd: 'web', command: 'npm ci' }]);
});

test("with no setup named, the job worktree installs once and its steps get node_modules by clone", needsSeatbelt, async () => {
  const h = harness(makeRepo());
  const j = await job(h);
  assert.equal(j.status, 'running', j.result ?? '');
  assert.deepEqual(installs(h), ['npm ci in .: ok']);
  assert.ok(existsSync(join(j.worktree!, 'node_modules/pkg')), 'the job worktree has its dependencies');

  const [a] = h.store.steps(j.id);
  await (h as any).runStep(j.id, a.id);
  const wt = h.store.step(a.id)!.worktree!;
  assert.ok(existsSync(join(wt, 'node_modules/pkg/index.js')), "the step starts with them: no agent has to borrow another worktree's");
  assert.equal(installs(h).at(-1), 'cloned node_modules from the job worktree into expert');
  assert.equal(installs(h).filter(t => t.endsWith(': ok')).length, 1, 'one install in all');
});

test('an install Nova chose itself that fails never stops the job: its steps start, and the checks install again when they run', needsSeatbelt, async () => {
  const h = harness(makeRepo('out of sync'));
  const j = await job(h);
  assert.equal(j.status, 'running', j.result ?? '');
  assert.equal(j.phase, 'team');
  assert.match(installs(h)[0], /^npm ci in \.: failed \(\d+\)$/);
  assert.equal(h.store.getKv(`deps:${j.id}`), undefined, 'nothing recorded for the copies to clone');
  const [a] = h.store.steps(j.id);
  await (h as any).runStep(j.id, a.id);
  assert.ok(h.store.step(a.id)!.worktree, 'the step still gets its worktree');
  assert.doesNotMatch(h.store.step(a.id)!.report ?? '', /Could not prepare the worktree/);
});

test("a project's own setup that fails still fails the job, as before", needsSeatbelt, async () => {
  const h = harness(makeRepo('out of sync'), [{ cwd: '.', command: 'npm ci' }]);
  const j = await job(h);
  assert.equal(j.status, 'failed');
  assert.match(j.result ?? '', /Could not prepare the job worktree: Error: npm ci failed/);
});
