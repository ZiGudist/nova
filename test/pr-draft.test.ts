// Draft pull requests on Owner's word: a job's pull request opens as a draft when he asked for one (through Nova, Nubla
// or the git watcher), "draft N" and "ready N" switch one of his own open ones, and no agent can ever mark one ready.
// Nothing here reaches GitHub: gh pr create and gh pr ready are stand-ins that record what they were asked.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, type El, settle } from './page-dom.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-pr-draft-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness, prCreateCommand } = await import('../src/harness.ts');
const { Nova, WORK_TOOLS } = await import('../src/nova.ts');
const { novaTools } = await import('../src/tools.ts');
const { ghDecision, scoutGh } = await import('../src/policy.ts');
const { board } = await import('../src/board.ts');
const { stepLabel: label } = await import('../src/steps.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** A checkout whose origin says github.com/owner/name but is a local bare repository, so nothing reaches GitHub. */
function githubLikeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-pr-draft-repo-'));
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
  h.pulls.refresh = async () => []; // GitHub is never read: each test says what Nova last read
  // gh pr create, recorded: the URL of a new pull request comes back
  const created: { command: string; input?: string }[] = [];
  h.runPrCreate = async (command: string, _cwd: string, opts: { input?: string } = {}) => { created.push({ command, input: opts.input }); return { code: 0, stdout: 'https://github.com/owner/name/pull/41\n', stderr: '', timedOut: false, ms: 1 }; };
  // gh itself, for plain code's switches: recorded, and fine
  const gh: string[] = [];
  h.pulls.ghRun = async (args: string) => { gh.push(args); return { code: 0, stdout: '', stderr: '', timedOut: false, ms: 1 }; };
  return { h, created, gh };
}

const fakePr = (over: Record<string, unknown> = {}) => ({
  number: 7, title: 'Feature', url: 'https://github.com/owner/name/pull/7', author: 'me', draft: false, createdAt: '', updatedAt: new Date().toISOString(),
  base: 'main', head: 'feat/pr', headOid: 'h1', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1, checkList: [],
  files: ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: false, jobId: null, behindBy: 0, ...over,
}) as any;
/** What Nova last read of the project's pull requests. */
const cache = (h: InstanceType<typeof Harness>, open: unknown[]) => (h.pulls as any).cache.set('demo', { project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open, recent: [], at: Date.now() });
/** GitHub's fresh answer about one pull request, before a switch. */
const fresh = (h: InstanceType<typeof Harness>, over: Record<string, unknown> = {}) => { h.pulls.fetchOne = async (_repo: string, n: number) => ({ ...fakePr({ number: n, ...over }), state: 'OPEN' }); };

const brief = { goal: 'g', done_when: ['d'] };
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** A started objective with one job that committed something and is ready to publish. */
async function readyToPublish(h: InstanceType<typeof Harness>, over: { draft?: boolean } = {}) {
  const o = await h.objectives.propose({ project: 'demo', title: 'A change', objective: 'x', done_when: ['d'], draft: over.draft });
  h.objectives.start(o.id, 'Owner');
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the objective's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  // job ids start again in each test's store, so each commit adds a file of its own
  writeFileSync(join(job.worktree!, `change-${o.id}-${Math.random().toString(36).slice(2)}.txt`), 'two\n');
  sh('git add -A && git commit -qm change', job.worktree!);
  // as its gates leave it: the commit its checks passed and its review read, the one publish pushes
  const judged = sh('git rev-parse HEAD', job.worktree!);
  h.store.updateJob(job.id, { review: JSON.stringify({ judged, reviewedHead: judged }) });
  return { o, job };
}

const call = async (list: any[], name: string, args: Record<string, unknown>) => {
  const r = await list.find(t => t.name === name)!.handler(args, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};

test('gh pr create gets --draft only when asked', () => {
  const plain = prCreateCommand({ repo: 'owner/name', base: 'main', head: 'nova/1-x', draft: false });
  assert.equal(plain, `gh pr create --repo 'owner/name' --base 'main' --head 'nova/1-x' --title "$NOVA_PR_TITLE" --body-file -`, 'as before, without a draft');
  assert.equal(prCreateCommand({ repo: 'owner/name', base: 'main', head: 'nova/1-x', draft: true }), `${plain} --draft`);
});

test("a job's pull request opens as a draft when its objective asked for one, and as before when it didn't", async () => {
  const { h, created } = harness(githubLikeRepo());
  const plain = await readyToPublish(h);
  await (h as any).publish(h.store.job(plain.job.id));
  assert.equal(created.length, 1);
  assert.doesNotMatch(created[0].command, /--draft/, 'no draft unless asked');
  assert.equal(h.store.job(plain.job.id)!.pr_url, 'https://github.com/owner/name/pull/41');

  const drafted = await readyToPublish(h, { draft: true });
  assert.equal(h.objectives.get(drafted.o.id)!.pr_draft, 1, 'give_objective\'s draft is kept on the objective');
  await (h as any).publish(h.store.job(drafted.job.id));
  assert.match(created[1].command, / --draft$/);
  assert.ok(h.store.board(drafted.job.id).some(b => /Draft PR opened/.test(b.text)), 'the job board says it opened as a draft');
});

test('a draft order on a running job, and "make it a normal PR" before it publishes', async () => {
  const { h, created } = harness(githubLikeRepo());
  let said: { text: string; id: number; call?: boolean }[] = [];
  const tools = novaTools(h, { said: () => said } as any);
  const { o, job } = await readyToPublish(h);

  const set = await call(tools, 'open_as_draft', { job_id: job.id });
  assert.equal(set.error, false, set.text);
  assert.equal(h.objectives.get(o.id)!.pr_draft, 1, "a job of an objective: the order is the objective's");
  assert.equal(h.opensAsDraft(h.store.job(job.id)!), true);
  assert.ok(h.store.chatLines().some(c => c.who === 'system' && /opens as a draft/.test(c.text)), 'Owner sees it in the chat');

  // making it a normal pull request again is marking it ready: his own typed words only
  const refused = await call(tools, 'open_as_draft', { objective_id: o.id, draft: false });
  assert.equal(refused.error, true);
  assert.equal(h.objectives.get(o.id)!.pr_draft, 1, 'still a draft without his words');
  said = [{ text: 'make it a normal pr', id: 1, call: true }];
  assert.equal((await call(tools, 'open_as_draft', { objective_id: o.id, draft: false, owner_said: 'make it a normal pr' })).error, true, 'words said on a call never mark it ready');
  said = [{ text: 'make it a normal pr', id: 2 }];
  const cleared = await call(tools, 'open_as_draft', { objective_id: o.id, draft: false, owner_said: 'make it a normal pr' });
  assert.equal(cleared.error, false, cleared.text);
  assert.equal(h.objectives.get(o.id)!.pr_draft, 0);
  await (h as any).publish(h.store.job(job.id));
  assert.doesNotMatch(created[0].command, /--draft/);

  // a job of no objective keeps its own order
  const lone = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'lone', brief, kind: 'expert' });
  assert.equal((await call(tools, 'open_as_draft', { job_id: lone })).error, false);
  assert.equal(h.store.job(lone)!.pr_draft, 1);
  assert.equal(h.opensAsDraft(h.store.job(lone)!), true);
  // Nubla's quick turn hands it to Nova, as it does every tool that acts
  assert.ok(WORK_TOOLS.has('open_as_draft'));
  assert.equal(label('open_as_draft', { job_id: lone }), `Opening job ${lone}'s pull request as a draft`);
  assert.equal(label('open_as_draft', { objective_id: 3, draft: false }), "Opening objective #3's pull request ready for review");
});

test('a draft order on work whose pull request is open already turns that pull request into a draft', async () => {
  const { h, gh } = harness(githubLikeRepo());
  const tools = novaTools(h, { said: () => [] } as any);
  const { o, job } = await readyToPublish(h);
  h.store.updateJob(job.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/41' });
  cache(h, [fakePr({ number: 41, nova: true, jobId: job.id })]);
  fresh(h, { nova: true });
  const r = await call(tools, 'open_as_draft', { objective_id: o.id });
  assert.equal(r.error, false, r.text);
  assert.deepEqual(gh, [`pr ready 41 --repo 'owner/name' --undo`]);
  assert.match(r.text, /#41/);
});

test('"draft 7" and "ready 7" switch his own pull requests, and refuse teammates\' and forks', async () => {
  const { h, gh } = harness(githubLikeRepo());
  const nova = new Nova(h);
  const settle = () => new Promise(r => setTimeout(r, 20));
  cache(h, [fakePr(), fakePr({ number: 8, draft: true, title: 'Drafty' }), fakePr({ number: 9, author: 'them', ours: false }), fakePr({ number: 10, fork: true })]);
  fresh(h);

  assert.equal(nova.quick('draft 7'), 'Turning #7 "Feature" into a draft.');
  await settle();
  assert.deepEqual(gh, [`pr ready 7 --repo 'owner/name' --undo`]);
  assert.ok(h.store.chatLines().some(c => /#7 "Feature" is a draft now/.test(c.text)), 'the chat says what changed');

  fresh(h, { draft: true, title: 'Drafty' });
  assert.equal(nova.quick('ready 8'), 'Marking #8 "Drafty" ready for review.');
  await settle();
  assert.equal(gh[1], `pr ready 8 --repo 'owner/name'`);
  assert.ok(h.store.chatLines().some(c => /#8 "Drafty" is ready for review now/.test(c.text)));

  // with a project named, and from the phone too
  fresh(h);
  assert.equal(nova.quick('Draft demo #7.', 'phone'), 'Turning #7 "Feature" into a draft.');
  await settle();
  assert.equal(gh.length, 3);

  // teammates' and forks: a clear line, and nothing runs
  assert.equal(nova.quick('ready 9'), "#9 is them's pull request, not yours: Nova only switches your own.");
  assert.equal(nova.quick('draft 10'), '#10 comes from a fork: Nova only switches pull requests on its own branches.');
  assert.equal(nova.quick('ready 7'), '#7 is ready for review already.');
  assert.equal(nova.quick('draft 8'), '#8 is a draft already.');
  assert.equal(nova.quick('ready 99'), 'None of the open pull requests Nova last read is #99.');
  assert.equal(gh.length, 3, 'nothing else ran');
});

test('switching re-reads GitHub first: a teammate\'s, a fork or a closed one is refused there too', async () => {
  const { h, gh } = harness(githubLikeRepo());
  cache(h, [fakePr()]);
  fresh(h, { author: 'them' });
  await assert.rejects(h.pulls.setDraft('demo', 7, false, 'Owner'), /them's pull request, not yours/);
  fresh(h, { fork: true });
  await assert.rejects(h.pulls.setDraft('demo', 7, true, 'Owner'), /comes from a fork/);
  h.pulls.fetchOne = async () => ({ ...fakePr(), state: 'MERGED' });
  await assert.rejects(h.pulls.setDraft('demo', 7, true, 'Owner'), /merged/);
  assert.deepEqual(gh, []);
  // GitHub saying no is said plainly
  fresh(h);
  h.pulls.ghRun = async () => ({ code: 1, stdout: '', stderr: 'gh: not allowed', timedOut: false, ms: 1 });
  await assert.rejects(h.pulls.setDraft('demo', 7, true, 'Owner'), /GitHub refused: not allowed/);
});

test('no agent can mark a pull request ready: gh pr ready, the GraphQL mutation and the REST routes are refused', () => {
  const who = [undefined, { role: 'builder', canAsk: true }, { role: 'watcher', canAsk: false }, { role: 'lookup', canAsk: false }];
  const ready = [
    ['pr', 'ready', '7'], ['pr', 'ready', '7', '-R', 'o/n'], ['pr', 'ready'], ['pr', 'ready', '7', '--undo=false'], ['pr', 'ready', '7', '--undo', '--undo=false'],
    ['pr', 'ready', '--', '--undo'], ['pr', '-R', 'o/n', 'ready', '7'],
    ['api', 'graphql', '-f', 'query=mutation { markPullRequestReadyForReview(input: {pullRequestId: "x"}) { clientMutationId } }'],
    ['api', 'graphql', '-f', 'query=mutation { x: MarkPullRequestReadyForReview(input: {pullRequestId: "x"}) { clientMutationId } }'],
    ['api', '-X', 'PATCH', 'repos/o/n/pulls/7', '-F', 'draft=false'],
    ['api', '-X', 'PATCH', 'repos/o/n/pulls/7', '-f', 'draft=false'],
    ['api', 'repos/o/n/pulls/7', '-F', 'draft=0', '-f', 'title=x'],
    ['api', '-X', 'POST', 'repositories/1/pulls/7', '-F', 'draft=false'],
    ['api', '-X', 'PUT', 'repos/o/n/pulls/7/ready_for_review'],
    ['api', '-X', 'POST', 'repos/o/n/pulls/7/ready-for-review'],
    ['api', '-X', 'PATCH', 'repos/o/n/pulls/7%2Fready_for_review'],
  ];
  for (const args of ready) for (const w of who) {
    const d = ghDecision(args, w as any);
    assert.equal(d.decision, 'deny', `${args.join(' ')} (${w?.role ?? 'no role'})`);
    assert.match(d.reason, /ready for review is Owner's|write the subcommand right after/, args.join(' '));
  }
  assert.equal(scoutGh(['pr', 'ready', '7']).decision, 'deny');
  // into a draft is safe: it asks Owner, as any write does, and the rest is untouched
  assert.equal(ghDecision(['pr', 'ready', '7', '--undo']).decision, 'ask');
  assert.equal(ghDecision(['pr', 'ready', '7', '--undo=true']).decision, 'ask');
  assert.equal(ghDecision(['api', 'graphql', '-f', 'query=mutation { convertPullRequestToDraft(input: {pullRequestId: "x"}) { clientMutationId } }']).decision, 'ask');
  assert.equal(ghDecision(['api', '-X', 'PATCH', 'repos/o/n/pulls/7', '-f', 'title=x']).decision, 'ask');
  assert.equal(ghDecision(['api', 'repos/o/n/pulls/7']).decision, 'allow', 'reading one is a read');
  assert.equal(ghDecision(['api', 'repos/o/n/pulls', '-X', 'GET', '-f', 'draft=false']).decision, 'allow', 'a query is a read');
  assert.equal(ghDecision(['pr', 'view', '7']).decision, 'allow');
});

test('a draft never counts as ready to merge, and the board shows it as a draft', async () => {
  const { h } = harness(githubLikeRepo());
  const { o, job } = await readyToPublish(h);
  h.store.updateJob(job.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/41' });
  cache(h, [fakePr({ number: 41, draft: true, nova: true, jobId: job.id })]);
  assert.deepEqual(h.pulls.ready(), []);
  const card = board(h).find(c => c.objectiveId === o.id)!;
  assert.equal(card.pr?.draft, true);
  assert.equal(card.needsYou?.kind === 'merge', false, 'no Merge for a draft');
  cache(h, [fakePr({ number: 41, nova: true, jobId: job.id })]);
  assert.equal(h.pulls.ready().length, 1);
  assert.equal(board(h).find(c => c.objectiveId === o.id)!.pr?.draft, false);
});

test("the Pull requests panel: a Draft badge, and Ready or Draft on his own pull requests only", async () => {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 't'; doc.documentElement.prepend(meta);
  const toasts = doc.createElement('div'); toasts.id = 'toasts'; doc.body.append(toasts);
  const posted: string[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem: () => {} }, setTimeout: () => 0,
    // avatars never load here
    Image: class { set src(_v: string) { queueMicrotask(() => (this as any).onerror?.()); } },
    fetch: async (path: string) => { posted.push(path); return { ok: true, status: 200, json: async () => ({ text: 'done' }) }; },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js');
  runInContext("var S = null, PULLS = null; function boardCards() { return []; } function openThread() {} function render() {} async function loadPulls() {}", sandbox);
  load('pulls.js');
  const x = { project: 'demo', label: 'Demo', base: 'main', mergeMethod: 'MERGE', orders: [] };
  const row = (p: Record<string, unknown>) => sandbox.prRow(x, fakePr(p)) as El;
  const buttons = (r: El) => r.querySelectorAll('button').map(b => b.textContent);

  const draft = row({ number: 8, draft: true });
  assert.ok(draft.querySelectorAll('.pill').some(p => p.textContent === 'Draft'), 'a Draft badge');
  assert.deepEqual(buttons(draft), ['Merge', 'Ready']);
  assert.equal(draft.querySelector('button')!.getAttribute('aria-disabled'), 'true', 'a draft never merges');
  assert.deepEqual(buttons(row({ number: 7 })), ['Merge', 'Draft']);
  assert.ok(!row({ number: 7 }).querySelectorAll('.pill').some(p => p.textContent === 'Draft'));
  assert.deepEqual(buttons(row({ number: 9, ours: false, author: 'them' })), [], "nothing on a teammate's");
  assert.deepEqual(buttons(row({ number: 10, fork: true })), ['Merge'], 'no switch on a fork');

  click(draft.querySelectorAll('button').find(b => b.textContent === 'Ready')!);
  await settle();
  click(row({ number: 7 }).querySelectorAll('button').find(b => b.textContent === 'Draft')!);
  await settle();
  assert.deepEqual(posted, ['/api/pulls/demo/8/ready', '/api/pulls/demo/7/draft']);
});

test('"ready 7" before Start: an objective that continues #7 with a draft order no longer turns it back into a draft', async () => {
  const { h, gh } = harness(githubLikeRepo());
  cache(h, [fakePr({ draft: true })]);
  fresh(h, { draft: true });
  const o = await h.objectives.propose({ project: 'demo', pr: 7, title: 'More on #7', objective: 'x', done_when: ['d'], draft: true });
  await h.pulls.setDraft('demo', 7, false, 'Owner');
  assert.equal(h.objectives.get(o.id)!.pr_draft, 0, 'his ready clears the waiting order');
  fresh(h);
  h.objectives.start(o.id, 'Owner');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(gh, [`pr ready 7 --repo 'owner/name'`], 'nothing turned it back into a draft');
});

test("a project's review request goes on each pull request Nova opens, as one comment, and never on a draft or without the setting", async () => {
  const { h, created } = harness(githubLikeRepo());
  const plain = await readyToPublish(h);
  await (h as any).publish(h.store.job(plain.job.id));
  assert.equal(created.length, 1, 'unset, Nova posts nothing');
  h.cfg.projects.demo.reviewRequest = '@coderabbitai review';
  const asked = await readyToPublish(h);
  await (h as any).publish(h.store.job(asked.job.id));
  assert.deepEqual(created.slice(1).map(c => [c.command, c.input]), [[`gh pr create --repo 'owner/name' --base 'main' --head '${h.store.job(asked.job.id)!.branch}' --title "$NOVA_PR_TITLE" --body-file -`, created[1].input], ["gh pr comment 41 --repo 'owner/name' --body-file -", '@coderabbitai review']]);
  assert.match(created[1].input!, /## Done when\n- ⬜ d — not accounted for in the expert's report/, 'and its body opens with its proof');
  assert.ok(h.store.all("SELECT 1 FROM events WHERE kind = 'review-request' AND text = 'asked for a review on #41'").length === 1);
  const draft = await readyToPublish(h, { draft: true });
  await (h as any).publish(h.store.job(draft.job.id));
  assert.ok(!created.slice(3).some(c => c.command.startsWith('gh pr comment')), 'a draft is not for review yet');
});
