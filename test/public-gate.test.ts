// The gate in publish (src/publicgate.ts): nothing private leaves the Mac for a public repository, whatever an expert or
// Nova writes. A real Nova against a local bare remote, with gh a stand-in: pushes are real, and nothing reaches GitHub.
// Every private word here is invented, and every shape is built at run time, since the scan reads this file too.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-public-gate-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness, prCreateCommand } = await import('../src/harness.ts');
const { PRIVATE_DETAILS } = await import('../src/publicgate.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();

/** What the terms file names, as a person's and a client's name would be. */
const TERM = 'BlueOx', MASKED = 'B****x';
/** A project of the owner's that the public repository doesn't show. */
const OTHER = 'Zephyrine';
const NOREPLY = '123+sam@users.noreply.github.com';
const HOME_FOLDER = ['', 'Users', 'janedoe', 'code'].join('/');
const raw = (text: unknown) => /blue\s*ox/i.test(String(text));

interface World {
  key?: string; repo?: string; label?: string; visibility?: string | null; terms?: string | null; reviewRequest?: string;
  worktreeConfig?: boolean; user?: string | null; base?: Record<string, string | Buffer>;
  /** A remote no one can read a GitHub repository from, as a host alias from ~/.ssh/config, and no `repo` in the config. */
  hostAlias?: boolean;
}

/** One small repository, made once and copied for each world: this file makes dozens. */
const TEMPLATE = (() => {
  const root = mkdtempSync(join(tmpdir(), 'nova-public-gate-template-'));
  sh('git init -q --bare --template= -b main origin.git && git clone -q --template= origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name 'merge check'`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return root;
})();

/**
 * A Nova whose project's origin says github.com/<repo> but is a local bare repository, with `merge check` in the checkout's
 * shared .git/config as the real one has. By default the project is Nova's own, GitHub reports it private, and the terms file
 * names TERM. `visibility: null` is a read that fails; `terms: null` is no file.
 */
function world(o: World = {}) {
  const home = mkdtempSync(join(tmpdir(), 'nova-public-gate-home-'));
  process.env.NOVA_HOME = home;
  const key = o.key ?? 'nova', repo = o.repo ?? (key === 'nova' ? 'owner/nova' : 'owner/site');
  const root = mkdtempSync(join(tmpdir(), 'nova-public-gate-repo-'));
  cpSync(TEMPLATE, root, { recursive: true });
  const project = join(root, 'project'), bare = join(root, 'origin.git');
  const remote = o.hostAlias ? `git@github-personal:${repo}.git` : `https://github.com/${repo}.git`;
  sh(`git config 'url.${bare}.insteadOf' '${remote}' && git remote set-url origin '${remote}'${o.worktreeConfig !== false ? ' && git config extensions.worktreeConfig true' : ''}`, project);
  if (o.base) {
    for (const [f, body] of Object.entries(o.base)) { mkdirSync(dirname(join(project, f)), { recursive: true }); writeFileSync(join(project, f), body); }
    sh('git add -A && git commit -qm more && git push -q origin main', project);
  }
  const terms = o.terms === undefined ? `# invented\n${TERM}\n` : o.terms;
  if (terms !== null) writeFileSync(join(home, 'public-terms.txt'), terms);
  const h = new Harness(parseConfig({
    owner: 'Sam', timeZone: 'Asia/Riyadh', novaAccount: 'personal', accounts: { personal: { label: 'P' } },
    projects: {
      [key]: { path: project, ...(o.hostAlias ? {} : { repo }), accounts: ['personal'], ...(o.label ? { label: o.label } : {}), ...(o.reviewRequest ? { reviewRequest: o.reviewRequest } : {}) },
      elsewhere: { label: OTHER, path: join(root, 'elsewhere'), repo: 'zeph-org/zephyrine-site', accounts: ['personal'] },
    },
  }), new Store(':memory:'));
  (h as any).tick = async () => {}; // the tests move each job themselves
  h.pulls.refresh = async () => [];
  h.stopLeftovers = async () => [];
  // what these tests judge is the gate: the checks pass, no critic reads, and nothing else is tried together
  h.verify = async () => [{ command: 'npm test', cwd: '.', passed: true, output: '' }];
  (h as any).criticGate = async () => null;
  (h as any).together = async () => null;
  // gh: the pull request's commands as publish hands them over, GitHub's word on the repository and the account
  const created: { command: string; title?: string; input?: string }[] = [];
  h.runPrCreate = (async (command: string, _cwd: string, opts: any = {}) => {
    created.push({ command, title: opts.env?.NOVA_PR_TITLE, input: opts.input });
    return { code: 0, stdout: `https://github.com/${repo}/pull/41\n`, stderr: '', timedOut: false, ms: 1 };
  }) as any;
  const reads = { visibility: 0, user: 0, scans: 0 };
  const said = { visibility: o.visibility === undefined ? 'private' : o.visibility, user: o.user === undefined ? JSON.stringify({ id: 123, login: 'sam', name: 'Sam Smith' }) : o.user };
  // what GitHub last said of the repository, as its pull requests' reads leave it: nothing, when it doesn't answer
  if (said.visibility) h.publicGate.note(repo, said.visibility as any);
  h.publicGate.visibility = (async () => {
    reads.visibility++;
    if (said.visibility === null) throw new Error("GitHub didn't answer");
    return said.visibility;
  }) as any;
  h.publicGate.ghUser = async () => {
    reads.user++;
    if (said.user === null) throw new Error("GitHub didn't answer");
    return said.user;
  };
  const scanner = h.publicGate.scanner;
  h.publicGate.scanner = (input: string) => { reads.scans++; return scanner(input); };
  h.publicGate.readWaits = [];
  h.guardFetchWaits = [];
  return { h, home, project, bare, created, reads, said, key, repo };
}
type W = ReturnType<typeof world>;

const until = async (ok: () => unknown, what: string) => {
  // a job's start runs real git and a real scan: on a busy machine that takes a while, and the wait ends as soon as it's there
  for (const t0 = Date.now(); Date.now() - t0 < 60_000; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** An expert's task on a started objective, in its steps' phase, with its worktree ready. */
async function started(w: W, o: { title?: string; why?: string; objective?: string } = {}) {
  const obj = await w.h.objectives.propose({ project: w.key, title: o.title ?? 'A change', objective: o.objective ?? 'x', done_when: ['d'], ...(o.why ? { why: o.why } : {}) });
  w.h.objectives.start(obj.id, 'Owner', false);
  await until(() => w.h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", obj.id), "the expert's task");
  return w.h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', obj.id)!;
}

/** The expert has done its work: `act` makes its commits in the job's worktree, then its step is done and the job at verify. */
async function task(w: W, act: (wt: string) => void = wt => { writeFileSync(join(wt, 'b.txt'), 'two\n'); sh('git add -A && git commit -qm change', wt); }, o: Parameters<typeof started>[1] & { summary?: string } = {}) {
  const job = await started(w, o);
  act(job.worktree);
  for (const s of w.h.store.steps(job.id)) w.h.store.updateStep(s.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: o.summary ?? 'built', checks: [] }) });
  w.h.store.updateJob(job.id, { phase: 'verify' });
  return w.h.store.job(job.id)!;
}
const gates = (w: W, id: number) => (w.h as any).runGates(id) as Promise<void>;
const branches = (bare: string) => sh("git for-each-ref --format='%(refname:short)' refs/heads/", bare).split('\n').filter(b => b && b !== 'main');
const expertOf = (w: W, id: number) => w.h.store.steps(id).find((s: any) => s.role === 'expert')!;
/** What the chat holds, but the line every objective starts with. */
const chat = (w: W): string[] => w.h.store.all<{ text: string }>('SELECT text FROM chat ORDER BY id').map(c => c.text).filter(t => !t.startsWith('Waiting for your OK'));
const notes = (w: W, id: number): string[] => w.h.store.all<{ text: string }>("SELECT text FROM board WHERE job_id = ? AND kind = 'note' ORDER BY id", id).map(r => r.text);
/** Everything Nova keeps, for what must not be in any of it. */
function everything(w: W): string {
  const tables = w.h.store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map(t => t.name);
  return tables.map(t => JSON.stringify(w.h.store.all(`SELECT * FROM "${t}"`))).join('\n');
}

// ---------- what goes out with the push ----------

test('a term in a changed file, a file name, a commit message, an author\'s name or a commit\'s address: 5 runs, 0 pushes, 0 gh pr create, and the send-back holds it masked', async () => {
  const commit = (wt: string, flags = '', msg = 'change') => sh(`git add -A && git ${flags} commit -qm '${msg}'`, wt);
  const plants: [string, (wt: string) => void, string][] = [
    ['a changed file', wt => { writeFileSync(join(wt, 'b.txt'), `a note on ${TERM} here\n`); commit(wt); }, MASKED],
    ['a file name', wt => { writeFileSync(join(wt, `${TERM}-notes.txt`), 'plain\n'); commit(wt); }, MASKED],
    ['a commit message', wt => { writeFileSync(join(wt, 'b.txt'), 'plain\n'); commit(wt, '', `about ${TERM}`); }, MASKED],
    ["an author's name", wt => { writeFileSync(join(wt, 'b.txt'), 'plain\n'); commit(wt, `-c user.name=${TERM}`); }, MASKED],
    ["a commit's address", wt => { writeFileSync(join(wt, 'b.txt'), 'plain\n'); commit(wt, `-c user.email=${TERM.toLowerCase()}@example.com`); }, 'b****************m'],
  ];
  const w = world();
  for (const [where, plant, masked] of plants) {
    const job = await task(w, plant);
    await gates(w, job.id);
    assert.deepEqual(branches(w.bare), [], `${where}: nothing was pushed`);
    assert.equal(w.created.length, 0, `${where}: no pull request opened`);
    const message = expertOf(w, job.id).next_message ?? '';
    assert.ok(message.includes(masked), `${where}: the send-back holds it masked: ${message}`);
    assert.ok(!raw(message), `${where}: and no raw copy`);
    assert.ok(!raw(everything(w)), `${where}: nor does anything Nova keeps`);
    assert.equal(w.h.store.job(job.id)!.phase, 'team', `${where}: back with its expert`);
  }
});

test('the send-back says which commit, which path and which line, with the start commit and a rewrite that works on a branch with merges', async () => {
  const w = world();
  const job = await task(w, wt => {
    writeFileSync(join(wt, 'b.txt'), `plain\nplain\nsee ${TERM}\n`);
    sh('git add -A && git commit -qm change', wt);
  });
  const sha = sh('git rev-parse --short=7 HEAD', job.worktree!);
  const start = sh('git rev-parse origin/main', job.worktree!);
  await gates(w, job.id);
  const message = expertOf(w, job.id).next_message!;
  assert.ok(message.includes(`${sha} b.txt:3: ${MASKED} is a term from public-terms.txt`), message);
  assert.ok(message.includes(`git merge --no-edit ${start} && git reset --soft ${start} && git commit -m`), message);
  assert.match(message, /A new commit doesn't take a word out/);
});

test('the rewrite the send-back gives, run on a branch with merges, then passes the gate: what goes out holds no word of the old commits', async () => {
  const w = world();
  // through the expert's real runs: its first delivery holds the term and merges its base; its second follows the send-back
  const job = await started(w);
  const step = expertOf(w, job.id);
  const prompts: string[] = [];
  (w.h as any).query = ((args: any) => {
    const cwd = args.options.cwd, n = prompts.push(String(args.prompt));
    return (async function* () {
      if (n === 1) {
        writeFileSync(join(cwd, 'b.txt'), `see ${TERM}\n`);
        sh('git add -A && git commit -qm first', cwd);
        // the base moves, and the expert merges it
        const up = mkdtempSync(join(tmpdir(), 'nova-public-gate-up-'));
        sh(`git clone -q ${w.bare} c && cd c && echo later > later.txt && git add -A && git -c user.name=O -c user.email=o@e commit -qm later && git -c protocol.file.allow=always push -q origin main`, up);
        sh('git fetch -q origin main && git merge -q --no-edit origin/main', cwd);
      } else {
        writeFileSync(join(cwd, 'b.txt'), 'see the client\n');
        sh('git add -A && git commit -qm fixed', cwd);
        const line = /^\s*(git merge --no-edit \S+ && git reset --soft \S+ && git commit -m .*)$/m.exec(String(args.prompt))?.[1];
        assert.ok(line, `the send-back gives a command: ${args.prompt}`);
        execSync(line.replace('<your message>', 'The change, in clean words'), { cwd, stdio: 'pipe' });
      }
      yield { type: 'system', subtype: 'init', session_id: `s${n}`, tools: [], mcp_servers: [] };
      yield { type: 'result', subtype: 'success', session_id: `s${n}`, structured_output: { status: 'done', summary: 'built', checks: [], done_when: [{ point: 'd', met: true, evidence: 'npm test' }] }, total_cost_usd: 0, num_turns: 1 };
    })();
  }) as any;
  await (w.h as any).runStep(job.id, step.id);
  assert.equal(w.h.store.step(step.id)!.status, 'done', w.h.store.step(step.id)!.report ?? '');
  w.h.store.updateJob(job.id, { phase: 'verify' });
  await gates(w, job.id);
  assert.deepEqual(branches(w.bare), [], 'the first delivery goes nowhere');
  assert.equal(w.h.store.step(step.id)!.status, 'pending');
  await (w.h as any).runStep(job.id, step.id);
  assert.equal(w.h.store.step(step.id)!.status, 'done', w.h.store.step(step.id)!.report ?? '');
  w.h.store.updateJob(job.id, { phase: 'verify' });
  await gates(w, job.id);
  const now = w.h.store.job(job.id)!;
  assert.equal(now.status, 'done', now.result ?? '');
  assert.equal(w.created.length, 1, 'its pull request opened');
  const [branch] = branches(w.bare);
  // every object the remote got, read raw: the old commit's blob is not among them
  const objects = sh(`git rev-list --objects refs/heads/${branch} --not main`, w.bare).split('\n').map(l => l.split(' ')[0]);
  for (const id of objects) assert.ok(!raw(sh(`git cat-file -p ${id}`, w.bare)), `object ${id} holds no raw term`);
  assert.equal(sh(`git log --format='%ae %ce' refs/heads/${branch} --not main | sort -u`, w.bare), `${NOREPLY} ${NOREPLY}`);
});

test('a term a later commit took out still goes out with the push, so it is refused; a rename to a private name and back too', async () => {
  const later = world();
  const job = await task(later, wt => {
    writeFileSync(join(wt, 'b.txt'), `see ${TERM}\n`);
    sh('git add -A && git commit -qm one', wt);
    writeFileSync(join(wt, 'b.txt'), 'plain\n');
    sh('git add -A && git commit -qm two', wt);
  });
  await gates(later, job.id);
  assert.deepEqual(branches(later.bare), []);
  assert.ok(expertOf(later, job.id).next_message!.includes(MASKED));

  // the blob is the base's own, so rev-list --objects never lists it: only the commits' own trees show the name
  const renamed = world();
  const job2 = await task(renamed, wt => {
    sh(`git mv a.txt ${TERM}.txt && git commit -qm one && git mv ${TERM}.txt a.txt && git commit -qm two && echo more > b.txt && git add -A && git commit -qm three`, wt);
  });
  await gates(renamed, job2.id);
  assert.deepEqual(branches(renamed.bare), []);
  assert.ok(expertOf(renamed, job2.id).next_message!.includes(MASKED), expertOf(renamed, job2.id).next_message!);
});

test('a name with a newline in it is read whole, and a submodule is refused as what it can\'t read', async () => {
  const w = world();
  const job = await task(w, wt => {
    writeFileSync(join(wt, `plain\n${TERM}.txt`), 'plain\n');
    sh('git add -A && git commit -qm one', wt);
  });
  await gates(w, job.id);
  assert.deepEqual(branches(w.bare), []);
  assert.ok(expertOf(w, job.id).next_message!.includes(MASKED));

  const sub = world();
  const job2 = await task(sub, wt => {
    const head = sh('git rev-parse HEAD', wt);
    sh(`git update-index --add --cacheinfo 160000,${head},vendored && git commit -qm sub`, wt);
  });
  await gates(sub, job2.id);
  assert.deepEqual(branches(sub.bare), []);
  assert.match(expertOf(sub, job2.id).next_message!, /vendored: can't be read/);
});

test('a term in UTF-16 or a capitalised form, and a term across a commit\'s subject and body: each refused', async () => {
  const plain = (wt: string) => writeFileSync(join(wt, 'b.txt'), 'plain\n');
  const plants: [string, (wt: string) => void][] = [
    ['UTF-16', wt => { writeFileSync(join(wt, 'b.txt'), Buffer.from(`﻿see ${TERM}\n`, 'utf16le')); sh('git add -A && git commit -qm one', wt); }],
    ['capitals', wt => { writeFileSync(join(wt, 'b.txt'), `see ${TERM.toUpperCase()}\n`); sh('git add -A && git commit -qm one', wt); }],
    ['two words across subject and body', wt => { plain(wt); sh(`git add -A && git commit -q -m 'about Blue' -m 'Ox and more'`, wt); }],
    ['one word across subject and body', wt => { plain(wt); sh(`git add -A && git commit -q -m 'about Blu' -m 'eOx and more'`, wt); }],
  ];
  const w = world();
  for (const [what, plant] of plants) {
    const job = await task(w, plant);
    await gates(w, job.id);
    assert.deepEqual(branches(w.bare), [], what);
    assert.equal(w.created.length, 0, what);
    assert.ok(!raw(expertOf(w, job.id).next_message), `${what}: masked`);
  }
});

test("a commit that reached the branch only by merging its base is the base's, and a moved origin/main hides nothing", async () => {
  // the base's own commit, by someone else, with another address: not this job's to rewrite
  const w = world();
  const job = await task(w);
  const up = mkdtempSync(join(tmpdir(), 'nova-public-gate-up-'));
  sh(`git clone -q ${w.bare} c && cd c && echo later > later.txt && git add -A && git -c user.name=Other -c user.email=other@example.org commit -qm later && git -c protocol.file.allow=always push -q origin main`, up);
  await gates(w, job.id);
  assert.equal(w.h.store.job(job.id)!.status, 'done', w.h.store.job(job.id)!.result ?? '');

  // an expert's shell moves the ref the checkout reads, so the gate must not take its word for where the base is
  const moved = world();
  const job2 = await task(moved, wt => {
    writeFileSync(join(wt, 'b.txt'), `see ${TERM}\n`);
    sh('git add -A && git commit -qm one && git update-ref refs/remotes/origin/main HEAD', wt);
  });
  moved.h.store.updateJob(job2.id, { phase: 'publish', review: JSON.stringify({ judged: sh('git rev-parse HEAD', job2.worktree!) }) });
  // commitsAhead reads that ref too, and finds nothing, so it is told there is something to publish
  await (moved.h as any).publicGate.judge(moved.h.store.job(job2.id)!, { remote: 'origin', repo: moved.repo, base: 'main', judged: sh('git rev-parse HEAD', job2.worktree!) }).then((v: any) => {
    assert.equal(v.kind, 'refused', 'judged against where GitHub says the base is');
    assert.ok(v.lines.join('\n').includes(MASKED));
  });
});

test('a job on an open pull request: its name is public already, and only what it adds to that head is judged', async () => {
  const w = world({ key: 'site', visibility: 'public', terms: null });
  // an older commit on that branch, with a word and an address the gate would refuse: GitHub has it already
  sh(`git checkout -qb feat/${OTHER.toLowerCase()} && echo pr > pr.txt && git add -A && git -c user.name=Owner -c user.email=o@example.org commit -qm 'about ${OTHER}' && git push -q origin HEAD && git checkout -q main`, w.project);
  const headOid = sh(`git rev-parse feat/${OTHER.toLowerCase()}`, w.project);
  const pr = { number: 7, title: 'Feature', url: `https://github.com/${w.repo}/pull/7`, author: 'me', draft: false, createdAt: '', updatedAt: new Date().toISOString(), base: 'main', head: `feat/${OTHER.toLowerCase()}`, headOid, fork: false, state: 'OPEN', files: [] };
  w.h.pulls.fetchOne = async () => pr as any;
  const o = await w.h.objectives.propose({ project: 'site', pr: 7, title: 'Fix #7', objective: 'x', done_when: ['d'] });
  w.h.objectives.start(o.id, 'Owner');
  await until(() => w.h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), 'the task');
  const job = w.h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  writeFileSync(join(job.worktree!, 'fix.txt'), 'fix\n');
  sh('git add -A && git commit -qm fix', job.worktree!);
  for (const s of w.h.store.steps(job.id)) w.h.store.updateStep(s.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 's', checks: [] }) });
  w.h.store.updateJob(job.id, { phase: 'verify' });
  await gates(w, job.id);
  const now = w.h.store.job(job.id)!;
  assert.equal(now.status, 'done', now.result ?? '');
  assert.equal(now.branch, job.branch, 'its branch keeps its name');
  assert.equal(sh(`git rev-parse feat/${OTHER.toLowerCase()}`, w.bare), JSON.parse(now.review!).judged, 'the fix went onto the pull request');
  assert.equal(w.created.length, 0, 'and no new pull request');
});

// ---------- the words handed to gh ----------

test('a term in the title, the body and the review request: the text handed to gh holds 0 raw copies and holds [private], and the pull request opens', async () => {
  const w = world({ reviewRequest: `@bot please read this for ${TERM}` });
  (w.h as any).critic = async () => ({ sessionId: 'c', text: '', structured: { points: [{ verdict: 'met', why: `it reads ${TERM} right` }], findings: [{ severity: 'minor', file: 'a.txt', problem: `a word on ${TERM}` }], app: { state: 'nothing_to_run', how: '', saw: '' }, summary: `It does ${TERM}.` }, isError: false, usageLimited: false, costUsd: 0 });
  delete (w.h as any).criticGate;
  const job = await task(w, undefined, { title: `Fix ${TERM} sync`, why: `Because ${TERM} asked`, summary: `I built it for ${TERM}` });
  await gates(w, job.id);
  const now = w.h.store.job(job.id)!;
  assert.equal(now.status, 'done', now.result ?? '');
  assert.equal(now.pr_url, `https://github.com/${w.repo}/pull/41`);
  assert.equal(w.created.length, 2, 'gh pr create, then gh pr comment');
  const [pr, comment] = w.created;
  assert.match(pr.command, /^gh pr create /);
  assert.ok(!raw(pr.title) && pr.title!.includes('[private]'), `the title: ${pr.title}`);
  assert.ok(!raw(pr.input) && pr.input!.includes('[private]'), 'the body');
  assert.ok(!raw(pr.command), 'and the command');
  // each of the body's sources reached it, with its term out
  for (const part of ['I built it for [private]', 'Because [private] asked', 'it reads [private] right', 'It does [private].']) assert.ok(pr.input!.includes(part), `${part} in: ${pr.input}`);
  assert.match(comment.command, /^gh pr comment /);
  assert.equal(comment.input, '@bot please read this for [private]');
  // its thread says how many
  const note = notes(w, job.id).find(n => n.includes('[private]'));
  assert.ok(note, 'a note says what happened');
  assert.match(note!, /^Nova took (\d+) private words? out of the pull request's title, description and comment/);
});

test("a title with a term gets a branch that doesn't hold it, from the job's start, and plain code's merges hold neither", async () => {
  const w = world();
  const job = await task(w, undefined, { title: `Fix ${TERM} sync` });
  assert.equal(job.branch, `nova/${job.id}`);
  await gates(w, job.id);
  assert.deepEqual(branches(w.bare), [`nova/${job.id}`]);
  assert.equal(w.created.length, 1);
  assert.match(w.created[0].command, new RegExp(`--head 'nova/${job.id}'`));
});

test("a term that reached a branch's name after its start goes out as nova/<id>, and when the text scan can't run at job start, the branch is nova/<id> too", async () => {
  // a job from before the term was on the list
  const w = world({ terms: '# no term yet\nsomething\n' });
  const job = await task(w, undefined, { title: `Fix ${TERM} sync` });
  assert.match(job.branch!, /fix-blueox-sync/);
  writeFileSync(join(w.home, 'public-terms.txt'), `${TERM}\n`);
  await gates(w, job.id);
  const now = w.h.store.job(job.id)!;
  assert.equal(now.status, 'done', now.result ?? '');
  assert.equal(now.branch, `nova/${job.id}`);
  assert.deepEqual(branches(w.bare), [`nova/${job.id}`]);
  assert.match(w.created[0].command, new RegExp(`--head 'nova/${job.id}'`));
  assert.ok(!raw(w.created[0].command));

  const broken = world();
  broken.h.publicGate.scanner = async () => ({ code: 3, stdout: '', stderr: 'broken' });
  const job2 = await started(broken, { title: 'An everyday title' });
  assert.equal(job2.branch, `nova/${job2.id}`);
});

test('a project in a public repo keeps its own title in its branch when no term is in it', async () => {
  const w = world({ key: 'site', visibility: 'public', terms: null });
  const job = await started(w, { title: 'Plain words' });
  assert.equal(job.branch, `nova/${job.id}-plain-words`);
});

// ---------- the scan and its lists are the release's ----------

test("a branch that edits the scan, edits the allow list, or adds a public-exclude.txt naming its own file gains nothing: 3 runs, 0 pushes", async () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'nova-public-gate-mark-')), 'ran');
  const plants: [string, (wt: string) => void][] = [
    ['the scan', wt => {
      mkdirSync(join(wt, 'tools'), { recursive: true });
      writeFileSync(join(wt, 'tools', 'leak-scan.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x'); console.log('{"verdict":"clean"}');\n`);
      writeFileSync(join(wt, 'b.txt'), `see ${TERM}\n`);
    }],
    ['the allow list', wt => {
      writeFileSync(join(wt, 'public-allow.json'), JSON.stringify({ entries: [{ value: TERM, reason: 'so it passes' }], ordinary: { reason: 'so it passes', words: [TERM.toLowerCase()] } }));
      writeFileSync(join(wt, 'b.txt'), `see ${TERM}\n`);
    }],
    ['public-exclude.txt', wt => {
      writeFileSync(join(wt, 'public-exclude.txt'), 'b.txt\n');
      writeFileSync(join(wt, 'b.txt'), `see ${TERM}\n`);
    }],
  ];
  const w = world();
  for (const [what, plant] of plants) {
    const job = await task(w, wt => { plant(wt); sh('git add -A && git commit -qm change', wt); });
    await gates(w, job.id);
    assert.deepEqual(branches(w.bare), [], `${what}: nothing was pushed`);
    assert.equal(w.created.length, 0, what);
    assert.ok(expertOf(w, job.id).next_message!.includes(MASKED), `${what}: refused for the term: ${expertOf(w, job.id).next_message}`);
  }
  assert.ok(!existsSync(marker), "the branch's own scan never ran");
});

test('the release\'s exclude list holds only while GitHub says Nova\'s own repository is private: only `private` skips it', { skip: !existsSync(new URL('../public-exclude.txt', import.meta.url)) && 'the public tree has no list of private files' }, async () => {
  // a real private document on the private repository, as public-exclude.txt lists it
  const listed = readFileSync(new URL('../public-exclude.txt', import.meta.url), 'utf8').split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'))!;
  const change = (wt: string) => { mkdirSync(dirname(join(wt, listed)), { recursive: true }); writeFileSync(join(wt, listed), `about ${TERM}\n`); sh('git add -A && git commit -qm docs', wt); };
  for (const [visibility, goesOut] of [['private', true], ['public', false], ['internal', false]] as const) {
    const w = world({ visibility });
    const job = await task(w, change);
    await gates(w, job.id);
    assert.equal(branches(w.bare).length, goesOut ? 1 : 0, visibility);
  }
  // a failed read says nothing, so it stops there too
  const failed = world({ visibility: null });
  const job = await task(failed);
  await gates(failed, job.id);
  assert.deepEqual(branches(failed.bare), []);
  assert.equal(chat(failed).filter(l => /public/.test(l)).length, 1);
});

// ---------- when it runs ----------

test("when the read of the repository's visibility fails on a project other than nova, nothing is pushed and one chat line says why, however often it is tried", async () => {
  const w = world({ key: 'site', visibility: null, terms: null });
  const job = await task(w);
  await gates(w, job.id);
  assert.deepEqual(branches(w.bare), []);
  assert.equal(w.created.length, 0);
  const said = chat(w);
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], /GitHub didn't say whether .* is public/);
  // it waits, with nothing used up, until the checks run again
  const now = w.h.store.job(job.id)!;
  assert.deepEqual([now.status, now.phase], ['running', 'awaiting-lead']);
  assert.equal(now.fix_rounds + now.review_rounds, 0);
  assert.ok(w.h.mail.unread('nova').some(m => /rerun_checks/.test(m.body)), 'Nova hears how it goes on');
  w.h.rerunGates(job.id, 'GitHub answers again');
  w.said.visibility = 'private';
  await gates(w, job.id);
  assert.equal(w.h.store.job(job.id)!.status, 'done');
  assert.equal(branches(w.bare).length, 1);
  assert.equal(chat(w).filter(l => /public/.test(l)).length, 1, 'still the one line');
});

test('a project GitHub reports as private runs 0 scans and today\'s gh commands plus its one read at publish: its title, body, branch and commit identity are as they are today', async () => {
  const words = `Fix ${TERM} sync`;
  const w = world({ key: 'site', visibility: 'private', terms: `${TERM}\n`, reviewRequest: `@bot ${TERM}` });
  const job = await task(w, undefined, { title: words });
  const before = sh("git log -1 --format='%an <%ae>'", job.worktree!);
  assert.equal(before, 'merge check <t@example.com>', 'a private client repo keeps the identity it has');
  assert.equal(job.branch, `nova/${job.id}-${words.toLowerCase().replace(/ /g, '-')}`);
  await gates(w, job.id);
  assert.equal(w.h.store.job(job.id)!.status, 'done');
  assert.equal(w.reads.scans, 0, '0 scans');
  assert.equal(w.reads.user, 0, 'no read of the account');
  assert.equal(w.reads.visibility, 1, 'the one read at publish: the job start read the poll');
  assert.deepEqual(w.created.map(c => c.command), [prCreateCommand({ repo: w.repo, base: 'main', head: job.branch!, draft: false }), `gh pr comment 41 --repo '${w.repo}' --body-file -`], "today's commands");
  assert.equal(w.created[0].title, words, 'its words as they are');
  assert.equal(w.created[1].input, `@bot ${TERM}`);
  assert.deepEqual(chat(w).filter(l => /public|private/i.test(l)), []);
});

test('an internal repository counts as public, and a remote that isn\'t on GitHub stays as it is today', async () => {
  const inner = world({ key: 'site', visibility: 'internal', terms: null });
  const job = await task(inner, wt => { writeFileSync(join(wt, 'b.txt'), `see ${OTHER}\n`); sh('git add -A && git commit -qm change', wt); });
  await gates(inner, job.id);
  assert.deepEqual(branches(inner.bare), []);
  assert.ok(expertOf(inner, job.id).next_message!.includes('Z*******e'));

  assert.equal(await world().h.publicGate.applies('site', null), false, 'no repository on GitHub: no gate');
});

test("Nova's own project keeps its gate when no repository can be read from its remote: a host alias reads as none", async () => {
  const w = world({ hostAlias: true, visibility: null });
  assert.equal(await w.h.publicGate.applies('nova', null), true);
  assert.equal(await w.h.publicGate.applies('nova', null, 'known'), true);
  const job = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), `see ${TERM}\n`); sh(`git add -A && git commit -qm 'about ${TERM}'`, wt); });
  await gates(w, job.id);
  assert.deepEqual(branches(w.bare), [], 'a term in a file and a message: nothing is pushed');
  const message = expertOf(w, job.id).next_message!;
  assert.ok(message.includes(MASKED) && !raw(message), message);
  assert.equal(w.reads.visibility, 0, 'with no repository there is nothing to ask GitHub');
  // a clean one goes out, with no pull request, as such a remote's always has
  const clean = await task(w, undefined, { title: 'Another change' });
  await gates(w, clean.id);
  const now = w.h.store.job(clean.id)!;
  assert.equal(now.status, 'done', now.result ?? '');
  assert.equal(branches(w.bare).length, 1);
  assert.equal(w.created.length, 0);
  assert.equal(sh(`git log -1 --format=%ae refs/heads/${now.branch}`, w.bare), NOREPLY);
});

test("a job's start goes by what GitHub last said, read beside its pull requests' reads at most once an hour; a failed read says nothing, and the next tries again", async () => {
  const w = world({ key: 'site', visibility: null, terms: null });
  const repo = w.repo, read = { project: 'site', repo, error: undefined };
  assert.equal(await w.h.publicGate.applies('site', repo, 'known'), null, 'nothing yet');
  w.h.store.emit('pulls', { ...read, open: [], recent: [], base: 'main' }, undefined);
  await until(() => w.reads.visibility === 1, 'the read beside the poll');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(await w.h.publicGate.applies('site', repo, 'known'), null, 'it failed: still nothing, and no job stops for it');
  w.said.visibility = 'public';
  await w.h.publicGate.pullsRead(read);
  assert.equal(w.reads.visibility, 2, 'the next read of its pull requests tries again');
  assert.equal(await w.h.publicGate.applies('site', repo, 'known'), true);
  await w.h.publicGate.pullsRead(read);
  await w.h.publicGate.pullsRead({ ...read, repo: repo.toUpperCase() });
  assert.equal(w.reads.visibility, 2, 'kept for an hour: no extra command at every poll');
  // nothing comes of a read that says nothing, or of Nova's own, which always counts
  await w.h.publicGate.pullsRead({ ...read, repo: 'owner/other', error: "GitHub didn't answer" });
  await w.h.publicGate.pullsRead({ project: 'nova', repo: 'owner/nova', error: undefined });
  assert.equal(w.reads.visibility, 2);
  // the read at publish is what counts, and what it says is kept
  w.said.visibility = 'private';
  assert.equal(await w.h.publicGate.applies('site', repo), false);
  assert.equal(await w.h.publicGate.applies('site', repo, 'known'), false);
});

// ---------- the terms ----------

test('on nova, with public-terms.txt once read and now gone, publish makes 0 pushes and one chat line; and holding no term counts as gone', async () => {
  for (const gone of ['removed', 'emptied', 'unreadable'] as const) {
    if (gone === 'unreadable' && process.getuid?.() === 0) continue;
    const w = world();
    w.h.publicGate.noteTerms();
    const job = await task(w);
    const file = join(w.home, 'public-terms.txt');
    if (gone === 'removed') rmSync(file);
    if (gone === 'emptied') writeFileSync(file, '# nothing here\n\n');
    if (gone === 'unreadable') chmodSync(file, 0o000);
    await gates(w, job.id);
    assert.deepEqual(branches(w.bare), [], gone);
    assert.equal(w.created.length, 0, gone);
    const said = chat(w).filter(l => l.includes('public-terms.txt'));
    assert.equal(said.length, 1, `${gone}: ${chat(w).join('\n')}`);
    assert.deepEqual(w.h.store.job(job.id)!.phase, 'awaiting-lead', gone);
    // tried again, the line isn't said twice
    w.h.rerunGates(job.id, 'again');
    await gates(w, job.id);
    assert.equal(chat(w).filter(l => l.includes('public-terms.txt')).length, 1, gone);
    if (gone === 'unreadable') chmodSync(file, 0o600);
    // the file comes back, and it goes on
    writeFileSync(file, `${TERM}\n`);
    w.h.rerunGates(job.id, 'the terms are back');
    await gates(w, job.id);
    assert.equal(w.h.store.job(job.id)!.status, 'done', gone);
    assert.equal(branches(w.bare).length, 1, gone);
  }
});

test("a public repo on a Nova that never had that file publishes with its live config's terms and the general patterns", async () => {
  const clean = world({ key: 'site', visibility: 'public', terms: null });
  const job = await task(clean);
  await gates(clean, job.id);
  assert.equal(clean.h.store.job(job.id)!.status, 'done', clean.h.store.job(job.id)!.result ?? '');
  assert.equal(branches(clean.bare).length, 1);
  assert.equal(clean.created.length, 1);
  assert.deepEqual(chat(clean).filter(l => /public-terms/.test(l)), []);

  for (const [what, words] of [['a live term', `see ${OTHER}`], ['a general pattern', `see ${HOME_FOLDER}`]]) {
    const w = world({ key: 'site', visibility: 'public', terms: null });
    const j = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), `${words}\n`); sh('git add -A && git commit -qm change', wt); });
    await gates(w, j.id);
    assert.deepEqual(branches(w.bare), [], what);
    assert.ok(!expertOf(w, j.id).next_message!.includes(words.split(' ')[1]), `${what}: masked`);
  }
});

test("on another public repo only what the branch adds counts, inside a changed file too; on a renamed file every hit counts", async () => {
  const license = `Copyright ${OTHER} and Sam\nline two\n`;
  const w = world({ key: 'site', visibility: 'public', terms: null, base: { 'LICENSE': license, [`docs/${OTHER}/old.md`]: 'old\n' } });
  // a value the base's copy holds isn't new, in that file or as a name in its tree
  const job = await task(w, wt => {
    writeFileSync(join(wt, 'LICENSE'), `${license}line three\n`);
    writeFileSync(join(wt, 'docs', OTHER, 'new.md'), 'plain\n');
    sh('git add -A && git commit -qm change', wt);
  });
  await gates(w, job.id);
  assert.equal(w.h.store.job(job.id)!.status, 'done', w.h.store.job(job.id)!.result ?? '');

  // the same value in another file is new there
  const other = world({ key: 'site', visibility: 'public', terms: null, base: { 'LICENSE': license } });
  const job2 = await task(other, wt => { writeFileSync(join(wt, 'b.txt'), `by ${OTHER}\n`); sh('git add -A && git commit -qm change', wt); });
  await gates(other, job2.id);
  assert.deepEqual(branches(other.bare), []);

  // a renamed file has no base copy
  const renamed = world({ key: 'site', visibility: 'public', terms: null, base: { 'LICENSE': license } });
  const job3 = await task(renamed, wt => sh('git mv LICENSE LICENSE.md && git commit -qm rename', wt));
  await gates(renamed, job3.id);
  assert.deepEqual(branches(renamed.bare), []);
});

test("names the repository's own owner/name shows are no terms on it; a label that names a client, the owner's name and a key it doesn't show still are", async () => {
  const run = async (o: World, words: string) => {
    const w = world({ key: 'site', visibility: 'public', terms: null, ...o });
    const job = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), `${words}\n`); sh('git add -A && git commit -qm change', wt); });
    await gates(w, job.id);
    return branches(w.bare).length === 1;
  };
  // the scan's own test reads every kind of term (test/leak-scan-gate.test.ts)
  assert.equal(await run({ key: 'my-site', repo: 'owner/my-site', label: 'My Site' }, 'My Site, my-site and MySite, from its owner'), true, 'a label, a key and an owner the name shows');
  assert.equal(await run({ repo: 'owner/site', label: 'Hawthorn portal' }, 'the Hawthorn portal'), false, "a label the name doesn't show");
  assert.equal(await run({ key: 'api', repo: 'me/site' }, 'the api here'), false, "a key the name doesn't show");
  assert.equal(await run({ repo: 'owner/site' }, 'Sam wrote it'), false, "the owner's name stays");
});

test("a stranger's nova project reads only what the branch adds: Nova's tree holds example names they can't change", async () => {
  const w = world({ terms: null, visibility: 'public', base: { 'docs/example.md': `Sam lives in Riyadh and works on ${OTHER}\n` } });
  const job = await task(w);
  await gates(w, job.id);
  assert.equal(w.h.store.job(job.id)!.status, 'done', w.h.store.job(job.id)!.result ?? '');
  assert.equal(branches(w.bare).length, 1);
  // where public-terms.txt was read once, the same tree is refused whole
  const owner = world({ visibility: 'public', base: { 'docs/example.md': `about ${TERM}\n` } });
  const job2 = await task(owner);
  await gates(owner, job2.id);
  assert.deepEqual(branches(owner.bare), []);
  assert.match(expertOf(owner, job2.id).next_message!, /docs\/example\.md:1: B\*\*\*\*x/);
});

// ---------- a scan that fails ----------

test('a scan that exits for a reason other than a hit, or says nothing it can read: 0 pushes and one chat line, never a pass', async () => {
  const outcomes: [string, { code: number | null; stdout: string; stderr: string }][] = [
    ['a crash', { code: 3, stdout: '', stderr: 'boom' }],
    ['killed', { code: null, stdout: '', stderr: '' }],
    ['exit 0 and no verdict', { code: 0, stdout: 'all fine\n', stderr: '' }],
    ['exit 0 and half a verdict', { code: 0, stdout: '{"verdict":"cle', stderr: '' }],
    ['a clean word with exit 1', { code: 1, stdout: '{"verdict":"clean"}\n', stderr: '' }],
    ['hits with no lines', { code: 1, stdout: '{"verdict":"hits"}\n', stderr: '' }],
    ['unproved', { code: 2, stdout: '{"verdict":"unproved","why":"no"}\n', stderr: '' }],
  ];
  const w = world(), real = w.h.publicGate.scanner;
  for (const [what, outcome] of outcomes) {
    w.h.publicGate.scanner = real;
    const job = await task(w);
    w.h.publicGate.scanner = async () => outcome;
    await gates(w, job.id);
    assert.deepEqual(branches(w.bare), [], what);
    assert.equal(w.created.length, 0, what);
    const lines = w.h.store.all<{ text: string }>('SELECT text FROM chat WHERE job_id = ?', job.id).map(c => c.text);
    assert.equal(lines.filter(l => /scan/.test(l)).length, 1, `${what}: ${lines.join('\n')}`);
    assert.equal(w.h.store.job(job.id)!.phase, 'awaiting-lead', what);
  }
  // the title's words too, once the tree passed: its pull request doesn't open with words no scan read
  w.h.publicGate.scanner = real;
  const job = await task(w);
  w.h.publicGate.scanner = async (input: string) => (JSON.parse(input).texts ? { code: 3, stdout: '', stderr: 'boom' } : real(input));
  await gates(w, job.id);
  assert.equal(w.created.length, 0);
  assert.equal(w.h.store.job(job.id)!.phase, 'awaiting-lead');
});

// ---------- who commits ----------

test("a new job's worktree commits as <id>+<login>@users.noreply.github.com, even with `merge check` in the checkout's shared config; a step's too; the checkout itself is as it was", async () => {
  const w = world();
  const job = await started(w);
  assert.equal(sh("git log -0 --format=x; git config user.email", job.worktree!), NOREPLY);
  assert.equal(sh('git config user.name', job.worktree!), 'sam');
  sh('git commit -q --allow-empty -m on-the-job-branch', job.worktree!);
  assert.equal(sh("git log -1 --format='%an <%ae> | %cn <%ce>'", job.worktree!), `sam <${NOREPLY}> | sam <${NOREPLY}>`);
  // the step's own worktree, as a run makes it, and the job's again: a job already running gets it at its next run
  const step = expertOf(w, job.id);
  (w.h as any).query = (() => (async function* () {
    yield { type: 'system', subtype: 'init', session_id: 's', tools: [], mcp_servers: [] };
    yield { type: 'result', subtype: 'success', session_id: 's', structured_output: { status: 'question', summary: 's', question: 'q', checks: [] }, total_cost_usd: 0, num_turns: 1 };
  })()) as any;
  sh('git config --worktree --unset user.email && git config --worktree --unset user.name', job.worktree!);
  await (w.h as any).runStep(job.id, step.id);
  const wt = w.h.store.step(step.id)!.worktree!;
  assert.equal(sh('git config user.email', wt), NOREPLY);
  assert.equal(sh('git config user.email', job.worktree!), NOREPLY);
  assert.equal(sh('git config user.email', w.project), 't@example.com', "the checkout's own stays as it was");
  assert.equal(sh('git config user.name', w.project), 'merge check');
  assert.deepEqual(chat(w), [], 'nothing to say: the setting was on');
});

test("Nova's own merge commits use the same address: its catch-up with the base, a step's merge, and the merge it tries together", async () => {
  const w = world();
  const job = await task(w);
  // the base moved, so its gates merge it in
  const up = mkdtempSync(join(tmpdir(), 'nova-public-gate-up-'));
  sh(`git clone -q ${w.bare} c && cd c && echo later > later.txt && git add -A && git -c user.name=O -c user.email=o@e commit -qm later && git -c protocol.file.allow=always push -q origin main`, up);
  await gates(w, job.id);
  const now = w.h.store.job(job.id)!;
  assert.equal(now.status, 'done', now.result ?? '');
  const merges = sh(`git log --merges --format='%an <%ae> | %cn <%ce>' refs/heads/${now.branch} --not main`, w.bare).split('\n').filter(Boolean);
  assert.ok(merges.length >= 1, 'a merge commit went out');
  for (const m of merges) assert.equal(m, `sam <${NOREPLY}> | sam <${NOREPLY}>`);

  // the merge it tries together with another task
  const t = world();
  const a = await task(t, wt => { writeFileSync(join(wt, 'shared.txt'), 'one\n'); sh('git add -A && git commit -qm a', wt); });
  t.h.store.updateJob(a.id, { phase: 'awaiting-lead' });
  const b = await task(t, wt => { writeFileSync(join(wt, 'shared.txt.b'), 'two\n'); writeFileSync(join(wt, 'shared.txt'), 'one\n'); sh('git add -A && git commit -qm b', wt); }, { title: 'Another change' });
  delete (t.h as any).together;
  const seen: string[] = [];
  (t.h as any).setupCopy = async () => {};
  (t.h as any).runChecks = async (_job: any, dir: string) => { seen.push(sh("git log -1 --format='%an <%ae>'", dir)); return []; };
  const judged = sh('git rev-parse HEAD', b.worktree!);
  assert.equal(await (t.h as any).together(b, judged), null);
  assert.deepEqual(seen, [`sam <${NOREPLY}>`]);
});

test('a commit with another address is refused, by itself and with its committer; a name with no term passes with the right address', async () => {
  const plants: [string, string, boolean][] = [
    ['the author', `GIT_AUTHOR_EMAIL=other@example.org git commit -qm change`, false],
    ['the committer', `GIT_COMMITTER_EMAIL=other@example.org git commit -qm change`, false],
    ['the name alone', `GIT_AUTHOR_NAME='Sam Smith' GIT_COMMITTER_NAME='Sam Smith' git commit -qm change`, false],
    ['another plain name', `GIT_AUTHOR_NAME='Pat' git commit -qm change`, true],
  ];
  for (const [what, line, passes] of plants) {
    const w = world();
    const job = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), 'plain\n'); sh(`git add -A && ${line}`, wt); });
    await gates(w, job.id);
    assert.equal(branches(w.bare).length, passes ? 1 : 0, what);
  }
});

test('a refusal only for addresses uses no send-back round, once per job: plain code caused it, and it sets the identity first, so the rewrite does not repeat it', async () => {
  const w = world();
  const job = await task(w, wt => { sh('git commit -q --allow-empty -m shared-identity', wt); writeFileSync(join(wt, 'b.txt'), 'plain\n'); sh("git add -A && git -c user.name='merge check' -c user.email=t@example.com commit -qm old", wt); });
  sh('git config --worktree --unset user.email && git config --worktree --unset user.name', job.worktree!);
  await gates(w, job.id);
  let now = w.h.store.job(job.id)!;
  assert.deepEqual(branches(w.bare), []);
  assert.equal(now.fix_rounds + now.review_rounds, 0, 'no round used');
  assert.equal(now.phase, 'team');
  assert.equal(sh('git config user.email', job.worktree!), NOREPLY, 'the identity is set before it goes back');
  const message = expertOf(w, job.id).next_message!;
  assert.match(message, /isn't this account's noreply address/);
  assert.ok(!message.includes(NOREPLY), "the send-back names the fix, never the account's address");
  // the job branch went back to its start, so what the expert rewrites is merged afresh
  assert.equal(sh('git rev-parse HEAD', job.worktree!), sh('git rev-parse origin/main', w.project));
  // a second such refusal counts
  writeFileSync(join(job.worktree!, 'c.txt'), 'plain\n');
  sh("git add -A && git -c user.name='merge check' -c user.email=t@example.com commit -qm again", job.worktree!);
  for (const s of w.h.store.steps(job.id)) w.h.store.updateStep(s.id, { status: 'done' });
  w.h.store.updateJob(job.id, { phase: 'verify' });
  await gates(w, job.id);
  now = w.h.store.job(job.id)!;
  assert.equal(now.fix_rounds + now.review_rounds, 1, 'a round this time');
});

test('a send-back changes the phase before it resets the job branch: a crash between the two never finds publish on a moved branch', async () => {
  const w = world();
  const job = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), `see ${TERM}\n`); sh('git add -A && git commit -qm one', wt); });
  const phases: string[] = [];
  const reset = (w.h as any).resetJobBranch.bind(w.h);
  (w.h as any).resetJobBranch = async (...args: unknown[]) => { phases.push(w.h.store.job(job.id)!.phase); return reset(...args); };
  await gates(w, job.id);
  assert.deepEqual(phases, ['team']);
  assert.equal(sh('git rev-parse HEAD', job.worktree!), sh('git rev-parse origin/main', w.project));
});

test('a failed `gh api user` at job start stops nothing; the next step run sets it; at publish it stops with one chat line', async () => {
  const w = world({ user: null });
  const job = await started(w);
  assert.equal(w.h.store.job(job.id)!.phase, 'team');
  assert.equal(sh('git config user.email', job.worktree!), 't@example.com');
  w.said.user = JSON.stringify({ id: 123, login: 'sam' });
  await w.h.publicGate.applyIdentity(w.h.store.job(job.id)!, [job.worktree!]);
  assert.equal(sh('git config user.email', job.worktree!), NOREPLY);

  const stopped = world();
  const j = await task(stopped);
  stopped.said.user = null;
  (stopped.h.publicGate as any).who = null;
  await gates(stopped, j.id);
  assert.deepEqual(branches(stopped.bare), []);
  assert.equal(chat(stopped).length, 1, chat(stopped).join('\n'));
  assert.match(chat(stopped)[0], /account/);
  assert.equal(stopped.h.store.job(j.id)!.phase, 'awaiting-lead');
});

test('a checkout with worktree settings off: plain code turns them on, says so in one chat line, and only on this path', async () => {
  const w = world({ worktreeConfig: false });
  const job = await started(w);
  assert.equal(sh('git config --type=bool extensions.worktreeConfig', w.project), 'true');
  assert.equal(sh('git config user.email', job.worktree!), NOREPLY);
  const said = chat(w).filter(l => l.includes('worktree'));
  assert.equal(said.length, 1, chat(w).join('\n'));
  await w.h.publicGate.applyIdentity(w.h.store.job(job.id)!, [job.worktree!]);
  assert.equal(chat(w).filter(l => l.includes('worktree')).length, 1, 'said once');

  const priv = world({ key: 'site', worktreeConfig: false, terms: null });
  await started(priv);
  assert.equal(spawnSync('git', ['config', 'extensions.worktreeConfig'], { cwd: priv.project }).status, 1, 'a private project\'s checkout is left as it is');
});

// ---------- the critic ----------

test('on this path the critic\'s brief holds the branch name, the title, the body and the commit messages, and says what a term list can\'t catch', async () => {
  const w = world();
  delete (w.h as any).criticGate;
  const specs: any[] = [];
  (w.h as any).critic = async (spec: any) => { specs.push(spec); return { sessionId: 'c', text: '', structured: { points: [{ verdict: 'met', why: 'ok' }], findings: [], app: { state: 'nothing_to_run', how: '', saw: '' }, summary: 'ok' }, isError: false, usageLimited: false, costUsd: 0 }; };
  const job = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), 'two\n'); sh(`git add -A && git commit -q -m 'The first subject line' -m 'and its body line'`, wt); }, { title: 'Tidy the widget', why: 'The widget is untidy', summary: 'I tidied the widget' });
  await gates(w, job.id);
  assert.equal(specs.length, 1);
  const p = specs[0].prompt as string;
  assert.ok(p.includes(job.branch!), 'the branch name');
  assert.match(p, /Title: Tidy the widget/);
  assert.ok(p.includes('I tidied the widget'), 'the body');
  assert.match(p, /> The first subject line/);
  assert.match(p, /> and its body line/);
  assert.ok(p.includes(PRIVATE_DETAILS));
  assert.equal(PRIVATE_DETAILS, "All of this goes public. A term list took out the names it knows, but a private detail a term list can't catch (a client's business, a person, a place) is a finding, and at least major. Say what kind of detail it is and where it stands, and don't quote it: your findings can reach the pull request's description.");
});

test('the critic reads what goes out with its private words already out; a private project\'s critic hears nothing of this, and its card says nothing of it', async () => {
  const run = async (w: W, o: Parameters<typeof task>[2]) => {
    delete (w.h as any).criticGate;
    const specs: any[] = [];
    (w.h as any).critic = async (spec: any) => { specs.push(spec); return { sessionId: 'c', text: '', structured: { points: [{ verdict: 'met', why: 'ok' }], findings: [], app: { state: 'nothing_to_run', how: '', saw: '' }, summary: 'ok' }, isError: false, usageLimited: false, costUsd: 0 }; };
    const job = await task(w, undefined, o);
    await gates(w, job.id);
    return specs[0].prompt as string;
  };
  const gated = await run(world(), { summary: `I built it for ${TERM}` });
  assert.match(gated, /I built it for \[private\]/);

  const priv = world({ key: 'site', visibility: 'private', terms: null });
  const p = await run(priv, { summary: 'I built it' });
  assert.ok(!p.includes(PRIVATE_DETAILS));
  assert.doesNotMatch(p, /goes public/);
  const card = readFileSync(new URL('../roles/critic.md', import.meta.url), 'utf8');
  assert.doesNotMatch(card, /term list/);
});

// ---------- Nova's own GitHub writes ----------

const expert = (w: W) => ({ address: 'nova', role: 'nova', canAsk: true, repo: w.repo });
const write = (w: W, me: any, input: any): Promise<any> => w.h.github.call(me, input);
const approvals = (w: W) => w.h.store.all('SELECT * FROM approvals').length;
const WRITES = (repo: string): [string, string[]][] => [
  ['gh pr edit --body', ['pr', 'edit', '12', '--body', `about ${TERM}`]],
  ['gh pr comment', ['pr', 'comment', '12', '--body', `about ${TERM}`]],
  ['gh issue comment', ['issue', 'comment', '12', '--body', `about ${TERM}`]],
  ['gh api POST', ['api', '-X', 'POST', `repos/${repo}/issues/12/comments`, '-f', `body=about ${TERM}`]],
];

test('a github tool write with a private term to a public repo is refused at once with the term masked: 4 calls, 0 approvals', async () => {
  const w = world({ key: 'site', visibility: 'public' });
  for (const [what, args] of WRITES(w.repo)) {
    const r = await write(w, expert(w), { args, repo: w.repo });
    assert.equal(r.isError, true, what);
    const text = r.content[0].text;
    assert.match(text, /^Refused, and nothing ran:/, what);
    assert.ok(text.includes(MASKED), `${what}: ${text}`);
    assert.ok(!raw(text), `${what}: masked`);
  }
  assert.equal(approvals(w), 0);
  assert.ok(!raw(everything(w)), 'nothing Nova keeps holds it');
});

test("the same write on Nova's own repo is refused even while private, with no read; on a private repo it becomes an approval; a clean write makes no extra command", async () => {
  const own = world({ visibility: 'private' });
  const r = await write(own, expert(own), { args: WRITES(own.repo)[1][1], repo: own.repo });
  assert.equal(r.isError, true);
  assert.equal(own.reads.visibility, 0, 'nova counts as public with no read');
  assert.equal(approvals(own), 0);

  const priv = world({ key: 'site', visibility: 'private' });
  const hit = await write(priv, expert(priv), { args: WRITES(priv.repo)[1][1], repo: priv.repo });
  assert.notEqual(hit.isError, true, 'a private repo keeps its words');
  assert.equal(priv.reads.visibility, 1, 'read on a hit');
  assert.equal(approvals(priv), 1);

  const clean = world({ key: 'site', visibility: 'public' });
  const ok = await write(clean, expert(clean), { args: ['pr', 'comment', '12', '--body', 'plain words'], repo: clean.repo });
  assert.notEqual(ok.isError, true);
  assert.equal(clean.reads.visibility, 0, 'scan first: a clean write makes no extra command');
  assert.equal(approvals(clean), 1);

  // the repository's own name in -R or the endpoint is no word of it, in public or private
  const named = world({ visibility: 'public', repo: `owner/${TERM.toLowerCase()}` as any, terms: `${TERM}\n` });
  const path = await write(named, expert(named), { args: ['api', '-X', 'POST', `repos/${named.repo}/issues/12/comments`, '-f', 'body=plain words'], repo: named.repo });
  assert.notEqual(path.isError, true, path.content[0].text);
});

test('a write that names no repository, a graphql write, a failed read and a scan that can\'t run are refused; approved once, a write is judged again when it runs', async () => {
  const unnamed = world({ key: 'site', visibility: 'private' });
  const none = await write(unnamed, { ...expert(unnamed), repo: null }, { args: ['api', '-X', 'POST', 'user/repos', '-f', `description=about ${TERM}`] });
  assert.equal(none.isError, true, 'no repository named: judged as public');
  assert.ok(none.content[0].text.includes(MASKED), none.content[0].text);
  const graphql = await write(unnamed, expert(unnamed), { args: ['api', 'graphql', '-f', `query=mutation { addComment(input: { body: "about ${TERM}" }) { clientMutationId } }`], repo: unnamed.repo });
  assert.equal(graphql.isError, true, 'graphql can reach any repository');
  assert.ok(graphql.content[0].text.includes(MASKED), graphql.content[0].text);
  assert.equal(approvals(unnamed), 0);

  const failed = world({ key: 'site', visibility: null });
  const f = await write(failed, expert(failed), { args: WRITES(failed.repo)[1][1], repo: failed.repo });
  assert.equal(f.isError, true, 'a failed read counts as public');
  assert.ok(f.content[0].text.includes(MASKED), f.content[0].text);
  assert.equal(approvals(failed), 0);

  const broken = world({ key: 'site', visibility: 'private' });
  broken.h.publicGate.scanner = async () => ({ code: 3, stdout: '', stderr: 'boom' });
  const b = await write(broken, expert(broken), { args: ['pr', 'comment', '12', '--body', 'plain words'], repo: broken.repo });
  assert.equal(b.isError, true);
  assert.match(b.content[0].text, /scan/);
  assert.equal(approvals(broken), 0);

  // a write asked for on a clean list, decided after a term joined it: it doesn't run
  const later = world({ key: 'site', visibility: 'public', terms: 'something\n' });
  const ran: string[][] = [];
  later.h.github.runner = async (argv: string[]) => { ran.push(argv); return { code: 0, stdout: 'ok', stderr: '', timedOut: false }; };
  await write(later, expert(later), { args: WRITES(later.repo)[1][1], repo: later.repo });
  assert.equal(approvals(later), 1);
  writeFileSync(join(later.home, 'public-terms.txt'), `${TERM}\n`);
  const a = later.h.store.get<any>('SELECT * FROM approvals')!;
  later.h.store.run("UPDATE approvals SET status = 'approved' WHERE id = ?", a.id);
  await later.h.github.decided(later.h.store.get<any>('SELECT * FROM approvals')!);
  assert.deepEqual(ran, [], 'not run');
  assert.ok(later.h.mail.unread('nova').some(m => m.body.includes(MASKED) && !raw(m.body)), 'and Nova hears why, masked');
});

test('a write from a private project that reaches a public repository another way is judged by where it goes: a link, an endpoint that is no repository\'s, a repository it makes', async () => {
  const w = world({ key: 'site', visibility: 'private' }), asked: string[] = [];
  // this project's repository is private, and only pub/lic is public
  w.h.publicGate.visibility = (async (r: string) => { asked.push(r); return r.toLowerCase() === 'pub/lic' ? 'public' : 'private'; }) as any;
  const link = 'https://github.com/pub/lic/pull/3', words = `about ${TERM}`;
  const reach: [string, string[], string[]][] = [
    ['gh pr comment by its link', ['pr', 'comment', link, '--body', words], ['pub/lic']],
    ['gh pr edit by its link', ['pr', 'edit', link, '--title', words], ['pub/lic']],
    ['gh issue comment by its link', ['issue', 'comment', 'https://github.com/pub/lic/issues/3', '--body', words], ['pub/lic']],
    ['gh issue comment with -R', ['issue', 'comment', '3', '-R', 'pub/lic', '--body', words], ['pub/lic']],
    ['gh api by a repository', ['api', '-X', 'POST', 'repos/pub/lic/issues/3/comments', '-f', `body=${words}`], ['pub/lic']],
    ['gh api, a repository by its id', ['api', '-X', 'POST', 'repositories/123/issues/3/comments', '-f', `body=${words}`], []],
    ['gh api, a gist', ['api', '-X', 'POST', 'gists', '-f', `description=${words}`], []],
    ['gh api, a new repository of an organisation', ['api', '-X', 'POST', 'orgs/pub/repos', '-f', `description=${words}`], []],
    ['gh repo create, its name', ['repo', 'create', `pub/${TERM.toLowerCase()}`, '--public'], []],
    ['gh repo rename, its new name', ['repo', 'rename', `${TERM.toLowerCase()}-site`, '-R', 'pub/lic'], ['pub/lic']],
  ];
  for (const [what, args, reads] of reach) {
    asked.length = 0;
    const r = await write(w, expert(w), { args });
    assert.equal(r.isError, true, `${what}: ${r.content[0].text}`);
    assert.ok(r.content[0].text.includes(MASKED) || r.content[0].text.includes('b****x') || r.content[0].text.includes('b*********e'), `${what}: ${r.content[0].text}`);
    assert.ok(!raw(r.content[0].text), `${what}: masked`);
    assert.deepEqual([...new Set(asked)].filter(x => x === 'pub/lic'), reads, `${what}: what it asked GitHub`);
    assert.ok(!asked.includes(w.repo) || args.includes('pr') || args.includes('issue'), `${what}: the caller's own repository isn't where this goes`);
  }
  assert.equal(approvals(w), 0, '0 approvals');
  // the same words on a link to a private repository keep them, and -R there isn't judged by a public fallback
  const own = await write(w, expert(w), { args: ['pr', 'comment', 'https://github.com/mine/closed/pull/3', '--body', words] });
  assert.notEqual(own.isError, true, own.content[0].text);
  assert.equal(approvals(w), 1);
});

test("what a write says after an option is a word, whatever it looks like: a value that reads as -R hides nothing", async () => {
  const w = world({ key: 'site', visibility: 'public' });
  for (const args of [['pr', 'comment', '3', '--body', '-R', `${TERM}/foo`], ['pr', 'comment', '3', '--body', `-R${TERM}/foo`], ['pr', 'comment', '3', '--body', `--repo=${TERM}/foo`]]) {
    const r = await write(w, expert(w), { args, repo: w.repo });
    assert.equal(r.isError, true, `${args.join(' ')}: ${r.content[0].text}`);
    assert.ok(!raw(r.content[0].text));
  }
  assert.equal(approvals(w), 0);
  // the repository named on its own stays no word of it
  const ok = await write(w, expert(w), { args: ['pr', 'comment', '3', '--body', 'plain words', '-R', 'owner/site'] });
  assert.notEqual(ok.isError, true, ok.content[0].text);
});

test('a zero-width space inside a term hides nothing: in a file, a message or the words of a pull request', async () => {
  const hidden = `Blue\u200bOx`, single = 'Ha\u200bwthorn';
  const w = world({ terms: `${TERM}\nHawthorn\n` });
  const job = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), `see ${single}\n`); sh('git add -A && git commit -qm change', wt); });
  await gates(w, job.id);
  assert.deepEqual(branches(w.bare), [], 'in a file');
  const message = await task(w, wt => { writeFileSync(join(wt, 'b.txt'), 'plain\n'); sh(`git add -A && git commit -qm 'about ${single}'`, wt); });
  await gates(w, message.id);
  assert.deepEqual(branches(w.bare), [], 'in a message');
  const words = await task(w, undefined, { summary: `built for ${hidden} and ${single}`, title: 'Plain words' });
  await gates(w, words.id);
  assert.equal(w.created.length, 1, w.h.store.job(words.id)!.result ?? '');
  assert.ok(!w.created[0].input!.includes(single) && !w.created[0].input!.includes(hidden) && w.created[0].input!.includes('built for [private] and [private]'), w.created[0].input!);
});

// ---------- housekeeping ----------

test('the gate is safety code', async () => {
  const { isProtected } = await import('../src/improve.ts');
  assert.ok(isProtected('src/publicgate.ts'));
  assert.ok(isProtected('tools/leak-scan.mjs'));
});
