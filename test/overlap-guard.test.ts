import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const commit = (dir: string, file: string, text: string) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
  sh(`git add -A && git -c user.email=t@e -c user.name=T commit -qm ${JSON.stringify(file)}`, dir);
};

function harness() {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const woken: string[] = [];
  return { h, project, woken };
}

const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

async function task(h: any, title: string, extra: Record<string, unknown> = {}) {
  const o = await h.objectives.propose({ project: 'demo', title, objective: title, done_when: ['done'], ...extra });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), `the task for ${title}`);
  return h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
}

test('a task expecting to change files other work changes starts with a heads-up, and is tried together with that work before its pull request opens', async () => {
  const { h } = harness();
  const running = await task(h, 'Rework the parser');
  commit(running.worktree, 'src/parse/tokens.ts', 'x\n');

  const next = await task(h, 'Speed up the parser', { files: ['src/parse/'] });
  const brief = h.store.steps(next.id)[0].brief;
  assert.match(brief, new RegExp(`Heads-up: other work changes files this task expects to change: running job ${running.id} "Rework the parser" changes src/parse/tokens\\.ts`));
  assert.match(brief, /before your pull request opens, Nova tries your change together with the other tasks' and sends it back to you if they break together/);
  assert.equal(h.mail.unread('demo/watcher').length, 0, 'no watcher to ask');

  const plain = await task(h, 'Docs', { files: ['README.md'] });
  assert.doesNotMatch(h.store.steps(plain.id)[0].brief, /Heads-up/, 'no clash, no heads-up');
});
