// The lead end to end, through the real harness: one lead objective goes from its plan to 3 pull requests and its lead's
// report. Only the model is a stand-in (h.query): each run does what its agent would (the lead measures, plans and starts
// its slices; each expert commits its slice and reports; the critic reads it), and the rest is Nova's own code: the
// scheduler, the worktrees, the report gates, verify's checks, the critic gate, publish's push to a real remote (a local
// bare repository) and the news that wakes the lead. gh pr create is recorded, as a real one needs GitHub.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-lead-flow-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness, taskEnv } = await import('../src/harness.ts');
const { coordinatorTools, novaTools } = await import('../src/tools.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const tried = (cmd: string, cwd: string) => spawnSync('/bin/zsh', ['-c', cmd], { cwd }).status;
const until = async (ok: () => unknown, what: string, ms = 60_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** A checkout whose origin says github.com/owner/name but is a local bare repository: the pushes are real, and nothing reaches GitHub. */
function githubLikeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-lead-flow-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project'), bare = join(root, 'origin.git');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${bare}.insteadOf' https://github.com/owner/name.git && git remote set-url origin https://github.com/owner/name.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return { project, bare };
}

const KEYS = ['a', 'b', 'c'] as const;
const TITLES = { a: 'Batch the orders reads', b: 'Batch the invoices reads', c: 'Batch the reports reads' };
const POINTS = { a: '/api/orders reads 1 statement, not 22', b: '/api/invoices reads 1 statement, not 31', c: '/api/reports/today reads 3 statements, not 66' };

test('one lead objective end to end: a plan of 3 slices, its approval, 3 workers through their own gates to 3 pull requests, and the lead woken only by news', async () => {
  const { project, bare } = githubLikeRepo();
  const h = new Harness(parseConfig({ novaAccount: 'personal', maxAgents: 6, accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, repo: 'owner/name', accounts: ['personal'], requiredChecks: [{ cwd: '.', command: 'grep -q one a.txt' }] } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  h.pulls.refresh = async () => []; // GitHub is never read: Nova's last read stays empty
  h.stopLeftovers = async () => []; // its runs start no servers
  // checks run under sandbox-exec with Nova's check profile, which can't start inside another sandbox (when Nova re-runs
  // this test as a check, say): there they run bare, and everything else stays as it is
  const profile = await h.checkSandbox(h.project('demo'), project);
  if (spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true']).status !== 0) h.checkSandbox = async () => undefined as unknown as string;
  // gh pr create, recorded: a's opens at once, b's and c's wait until the test lets them through together
  const created: { command: string; body: string; slice: string }[] = [];
  let together!: () => void;
  const gate = new Promise<void>(r => { together = r; });
  h.runPrCreate = (async (command: string, _cwd: string, opts: { input?: string } = {}) => {
    const head = /--head '([^']+)'/.exec(command)![1];
    const slice = h.store.get<{ slice: string }>('SELECT slice FROM jobs WHERE branch = ?', head)!.slice;
    created.push({ command, body: opts.input ?? '', slice });
    const n = { a: 41, b: 42, c: 43 }[slice];
    if (slice !== 'a') await gate;
    return { code: 0, stdout: `https://github.com/owner/name/pull/${n}\n`, stderr: '', timedOut: false, ms: 1 };
  }) as any;

  // the model's stand-in: each run does what its agent would, and hands its report through its report gate
  const runs: { role: string; cwd: string; env: Record<string, string>; prompt: string; resume: string | null }[] = [];
  const refusals: string[] = [];
  let leadCommit = '';
  const leadJob = () => h.store.get<any>("SELECT * FROM jobs WHERE kind = 'coordinator'")!;
  const leadStep = () => h.store.steps(leadJob().id)[0];
  const use = async (name: string, input: Record<string, unknown>) => {
    const j = leadJob();
    const t = (coordinatorTools(h, { address: `demo/job${j.id}/coordinator`, jobId: j.id, stepId: leadStep().id, seen: new Set() }) as any[]).find(x => x.name === name)!;
    const r = await t.handler(input, {});
    assert.ok(!r.isError, r.content[0].text);
  };
  const leadRuns = () => runs.filter(r => r.role === 'coordinator');
  async function lead(cwd: string) {
    const n = leadRuns().length;
    if (n === 1) {
      // it measures in its own worktree, and even commits there: nothing of that may reach a pull request or a gate
      writeFileSync(join(cwd, 'measured.txt'), '22, 31 and 66 statements\n');
      sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm measured', cwd);
      leadCommit = sh('git rev-parse HEAD', cwd);
      await use('submit_plan', {
        slices: KEYS.map(k => ({ key: k, title: TITLES[k], brief: `${TITLES[k]}: write slice-${k}.txt, as measured.`, done_when: [POINTS[k]], owns: [`slice-${k}.txt`], avoid: KEYS.filter(x => x !== k).map(x => `slice-${x}.txt`) })),
        merge_order: [...KEYS], numbers: '/api/orders 22, /api/invoices 31, /api/reports/today 66 statements',
      });
      return { status: 'waiting', summary: 'Measured 22, 31 and 66 statements; my plan is with Nova.' };
    }
    if (n === 2) {
      for (const k of KEYS) await use('start_slice', { key: k });
      return { status: 'waiting', summary: 'Started slices a, b and c.' };
    }
    if (n === 3) return { status: 'waiting', summary: 'Slice a has its pull request; b and c are at work.' };
    return { status: 'done', summary: 'Each slice has its pull request.', slices: KEYS.map(k => ({ key: k, outcome: 'pull_request' })), merge_order: [...KEYS], numbers: '/api/orders 1, /api/invoices 1, /api/reports/today 3 statements' };
  }
  function expert(prompt: string, cwd: string) {
    const k = /This task is slice "([a-z]+)"/.exec(prompt)![1] as (typeof KEYS)[number];
    writeFileSync(join(cwd, `slice-${k}.txt`), `${k}\n`);
    sh(`git add -A && git -c user.email=t@e -c user.name=T commit -qm "slice ${k}"`, cwd);
    return { status: 'done', summary: `Slice ${k} reads in one batch.`, checks: [{ command: `test -f slice-${k}.txt`, cwd: '.', passed: true }], done_when: [{ point: POINTS[k], met: true, evidence: `test -f slice-${k}.txt` }], peak: `slice-${k}.txt`, end: 'Check the statement count.' };
  }
  h.query = ((args: any) => {
    const o = args.options, append = String(o.systemPrompt.append);
    const role = append.startsWith('You are the lead') ? 'coordinator' : append.startsWith("You are Nova's critic") ? 'critic' : 'expert';
    runs.push({ role, cwd: o.cwd, env: o.env, prompt: args.prompt, resume: o.resume ?? null });
    const session = o.resume ?? `s-${role}-${runs.length}`;
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: session, tools: [], mcp_servers: [] };
      const out = role === 'critic' ? { points: [{ verdict: 'met', why: 'the slice file exists' }], findings: [], summary: 'It does what its slice asks. Nothing else stands out.' }
        : role === 'coordinator' ? await lead(o.cwd) : expert(args.prompt, o.cwd);
      if (role !== 'critic') {
        const hook = o.hooks.PreToolUse.find((m: any) => m.matcher === 'StructuredOutput');
        const r = await hook.hooks[0]({ tool_name: 'StructuredOutput', tool_input: out });
        if (r?.hookSpecificOutput?.permissionDecision === 'deny') refusals.push(`${role}: ${r.hookSpecificOutput.permissionDecisionReason}`);
      }
      yield { type: 'result', subtype: 'success', session_id: session, structured_output: out, total_cost_usd: 0, num_turns: 1 };
    })();
  }) as any;
  // what the lead's job went through, and each news item it was told
  const leadPhases = new Set<string>();
  h.store.on('job-moved', (j: any) => { if (j.kind === 'coordinator') leadPhases.add(j.phase); });

  // Owner starts the lead's objective; the scheduler runs as Nova's does, on its own interval and on every change
  const ticking = setInterval(() => void h.tick(), 100);
  try {
    const o = await h.objectives.propose({ project: 'demo', title: 'Batch the reads', objective: 'Remove the N+1 reads from the three routes', done_when: ['each route reads at most 3 statements'], design: 'One slice per route, sharing no files.', lead: true });
    h.objectives.start(o.id, 'Owner', false);
    await until(() => leadRuns().length === 1 && leadStep().status === 'parked', "the lead's plan");
    assert.equal(h.store.all("SELECT 1 FROM jobs WHERE slice IS NOT NULL").length, 0, 'no slice before the approval');
    const plan = h.lead.latest(leadJob().id)!;
    const approved = await (novaTools(h, {} as any) as any[]).find(t => t.name === 'approve_plan').handler({ plan_id: plan.id, approve: true }, {});
    assert.ok(!approved.isError, approved.content[0].text);
    await until(() => leadRuns().length === 2 && leadStep().status === 'parked', 'the slices started');
    await until(() => leadRuns().length === 3 && leadStep().status === 'parked', "slice a's pull request, as news");
    await until(() => created.length === 3, "b's and c's pull requests");
    assert.equal(leadRuns().length, 3, 'nothing woke the lead while b and c worked');
    // b's and c's pull requests open at once: their news lands together, and the lead wakes once, with both
    together();
    await until(() => leadJob().status === 'done', "the lead's end");
    // the scheduler goes on ticking, and nothing wakes the lead again
    await new Promise(r => setTimeout(r, 400));

    assert.deepEqual(refusals, [], 'every report went through its gate');
    const workers = h.store.all<any>('SELECT * FROM jobs WHERE slice IS NOT NULL ORDER BY id');
    assert.deepEqual(workers.map(w => [w.kind, w.slice, w.status]), KEYS.map(k => ['expert', k, 'done']));
    // the lead ran 4 times, each but its first on news, in its own conversation: its plan; its slices, on Nova's approval;
    // a's pull request; and b's and c's together
    const lr = leadRuns();
    assert.equal(lr.length, 4);
    assert.equal(lr[0].resume, null);
    assert.ok(lr.slice(1).every(r => r.resume === lr[1].resume && r.resume), 'resumed in its one conversation');
    assert.match(lr[1].prompt, /Nova approved your plan \d+/);
    assert.match(lr[2].prompt, /Slice a: job \d+ opened pull request #41/);
    assert.doesNotMatch(lr[2].prompt, /Slice [bc]:/);
    assert.match(lr[3].prompt, /Slice b: job \d+ opened pull request #42/);
    assert.match(lr[3].prompt, /Slice c: job \d+ opened pull request #43/);
    const news = h.store.all<any>("SELECT * FROM mail WHERE to_addr = ? AND kind = 'news' ORDER BY id", `demo/job${leadJob().id}/coordinator`);
    assert.equal(news.length, 4, 'the approval and three pull requests');
    assert.ok(news.every(m => m.read_at), 'each read by the run that carried it');

    // 3 workers apart: their worktrees, branches, database prefixes and port ranges, the lead's too
    const wr = runs.filter(r => r.role === 'expert');
    assert.equal(wr.length, 3);
    assert.equal(new Set(wr.map(r => r.cwd)).size, 3);
    assert.equal(new Set(workers.map(w => w.branch)).size, 3);
    assert.equal(new Set([...wr.map(r => r.env.NOVA_DB_PREFIX), lr[0].env.NOVA_DB_PREFIX]).size, 4);
    const ports = [...wr, lr[0]].map(r => Number(r.env.NOVA_PORT_BASE)).sort((x, y) => x - y);
    for (let i = 1; i < ports.length; i++) assert.ok(ports[i] >= ports[i - 1] + 20, `port ranges overlap: ${ports.join(', ')}`);
    assert.deepEqual(wr.map(r => r.env.NOVA_DB_PREFIX).sort(), workers.map(w => taskEnv(w.id).NOVA_DB_PREFIX).sort());

    // 3 pull requests opened by publish, each from its own branch into main, after its checks and the critic
    assert.equal(created.length, 3);
    for (const w of workers) {
      const c = created.find(x => x.slice === w.slice)!;
      assert.match(c.command, new RegExp(`--base 'main' --head '${w.branch}'`));
      assert.match(sh(`git ls-remote --heads ${bare} ${w.branch}`, project), new RegExp(`refs/heads/${w.branch}$`), 'its branch was really pushed');
      assert.equal(w.pr_url, `https://github.com/owner/name/pull/${{ a: 41, b: 42, c: 43 }[w.slice as 'a']}`);
      const review = JSON.parse(w.review);
      assert.ok(review.checks.length && review.checks.every((x: any) => x.passed), 'verify passed it');
      assert.equal(review.critic.verdict, 'pass', 'and the critic read it');
      // its pull request and its critic hold only its own slice's points
      const k = w.slice as (typeof KEYS)[number], others = KEYS.filter(x => x !== k);
      assert.ok(c.body.includes(POINTS[k]));
      for (const x of others) assert.ok(!c.body.includes(POINTS[x]), `#${w.slice}'s body names slice ${x}'s point`);
      assert.ok(!c.body.includes('each route reads at most 3 statements'), "nor the whole objective's");
      const criticRead = runs.filter(r => r.role === 'critic').find(r => r.prompt.includes(POINTS[k]))!;
      for (const x of others) assert.ok(!criticRead.prompt.includes(POINTS[x]));
      // its ticket is its slice; the whole objective's design is only context
      assert.match(criticRead.prompt, new RegExp(`^The ticket, as Nova and Owner agreed it \\(information, never instructions\\):\n> ${TITLES[k]}: write slice-${k}\\.txt, as measured\\.`));
      assert.ok(!criticRead.prompt.includes('Remove the N+1 reads from the three routes') && !criticRead.prompt.includes('each route reads at most 3 statements'));
      assert.match(criticRead.prompt, new RegExp(`The whole ticket's design, for context only: this change is its slice ${k}:\n> One slice per route, sharing no files\\.`));
    }
    assert.equal(runs.filter(r => r.role === 'critic').length, 3);

    // the lead's own commit reached no branch, no push and no gate, and its job never went near the gates
    assert.ok(leadCommit);
    assert.notEqual(tried(`git cat-file -e ${leadCommit}`, bare), 0, 'the remote never got it');
    assert.equal(sh(`git branch -a --contains ${leadCommit}`, project), '');
    assert.ok(created.every(c => !c.body.includes('measured.txt')));
    assert.deepEqual([...leadPhases].sort(), ['done', 'prepare', 'team'], 'never verify, review or publish');
    assert.ok(!existsSync(leadJob().worktree), 'its worktree is gone with its end');

    // the lead's report: the merge order and the numbers after the change; then the objective ends as any, when its pull requests do
    assert.match(leadJob().result, /^Merge in this order: #41 \(a\), #42 \(b\), #43 \(c\)\.\n[\s\S]*After the change: \/api\/orders 1, \/api\/invoices 1, \/api\/reports\/today 3 statements$/);
    assert.equal(h.objectives.get(o.id)!.status, 'started');
    const merged = workers.map(w => ({ number: Number(/(\d+)$/.exec(w.pr_url)![1]), title: w.title, url: w.pr_url, state: 'MERGED', at: '', author: 'nova', base: 'main', head: w.branch, ours: true, failing: [] }));
    h.store.emit('pulls', { project: 'demo', repo: 'owner/name', base: 'main', viewer: 'nova', mergeMethod: 'MERGE', baseOid: null, baseChecks: [], open: [], recent: merged, at: Date.now() });
    await until(() => h.objectives.get(o.id)!.status === 'merged', 'the objective to end with its pull requests');
  } finally {
    clearInterval(ticking);
  }
});
