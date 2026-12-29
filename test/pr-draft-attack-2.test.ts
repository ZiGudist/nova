// Second attack on draft pull requests, after the fix that re-reads GitHub for a draft order: an order that comes while
// the pull request is being opened, one that comes while GitHub can't be read, and one on work that continues a
// teammate's pull request. Each must either turn the open pull request into a draft or tell Owner plainly that it didn't.
// Nothing here reaches GitHub: gh pr create and gh pr ready are stand-ins that record what they were asked.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-pr-draft-attack-2-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { novaTools } = await import('../src/tools.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A checkout whose origin says github.com/owner/name but is a local bare repository, so nothing reaches GitHub. */
function githubLikeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-pr-draft-attack-2-repo-'));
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
const read = (open: unknown[], over: Record<string, unknown> = {}) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open, recent: [], at: Date.now(), ...over });
/** What Nova last read of the project's pull requests. */
const cache = (h: InstanceType<typeof Harness>, open: unknown[], over: Record<string, unknown> = {}) => (h.pulls as any).cache.set('demo', read(open, over));
/** GitHub's fresh answer about one pull request. */
const fresh = (h: InstanceType<typeof Harness>, over: Record<string, unknown> = {}) => { h.pulls.fetchOne = async (_repo: string, n: number) => ({ ...fakePr({ number: n, ...over }), state: 'OPEN' }); };

const brief = { goal: 'g', done_when: ['d'] };
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
const settle = () => new Promise(r => setTimeout(r, 20));
const undo = (n: number) => `pr ready ${n} --repo 'owner/name' --undo`;

const call = async (list: any[], name: string, args: Record<string, unknown>) => {
  const r = await list.find(t => t.name === name)!.handler(args, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};

/** A started objective with one job that committed something and is ready to publish. */
async function readyToPublish(h: InstanceType<typeof Harness>) {
  const o = await h.objectives.propose({ project: 'demo', title: 'A change', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the objective's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  writeFileSync(join(job.worktree!, `change-${Math.random().toString(36).slice(2)}.txt`), 'two\n');
  sh('git add -A && git commit -qm change', job.worktree!);
  // as its gates leave it: the commit its checks passed and its review read, the one publish pushes
  const judged = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { review: JSON.stringify({ judged, reviewedHead: judged }) });
  return { o, job };
}

test('BREAK: a draft order while gh pr create is running is promised for publish, and the pull request opens ready for review', async () => {
  const { h, created, gh } = harness(githubLikeRepo());
  const tools = novaTools(h, { said: () => [] } as any);
  const { o, job } = await readyToPublish(h);
  // gh pr create takes a few seconds: publish has already decided "no draft" when Owner says "make it a draft"
  let opened!: () => void;
  const gate = new Promise<void>(r => { opened = r; });
  h.runPrCreate = async (command: string) => { created.push(command); await gate; return { code: 0, stdout: 'https://github.com/owner/name/pull/41\n', stderr: '', timedOut: false, ms: 1 }; };
  const pr41 = fakePr({ number: 41, url: 'https://github.com/owner/name/pull/41', nova: true, jobId: job.id, head: job.branch });
  // GitHub has #41 once gh pr create returns, and not before
  let exists = false;
  cache(h, []);
  h.pulls.refresh = async () => { cache(h, exists ? [pr41] : []); return [read(exists ? [pr41] : []) as any]; };
  fresh(h, { url: pr41.url, nova: true, jobId: job.id, head: job.branch });

  const publishing = (h as any).publish(h.store.job(job.id));
  // up to 20 s, and only until it starts: publish runs real git first, which takes seconds on a busy machine
  for (let i = 0; i < 2000 && !created.length; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(created.length, 1, 'gh pr create is running');
  assert.doesNotMatch(created[0], /--draft/, 'it started before the order');

  const r = await call(tools, 'open_as_draft', { objective_id: o.id });
  assert.equal(r.error, false, r.text);
  exists = true;
  opened();
  await publishing;
  await settle();
  assert.equal(h.store.job(job.id)!.pr_url, 'https://github.com/owner/name/pull/41');
  // Owner was told it opens as a draft; #41 opened ready for review, so it must turn into a draft now
  assert.ok(gh.includes(undo(41)), `#41 opened ready for review after Owner's draft order and stayed so; gh ran: ${JSON.stringify(gh)}; Nova said: ${r.text}`);
});

test("BREAK: a draft order while GitHub can't be read says the pull request opens as a draft from now on, and #41 stays ready for review unmentioned", async () => {
  const { h, gh } = harness(githubLikeRepo());
  const tools = novaTools(h, { said: () => [] } as any);
  const { o, job } = await readyToPublish(h);
  await (h as any).publish(h.store.job(job.id));
  assert.equal(h.store.job(job.id)!.pr_url, 'https://github.com/owner/name/pull/41');
  // Nova's last read is from before #41 opened, and GitHub doesn't answer now: the read keeps the old list with its error
  cache(h, []);
  h.pulls.refresh = async () => { cache(h, [], { error: "GitHub didn't answer: timeout" }); return [read([], { error: "GitHub didn't answer: timeout" }) as any]; };
  h.pulls.fetchOne = async (repo: string, n: number) => { throw new Error(`GitHub didn't return pull request #${n} of ${repo}: timeout`); };

  const r = await call(tools, 'open_as_draft', { objective_id: o.id });
  await settle();
  const said = h.store.chatLines().filter(c => c.who === 'system').map(c => c.text).join('\n');
  // the job is done and #41 is its only pull request: either it turned into a draft, or Owner hears that #41 didn't
  assert.ok(gh.includes(undo(41)) || /#41/.test(r.text), `Owner is told "${r.text}", while #41 stays ready for review; the chat said: ${said.slice(-400)}`);
});

test("BREAK: a draft order on work that continues a teammate's pull request says it opens as a draft, with no word that #9 isn't Owner's", async () => {
  const { h, gh } = harness(githubLikeRepo());
  const tools = novaTools(h, { said: () => [] } as any);
  // Owner: "add the CSV export to #9" (a teammate's pull request on this repository), and later "make it a draft"
  const mate = { number: 9, url: 'https://github.com/owner/name/pull/9', author: 'mate', ours: false };
  cache(h, [fakePr(mate)]);
  fresh(h, mate);
  const o = await h.objectives.propose({ project: 'demo', pr: 9, title: 'CSV export', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  await settle();

  const r = await call(tools, 'open_as_draft', { objective_id: o.id });
  await settle();
  assert.deepEqual(gh, [], "a teammate's pull request never switches");
  // the work opens no pull request of its own: #9 is the one it means, and Nova only switches Owner's own
  assert.match(r.text, /#9/, `Owner is told "${r.text}": #9 stays ready for review, and nothing says it is a teammate's that Nova won't switch`);
});
