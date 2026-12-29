// Attacks on draft pull requests: a draft order must reach a pull request that is already open, whichever way Owner's
// order comes in. Nothing here reaches GitHub: gh pr create and gh pr ready are stand-ins that record what they were asked.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-pr-draft-attack-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { novaTools } = await import('../src/tools.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A checkout whose origin says github.com/owner/name but is a local bare repository, so nothing reaches GitHub. */
function githubLikeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-pr-draft-attack-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}

function harness(project: string) {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'] } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {}; // no real agents in tests
  h.pulls.refresh = async () => []; // GitHub is never read unless a test says what it holds
  const created: string[] = [];
  h.runPrCreate = async (command: string) => { created.push(command); return { code: 0, stdout: 'https://github.com/owner/name/pull/41\n', stderr: '', timedOut: false, ms: 1 }; };
  const gh: string[] = [];
  h.pulls.ghRun = async (args: string) => { gh.push(args); return { code: 0, stdout: '', stderr: '', timedOut: false, ms: 1 }; };
  return { h, created, gh };
}

const fakePr = (over: Record<string, unknown> = {}) => ({
  number: 7, title: 'Feature', url: 'https://github.com/owner/name/pull/7', author: 'me', draft: false, createdAt: '', updatedAt: new Date().toISOString(),
  base: 'main', head: 'feat/pr', headOid: 'h1', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1, checkList: [],
  files: ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: false, jobId: null, behindBy: 0, ...over,
}) as any;
const read = (open: unknown[]) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open, recent: [], at: Date.now() });
/** What Nova last read of the project's pull requests. */
const cache = (h: InstanceType<typeof Harness>, open: unknown[]) => (h.pulls as any).cache.set('demo', read(open));
/** GitHub's fresh answer about one pull request. */
const fresh = (h: InstanceType<typeof Harness>, over: Record<string, unknown> = {}) => { h.pulls.fetchOne = async (_repo: string, n: number) => ({ ...fakePr({ number: n, ...over }), state: 'OPEN' }); };

const brief = { goal: 'g', done_when: ['d'] };
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
const settle = () => new Promise(r => setTimeout(r, 20));

const call = async (list: any[], name: string, args: Record<string, unknown>) => {
  const r = await list.find(t => t.name === name)!.handler(args, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};

test('BREAK: a draft order just after the pull request opened, before Nova re-read GitHub, leaves it ready for review', async () => {
  const { h, created, gh } = harness(githubLikeRepo());
  const tools = novaTools(h, { said: () => [] } as any);
  const o = await h.objectives.propose({ project: 'demo', title: 'A change', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the objective's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  writeFileSync(join(job.worktree!, `change-${Math.random().toString(36).slice(2)}.txt`), 'two\n');
  sh('git add -A && git commit -qm change', job.worktree!);
  // as its gates leave it: the commit its checks passed and its review read, the one publish pushes
  const judged = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { review: JSON.stringify({ judged, reviewedHead: judged }) });
  // the job publishes: "PR opened: …/pull/41" is in the chat, and Owner says "make that a draft" at once
  await (h as any).publish(h.store.job(job.id));
  assert.equal(created.length, 1);
  assert.equal(h.store.job(job.id)!.pr_url, 'https://github.com/owner/name/pull/41');
  // Nova's last read of GitHub is from before the pull request opened (it reads every few minutes); a re-read finds it
  cache(h, []);
  const pr41 = fakePr({ number: 41, url: 'https://github.com/owner/name/pull/41', nova: true, jobId: job.id, head: job.branch });
  h.pulls.refresh = async () => { cache(h, [pr41]); return [read([pr41]) as any]; };
  fresh(h, { url: pr41.url, nova: true, jobId: job.id, head: job.branch });

  const r = await call(tools, 'open_as_draft', { objective_id: o.id });
  await settle();
  assert.deepEqual(gh, [`pr ready 41 --repo 'owner/name' --undo`], `the published pull request #41 must turn into a draft; Nova said: ${r.text}`);
  assert.doesNotMatch(r.text, /when it is published/, 'it is published already: telling Owner it will open as a draft is wrong');
});

test('BREAK: give_objective with draft on one of our open pull requests never turns that pull request into a draft', async () => {
  const { h, gh } = harness(githubLikeRepo());
  const tools = novaTools(h, { said: () => [] } as any);
  // Owner: "add the CSV export to #7, and make it a draft"
  cache(h, [fakePr()]);
  fresh(h);
  const r = await call(tools, 'give_objective', { project: 'demo', pr_number: 7, draft: true, title: 'CSV export', objective: 'x', done_when: ['d'] });
  const o = h.store.all<{ id: number }>('SELECT id FROM objectives WHERE pr = 7')[0];
  if (r.error || !o) return assert.match(r.text, /draft/i, 'a refusal must say why: the draft was not ordered');
  h.objectives.start(o.id, 'Owner');
  await settle();
  // the work only pushes onto #7 (no gh pr create runs for it), so --draft never comes: #7 itself must turn into a draft
  assert.ok(gh.includes(`pr ready 7 --repo 'owner/name' --undo`), `#7 is still ready for review; gh ran: ${JSON.stringify(gh)}; Nova said: ${r.text}`);
});
