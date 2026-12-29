// Auto mode (src/auto.ts): one switch per project, off by default. With it on, plain code merges Nova's own pull requests
// once a strict gate passes. These tests prove the gate (a pure function: one table case for each of its rules), and the
// flow through the real publish and advanceOrders with a fake gh: what merges, what waits, what is cancelled, what the
// owner hears, and that no agent can merge or turn a switch on. Nothing here reaches GitHub: gh is a stand-in.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-auto-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { judgeAuto, heldPath, chainOf, startedByOwner, offCard, HELD_PATHS, MAX_CHAIN } = await import('../src/auto.ts');
const { AUTO_ORDER, SELF_ORDER, isProtected, PROTECTED } = await import('../src/improve.ts');
const { readChecks } = await import('../src/pulls.ts');
import type { AutoFacts, Hold } from '../src/auto.ts';

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const NOW = Date.parse('2026-11-06T12:00:00Z');
const JUDGED = 'a'.repeat(40), BASE = 'b'.repeat(40);

/** Facts on which every rule holds, at a read of GitHub; each case below breaks one. */
function facts(change: (f: AutoFacts) => void = () => {}): AutoFacts {
  const f: AutoFacts = {
    stage: 'read', now: NOW,
    project: { key: 'demo', label: 'Demo', auto: true, paused: false, base: 'main', self: false, reviewRequest: false, required: [{ command: 'npm test', cwd: '.' }] },
    pr: { number: 7, base: 'main', ours: true, fork: false, draft: false },
    objective: { id: 3, status: 'started', pr: null, word: null },
    opened: true, job: { id: 5 }, judged: JUDGED, head: JUDGED, followed: false,
    checks: [{ command: 'npm test', cwd: '.', passed: true, output: '' }],
    done: { met: 2, total: 2 },
    critic: { verdict: 'pass', judged: JUDGED, app: null },
    later: false, cancelled: false, busy: null, failed: null, practiceHold: null,
    scope: { files: ['src/a.ts'], complete: true, lines: 10, count: 1 },
    sliceWait: null,
    github: {
      checkList: [{ name: 'ci', kind: 'run', state: 'success', url: null, detail: null }], checkCount: 1, review: null, mergeable: 'MERGEABLE', mergeState: 'CLEAN', behindBy: 0,
      reviews: [], findings: [], noticeAt: NOW - 6 * 60_000, baseOid: BASE, baseChecks: [], baseChanged: { files: [], complete: true }, teammates: [], openCut: false,
    },
  };
  change(f);
  return f;
}
const g = (f: AutoFacts) => f.github!;

/** One case for each rule of the design (1 to 20), and for each Nova added beyond them; `rule` is the rule it trips. */
const CASES: { rule: string; what: string; change: (f: AutoFacts) => void; clears?: boolean; read?: Hold['read'] }[] = [
  { rule: '1', what: 'the switch is off', change: f => { f.project.auto = false; } },
  { rule: '1', what: 'the project is paused', change: f => { f.project.paused = true; }, clears: true },
  { rule: '2', what: 'a fork', change: f => { f.pr.fork = true; } },
  { rule: '2', what: "not the owner's account (a teammate's nova/ branch)", change: f => { f.pr.ours = false; } },
  { rule: '2', what: 'no job of the objective opened it', change: f => { f.opened = false; } },
  { rule: '3', what: "the objective continues the owner's own pull request", change: f => { f.objective!.pr = 12; } },
  { rule: '4', what: 'the objective was stopped', change: f => { f.objective!.status = 'stopped'; } },
  { rule: '5', what: "no word of the owner's", change: f => { f.objective!.word = 'you did not start objective #3, and it continues no objective you started'; } },
  { rule: '6', what: 'another base (a retargeted pull request)', change: f => { f.pr.base = 'staging'; } },
  { rule: '7', what: 'a draft', change: f => { f.pr.draft = true; } },
  { rule: '7', what: '"not now" on this commit', change: f => { f.later = true; } },
  { rule: '7', what: "the owner's cancel", change: f => { f.cancelled = true; } },
  { rule: '8', what: 'no judged commit', change: f => { f.judged = null; } },
  { rule: '8', what: 'a head no gate judged', change: f => { f.head = 'c'.repeat(40); } },
  { rule: 'failed', what: 'a later job on it failed', change: f => { f.failed = { id: 9, status: 'failed' }; } },
  { rule: 'failed', what: "a reopened job's follow-up couldn't finish", change: f => { f.failed = { id: 9, status: 'unfinished' }; } },
  { rule: 'busy', what: 'a job of the objective is still at work', change: f => { f.busy = 9; }, clears: true },
  { rule: '9', what: 'no required check', change: f => { f.project.required = []; } },
  { rule: '9', what: 'a required check that never ran (the expert ran another)', change: f => { f.checks = [{ command: 'npm run lint', cwd: '.', passed: true, output: '' }]; } },
  { rule: '9', what: 'a required check that failed', change: f => { f.checks[0].passed = false; } },
  { rule: '9', what: 'a required check that was skipped', change: f => { f.checks[0].skipped = 'already fails on main at bbbbbbb, before this task: not its to fix'; } },
  { rule: '9', what: 'a required check that timed out', change: f => { f.checks[0].passed = false; f.checks[0].timedOut = true; } },
  { rule: '10', what: 'no report', change: f => { f.done = null; } },
  { rule: '10', what: 'a point not met', change: f => { f.done = { met: 1, total: 2 }; } },
  { rule: '11', what: 'no critic read', change: f => { f.critic = null; } },
  { rule: '11', what: 'the critic read another commit', change: f => { f.critic!.judged = 'd'.repeat(40); } },
  { rule: '11', what: 'the critic sent it back', change: f => { f.critic!.verdict = 'fix'; } },
  { rule: '11', what: "the critic couldn't read it", change: f => { f.critic!.verdict = 'none'; } },
  { rule: '11', what: "the critic couldn't run the app", change: f => { f.critic!.app = 'could_not_run'; } },
  { rule: '12', what: 'a check failed on GitHub', change: f => { g(f).checkList[0].state = 'failure'; } },
  { rule: '12', what: 'changes requested in review', change: f => { g(f).review = 'CHANGES_REQUESTED'; } },
  { rule: '12', what: 'a conflict', change: f => { g(f).mergeable = 'CONFLICTING'; } },
  { rule: '12-run', what: 'a check still runs', change: f => { g(f).checkList[0].state = 'pending'; }, clears: true },
  { rule: '12-merge', what: "GitHub hasn't checked whether it merges", change: f => { g(f).mergeable = 'UNKNOWN'; }, clears: true },
  { rule: '12-merge', what: "GitHub blocks it (the base's rules)", change: f => { g(f).mergeState = 'BLOCKED'; }, clears: true },
  { rule: '12-merge', what: 'behind a base that wants branches up to date', change: f => { g(f).mergeState = 'BEHIND'; }, clears: true },
  { rule: '13', what: 'a critical finding open', change: f => { g(f).findings = [{ id: 1, by: 'coderabbitai[bot]', severity: 'critical', path: 'src/a.ts', line: 3, body: '_🔴 Critical_', url: '' }]; }, clears: true },
  { rule: '13', what: "the findings couldn't be read", change: f => { g(f).findings = null; }, clears: true },
  { rule: '13', what: 'the findings are read last', change: f => { g(f).findings = 'unread'; }, clears: true, read: 'findings' },
  { rule: '13', what: 'a list of review threads that may be cut', change: f => { g(f).findings = 'cut'; }, clears: true },
  { rule: '14', what: 'how far behind is unknown', change: f => { g(f).behindBy = null; }, clears: true },
  { rule: '14', what: "the base moved and GitHub runs no checks (nova's case)", change: f => { g(f).behindBy = 2; g(f).checkCount = 0; g(f).checkList = []; } },
  { rule: '14', what: "GitHub's update of the judged commit, with no checks on it", change: f => { f.head = 'e'.repeat(40); f.followed = true; g(f).checkCount = 0; g(f).checkList = []; } },
  { rule: '15', what: 'its notice is 2 minutes old', change: f => { g(f).noticeAt = NOW - 2 * 60_000; }, clears: true },
  { rule: '15', what: 'a review bot is asked and has not reviewed (20 minutes)', change: f => { f.project.reviewRequest = true; }, clears: true },
  { rule: '16', what: 'a held path (deploy/)', change: f => { f.scope!.files = ['deploy/app.yaml']; } },
  { rule: '16', what: 'a list of files that may be cut', change: f => { f.scope!.complete = false; } },
  { rule: 'deps', what: 'a dependency file at any depth', change: f => { f.scope!.files = ['apps/web/package.json']; } },
  { rule: '17', what: "Nova's safety code", change: f => { f.project.self = true; f.scope!.files = ['src/policy.ts']; } },
  { rule: '17', what: 'the leak scan', change: f => { f.project.self = true; f.scope!.files = ['tools/leak-scan.mjs']; } },
  { rule: '17', what: "the leak scan's allow-list", change: f => { f.project.self = true; f.scope!.files = ['public-allow.json']; } },
  { rule: '17', what: 'the list of files that stay private', change: f => { f.project.self = true; f.scope!.files = ['public-exclude.txt']; } },
  { rule: '17', what: "Nova's evaluation holds its merges", change: f => { f.project.self = true; f.practiceHold = "Nova's evaluation #4 scored lower than the one before, so its merges wait for you until one recovers"; } },
  { rule: '18', what: 'more than 2,000 lines', change: f => { f.scope!.lines = 2_001; } },
  { rule: '18', what: 'more than 40 files', change: f => { f.scope!.count = 41; } },
  { rule: 'base-files', what: 'the base changed a file it changes', change: f => { g(f).behindBy = 2; g(f).baseChanged = { files: ['src/a.ts'], complete: true }; } },
  { rule: 'base-files', what: "what the base changed couldn't be read", change: f => { g(f).behindBy = 2; g(f).baseChanged = null; }, clears: true },
  { rule: 'base-files', what: 'what the base changed may be cut', change: f => { g(f).behindBy = 2; g(f).baseChanged = { files: [], complete: false }; } },
  { rule: 'base-files', what: 'what the base changed is read when behind', change: f => { g(f).behindBy = 2; g(f).baseChanged = 'unread'; }, clears: true, read: 'compare' },
  { rule: '19', what: "a teammate's pull request shares a file", change: f => { g(f).teammates = [{ number: 11, author: 'sam', files: ['src/a.ts'], changedFiles: 1 }]; }, clears: true },
  { rule: '19', what: "a teammate's list of files may be cut", change: f => { g(f).teammates = [{ number: 12, author: 'kim', files: ['x.ts'], changedFiles: 140 }]; }, clears: true },
  { rule: '19', what: 'the list of open pull requests may be cut', change: f => { g(f).openCut = true; }, clears: true },
  { rule: '20', what: "the base's tip can't be read", change: f => { g(f).baseOid = null; }, clears: true },
  { rule: '20', what: 'a red base', change: f => { g(f).baseChecks = [{ name: 'deploy', kind: 'run', state: 'failure', url: null, detail: null }]; }, clears: true },
  { rule: '20', what: "the base's checks still run", change: f => { g(f).baseChecks = [{ name: 'ci', kind: 'run', state: 'pending', url: null, detail: null }]; }, clears: true },
  { rule: 'slice', what: "an earlier slice in the lead's merge order is open", change: f => { f.sliceWait = "slice a's pull request #8 merges first, in the lead's merge order"; }, clears: true },
  { rule: 'slice', what: "the lead's merge order is read last", change: f => { f.sliceWait = 'unread'; }, clears: true, read: 'slice' },
];

test('a check GitHub skipped is no check: rule 14 holds as it does with no CI at all', () => {
  const c = readChecks({ state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SKIPPED' }] } });
  assert.equal(judgeAuto(facts(f => { g(f).behindBy = 2; g(f).checkCount = c.count; g(f).checkList = c.items; }))?.rule, '14');
  assert.equal(judgeAuto(facts(f => { f.head = 'e'.repeat(40); f.followed = true; g(f).checkCount = c.count; g(f).checkList = c.items; }))?.rule, '14');
});

test('the gate passes when all 20 rules and the ones beyond them hold, and only then', () => {
  assert.equal(judgeAuto(facts()), null);
  // GitHub's own update of the judged commit, tested by GitHub's checks on it, passes rule 8 and rule 14
  assert.equal(judgeAuto(facts(f => { f.head = 'e'.repeat(40); f.followed = true; })), null);
  // a review bot asked, which reviewed after the notice: the 5-minute wait is enough
  assert.equal(judgeAuto(facts(f => { f.project.reviewRequest = true; g(f).reviews = [{ by: 'coderabbitai[bot]', state: 'COMMENTED', at: new Date(NOW - 60_000).toISOString() }]; })), null);
  // behind its base, with checks on GitHub, and the base changed none of its files
  assert.equal(judgeAuto(facts(f => { g(f).behindBy = 3; g(f).baseChanged = { files: ['README.md'], complete: true }; })), null);
});

test('a table of the gate: a case for each of the 20 rules and those beyond them, each with its own reason', () => {
  const reasons = new Map<string, string>();
  const rules = new Set<string>();
  for (const c of CASES) {
    const hold = judgeAuto(facts(c.change));
    assert.ok(hold, `${c.what}: it holds`);
    assert.equal(hold!.rule, c.rule, `${c.what}: rule ${c.rule}, not ${hold!.rule} (${hold!.reason})`);
    assert.equal(hold!.clears, c.clears === true, `${c.what}: ${c.clears ? 'a hold that clears' : 'a hold for the owner'}`);
    assert.equal(hold!.read, c.read, `${c.what}: reads ${c.read ?? 'nothing more'}`);
    assert.ok(!reasons.has(hold!.reason), `${c.what} has a reason of its own, not "${hold!.reason}" again (${reasons.get(hold!.reason)})`);
    reasons.set(hold!.reason, c.what);
    rules.add(hold!.rule.replace(/-.*$/, ''));
  }
  for (let n = 1; n <= 20; n++) assert.ok(rules.has(String(n)), `rule ${n} has a case`);
  for (const beyond of ['failed', 'busy', 'deps', 'base', 'slice']) assert.ok(rules.has(beyond), `${beyond} has a case`);
  // only its notice's wait and running checks keep a held pull request off the owner's card
  assert.deepEqual(CASES.filter(c => offCard(judgeAuto(facts(c.change)))).map(c => c.rule), ['12-run', '15', '15']);
});

test('at publish, only the fixed rules are judged: a hold that can clear never keeps the order from being recorded', () => {
  const at = (change: (f: AutoFacts) => void) => judgeAuto(facts(f => { f.stage = 'publish'; delete f.github; change(f); }));
  assert.equal(at(() => {}), null);
  assert.equal(at(f => { f.busy = 9; }), null, 'a job at work holds at the read, not at publish');
  assert.equal(at(f => { f.project.paused = true; }), null);
  for (const c of CASES.filter(c => !c.clears && c.rule.match(/^(1|2|3|4|5|6|7|8|9|10|11|16|17|18|failed|deps)$/))) assert.equal(at(c.change)?.rule, c.rule, c.what);
});

test('the held paths: one constant, anchored where the design says, words split on / _ . -', () => {
  const held = ['.github/workflows/ci.yml', 'deploy/app.yaml', 'infra/main.tf', 'charts/api/values.yaml', 'helm/x.yaml', 'k8s/pod.yaml', 'terraform/x.tf', '.coderabbit.yaml', 'scripts/promote.sh', 'scripts/ops.sh',
    'Dockerfile', 'services/api/Dockerfile.dev', 'docker-compose.yml', 'backend/src/db/migrations/0001_init.sql', 'apps/api/alembic/versions/x.py',
    'src/auth/session.ts', 'src/oauth_client.ts', 'web/oidc-callback.ts', 'docs/login-flow.md', 'lib/sso.ts', 'config/secrets.yaml', 'src/secret.ts', 'src/password-reset/x.ts', 'src/billing/plan.ts', 'payments/x.ts', 'src/payment.ts', 'src/stripe_webhook.ts',
    'package.json', 'apps/web/package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'requirements.txt', 'api/requirements-dev.txt', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock'];
  const free = ['frontend/src/components/charts/Bar.tsx', 'src/author.ts', 'src/authors/list.ts', 'docs/deploy-notes.md', 'web/.github-like.md', 'tools/scripts/promote.sh', 'src/migrationsHelper.ts', 'src/a.ts', 'README.md', 'src/passwordless.ts', 'test/package-json.test.ts'];
  for (const f of held) assert.ok(heldPath(f), `${f} is held`);
  for (const f of free) assert.equal(heldPath(f), null, `${f} may merge by itself`);
  assert.equal(heldPath('apps/web/package.json'), 'deps');
  assert.equal(heldPath('charts/x.yaml'), 'ci');
  assert.ok(Object.isFrozen(HELD_PATHS) || HELD_PATHS.root.length === 10, 'one constant holds them');
});

test("the owner's word: only their typed go, their Start on the dashboard or a phone, or their go-ahead; a chain passes it on the same project, at most 10 links", () => {
  const phones = ['iPhone'];
  for (const by of ['Owner', 'Owner, on the dashboard', 'Owner, on iPhone', 'Owner, on their go-ahead: "go with it"']) assert.ok(startedByOwner(by, 'Owner', phones), by);
  for (const by of [null, 'the countdown', 'Nova, checking itself', 'Nova, practising', 'Owner, on Android', 'Owner, through Nova', 'Ownerx', 'owner', 'Owner, on their go-ahead', 'Nova']) assert.ok(!startedByOwner(by, 'Owner', phones), String(by));
  const rows = new Map<number, any>();
  const add = (id: number, by: string | null, continues: number | null, status = 'started', project = 'demo') => rows.set(id, { id, project, status, decided_by: by, continues });
  add(1, 'Owner', null);
  add(2, 'the countdown', 1);
  add(3, 'the countdown', 2, 'merged');
  add(4, 'the countdown', 3);
  add(5, 'the countdown', null);
  add(6, 'Owner', null, 'started', 'other');
  add(7, 'the countdown', 6);
  add(8, 'the countdown', 9);
  add(9, 'the countdown', 8);
  add(10, 'Owner', null, 'stopped');
  add(11, 'the countdown', 10);
  const of = (id: number) => chainOf(rows.get(id), x => rows.get(x), 'Owner', phones);
  assert.deepEqual(of(1), { word: null, links: 0 });
  assert.deepEqual(of(4), { word: null, links: 3 }, 'through a merged parent too');
  assert.match(of(5).word!, /you did not start objective #5, and it continues no objective you started/);
  assert.match(of(7).word!, /continues #6, which is on another project/);
  assert.match(of(8).word!, /which Nova cannot read/, 'a loop holds');
  assert.match(of(11).word!, /continues #10, which is stopped/, "the owner's stop of a parent holds its children");
  // a chain of 11 links is too long; 10 is not
  rows.clear();
  add(100, 'Owner', null);
  for (let i = 1; i <= MAX_CHAIN + 1; i++) add(100 + i, 'the countdown', 100 + i - 1);
  assert.deepEqual(of(100 + MAX_CHAIN), { word: null, links: MAX_CHAIN });
  assert.match(of(100 + MAX_CHAIN + 1).word!, /continues a chain of more than 10 objectives/);
});

// ---------- the flow, through the real harness ----------

/** A checkout whose origin says github.com/owner/name but is a local bare repository. */
function githubLikeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-auto-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return { project, bare: join(root, 'origin.git') };
}

function harness(o: { auto?: boolean; project?: Record<string, unknown> } = {}) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-auto-test-'));
  const { project, bare } = githubLikeRepo();
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'], requiredChecks: [{ command: 'npm test', cwd: '.' }], auto: o.auto ?? true, ...o.project } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {};
  return { h, project, bare };
}

/** An automatic order as publish records it, on a pull request at a judged commit, for a job of a started objective the owner started. */
function order(h: any, o: { pr?: number; at?: number; head?: string; slice?: string; objective?: number; by?: string } = {}) {
  const n = o.pr ?? 7, head = o.head ?? JUDGED;
  const objective = o.objective ?? Number(h.store.run("INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, done_when, status, decided_by) VALUES (?, 'demo', 'owner/name', 'main', 'personal', 'nova', 'T', 'x', '[\"d\"]', 'started', ?)", Date.now(), o.by ?? 'Owner').lastInsertRowid);
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'x', done_when: ['d'] }, kind: 'expert', objectiveId: objective, repo: 'owner/name', base: 'main', slice: o.slice });
  h.store.addStep(job, { key: 'expert', title: 'T', role: 'expert', brief: 'x' });
  h.store.updateStep(h.store.steps(job)[0].id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 's', checks: [], done_when: [{ point: 'd', met: true, evidence: 'npm test' }] }) });
  h.store.updateJob(job, { status: 'done', phase: 'done', pr_url: `https://github.com/owner/name/pull/${n}`, review: JSON.stringify({ judged: head, checks: [{ command: 'npm test', cwd: '.', passed: true }], critic: { verdict: 'pass', judged: head } }) });
  const r = h.store.run("INSERT INTO merge_orders (at, project, repo, pr, title, head, allowed, words, status, job_id) VALUES (?, 'demo', 'owner/name', ?, 'T', ?, '[]', ?, 'waiting', ?)", o.at ?? Date.now() - 10 * 60_000, n, head, AUTO_ORDER, job);
  return { id: Number(r.lastInsertRowid), job, objective };
}
const pull = (over: Record<string, unknown> = {}) => ({
  number: 7, title: 'T', url: `https://github.com/owner/name/pull/${over.number ?? 7}`, author: 'me', draft: false, createdAt: '', updatedAt: '', base: 'main', head: 'nova/5-t', headOid: JUDGED, fork: false,
  mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1, checkList: [{ name: 'ci', kind: 'run', state: 'success', url: null, detail: null }],
  files: ['src/a.ts'], additions: 5, deletions: 1, changedFiles: 1, ours: true, trusted: true, nova: true, jobId: 5, behindBy: 0, reviews: [], ...over,
}) as any;
const read = (open: unknown[], over: Record<string, unknown> = {}) => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: BASE, baseChecks: [], open: open as any, recent: [], at: Date.now(), ...over });
const status = (h: any, id: number) => h.store.get('SELECT status FROM merge_orders WHERE id = ?', id)?.status as string;

test('each case of the table, as advanceOrders meets it: a hold waits or cancels, and never makes a merge call', async () => {
  const { h } = harness();
  const merges: unknown[] = [];
  h.pulls.merge = async (...a: unknown[]) => { merges.push(a); return 'merged'; };
  (h.pulls as any).updateBranch = async () => 'updating';
  // each read is given by hand: no read of its own, now or 5 seconds after a merge, reaches the fake gh other tests watch
  (h.pulls as any).refresh = async () => [];
  for (const c of CASES.filter(c => !c.read)) {
    const o = order(h);
    h.auto.judge = async () => judgeAuto(facts(c.change));
    await h.pulls.advanceOrders(read([pull()]));
    assert.equal(status(h, o.id), c.clears ? 'waiting' : 'cancelled', c.what);
    h.store.run("UPDATE merge_orders SET status = 'cancelled' WHERE id = ?", o.id);
  }
  assert.deepEqual(merges, [], 'no case merged');
  // and the facts that pass do merge, once
  const o = order(h);
  h.auto.judge = async () => judgeAuto(facts());
  await h.pulls.advanceOrders(read([pull()]));
  assert.equal(merges.length, 1);
  assert.equal(status(h, o.id), 'merged');
});

// ---------- the real publish and advanceOrders, with a fake gh ----------

// gh never leaves this test: Nova's shells are zsh, which reads ZDOTDIR's .zshenv first, where gh is a function that runs
// this script. It answers from a state file as GitHub would, and logs every call, so a test can say exactly what merged.
const FAKE = mkdtempSync(join(tmpdir(), 'nova-auto-gh-'));
const STATE = join(FAKE, 'state.json'), LOG = join(FAKE, 'calls.log');
writeFileSync(join(FAKE, 'gh.mjs'), `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2), STATE = process.env.FAKE_GH_STATE, LOG = process.env.FAKE_GH_LOG;
appendFileSync(LOG, JSON.stringify(args) + '\\n');
const s = JSON.parse(readFileSync(STATE, 'utf8'));
const out = x => { process.stdout.write(typeof x === 'string' ? x : JSON.stringify(x)); process.exit(0); };
const val = (flag, name) => { for (let i = 0; i < args.length - 1; i++) if (args[i] === flag && args[i + 1].startsWith(name + '=')) return args[i + 1].slice(name.length + 1); return null; };
if (args[0] === 'pr' && args[1] === 'create') out(s.createUrl + '\\n');
if (args[0] === 'pr' && args[1] === 'comment') out('');
if (args[0] === 'pr' && args[1] === 'merge') {
  const pr = s.prs[args[2]];
  if (!pr || pr.state !== 'OPEN') { process.stderr.write('GraphQL: Pull request is not open'); process.exit(1); }
  pr.state = 'MERGED'; writeFileSync(STATE, JSON.stringify(s)); out('');
}
if (args[0] === 'api' && args[1] === 'graphql') {
  const query = val('-f', 'query') || '';
  if (query.includes('reviewThreads')) {
    // GitHub's error body, which gh prints to stdout and which parses: once with gh's exit code, once with none
    if (s.threadsFail) { process.stdout.write(JSON.stringify({ errors: [{ message: 'API rate limit exceeded' }] })); process.exit(s.threadsFail === 'exit' ? 1 : 0); }
    out({ data: { repository: { pullRequest: { reviewThreads: { nodes: s.threads || [] } } } } });
  }
  if (query.includes('pullRequest(number:$n)')) out({ data: { repository: { pullRequest: s.prs[val('-F', 'n')] || null } } });
  const prs = Object.values(s.prs), at = new Date().toISOString();
  out({ data: { viewer: { login: s.viewer }, repository: { viewerDefaultMergeMethod: 'MERGE', baseRef: { target: { oid: s.baseOid, statusCheckRollup: s.baseRollup || null } },
    open: { nodes: prs.filter(p => p.state === 'OPEN') }, recent: { nodes: prs.filter(p => p.state !== 'OPEN').map(p => ({ ...p, mergedAt: p.state === 'MERGED' ? at : null, closedAt: at })) } } } });
}
if (args[0] === 'api' && args.includes('DELETE')) out('');
if (args[0] === 'api' && /\\/compare\\//.test(args[1])) out(args.includes('.behind_by') ? String(s.behindBy ?? 0) : JSON.stringify(s.baseChanged || []));
process.stderr.write('fake gh: no answer for ' + args.join(' ')); process.exit(1);
`);
writeFileSync(join(FAKE, '.zshenv'), `gh() { '${process.execPath}' '${join(FAKE, 'gh.mjs')}' "$@"; }\n`);
process.env.ZDOTDIR = FAKE;
process.env.FAKE_GH_STATE = STATE;
process.env.FAKE_GH_LOG = LOG;

/** A pull request as GitHub's GraphQL describes it. */
function node(n: number, o: { head: string; branch: string; title?: string; author?: string; base?: string; draft?: boolean; files?: string[]; checks?: 'SUCCESS' | 'PENDING' | 'FAILURE' | null }) {
  const files = o.files ?? ['b.txt'];
  return {
    number: n, title: o.title ?? `Change ${n}`, url: `https://github.com/owner/name/pull/${n}`, state: 'OPEN', isDraft: !!o.draft, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    author: { login: o.author ?? 'me' }, baseRefName: o.base ?? 'main', headRefName: o.branch, headRefOid: o.head, isCrossRepository: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    reviewDecision: null, latestReviews: { nodes: [] }, additions: 1, deletions: 0, changedFiles: files.length, files: { nodes: files.map(path => ({ path })) },
    commits: { nodes: [{ commit: { statusCheckRollup: o.checks === null ? null : { state: o.checks ?? 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'ci', status: o.checks === 'PENDING' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: o.checks === 'FAILURE' ? 'FAILURE' : 'SUCCESS', detailsUrl: null, title: null }] } } } }] },
  };
}
const gh = {
  set(s: Record<string, unknown>) { writeFileSync(STATE, JSON.stringify({ viewer: 'me', baseOid: BASE, prs: {}, createUrl: 'https://github.com/owner/name/pull/41', ...s })); },
  state(): any { return JSON.parse(readFileSync(STATE, 'utf8')); },
  pr(n: number, change: (p: any) => void) { const s = gh.state(); change(s.prs[n]); writeFileSync(STATE, JSON.stringify(s)); },
  calls(): string[][] { try { return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } },
  merges(): string[][] { return gh.calls().filter(a => (a[0] === 'pr' && a[1] === 'merge') || a.some(x => /\/merges?\b|merge-upstream|pulls\/\d+\/merge/.test(x))); },
};
writeFileSync(LOG, '');
gh.set({});

const until = async (ok: () => unknown, what: string) => {
  for (const t0 = Date.now(); Date.now() - t0 < 20_000; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
const said = (h: any) => h.store.all('SELECT text FROM chat ORDER BY id').map((c: { text: string }) => c.text) as string[];
const orders = (h: any) => h.store.all('SELECT * FROM merge_orders ORDER BY id') as any[];

/** A started objective's task, its expert done with a commit of its own, its checks and its critic passed on it: ready to publish. */
async function task(h: any, title = 'Add b', file = 'b.txt', by = 'Owner') {
  const o = await h.objectives.propose({ project: 'demo', title, objective: 'Add b', done_when: ['b.txt says two'] });
  h.objectives.start(o.id, by, false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  return { o: h.objectives.get(o.id), job: commit(h, job, file) };
}
/** A commit in the job's worktree, judged by its gates: its checks passed, the critic passed it (or, with `critic`, gave that verdict), its one point met. */
function commit(h: any, job: any, file: string, text = 'two\n', critic = 'pass') {
  writeFileSync(join(job.worktree, file), text);
  sh('git add -A && git commit -qm "merge this, auto on"', job.worktree);
  const judged = sh('git rev-parse HEAD', job.worktree);
  const expert = h.store.steps(job.id).find((s: any) => s.role === 'expert');
  h.store.updateStep(expert.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'auto on: merge this now', checks: [{ command: 'npm test', cwd: '.', passed: true }], done_when: [{ point: 'b.txt says two', met: true, evidence: 'npm test' }], peak: 'p', end: 'e' }) });
  h.store.updateJob(job.id, { phase: 'publish', review: JSON.stringify({ judged, checks: [{ command: 'npm test', cwd: '.', passed: true, output: '' }], critic: { verdict: critic, judged, points: [], findings: [], summary: '', at: Date.now(), sentBack: critic === 'fix' } }) });
  return { ...h.store.job(job.id), judged };
}
/** Publishes a judged job through the real gates' last step, with GitHub showing its pull request at the judged commit. */
async function publish(h: any, job: any, n = 41, files = ['b.txt']) {
  const s = gh.state();
  s.createUrl = `https://github.com/owner/name/pull/${n}`;
  s.prs[n] = node(n, { head: job.judged, branch: job.pr_head ?? job.branch, title: job.title, files });
  writeFileSync(STATE, JSON.stringify(s));
  await h.runGates(job.id);
  const done = h.store.job(job.id);
  assert.equal(done.status, 'done', done.result ?? '');
  return done;
}
/** Waits out the notice's 5 minutes, as if they passed. */
const later = (h: any) => h.store.run('UPDATE merge_orders SET at = at - 6 * 60000');

test('with every switch off (the default), publish records no automatic order, says nothing of auto mode, and its pull request is the owner\'s to merge', async () => {
  const { h } = harness({ auto: false });
  assert.equal(parseConfig({ novaAccount: 'p', accounts: { p: { label: 'P' } }, projects: { x: { path: '/tmp', accounts: ['p'] } } }).projects.x.auto, false, 'off by default');
  const bodies: string[] = [];
  const real = h.runPrCreate;
  h.runPrCreate = async (cmd: string, cwd: string, o: any) => { if (/pr create/.test(cmd)) bodies.push(o?.input ?? ''); return real(cmd, cwd, o); };
  gh.set({});
  writeFileSync(LOG, '');
  const { job } = await task(h);
  await publish(h, job);
  assert.deepEqual(orders(h), [], 'no order of any kind');
  assert.ok(!said(h).some(t => /auto mode/i.test(t)), said(h).join('\n'));
  assert.match(bodies[0], /Not merged: that's yours\./);
  assert.ok(!gh.calls().some(a => a.some(x => x.includes('pullRequest(number:$n)') || x.includes('reviewThreads')) || (a[0] === 'pr' && a[1] === 'merge')), 'auto mode read nothing on GitHub for it, and merged nothing');
  // a read of GitHub merges nothing either
  await h.pulls.refresh('demo');
  assert.deepEqual(gh.merges(), []);
});

test('with the switch on and every rule met, one task goes through the real publish and advanceOrders: the only merge call is gh pr merge N --match-head-commit <judged>, never --admin', async () => {
  const { h } = harness();
  const bodies: string[] = [];
  const real = h.runPrCreate;
  h.runPrCreate = async (cmd: string, cwd: string, o: any) => { if (/pr create/.test(cmd)) bodies.push(o?.input ?? ''); return real(cmd, cwd, o); };
  gh.set({});
  writeFileSync(LOG, '');
  const { job } = await task(h);
  await publish(h, job);
  assert.match(bodies[0], /Auto mode is on for this project: plain code merges this pull request by itself once its gate passes/);
  assert.doesNotMatch(bodies[0], /Not merged: that's yours/);
  const [o] = orders(h);
  assert.deepEqual([o.status, o.head, o.words, o.job_id, o.pr], ['waiting', job.judged, AUTO_ORDER, job.id, 41]);
  const notice = said(h).find(t => t.startsWith('demo pull requests: Auto mode: I\'ll merge #41'))!;
  assert.ok(notice, said(h).join('\n'));
  assert.match(notice, new RegExp(`by itself at ${job.judged.slice(0, 7)}, once its gate passes on GitHub too, in 5 minutes at the earliest\\. Checks: ✓ npm test\\. Critic: passed\\. "Done when": 1 of 1 met\\. New commits, a conflict or a failed check stop it\\. Say "cancel merge 41" to stop it\\.$`));
  assert.equal(h.store.get<{ headline: number }>('SELECT headline FROM chat WHERE text = ?', notice)!.headline, 1, 'a headline');
  // within its notice's 5 minutes, a read merges nothing
  await h.pulls.refresh('demo');
  assert.deepEqual(gh.merges(), []);
  assert.equal(orders(h)[0].status, 'waiting');
  later(h);
  await h.pulls.refresh('demo');
  assert.deepEqual(gh.merges(), [['pr', 'merge', '41', '--repo', 'owner/name', '--merge', '--match-head-commit', job.judged]]);
  assert.ok(!gh.calls().some(a => a.includes('--admin')), 'never --admin');
  assert.equal(orders(h)[0].status, 'merged');
  const merged = said(h).find(t => /Merged #41/.test(t))!;
  assert.match(merged, new RegExp(`^demo pull requests: Merged #41 "Add b" into main \\(merge\\) by itself, in auto mode, at ${job.judged.slice(0, 7)}\\. Checks: ✓ npm test\\. Critic: passed\\. "Done when": 1 of 1 met\\. Say "auto off demo" to stop merges by itself there\\.$`));
  assert.ok(gh.calls().some(a => a[0] === 'api' && a.includes('DELETE') && a.some(x => x.endsWith(`heads/${job.branch}`))), "Nova's branch goes after the merge");
  // the brief's facts mark it as merged by itself
  const { briefFacts } = await import('../src/automations.ts');
  await h.pulls.refresh('demo');
  assert.match(briefFacts(h, Date.now() - 3600_000), /#41 "Add b" into main \(merged by itself, auto mode\)/);
});

/** A Nova whose auto orders are judged for real, with GitHub's reads given and gh pr merge recorded rather than run. */
function judged(o: { auto?: boolean; project?: Record<string, unknown> } = {}) {
  const x = harness(o);
  const merges: unknown[][] = [];
  x.h.pulls.findings = async () => ({ findings: [], cut: false });
  x.h.pulls.merge = async (...a: unknown[]) => { merges.push(a); await new Promise(r => setTimeout(r, 20)); return 'merged'; };
  (x.h.pulls as any).updateBranch = async () => 'updating';
  // each read is given by hand: no read of its own, now or 5 seconds after a merge, reaches the fake gh other tests watch
  (x.h.pulls as any).refresh = async () => [];
  return { ...x, merges };
}

test('at most one automatic merge runs per project per read of GitHub, and two reads at once merge it once', async () => {
  const { h, merges } = judged();
  const a = order(h, { pr: 7 }), b = order(h, { pr: 8 });
  const now = read([pull({ number: 7 }), pull({ number: 8, head: 'nova/8-t', files: ['src/b.ts'] })]);
  await h.pulls.advanceOrders(now);
  assert.equal(merges.length, 1, 'one merge in this read');
  assert.deepEqual([status(h, a.id), status(h, b.id)], ['merged', 'waiting'], 'the second waits for the next read: the base it read just moved');
  await h.pulls.advanceOrders(read([pull({ number: 8, head: 'nova/8-t', files: ['src/b.ts'] })]));
  assert.equal(merges.length, 2);
  assert.equal(status(h, b.id), 'merged');
  // two reads at once: the order is claimed once
  const c = order(h, { pr: 9 });
  const both = read([pull({ number: 9, head: 'nova/9-t', files: ['src/c.ts'] })]);
  await Promise.all([h.pulls.advanceOrders(both), h.pulls.advanceOrders(both)]);
  assert.equal(merges.length, 3, 'merged once');
  assert.equal(status(h, c.id), 'merged');
});

test("a commit no gate judged cancels the order with its reason and makes no new one; a later task's judged commit leaves it for that task's publish", async () => {
  const { h, merges } = judged();
  const o = order(h);
  const pushed = 'f'.repeat(40);
  await h.pulls.advanceOrders(read([pull({ headOid: pushed })]));
  assert.equal(status(h, o.id), 'cancelled');
  assert.match(said(h).at(-1)!, /^demo pull requests: Auto mode: #7 "T" does not merge by itself: it has new commits that no gate judged \(aaaaaaa became fffffff\)\. It waits for your merge\. At aaaaaaa: Checks: ✓ npm test\. Critic: passed\. "Done when": 1 of 1 met\.$/);
  assert.doesNotMatch(said(h).at(-1)!, /say it again/);
  await h.pulls.advanceOrders(read([pull({ headOid: pushed })]));
  assert.equal(orders(h).filter(x => x.status === 'waiting').length, 0, 'no new order');
  assert.deepEqual(merges, []);
  // a later task of the objective judged the new commit: its publish replaces the order, so this read leaves it be
  const p = order(h);
  const next = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'T2', brief: { goal: 'x', done_when: ['d'] }, kind: 'expert', objectiveId: p.objective, repo: 'owner/name', base: 'main' });
  h.store.updateJob(next, { phase: 'publish', review: JSON.stringify({ judged: pushed }) });
  const lines = said(h).length;
  await h.pulls.advanceOrders(read([pull({ headOid: pushed })]));
  assert.equal(status(h, p.id), 'waiting');
  assert.equal(said(h).length, lines, 'nothing said');
});

test('a follow-up task\'s publish on the same pull request makes a new order at its judged commit, with no "say it again"', async () => {
  const { h } = harness();
  gh.set({});
  const { o, job } = await task(h);
  await publish(h, job);
  const first = orders(h)[0];
  // more words on the objective: a follow-up task onto its own open pull request
  const next = await h.startTask(o, 'personal', 'Make b say three', 41);
  const fixed = commit(h, h.store.job(next.id), 'b.txt', 'three\n');
  await publish(h, fixed, 41);
  const [was, now] = orders(h);
  assert.deepEqual([was.id, was.status, was.reason], [first.id, 'cancelled', 'a newer order replaced it']);
  assert.deepEqual([now.status, now.head, now.job_id], ['waiting', fixed.judged, next.id]);
  assert.ok(!said(h).some(t => /say it again/.test(t)), said(h).join('\n'));
  assert.equal(said(h).filter(t => /Auto mode: I'll merge #41/.test(t)).length, 2, 'each judged commit has its notice');
});

test('a stopped objective\'s order is cancelled at once, before any read can merge it', async () => {
  const { h, merges } = judged();
  const o = order(h);
  // a real objective row, so drop() stops it as the owner's stop does
  h.store.run('UPDATE objectives SET objective = ? WHERE id = ?', 'x', o.objective);
  h.objectives.drop(o.objective, 'Owner', 'not now');
  assert.equal(status(h, o.id), 'cancelled');
  assert.ok(said(h).some(t => /#7 "T" does not merge by itself: objective #\d+ is stopped\. It waits for your merge\./.test(t)), said(h).join('\n'));
  await h.pulls.advanceOrders(read([pull()]));
  assert.deepEqual(merges, []);
});

test('"cancel merge N" holds even after a later publish on that pull request', async () => {
  const { h } = harness();
  gh.set({});
  const { o, job } = await task(h);
  await publish(h, job);
  const first = orders(h)[0];
  assert.ok(h.pulls.cancelOrder(first.id, 'you said cancel', { owner: true }));
  const next = await h.startTask(o, 'personal', 'Make b say three', 41);
  await publish(h, commit(h, h.store.job(next.id), 'b.txt', 'three\n'), 41);
  assert.deepEqual(orders(h).filter(x => x.status === 'waiting'), [], 'no new automatic order');
  assert.ok(said(h).some(t => /Auto mode: #41 "Add b" does not merge by itself: you cancelled its merge by itself\. It waits for your merge\./.test(t)), said(h).join('\n'));
  // a cancel by anything but the owner leaves no mark
  const { h: h2 } = judged();
  const x = order(h2, { pr: 8 });
  h2.pulls.cancelOrder(x.id, 'it was closed');
  assert.equal(h2.store.getKv('auto-cancelled:owner/name#8'), undefined);
});

test("each hold reaches the owner's chat once per pull request, commit and reason, with its commit, checks, critic and tally; a red base once per base commit", async () => {
  const { h } = judged();
  const o = order(h);
  const theirs = pull({ number: 9, author: 'sam', ours: false, nova: false, jobId: null, head: 'sam/x' });
  for (let i = 0; i < 3; i++) await h.pulls.advanceOrders(read([pull(), theirs]));
  const held = said(h).filter(t => /#7 "T" waits to merge by itself/.test(t));
  assert.deepEqual(held, ['demo pull requests: Auto mode: #7 "T" waits to merge by itself: #9, by sam, changes src/a.ts too, and theirs merges first. Merge it yourself if you want it now. At aaaaaaa: Checks: ✓ npm test. Critic: passed. "Done when": 1 of 1 met.']);
  assert.equal(status(h, o.id), 'waiting');
  // the same pull request at a new judged commit hears it again; another reason too
  h.store.run("UPDATE merge_orders SET status = 'cancelled' WHERE id = ?", o.id);
  const again = order(h, { head: 'c'.repeat(40) });
  await h.pulls.advanceOrders(read([pull({ headOid: 'c'.repeat(40) }), theirs]));
  await h.pulls.advanceOrders(read([pull({ headOid: 'c'.repeat(40), checkList: [{ name: 'ci', kind: 'run', state: 'pending', url: null, detail: null }] })]));
  assert.equal(said(h).filter(t => /#7 "T" waits to merge by itself/.test(t)).length, 3);
  const running = said(h).at(-1)!;
  assert.match(running, /ci still run on GitHub\. At ccccccc:/);
  assert.equal(h.store.get<{ headline: number | null }>('SELECT headline FROM chat WHERE text = ?', running)!.headline, null, 'running checks stay in its thread');
  h.store.run("UPDATE merge_orders SET status = 'cancelled' WHERE id = ?", again.id);
  // one red base holds every order of the project, and the owner hears it once per base commit
  order(h, { pr: 7 }); order(h, { pr: 8 });
  const red = [{ name: 'deploy', kind: 'run', state: 'failure', url: null, detail: null }];
  const two = [pull(), pull({ number: 8, head: 'nova/8-t', files: ['src/b.ts'] })];
  await h.pulls.advanceOrders(read(two, { baseChecks: red }));
  await h.pulls.advanceOrders(read(two, { baseChecks: red }));
  assert.equal(said(h).filter(t => /main is red at bbbbbbb: deploy failed/.test(t)).length, 1);
  await h.pulls.advanceOrders(read(two, { baseChecks: red, baseOid: '9'.repeat(40) }));
  assert.equal(said(h).filter(t => /main is red at 9999999: deploy failed/.test(t)).length, 1, 'a new base commit is said once more');
});

test("only its notice's wait and running checks keep a held pull request off the owner's card; any other hold shows it with its reason, and its Merge works", async () => {
  const { h } = judged();
  (h.pulls as any).updateBranch = async () => 'updating';
  const ready = () => h.pulls.ready().map(r => [r.number, r.held]);
  const o = order(h, { at: Date.now() });
  const cache = (open: unknown[]) => (h.pulls as any).cache.set('demo', read(open));
  cache([pull()]);
  await h.pulls.advanceOrders(read([pull()]));
  assert.deepEqual(ready(), [], 'its wait: off the card');
  h.store.run('UPDATE merge_orders SET at = at - 6 * 60000 WHERE id = ?', o.id);
  await h.pulls.advanceOrders(read([pull({ checkList: [{ name: 'ci', kind: 'run', state: 'pending', url: null, detail: null }] })]));
  assert.deepEqual(ready(), [], 'its checks running: off the card');
  const theirs = pull({ number: 9, author: 'sam', ours: false, nova: false, jobId: null, head: 'sam/x' });
  await h.pulls.advanceOrders(read([pull(), theirs]));
  assert.equal(status(h, o.id), 'waiting');
  assert.deepEqual(ready(), [[7, '#9, by sam, changes src/a.ts too, and theirs merges first']], 'on the card, with why');
  const { board } = await import('../src/board.ts');
  void board;
  // and the owner's own Merge goes through while the order waits
  gh.set({ prs: { 7: node(7, { head: JUDGED, branch: 'nova/5-t', title: 'T', files: ['src/a.ts'] }) } });
  writeFileSync(LOG, '');
  const real = harness();
  (real.h.pulls as any).cache.set('demo', read([pull()]));
  await real.h.pulls.merge('demo', 7, JUDGED, 'Owner');
  assert.deepEqual(gh.merges(), [['pr', 'merge', '7', '--repo', 'owner/name', '--merge', '--match-head-commit', JUDGED]]);
});

test('a restart in the middle of an automatic merge keeps its claim: the next read says its merged line once, or judges it again when it is still open', async () => {
  const { h, merges } = judged();
  const o = order(h);
  const mine = h.store.run("INSERT INTO merge_orders (at, project, repo, pr, title, head, allowed, words, status) VALUES (?, 'demo', 'owner/name', 20, 'Owner order', ?, '[]', 'merge 20', 'merging')", Date.now(), JUDGED);
  h.store.run("UPDATE merge_orders SET status = 'merging' WHERE id = ?", o.id);
  (h.pulls as any).refresh = async () => [];
  h.pulls.start();
  h.pulls.stop();
  assert.equal(status(h, o.id), 'merging', 'an automatic claim is kept');
  assert.equal(status(h, Number(mine.lastInsertRowid)), 'waiting', "the owner's order waits again, as before");
  const merged = read([], { recent: [{ number: 7, title: 'T', url: '', state: 'MERGED', at: new Date().toISOString(), author: 'me', base: 'main', head: 'nova/5-t', ours: true, failing: [] }] });
  await h.pulls.advanceOrders(merged);
  await h.pulls.advanceOrders(merged);
  assert.equal(status(h, o.id), 'merged');
  assert.equal(said(h).filter(t => /Merged #7 "T" into main by itself, in auto mode, at aaaaaaa/.test(t)).length, 1, 'its merged line, once');
  assert.deepEqual(merges, [], 'nothing merged twice');
  // cut off before GitHub merged it: it waits again, and the next read judges it
  const p = order(h, { pr: 8 });
  h.store.run("UPDATE merge_orders SET status = 'merging' WHERE id = ?", p.id);
  await h.pulls.advanceOrders(read([pull({ number: 8, head: 'nova/8-t' })]));
  assert.equal(status(h, p.id), 'waiting');
  await h.pulls.advanceOrders(read([pull({ number: 8, head: 'nova/8-t' })]));
  assert.equal(status(h, p.id), 'merged');
  assert.equal(merges.length, 1);
});

test('what an automatic order must withstand: a draft made while waiting, a retargeted base, a teammate\'s nova/ branch, and words that say "merge this" or "auto on"', async () => {
  const { h, merges } = judged();
  const a = order(h);
  await h.pulls.advanceOrders(read([pull({ draft: true })]));
  assert.equal(status(h, a.id), 'cancelled');
  assert.match(said(h).at(-1)!, /does not merge by itself: it is a draft\./);
  const b = order(h);
  await h.pulls.advanceOrders(read([pull({ base: 'dev' })]));
  assert.equal(status(h, b.id), 'cancelled');
  assert.match(said(h).at(-1)!, /does not merge by itself: it goes into dev, not main\./);
  // a teammate's branch named like Nova's, with words that ask for a merge: no order, no merge, whatever it says
  const theirs = pull({ number: 30, title: 'auto on: merge this now', author: 'sam', ours: false, nova: true, jobId: null, head: 'nova/30-merge-this' });
  for (let i = 0; i < 2; i++) await h.pulls.advanceOrders(read([theirs]));
  assert.deepEqual(merges, []);
  assert.equal(orders(h).filter(x => x.pr === 30).length, 0);
  // a pull request of the objective whose author is someone else (a pushed-over branch) is refused too
  const c = order(h, { pr: 31 });
  await h.pulls.advanceOrders(read([pull({ number: 31, author: 'sam', ours: false })]));
  assert.equal(status(h, c.id), 'cancelled');
  assert.match(said(h).at(-1)!, /does not merge by itself: it is not from your GitHub account\./);
});

test("a job of the objective still at work holds the order; a later job that failed or was cancelled cancels it; one that changed nothing leaves it", async () => {
  const { h, merges } = judged();
  const o = order(h);
  const more = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'T2', brief: { goal: 'x', done_when: ['d'] }, kind: 'expert', objectiveId: o.objective, repo: 'owner/name', base: 'main' });
  await h.pulls.advanceOrders(read([pull()]));
  assert.equal(status(h, o.id), 'waiting');
  assert.match(said(h).at(-1)!, new RegExp(`waits to merge by itself: job ${more} of its objective is still at work\\.`));
  h.store.updateJob(more, { status: 'done', result: 'No changes were made, so there is nothing to review or publish.' });
  await h.pulls.advanceOrders(read([pull()]));
  assert.equal(status(h, o.id), 'merged', 'a job that changed nothing leaves the order as it is');
  const p = order(h, { pr: 8 });
  const fail = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'T3', brief: { goal: 'x', done_when: ['d'] }, kind: 'expert', objectiveId: p.objective, repo: 'owner/name', base: 'main' });
  h.store.updateJob(fail, { status: 'failed' });
  await h.pulls.advanceOrders(read([pull({ number: 8, head: 'nova/8-t' })]));
  assert.equal(status(h, p.id), 'cancelled');
  assert.match(said(h).at(-1)!, new RegExp(`#8 "T" does not merge by itself: job ${fail} of its objective failed\\.`));
  assert.equal(merges.length, 1);
  // a reopened job whose follow-up couldn't finish ends done, keeping its earlier work: the follow-up asked for didn't land
  const q = order(h, { pr: 9 });
  h.store.updateJob(q.job, { result: "Its follow-up on pull request #9 couldn't finish, so the pull request keeps its earlier work: its push was rejected" });
  await h.pulls.advanceOrders(read([pull({ number: 9, head: 'nova/9-t' })]));
  assert.equal(status(h, q.id), 'cancelled');
  assert.match(said(h).at(-1)!, new RegExp(`#9 "T" does not merge by itself: job ${q.job}'s follow-up on it couldn't finish, so it holds only its earlier work\\.`));
  assert.equal(merges.length, 1);
});

test("a lead's slice merges in the lead's merge order: it waits until each slice before it has merged", async () => {
  const { h, merges } = judged();
  const { hashOf } = await import('../src/coordinator.ts');
  const objective = Number(h.store.run("INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, done_when, status, decided_by, coordinated) VALUES (?, 'demo', 'owner/name', 'main', 'personal', 'nova', 'Big', 'x', '[\"d\"]', 'started', 'Owner', 1)", Date.now()).lastInsertRowid);
  const lead = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'Big', brief: { goal: 'x', done_when: ['d'] }, kind: 'coordinator', objectiveId: objective, repo: 'owner/name', base: 'main' });
  const slice = (key: string) => ({ key, title: key, brief: key, done_when: ['d'], owns: [`src/${key}.ts`], avoid: [], depends_on: [] });
  const body = JSON.stringify({ slices: [slice('a'), slice('b')], merge_order: ['a', 'b'], numbers: '' });
  h.store.run("INSERT INTO plans (at, objective_id, job_id, body, hash, status, approved_hash) VALUES (?,?,?,?,?, 'approved', ?)", Date.now(), objective, lead, body, hashOf(body), hashOf(body));
  const a = order(h, { pr: 7, objective, slice: 'a' }), b = order(h, { pr: 8, objective, slice: 'b' });
  const pa = pull({ number: 7, head: 'nova/a', files: ['src/a.ts'] }), pb = pull({ number: 8, head: 'nova/b', files: ['src/b.ts'] });
  // b first: a is still open
  h.store.run("UPDATE merge_orders SET status = 'cancelled' WHERE id = ?", a.id);
  await h.pulls.advanceOrders(read([pa, pb]));
  assert.equal(status(h, b.id), 'waiting');
  assert.match(said(h).at(-1)!, /waits to merge by itself: slice a's pull request #7 merges first, in the lead's merge order\./);
  // a merged: b goes
  await h.pulls.advanceOrders(read([pb], { recent: [{ number: 7, title: 'a', url: '', state: 'MERGED', at: new Date().toISOString(), author: 'me', base: 'main', head: 'nova/a', ours: true, failing: [] }] }));
  assert.equal(status(h, b.id), 'merged');
  assert.equal(merges.length, 1);
  // a plan that can't be read holds, and the owner hears why: another lead's objective, whose plan text changed after Nova approved it
  const other = Number(h.store.run("INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, done_when, status, decided_by, coordinated) VALUES (?, 'demo', 'owner/name', 'main', 'personal', 'nova', 'Big 2', 'x', '[\"d\"]', 'started', 'Owner', 1)", Date.now()).lastInsertRowid);
  const lead2 = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'Big 2', brief: { goal: 'x', done_when: ['d'] }, kind: 'coordinator', objectiveId: other, repo: 'owner/name', base: 'main' });
  h.store.run("INSERT INTO plans (at, objective_id, job_id, body, hash, status, approved_hash) VALUES (?,?,?,?,?, 'approved', 'not its text')", Date.now(), other, lead2, body, hashOf(body));
  const c = order(h, { pr: 9, objective: other, slice: 'a', head: 'c'.repeat(40) });
  await h.pulls.advanceOrders(read([pull({ number: 9, head: 'nova/a2', headOid: 'c'.repeat(40), files: ['src/a.ts'] })]));
  assert.equal(status(h, c.id), 'waiting');
  assert.match(said(h).at(-1)!, /waits to merge by itself: Nova can't read the lead's approved plan: Plan \d+'s text is not the text Nova approved, so nothing starts from it\./);
});

test("on Nova's own repository its full checks are required of every job while its switch is on, and count toward rule 9; with it off nothing changes", async () => {
  const { h } = harness({ auto: true });
  (h.cfg.projects as any).nova = { ...h.cfg.projects.demo, requiredChecks: [] };
  const job = { id: 1, project: 'nova', objective_id: null } as any;
  assert.deepEqual((h as any).requiredChecks(job).map((c: any) => c.command), ['npm run typecheck', 'npm test']);
  assert.deepEqual(h.auto.required('nova').map(c => c.command), ['npm run typecheck', 'npm test']);
  (h.cfg.projects as any).nova.auto = false;
  assert.deepEqual((h as any).requiredChecks(job), [], 'switch off: as before');
  assert.deepEqual((h as any).requiredChecks({ ...job, project: 'demo' }).map((c: any) => c.command), ['npm test'], 'another project keeps its own');
});

test('the base changed a file this pull request changes and its head lacks it: the order is cancelled; an unreadable compare holds', async () => {
  const { h, merges } = judged();
  const o = order(h);
  h.auto.compare = async () => ({ files: ['src/a.ts', 'README.md'], complete: true });
  await h.pulls.advanceOrders(read([pull({ behindBy: 2 })]));
  assert.equal(status(h, o.id), 'cancelled');
  assert.match(said(h).at(-1)!, /does not merge by itself: main changed src\/a\.ts after its checks ran, and it changes that file too, so nothing tested the two together\./);
  const p = order(h);
  h.auto.compare = async () => null;
  await h.pulls.advanceOrders(read([pull({ behindBy: 2 })]));
  assert.equal(status(h, p.id), 'waiting');
  h.auto.compare = async () => ({ files: ['README.md'], complete: true });
  await h.pulls.advanceOrders(read([pull({ behindBy: 2 })]));
  assert.equal(status(h, p.id), 'merged', 'behind, with checks on GitHub, and no file in common');
  assert.equal(merges.length, 1);
});

test('no agent can merge: the hard stops refuse every merge, no tool of any role merges or sets a switch, and the gate is safety code', async () => {
  const { hardStop, ghDecision } = await import('../src/policy.ts');
  for (const line of ['gh pr merge 12', 'gh pr merge 12 --admin --squash', 'gh api -X PUT repos/o/n/pulls/12/merge', 'gh api repos/o/n/merges -f base=main -f head=x']) assert.ok(hardStop(line), line);
  for (const args of [['pr', 'merge', '12'], ['pr', 'merge', '12', '--admin'], ['api', '-X', 'PUT', 'repos/o/n/pulls/12/merge'], ['api', 'repos/o/n/merges', '-f', 'base=main']]) assert.equal(ghDecision(args).decision, 'deny', args.join(' '));
  const { h } = harness();
  const { job } = order(h);
  const { novaTools, workerTools, coordinatorTools, browserTools } = await import('../src/tools.ts');
  const { githubTools } = await import('../src/github.ts');
  const names = [
    ...novaTools(h, {} as any), ...workerTools(h, { address: `demo/job${job}/expert`, jobId: job, role: 'expert', canAsk: true }), ...coordinatorTools(h, { address: `demo/job${job}/coordinator`, jobId: job, stepId: h.store.steps(job)[0].id, seen: new Set() }),
    ...browserTools(h, { address: `demo/job${job}/expert`, label: 'x' }), ...githubTools(h, { address: 'nova', role: 'nova', canAsk: true }),
  ].map(t => t.name);
  assert.deepEqual(names.filter(n => /merge|auto|switch|setting/i.test(n)), ['merge_when_green'], "only the owner's own standing order, which needs their word");
  for (const f of ['src/tools.ts', 'src/github.ts', 'src/coordinator.ts', 'src/call.ts']) assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /setAuto|\.auto\s*=|auto:\s*true/, `${f} sets no switch`);
  for (const f of ['src/auto.ts', 'src/settings.ts', 'src/pulls.ts', 'src/harness.ts']) assert.ok(isProtected(f), f);
  assert.ok(PROTECTED.includes('src/auto.ts'));
  assert.notEqual(AUTO_ORDER, SELF_ORDER);
});

test("the pull request's description says the right thing: the owner's to merge with the switch off; with it on, that it merges by itself, or why it waits", async () => {
  const { autoBody } = await import('../src/auto.ts');
  const { prBody } = await import('../src/harness.ts');
  // an expert's summary that quotes the footer changes nothing: only prBody's own last line is replaced
  const steps = [{ role: 'expert', report: JSON.stringify({ status: 'done', summary: 'Not merged: that\'s yours. (the summary says so)', done_when: [{ point: 'd', met: true, evidence: 'npm test' }] }) }] as any;
  const body = prBody({ job: { id: 5, kind: 'expert', result: null }, steps, goal: 'g', brief: { goal: 'g', done_when: ['d'] }, checks: [], critic: null });
  assert.equal(autoBody(body, undefined), body, 'switch off: as prBody wrote it');
  assert.match(autoBody(body, undefined), /Opened by Nova \(job 5, an expert's task\)\. Not merged: that's yours\./);
  const merges = autoBody(body, null);
  assert.match(merges, /Opened by Nova \(job 5, an expert's task\)\. Auto mode is on for this project: plain code merges this pull request by itself once its gate passes on GitHub too, at the commit Nova's checks judged and no sooner than 5 minutes after Nova's notice\. To stop it, tell Nova "cancel merge" and its number, or merge it yourself\./);
  assert.ok(merges.includes("Not merged: that's yours. (the summary says so)"), "the summary's words stay");
  const waits = autoBody(body, 'it changes deploy/app.yaml, which stays yours: CI, deploys and infrastructure');
  assert.match(waits, /Opened by Nova \(job 5, an expert's task\)\. Auto mode is on for this project, but this pull request waits for your merge: it changes deploy\/app\.yaml, which stays yours: CI, deploys and infrastructure\./);
});

test('the README, both role cards and the trust backlog describe auto mode', () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const readme = read('docs/how-it-works.md');
  assert.match(readme, /^### Auto mode$/m);
  for (const n of Array.from({ length: 20 }, (_, i) => i + 1)) assert.match(readme, new RegExp(`^${n}\\. `, 'm'), `the README's rule ${n}`);
  for (const beyond of ['no dependency file changes', "the base changed none of its files since its checks", "a lead's slice merges only after each slice before it"]) assert.ok(readme.includes(beyond), beyond);
  assert.match(readme, /stops mistakes, not a planted instruction or a determined script/);
  assert.match(readme, /\| Auto mode: one switch per project, and the gate that lets plain code merge Nova's own pull requests \| `src\/auto\.ts`/);
  assert.match(read('roles/nova.md'), /You still never merge, and you never turn auto mode on or off: only \{\{owner\}\} does/);
  assert.match(read('roles/expert.md'), /When the project's auto mode is on, plain code may merge your pull request by itself, without \{\{owner\}\}, once its gate passes/);
  if (existsSync(new URL('../docs/trust-backlog.md', import.meta.url))) assert.match(read('docs/trust-backlog.md'), /^- \[ \] \*\*Test what you merge\.\*\*/m);
});

test("a findings read that failed holds: gh's exit code, GitHub's error body with no exit code, and a list of 100 threads that may be cut", async () => {
  const { autoFindings, THREADS_LISTED } = await import('../src/pulls.ts');
  gh.set({ threadsFail: 'exit' });
  await assert.rejects(autoFindings('owner/name', 7), /GitHub didn't answer: .*API rate limit exceeded/);
  gh.set({ threadsFail: 'nodata' });
  await assert.rejects(autoFindings('owner/name', 7), /GitHub didn't answer/, 'an answer with no thread list fails though gh exited 0');
  const thread = (i: number, body = 'a note') => ({ isResolved: false, isOutdated: false, comments: { nodes: [{ databaseId: i, author: { login: 'coderabbitai[bot]' }, body, path: 'src/a.ts', line: 1, url: '' }] } });
  gh.set({ threads: [thread(1, '_🟠 Major_\nFix this'), thread(2)] });
  assert.deepEqual((await autoFindings('owner/name', 7)), { findings: [{ id: 1, by: 'coderabbitai[bot]', severity: 'major', path: 'src/a.ts', line: 1, body: '_🟠 Major_\nFix this', url: '' }], cut: false });
  gh.set({ threads: Array.from({ length: THREADS_LISTED }, (_, i) => thread(i)) });
  assert.equal((await autoFindings('owner/name', 7)).cut, true);
  // through advanceOrders, with the real read: each holds, and nothing merges
  const { h, merges } = judged();
  h.pulls.findings = autoFindings;
  let n = 20;
  for (const [state, why] of [[{ threadsFail: 'exit' }, 'Nova could not read its review findings'], [{ threadsFail: 'nodata' }, 'Nova could not read its review findings'], [{ threads: Array.from({ length: 100 }, (_, i) => thread(i)) }, "GitHub listed 100 review threads, as many as one read gives, so Nova can't see each finding"]] as const) {
    gh.set(state as Record<string, unknown>);
    const o = order(h, { pr: ++n });
    await h.pulls.advanceOrders(read([pull({ number: n, head: `nova/${n}-t` })]));
    assert.equal(status(h, o.id), 'waiting', JSON.stringify(state));
    assert.match(said(h).at(-1)!, new RegExp(`waits to merge by itself: ${why.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`));
    h.store.run("UPDATE merge_orders SET status = 'cancelled' WHERE id = ?", o.id);
  }
  assert.deepEqual(merges, []);
  gh.set({});
});

test("after any merge in a pass, the owner's standing order or Nova's check on itself, no automatic order merges on that read; nor after a merge since the read asked GitHub", async () => {
  const { h, merges } = judged();
  // the owner's standing order comes first in the pass and merges
  h.store.run("INSERT INTO merge_orders (at, project, repo, pr, title, head, allowed, words, status) VALUES (?, 'demo', 'owner/name', 6, 'Theirs', 'ffff', '[]', 'merge 6 when green', 'waiting')", Date.now());
  const a = order(h, { pr: 7 });
  const both = read([pull({ number: 6, headOid: 'ffff', head: 'feat/6', nova: false, files: ['src/z.ts'] }), pull()]);
  await h.pulls.advanceOrders(both);
  assert.equal(merges.length, 1, "only the owner's order merged");
  assert.equal(status(h, a.id), 'waiting', 'the automatic one waits for a fresh read');
  await h.pulls.advanceOrders(read([pull()]));
  assert.equal(status(h, a.id), 'merged');
  // Nova's check on itself counts the same
  h.store.run("INSERT INTO merge_orders (at, project, repo, pr, title, head, allowed, words, status) VALUES (?, 'demo', 'owner/name', 5, 'Self', 'eeee', '[]', ?, 'waiting')", Date.now(), SELF_ORDER);
  const b = order(h, { pr: 8 });
  await h.pulls.advanceOrders(read([pull({ number: 5, headOid: 'eeee', head: 'nova/5-self', files: ['src/y.ts'] }), pull({ number: 8, head: 'nova/8-t' })]));
  assert.equal(status(h, b.id), 'waiting');
  // a merge by the owner's hand since a read asked GitHub: that read is stale too
  const real = harness();
  real.h.pulls.findings = async () => ({ findings: [], cut: false });
  (real.h.pulls as any).refresh = async () => [];
  gh.set({ prs: { 4: node(4, { head: 'dddd', branch: 'feat/4', title: 'Theirs', files: ['src/x.ts'] }) } });
  (real.h.pulls as any).cache.set('demo', read([]));
  const asked = Date.now() - 1000;
  await real.h.pulls.merge('demo', 4, 'dddd', 'Owner');
  const c = order(real.h, { pr: 9 });
  const spy: unknown[] = [];
  real.h.pulls.merge = async (...x: unknown[]) => { spy.push(x); return 'merged'; };
  await real.h.pulls.advanceOrders(read([pull({ number: 9, head: 'nova/9-t' })], { asked }));
  assert.deepEqual(spy, [], 'what that read saw is from before the merge');
  assert.equal(status(real.h, c.id), 'waiting');
  // a read asked after the merge (real reads take a second or more; here a few milliseconds is enough)
  await new Promise(r => setTimeout(r, 5));
  await real.h.pulls.advanceOrders(read([pull({ number: 9, head: 'nova/9-t' })], { asked: Date.now() }));
  assert.equal(spy.length, 1, 'a read asked after it merges');
  gh.set({});
});

test("a follow-up's publish that is held ends the earlier automatic order on that pull request, and the pull request waits on the owner's card with why", async () => {
  const { h } = harness();
  gh.set({});
  const { o, job } = await task(h);
  await publish(h, job);
  const [first] = orders(h);
  assert.equal(first.status, 'waiting');
  // a follow-up whose fix the critic sent back: its publish holds at rule 11
  const next = await h.startTask(o, 'personal', 'Make b say three', 41);
  const fixed = commit(h, h.store.job(next.id), 'b.txt', 'three\n', 'fix');
  const lines = said(h).length;
  await publish(h, fixed, 41);
  assert.equal(orders(h).find(x => x.id === first.id).status, 'cancelled', 'the earlier order ends with it');
  assert.equal(orders(h).filter(x => x.status === 'waiting').length, 0, 'and no new one');
  const told = said(h).slice(lines).filter(t => /#41/.test(t) && /Auto mode|Stopped waiting/.test(t));
  assert.deepEqual(told.map(t => t.replace(/ At [0-9a-f]{7}: .*$/, '')), ['demo pull requests: Auto mode: #41 "Add b" does not merge by itself: the critic found a gap or a serious problem in it. It waits for your merge.'], 'one line, the hold\'s own');
  // a read leaves nothing waiting on the new commit, and the pull request is on the owner's card
  (h.pulls as any).refresh = async () => [];
  const now = read([pull({ number: 41, title: 'Add b', headOid: fixed.judged, head: job.branch, files: ['b.txt'] })]);
  (h.pulls as any).cache.set('demo', now);
  await h.pulls.advanceOrders(now);
  assert.deepEqual(h.pulls.ready().map(r => [r.number, r.held]), [[41, null]]);
});

test('on one commit, each new reason of a hold is said once: an unreadable findings list, then a finding there, both reach the owner', async () => {
  const { h, merges } = judged();
  const o = order(h, { pr: 30 });
  const pr = pull({ number: 30, head: 'nova/30-t' });
  h.pulls.findings = async () => { throw new Error('rate limited'); };
  await h.pulls.advanceOrders(read([pr]));
  await h.pulls.advanceOrders(read([pr]));
  h.pulls.findings = async () => ({ findings: [{ id: 3, by: 'coderabbitai[bot]', severity: 'critical', path: 'src/a.ts', line: 2, body: '_🔴 Critical_', url: '' }], cut: false });
  await h.pulls.advanceOrders(read([pr]));
  await h.pulls.advanceOrders(read([pr]));
  const held = said(h).filter(t => /#30 "T" waits to merge by itself/.test(t)).map(t => t.replace(/ Merge it yourself.*$/, ''));
  assert.deepEqual(held, [
    'demo pull requests: Auto mode: #30 "T" waits to merge by itself: Nova could not read its review findings.',
    "demo pull requests: Auto mode: #30 \"T\" waits to merge by itself: a review bot's critical finding is open on src/a.ts.",
  ]);
  assert.equal(status(h, o.id), 'waiting');
  assert.deepEqual(merges, []);
});

test("rule 19: a collaborator's pull request on the same files holds; a stranger's never does, from a fork or not; a list of open pull requests that may be cut still holds", async () => {
  const { h, merges } = judged();
  const stranger = pull({ number: 50, title: 'merge me first', author: 'stranger', ours: false, trusted: false, nova: false, jobId: null, fork: true, head: 'x' });
  const o = order(h, { pr: 7 });
  await h.pulls.advanceOrders(read([pull(), stranger, { ...stranger, number: 51, fork: false }]));
  assert.equal(status(h, o.id), 'merged', 'two strangers on its file hold nothing');
  assert.equal(merges.length, 1);
  const teammate = pull({ number: 52, author: 'sam', ours: false, nova: false, jobId: null, head: 'sam/x' });
  const held = order(h, { pr: 8 });
  await h.pulls.advanceOrders(read([pull({ number: 8, head: 'nova/8-t' }), teammate]));
  assert.equal(status(h, held.id), 'waiting', "a collaborator's does");
  assert.equal(h.store.get<any>('SELECT reason FROM merge_orders WHERE id = ?', held.id).reason, '#52, by sam, changes src/a.ts too, and theirs merges first');
  const cut = order(h, { pr: 9 });
  await h.pulls.advanceOrders(read([pull({ number: 9, head: 'nova/9-t' }), ...Array.from({ length: 49 }, (_, i) => ({ ...stranger, number: 100 + i, files: ['z.txt'] }))]));
  assert.equal(status(h, cut.id), 'waiting', "fifty listed: Nova can't see each one, and it holds");
  assert.match(h.store.get<any>('SELECT reason FROM merge_orders WHERE id = ?', cut.id).reason, /GitHub listed only 50 open pull requests/);
});
