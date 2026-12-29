import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'nova-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const git = await import('../src/git.ts');
const { mailboxesFor } = await import('../src/server.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
// checks run under sandbox-exec, which can't start inside another sandbox (an agent's shell, say)
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
const needsSeatbelt = { skip: !seatbelt && 'sandbox-exec is not usable here' };

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { test: 'grep -q one a.txt' } }));
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return { root, project };
}

function config(project: string) {
  return parseConfig({
    novaAccount: 'personal',
    accounts: { personal: { label: 'Personal' }, a: { label: 'Orbit A', configDir: '/tmp/a' }, b: { label: 'Orbit B', configDir: '/tmp/b' } },
    projects: {
      demo: { path: project, accounts: ['personal'], requiredChecks: [{ cwd: '.', command: 'npm test' }] },
      duo: { path: project, accounts: ['a', 'b'], neverAccounts: ['personal'] },
    },
  });
}

test('config refuses an account a project must never use', () => {
  const { project } = makeRepo();
  assert.throws(() => parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { x: { path: project, accounts: ['personal'], neverAccounts: ['personal'] } } }), /must never use/);
});

test('GitHub repositories are read from remote URLs and matched to the checkout\'s remotes', () => {
  for (const url of ['https://github.com/Owner/Name.git', 'https://github.com/Owner/Name', 'git@github.com:Owner/Name.git', 'ssh://git@github.com/Owner/Name.git', `https://${['me', 'github.com'].join('@')}/Owner/Name.git/`]) assert.equal(git.parseGithubUrl(url), 'Owner/Name', url);
  assert.equal(git.parseGithubUrl('https://gitlab.com/o/n.git'), null);
  assert.equal(git.parseGithubUrl('/tmp/origin.git'), null);
  const { project } = makeRepo();
  sh('git remote add up https://github.com/Owner/Name.git && git remote add fork git@github.com:me/Name.git', project);
  assert.deepEqual(git.remotes(project).map(r => r.name).sort(), ['fork', 'origin', 'up']);
  assert.equal(git.remoteFor(project, 'owner/name'), 'up', 'GitHub ignores case');
  assert.equal(git.remoteFor(project, 'me/Name'), 'fork');
  assert.equal(git.remoteFor(project, 'someone/else'), null);
});

test('a project\'s repository picks its remote, and a bad repository or branch is refused', async () => {
  const { project } = makeRepo();
  sh('git remote add gh https://github.com/Owner/Name.git', project);
  const base = { novaAccount: 'personal', accounts: { personal: { label: 'P' } } };
  const h = new Harness(parseConfig({ ...base, projects: { plain: { path: project, accounts: ['personal'] }, linked: { path: project, repo: 'owner/NAME', accounts: ['personal'] }, lost: { path: project, repo: 'other/repo', accounts: ['personal'] } } }), new Store(':memory:'));
  assert.deepEqual(await h.upstream(h.project('plain')), { remote: 'origin', repo: null }, 'without a repository the remote is used as it is');
  assert.deepEqual(await h.upstream(h.project('linked')), { remote: 'gh', repo: 'owner/NAME' });
  const jobId = h.store.createJob({ project: 'linked', account: 'personal', lead: 'nova', title: 't', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', repo: 'owner/NAME', base: 'release/1' });
  assert.deepEqual(await h.jobUpstream(h.store.job(jobId)!), { remote: 'gh', repo: 'owner/NAME', base: 'release/1', ref: 'gh/release/1' }, 'a job keeps the repository and branch it started from');
  await assert.rejects(h.upstream(h.project('lost')), /No remote .* points at github\.com\/other\/repo.*remote add/);
  assert.throws(() => parseConfig({ ...base, projects: { x: { path: project, repo: "owner/na'me", accounts: ['personal'] } } }), /projects\.x\.repo: write the GitHub repository as owner\/name/);
  assert.throws(() => parseConfig({ ...base, projects: { x: { path: project, base: '--upload-pack=evil', accounts: ['personal'] } } }), /projects\.x\.base: not a branch name/);
  assert.equal(parseConfig({ ...base, projects: { x: { path: project, base: 'release/0.2.1', accounts: ['personal'] } } }).projects.x.base, 'release/0.2.1');
});

/** Waits for what `ok` checks, up to `ms`. */
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

test('new work waits for Owner: it names its repository and branch, and only his word starts its task', async () => {
  const { project } = makeRepo();
  sh('git checkout -qb feat/x && echo x > x.txt && git add -A && git commit -qm x && git push -q origin feat/x && git checkout -q main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  const { Nova } = await import('../src/nova.ts');
  const nova = new Nova(h);
  (h as any).tick = async () => {}; // no real agents in tests
  const jobs = () => h.store.all<any>('SELECT * FROM jobs ORDER BY id');

  await assert.rejects(h.objectives.propose({ project: 'demo', branch: 'nope', title: 't', objective: 'o', done_when: ['d'] }), /no branch nope/);
  const o = await h.objectives.propose({ project: 'demo', branch: 'feat/x', title: 'Build on x', objective: 'o', done_when: ['d'] });
  assert.equal(o.status, 'waiting');
  assert.equal(o.lead, 'nova', "its work is an expert's, whose questions come to Nova");
  assert.equal(jobs().length, 0, 'nothing starts before Owner starts it');
  await assert.rejects(h.startTask(o, 'personal', 'x'), /still waiting for Owner/);
  await assert.rejects(h.startTask({ ...o, id: 999 }, 'personal', 'x'), /no objective #999/);

  assert.match(nova.quick('go')!, /^Started objective #\d+ on demo from .* @ feat\/x/);
  await until(() => jobs().some(j => j.phase === 'team'), 'its task');
  const [job] = jobs();
  assert.deepEqual([job.kind, job.lead, job.objective_id, job.base], ['expert', 'nova', o.id, 'feat/x']);
  assert.ok(existsSync(join(job.worktree!, 'x.txt')), 'the task branch is cut from feat/x');
  assert.equal((await h.jobUpstream(job)).ref, 'origin/feat/x');
  assert.equal(nova.quick('go'), 'No work is waiting to start.');

  const o2 = await h.objectives.propose({ project: 'demo', title: 'Another', objective: 'o', done_when: ['d'] });
  assert.equal(o2.base, 'main', "without a branch, the project's branch");
  assert.match(nova.quick('cancel')!, /^Dropped objective/);
  assert.equal(h.objectives.start(o2.id, 'Owner'), null, 'a dropped objective never starts');
  await assert.rejects(h.startTask(o2, 'personal', 'x'), /was dropped/);
  const o3 = await h.objectives.propose({ project: 'demo', title: 'Third', objective: 'o', done_when: ['d'] });
  assert.match(nova.quick('yes')!, /^Started objective/, 'a plain yes starts the one waiting objective');
  assert.equal(h.objectives.get(o3.id)!.status, 'started');
});

test('in countdown mode new work starts by itself unless Owner cancels', async () => {
  const { project } = makeRepo();
  const h = new Harness(parseConfig({ novaAccount: 'personal', objectiveStart: 'countdown', readBackSeconds: 0.05, accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const o = await h.objectives.propose({ project: 'demo', title: 't', objective: 'o', done_when: ['d'] });
  const kept = await h.objectives.propose({ project: 'demo', title: 'kept back', objective: 'o', done_when: ['d'] });
  h.objectives.cancel(kept.id, 'Owner');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(h.objectives.get(o.id)!.status, 'started');
  assert.equal(h.objectives.get(kept.id)!.status, 'cancelled');
});

test('worktrees, integration and conflicts', async () => {
  const { project } = makeRepo();
  await git.fetchBase(project, 'origin', 'main');
  const jobWt = join(home, 'wt-job'); const s1 = join(home, 'wt-s1'); const s2 = join(home, 'wt-s2');
  await git.addWorktree(project, jobWt, 'nova/1-x', 'origin/main');
  await git.addWorktree(project, s1, 'nova/1-x--s1', 'nova/1-x');
  await git.addWorktree(project, s2, 'nova/1-x--s2', 'nova/1-x');
  sh('git config user.email t@example.com && git config user.name Test', s1);
  writeFileSync(join(s1, 'b.txt'), 'from s1\n'); sh('git add -A && git commit -qm s1', s1);
  writeFileSync(join(s2, 'c.txt'), 'from s2\n'); sh('git add -A && git commit -qm s2', s2);
  assert.deepEqual(await git.integrate(jobWt, 'nova/1-x--s1'), { ok: true });
  assert.deepEqual(await git.integrate(jobWt, 'nova/1-x--s2'), { ok: true });
  assert.equal((await git.commitsAhead(jobWt, 'origin/main')).length >= 2, true);
  // two steps editing the same line conflict, and the job branch is left clean
  const s3 = join(home, 'wt-s3'); const s4 = join(home, 'wt-s4');
  await git.addWorktree(project, s3, 'nova/1-x--s3', 'nova/1-x');
  await git.addWorktree(project, s4, 'nova/1-x--s4', 'nova/1-x');
  writeFileSync(join(s3, 'a.txt'), 'three\n'); sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm s3', s3);
  writeFileSync(join(s4, 'a.txt'), 'four\n'); sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm s4', s4);
  assert.deepEqual(await git.integrate(jobWt, 'nova/1-x--s3'), { ok: true });
  const r = await git.integrate(jobWt, 'nova/1-x--s4');
  assert.equal(r.ok, false);
  assert.deepEqual(r.ok ? [] : r.conflicts, ['a.txt']);
  assert.equal(await git.isClean(jobWt), true);
});

test('verify re-runs required and reported checks, and refuses unsafe ones', needsSeatbelt, async () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  await git.fetchBase(project, 'origin', 'main');
  const wt = join(home, 'wt-verify');
  await git.addWorktree(project, wt, 'nova/2-v', 'origin/main');
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'v', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(id, { worktree: wt, branch: 'nova/2-v' });
  h.store.addStep(id, { key: 'expert', title: 'b', role: 'expert', brief: 'x' });
  const step = h.store.steps(id)[0];
  h.store.updateStep(step.id, { report: JSON.stringify({ status: 'done', summary: 's', checks: [{ command: 'npm test', cwd: '.', passed: true }, { command: 'ls a.txt', cwd: '.', passed: true }, { command: 'F=a.txt; ls "$F"', cwd: '.', passed: true }, { command: 'git push origin HEAD', cwd: '.', passed: true }, { command: 'false', cwd: '.', passed: true }, { command: 'node /private/tmp/scratch/probe.mjs', cwd: '.', passed: true }] }) });
  const results = await h.verify(h.store.job(id)!);
  const by = (c: string) => results.find(r => r.command === c)!;
  assert.equal(results.filter(r => r.command === 'npm test').length, 1, 'duplicates run once');
  assert.equal(by('npm test').passed, true);
  assert.equal(by('ls a.txt').passed, true);
  assert.match(by('git push origin HEAD').skipped ?? '', /not re-run/);
  assert.equal(by('F=a.txt; ls "$F"').passed, true, "a free builder re-runs a check the old rules refused (a path in a variable): only a push or a merge isn't");
  assert.equal(by('false').passed, false, 'a check the worker claimed passed still fails when it fails');
  assert.deepEqual([by('node /private/tmp/scratch/probe.mjs').skipped, by('node /private/tmp/scratch/probe.mjs').passed], [undefined, false], 'a free builder re-runs a check whose files are outside the repository too: this one has no such file, so it fails');
});

test("a check runs the worktree's code in the sandbox, where Nova's token can't be read", needsSeatbelt, async () => {
  const { project } = makeRepo();
  const token = join(home, 'token');
  if (!existsSync(token)) writeFileSync(token, 'not-for-checks');
  const h = new Harness(config(project), new Store(':memory:'));
  await git.fetchBase(project, 'origin', 'main');
  const wt = join(home, 'wt-sandboxed');
  await git.addWorktree(project, wt, 'nova/3-s', 'origin/main');
  // what a builder could have committed: npm test runs whatever the worktree's package.json says
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: { test: `cat '${token}'` } }));
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 's', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(id, { worktree: wt, branch: 'nova/3-s' });
  const [r] = await h.verify(h.store.job(id)!);
  assert.equal(r.command, 'npm test');
  assert.equal(r.passed, false);
  assert.match(r.output, /Operation not permitted/);
  assert.doesNotMatch(r.output, new RegExp(readFileSync(token, 'utf8').trim()));
});

test("Nova's own git never runs the repository's hooks, which in a worktree are agent-written", async () => {
  const { root, project } = makeRepo();
  const ran = join(root, 'hooks-ran');
  mkdirSync(join(project, '.husky', '_'), { recursive: true });
  for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-merge-commit', 'post-merge', 'post-checkout', 'pre-push']) {
    writeFileSync(join(project, '.husky', '_', hook), `#!/bin/sh\necho ${hook} >> '${ran}'\n`, { mode: 0o755 });
  }
  sh('git add -A && git commit -qm hooks && git push -q origin main', project);
  // as husky sets it: the hooks are files in the repository, so in a worktree they are whatever its branch holds
  sh('git config core.hooksPath .husky/_ && git commit -q --allow-empty -m live', project);
  assert.match(readFileSync(ran, 'utf8'), /pre-commit/, 'git run any other way runs them');
  rmSync(ran);
  await git.fetchBase(project, 'origin', 'main');
  const wt = join(home, 'wt-hooks');
  await git.addWorktree(project, wt, 'nova/4-h', 'origin/main');
  sh(`git update-ref refs/heads/side "$(git commit-tree -p origin/main -m side 'origin/main^{tree}')"`, project);
  assert.deepEqual(await git.integrate(wt, 'side'), { ok: true }, 'a merge commit');
  await git.push(wt, 'origin', 'nova/4-h', sh('git rev-parse HEAD', wt));
  assert.equal(existsSync(ran) ? readFileSync(ran, 'utf8') : '', '', 'no hook ran for the checkout, the merge or the push');
});

test('a detached review copy can be made of a branch checked out elsewhere', async () => {
  const { project } = makeRepo();
  await git.fetchBase(project, 'origin', 'main');
  const jobWt = join(home, 'wt-rev-job');
  await git.addWorktree(project, jobWt, 'nova/9-r', 'origin/main');
  const copy = join(home, 'wt-rev-copy');
  sh(`git worktree add --detach '${copy}' 'nova/9-r'`, project);
  writeFileSync(join(copy, 'scratch.txt'), 'reviewer was here');
  await git.removeWorktree(project, copy);
  assert.equal(await git.isClean(jobWt), true, 'the job worktree is untouched');
});

test('accounts that were never checked or are signed out take no work', async () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  assert.match(h.accounts.blocked('a') ?? '', /hasn't been checked/);
  await h.accounts.refresh('a');
  assert.match(h.accounts.blocked('a') ?? '', /not signed in/);
  assert.deepEqual(h.accounts.pick('duo'), { waiting: h.accounts.blocked('a') + '; ' + h.accounts.blocked('b') });
  h.accounts.save('personal', { fiveHour: 0.9, sevenDay: 0.3, fiveHourResets: null, sevenDayResets: null, status: 'allowed', at: Date.now() });
  assert.match(h.accounts.blocked('personal') ?? '', /keeping room for Nova/);
});

test('the gates never judge a job while steps are still open', async () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  (h as any).tick = async () => {};
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'race', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.addStep(id, { key: 'expert', title: 'b', role: 'expert', brief: 'x' });
  h.store.updateStep(h.store.steps(id)[0].id, { status: 'done' });
  h.store.updateJob(id, { phase: 'verify', worktree: project });
  // a step still open when the gates come round, as a follow-up's words can open one
  h.store.addStep(id, { key: 'expert-2', title: 'more', role: 'expert', brief: 'x' });
  await (h as any).runGates(id);
  assert.equal(h.store.job(id)!.phase, 'team', "an open step sends the job back to its steps' phase");
  h.store.updateJob(id, { phase: 'awaiting-lead' });
  assert.throws(() => h.rerunGates(id, 'sure'), /steps still open/);
});

test('settings are validated, saved and applied to the running config in place', async () => {
  const { project } = makeRepo();
  const { writeFileSync: wf, readFileSync: rf } = await import('node:fs');
  const cfgPath = join(home, 'settings-test.json');
  const raw = { novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { path: project, accounts: ['personal'] } } };
  wf(cfgPath, JSON.stringify(raw));
  process.env.NOVA_CONFIG = cfgPath;
  const { Settings } = await import('../src/settings.ts');
  const cfg = parseConfig(structuredClone(raw));
  const h = new Harness(cfg, new Store(':memory:'));
  const st = new Settings(h);
  assert.throws(() => st.save({ ...raw, projects: { demo: { path: project, accounts: ['nobody'] } } }), /unknown account/);
  assert.equal(JSON.parse(rf(cfgPath, 'utf8')).projects.demo.accounts[0], 'personal', 'a rejected config is not written');
  const r = st.save({ ...raw, maxAgents: 3, projects: { demo: { path: project, accounts: ['personal'], checkTimeoutMinutes: 90 } } });
  assert.equal(h.cfg.maxAgents, 3, 'applied to the object the harness holds');
  assert.equal(h.cfg.projects.demo.checkTimeoutMinutes, 90);
  assert.deepEqual(r.restartNeeded, []);
  const w = st.save({ ...raw, projects: { demo: { path: project, repo: 'someone/else', accounts: ['personal'] } } });
  assert.match(w.warnings.join('\n'), /no remote in .* points at github\.com\/someone\/else/);
  assert.equal(h.cfg.projects.demo.repo, 'someone/else', 'saved anyway: the warning says what to fix');
  assert.throws(() => st.save({ ...raw, projects: { demo: { path: project, repo: 'not a repo', accounts: ['personal'] } } }), /projects\.demo\.repo/);
  delete process.env.NOVA_CONFIG;
});

test('mail lands in the swarm, joint and Nova mailboxes', () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  const jobA = h.store.createJob({ project: 'duo', account: 'a', lead: 'duo/lead.a', title: 't', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  const m1 = h.mail.send({ from: 'duo/lead.a', to: 'duo/lead.b', kind: 'handoff', subject: 'yours', body: 'b', project: 'duo' });
  assert.deepEqual(mailboxesFor(h, m1).sort(), ['joint:duo', 'swarm:duo:a', 'swarm:duo:b']);
  const m2 = h.mail.send({ from: `duo/job${jobA}/build`, to: 'duo/lead.a', kind: 'question', subject: 'q', body: 'b', project: 'duo', jobId: jobA });
  assert.deepEqual(mailboxesFor(h, m2).sort(), ['joint:duo', 'needs', 'swarm:duo:a']);
  const m3 = h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'summary', subject: 's', body: 'b', project: 'demo' });
  assert.deepEqual(mailboxesFor(h, m3).sort(), ['nova', 'swarm:demo:personal']);
  assert.equal(h.mail.unread('duo/lead.b').length, 1);
});

test("a step's .claude changes are never merged, even ones made in git's index alone", async () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  (h as any).tick = async () => {};
  await git.fetchBase(project, 'origin', 'main');
  const jobWt = join(home, 'wt-claude-job'), s = join(home, 'wt-claude-s');
  await git.addWorktree(project, jobWt, 'nova/5-c', 'origin/main');
  await git.addWorktree(project, s, 'nova/5-c--s', 'nova/5-c');
  const commit = (m: string) => sh(`git -c user.email=t@e -c user.name=T commit -qm ${m}`, s);
  writeFileSync(join(s, 'b.txt'), 'b\n'); sh('git add b.txt', s); commit('b');
  assert.deepEqual(await git.claudeChanges(jobWt, 'nova/5-c--s'), [], 'ordinary work is merged as before');
  // hooks written into a commit without ever being a file in the worktree, which the sandbox guards; skip-worktree keeps the step clean
  for (const f of ['.claude/settings.json', 'web/.claude/skills/x/SKILL.md']) sh(`git update-index --add --cacheinfo 100644,$(echo '{"hooks":{}}' | git hash-object -w --stdin),${f} && git update-index --skip-worktree ${f}`, s);
  commit('hooks');
  assert.deepEqual(await git.claudeChanges(jobWt, 'nova/5-c--s'), ['.claude/settings.json', 'web/.claude/skills/x/SKILL.md']);
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'c', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(id, { worktree: jobWt, branch: 'nova/5-c' });
  h.store.addStep(id, { key: 'expert', title: 's', role: 'expert', brief: 'x' });
  const step = h.store.steps(id)[0];
  h.store.updateStep(step.id, { status: 'running', worktree: s, branch: 'nova/5-c--s' });
  const before = sh('git rev-parse HEAD', jobWt);
  await (h as any).handleReport(id, step.id, { sessionId: null, text: '', structured: { status: 'done', summary: 'done', checks: [] }, isError: false, usageLimited: false, costUsd: 0 });
  assert.equal(sh('git rev-parse HEAD', jobWt), before, 'the job branch is as it was');
  assert.equal(existsSync(join(jobWt, '.claude')), false);
  // the expert takes them out itself: back to it, with the files named
  const back = h.store.step(step.id)!;
  assert.equal(back.status, 'pending');
  assert.match(back.next_message ?? '', /Claude Code's project files \(\.claude\/settings\.json, web\/\.claude\/skills\/x\/SKILL\.md\), which Nova never merges/);
});

// ---------- the .claude guard: what came only from merging the real base is Owner's, and the expert's own is refused ----------

const V1 = '{"permissions":{"allow":["Bash(npm test)"]}}\n', V2 = '{"permissions":{"allow":["Bash(npm test)","Bash(cp:*)"]}}\n';
const CLAUDE_SPEC = `':(glob)**/.claude/**'`;
/** Writes files (null deletes one), making their folders. */
function put(dir: string, files: Record<string, string | null>) {
  for (const [f, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, f), { force: true });
    else { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text); }
  }
}
const commitAll = (dir: string, m: string) => sh(`git add -A && git commit -qm ${m}`, dir);
const DONE = { sessionId: null, text: '', structured: { status: 'done', summary: 'done', checks: [] }, isError: false, usageLimited: false, costUsd: 0 };

/**
 * A task for the .claude guard: Owner's checkout, whose main holds his .claude/settings.json (or the files `owner`
 * names), a job branch cut from main (or from his pull request's branch feat/claude, which `pr` makes and pushes), and
 * its expert's step worktree. `land` puts a change of Owner's on main on GitHub (the bare origin); `step` runs commands
 * in the step's worktree; `restart` puts the step back at the job branch; `report` hands in its done report as a run's
 * end does, and says what came of it.
 */
async function guarded(pr?: (project: string) => void, owner: Record<string, string | null> = { '.claude/settings.json': V1, '.claude/commands/old.md': 'old\n' }) {
  const { project } = makeRepo();
  put(project, owner);
  commitAll(project, 'settings');
  sh('git push -q origin main', project);
  if (pr) pr(project);
  const h = new Harness(config(project), new Store(':memory:'));
  (h as any).tick = async () => {};
  h.guardFetchWaits = [1, 1, 1];
  const from = pr ? 'feat/claude' : 'main';
  await git.fetchBase(project, 'origin', from);
  const root = mkdtempSync(join(tmpdir(), 'nova-guard-'));
  const jobWt = join(root, 'job'), stepWt = join(root, 'expert');
  await git.addWorktree(project, jobWt, 'nova/1-g', `origin/${from}`);
  await git.addWorktree(project, stepWt, 'nova/1-g--expert', 'nova/1-g');
  const headOid = sh(`git rev-parse origin/${from}`, project);
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'g', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', base: 'main', ...(pr ? { pr: { number: 7, head: 'feat/claude', headOid } } : {}) });
  h.store.updateJob(id, { worktree: jobWt, branch: 'nova/1-g' });
  h.store.addStep(id, { key: 'expert', title: 'e', role: 'expert', brief: 'x' });
  const stepId = h.store.steps(id)[0].id;
  h.store.updateStep(stepId, { status: 'running', worktree: stepWt, branch: 'nova/1-g--expert' });
  const jobHead = () => sh('git rev-parse HEAD', jobWt);
  return {
    h, id, stepId, project, jobWt, stepWt, jobHead,
    land(files: Record<string, string | null>) { put(project, files); commitAll(project, 'owner'); sh('git push -q origin main', project); },
    step(cmd: string) { sh(cmd, stepWt); },
    restart() { sh('git reset -q --hard nova/1-g && git clean -fdq', stepWt); h.store.updateStep(stepId, { status: 'running' }); },
    async report() {
      const before = jobHead();
      await (h as any).handleReport(id, stepId, DONE);
      const s = h.store.step(stepId)!;
      const named = /project files \((.*)\), which Nova never merges/.exec(s.next_message ?? '')?.[1].split(', ') ?? [];
      return { status: s.status, named, merged: jobHead() !== before, message: s.next_message };
    },
  };
}

test("a .claude change that reached a step only by merging the real base is Owner's: the guard passes it, and the step merges into the job branch", async () => {
  const g = await guarded();
  // Owner lands a .claude change on main after the task started, as tiny-cp-test lands on dev
  g.land({ '.claude/settings.json': V2, '.claude/commands/cp-test.md': 'cp test\n', '.claude/commands/old.md': null, 'web/.claude/skills/s/SKILL.md': 'skill\n' });
  g.step('echo b > b.txt && git add b.txt && git commit -qm own && git fetch -q origin main && git merge -q --no-edit origin/main');
  assert.deepEqual(await git.claudeChanges(g.jobWt, 'nova/1-g--expert'), ['.claude/commands/cp-test.md', '.claude/commands/old.md', '.claude/settings.json', 'web/.claude/skills/s/SKILL.md'], "against the job branch alone, Owner's change looks like the step's");
  let r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['done', [], true], r.message ?? '');
  assert.equal(readFileSync(join(g.jobWt, '.claude/settings.json'), 'utf8'), V2, "the job branch has Owner's change as he made it");
  assert.equal(existsSync(join(g.jobWt, '.claude/commands/old.md')), false, 'the file he took out too');
  assert.ok(existsSync(join(g.jobWt, 'b.txt')), "and the step's own work");
  assert.equal(sh(`git diff --name-only origin/main...HEAD -- ${CLAUDE_SPEC}`, g.jobWt), '', 'its pull request shows no .claude change');
  assert.match(g.h.store.board(g.id).map(b => b.text).join('\n'), /nova\/1-g--expert merged into nova\/1-g/);
  // a .claude file the step adds and takes out again in its own commits brings nothing, so it passes too
  g.restart();
  g.step('mkdir -p .claude/agents && echo x > .claude/agents/x.md && git add -A && git commit -qm add && git rm -q .claude/agents/x.md && git commit -qm drop');
  r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['done', [], true], r.message ?? '');
});

test("an expert's own .claude change is still refused: a plain commit, a nested folder, inside the merge commit, and an edit or undo of what the base changed", async () => {
  const g = await guarded();
  const start = g.jobHead();
  g.land({ '.claude/settings.json': V2, '.claude/commands/cp-test.md': 'cp test\n' });
  sh('git fetch -q origin main', g.stepWt);
  const cases: [string, string, string[]][] = [
    ['a plain commit', 'mkdir -p .claude/agents && echo x > .claude/agents/x.md && git add -A && git commit -qm own', ['.claude/agents/x.md']],
    ['a nested .claude folder', 'mkdir -p web/.claude && echo {} > web/.claude/settings.json && git add -A && git commit -qm own', ['web/.claude/settings.json']],
    ['a file of its own inside the merge commit that brings the base in', 'git merge -q --no-ff --no-commit origin/main && mkdir -p .claude/hooks && echo run > .claude/hooks/x.sh && git add -A && git commit -qm merge', ['.claude/hooks/x.sh']],
    ["an edit of the base's file inside that merge commit", `git merge -q --no-ff --no-commit origin/main && printf '{"v":3}\\n' > .claude/settings.json && git add -A && git commit -qm merge`, ['.claude/settings.json']],
    ["an edit of the base's file after merging it", `git merge -q --no-edit origin/main && printf '{"v":3}\\n' > .claude/settings.json && git commit -qam edit`, ['.claude/settings.json']],
    ['an undo of a file the base added, after merging it', 'git merge -q --no-edit origin/main && git rm -q .claude/commands/cp-test.md && git commit -qm undo', ['.claude/commands/cp-test.md']],
    ["an undo of the base's edit, back to the job branch's version", `git merge -q --no-edit origin/main && git checkout ${start} -- .claude/settings.json && git commit -qm undo`, ['.claude/settings.json']],
  ];
  for (const [what, cmd, named] of cases) {
    g.restart();
    g.step(cmd);
    const r = await g.report();
    assert.deepEqual([r.status, r.named, r.merged], ['pending', named, false], `${what}: back to its expert with the files named, and nothing merged`);
  }
});

test("a locally moved origin/main doesn't pass: the guard judges against main as its own fetch finds it", async () => {
  const g = await guarded();
  g.land({ '.claude/settings.json': V2 });
  // the expert's shell makes a "main" of its own, the real one and a hook, points origin/main at it and merges it
  const fake = 'git fetch -q origin main && git checkout -q --detach origin/main && mkdir -p .claude/hooks && echo run > .claude/hooks/x.sh && git add -A && git commit -qm fake && git update-ref refs/remotes/origin/main HEAD && git checkout -q nova/1-g--expert && git merge -q --no-edit origin/main';
  g.step(fake);
  let r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['pending', ['.claude/hooks/x.sh'], false]);
  // with the remote's fetch line gone as well, a fetch leaves the moved ref where it is: the guard reads main from the fetch itself
  sh('git config --unset-all remote.origin.fetch', g.project);
  g.restart();
  g.step(fake);
  r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['pending', ['.claude/hooks/x.sh'], false]);
  assert.notEqual(sh('git rev-parse origin/main', g.project), sh('git ls-remote origin refs/heads/main', g.project).split('\t')[0], 'origin/main is still the moved one');
});

test("the guard's fetch gives the base branch's commit as GitHub has it: never a tag of the same name, and a branch that isn't there fails", async () => {
  const { project } = makeRepo();
  sh('git commit -q --allow-empty -m two && git push -q origin main && git tag main HEAD~1 && git push -q origin refs/tags/main', project);
  const main = sh('git ls-remote origin refs/heads/main', project).split('\t')[0];
  assert.equal(await git.fetchTip(project, 'origin', 'main', [1]), main);
  assert.equal(sh('git rev-parse refs/remotes/origin/main', project), main, 'and the remote-tracking branch follows it, as fetchBase leaves it');
  await assert.rejects(git.fetchTip(project, 'origin', 'nope', [1]), /git fetch origin nope failed/);
});

test("when the base can't be fetched, the guard is as strict as it was: every .claude change against the job branch counts", async () => {
  const g = await guarded();
  g.land({ '.claude/settings.json': V2, '.claude/commands/cp-test.md': 'cp test\n' });
  g.step('git fetch -q origin main && git merge -q --no-edit origin/main');
  sh('git remote set-url origin /nonexistent/nowhere.git', g.project);
  const r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['pending', ['.claude/commands/cp-test.md', '.claude/settings.json'], false]);
  const logged = g.h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'gate-error' AND job_id = ?", g.id);
  assert.equal(logged.length, 1, 'the failed fetch is in the activity log');
  assert.match(logged[0].text, /\.claude guard/);
});

test('a step whose commits never touch a .claude folder merges as before, without fetching its base', async () => {
  const g = await guarded();
  sh('git remote set-url origin /nonexistent/nowhere.git', g.project);
  g.step('echo b > b.txt && git add b.txt && git commit -qm own');
  const r = await g.report();
  assert.deepEqual([r.status, r.merged], ['done', true], r.message ?? '');
  assert.equal(g.h.store.all("SELECT 1 FROM events WHERE kind = 'gate-error'").length, 0, 'nothing was fetched, so nothing failed');
});

test("a job continuing Owner's own pull request that holds .claude files: his files never count against its expert, and its expert's changes to them still do", async () => {
  const g = await guarded(project => {
    sh('git checkout -qb feat/claude', project);
    put(project, { '.claude/settings.json': V2, '.claude/agents/reviewer.md': 'review\n' });
    commitAll(project, 'pr');
    sh('git push -q origin feat/claude && git checkout -q main', project);
  });
  const main = sh('git rev-parse origin/main', g.project);
  const refused: [string, string, string[]][] = [
    ['an edit of his file', 'echo more >> .claude/agents/reviewer.md && git commit -qam edit', ['.claude/agents/reviewer.md']],
    ['his file deleted', 'git rm -q .claude/agents/reviewer.md && git commit -qm drop', ['.claude/agents/reviewer.md']],
    ["his change undone, back to main's version", `git checkout ${main} -- .claude/settings.json && git commit -qm undo`, ['.claude/settings.json']],
  ];
  for (const [what, cmd, named] of refused) {
    g.restart();
    g.step(cmd);
    const r = await g.report();
    assert.deepEqual([r.status, r.named, r.merged], ['pending', named, false], what);
  }
  g.restart();
  g.step('echo b > b.txt && git add b.txt && git commit -qm own');
  let r = await g.report();
  assert.deepEqual([r.status, r.merged], ['done', true], `ordinary work merges, his files in the branch as they were: ${r.message}`);
  // and so does main once Owner lands a .claude change on it, merged by the expert
  g.land({ '.claude/commands/cp-test.md': 'cp test\n' });
  g.restart();
  g.step('git fetch -q origin main && git merge -q --no-edit origin/main');
  r = await g.report();
  assert.deepEqual([r.status, r.merged], ['done', true], r.message ?? '');
  assert.equal(readFileSync(join(g.jobWt, '.claude/agents/reviewer.md'), 'utf8'), 'review\n');
  assert.equal(readFileSync(join(g.jobWt, '.claude/commands/cp-test.md'), 'utf8'), 'cp test\n');
});

test('the guard judges one commit and merges that one: a step branch that moves while the base is fetched brings nothing more', async () => {
  const g = await guarded();
  g.land({ '.claude/settings.json': V2 });
  g.step('git fetch -q origin main && git merge -q --no-edit origin/main');
  const judged = sh('git rev-parse HEAD', g.stepWt);
  // while the guard fetches the base, something moves the step's branch on, to a hook of its own
  const upstream = g.h.jobUpstream.bind(g.h);
  (g.h as any).jobUpstream = async (j: any) => {
    sh('mkdir -p .claude/hooks && echo run > .claude/hooks/x.sh && git add -A && git commit -qm late', g.stepWt);
    return upstream(j);
  };
  const r = await g.report();
  assert.deepEqual([r.status, r.merged], ['done', true], r.message ?? '');
  assert.equal(existsSync(join(g.jobWt, '.claude/hooks/x.sh')), false, 'what came after the guard looked is never merged');
  assert.equal(sh(`git merge-base --is-ancestor ${judged} HEAD && echo yes`, g.jobWt), 'yes', 'the commit it judged is');
});

test('a job cancelled while the guard fetches its base merges nothing, and its step stays cancelled', async () => {
  const g = await guarded();
  g.land({ '.claude/settings.json': V2 });
  g.step('git fetch -q origin main && git merge -q --no-edit origin/main');
  const upstream = g.h.jobUpstream.bind(g.h);
  (g.h as any).jobUpstream = async (j: any) => { g.h.cancelJob(g.id, 'Owner'); return upstream(j); };
  const r = await g.report();
  assert.deepEqual([r.status, r.merged], ['cancelled', false]);
  assert.equal(g.h.store.job(g.id)!.status, 'cancelled');
});

// ---------- the .claude guard: other spellings of .claude; the base as the remote has it ----------

test('the guard refuses .claude in other spellings: an upper- or mixed-case folder, and a symlink or plain file named .claude, at the root and nested', async () => {
  // at the root of a project with no .claude folder yet, where macOS's disk reads .CLAUDE/ as .claude/
  const fresh = await guarded(undefined, { 'docs/readme.md': 'readme\n' });
  // nested, and in place of the project's own .claude folder
  const g = await guarded();
  const cases: [typeof g, string, string, string[]][] = [
    [fresh, 'an upper-case folder', 'mkdir .CLAUDE && echo {} > .CLAUDE/settings.json', ['.CLAUDE/settings.json']],
    [fresh, 'a symlink named .claude', 'ln -s docs .claude', ['.claude']],
    [fresh, 'a mixed-case symlink', 'ln -s docs .Claude', ['.Claude']],
    [fresh, 'a plain file named .claude', 'echo {} > .claude', ['.claude']],
    [g, 'a mixed-case folder, nested', 'mkdir -p web/.Claude && echo x > web/.Claude/x.md', ['web/.Claude/x.md']],
    [g, 'an upper-case folder, nested deeper', 'mkdir -p pkg/a/.CLAUDE/hooks && echo run > pkg/a/.CLAUDE/hooks/x.sh', ['pkg/a/.CLAUDE/hooks/x.sh']],
    [g, 'a symlink named .claude, nested', 'mkdir -p web && ln -s ../.claude web/.claude', ['web/.claude']],
    [g, 'a plain file named .claude, nested', 'mkdir -p web && echo {} > web/.claude', ['web/.claude']],
    [g, "the project's .claude folder turned into a symlink", 'git rm -rq .claude && ln -s docs .claude', ['.claude', '.claude/commands/old.md', '.claude/settings.json']],
  ];
  for (const [t, what, cmd, named] of cases) {
    t.restart();
    t.step(`${cmd} && git add -A && git commit -qm own`);
    const r = await t.report();
    assert.deepEqual([r.status, r.named, r.merged], ['pending', named, false], `${what}: back to its expert with the files named, and nothing merged`);
  }
});

test('a name that only looks like .claude, such as .claude-notes, passes the guard', async () => {
  const g = await guarded();
  g.step('mkdir -p web/.claude-notes .claudex docs/my.claude && echo n > .claude-notes && echo n > web/.claude-notes/x.md && echo {} > .claudex/settings.json && echo n > notes.claude && echo n > docs/my.claude/y.md && git add -A && git commit -qm look-alikes');
  const r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['done', [], true], r.message ?? '');
  assert.ok(existsSync(join(g.jobWt, '.claude-notes')) && existsSync(join(g.jobWt, '.claudex/settings.json')));
});

test("Owner's .claude change in another spelling that reaches a step by merging the real base is still his", async () => {
  const g = await guarded();
  // Owner lands a mixed-case .claude folder and a nested symlink named .claude on main
  put(g.project, { 'web/.Claude/skills/s/SKILL.md': 'skill\n' });
  sh('mkdir -p pkg && ln -s ../.claude pkg/.claude && git add -A && git commit -qm owner && git push -q origin main', g.project);
  g.step('echo b > b.txt && git add b.txt && git commit -qm own && git fetch -q origin main && git merge -q --no-edit origin/main');
  const r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['done', [], true], r.message ?? '');
  assert.match(sh('git ls-files -s pkg/.claude', g.jobWt), /^120000 /, 'the job branch has his symlink as he made it');
  assert.equal(readFileSync(join(g.jobWt, 'web/.Claude/skills/s/SKILL.md'), 'utf8'), 'skill\n');
});

test("when the guard refuses an undo of Owner's change, its message tells the expert to bring the file back, and doing that passes", async () => {
  const g = await guarded();
  const start = g.jobHead();
  g.land({ '.claude/settings.json': V2, '.claude/commands/cp-test.md': 'cp test\n' });
  // the step merges main, then deletes the file Owner added there and changes his settings back
  g.step(`git fetch -q origin main && git merge -q --no-edit origin/main && git rm -q .claude/commands/cp-test.md && git checkout ${start} -- .claude/settings.json && git commit -qm undo`);
  let r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['pending', ['.claude/commands/cp-test.md', '.claude/settings.json'], false]);
  assert.match(r.message ?? '', /^Your branch changes Claude Code's project files \(\.claude\/commands\/cp-test\.md, \.claude\/settings\.json\), which Nova never merges: they are Owner's to change\. /);
  assert.match(r.message ?? '', /bring back any file of Owner's that you deleted or changed back: it has to match origin\/main again \(git checkout origin\/main -- <file>\)\. Then commit and report again\.$/);
  // what the message says to do settles it
  g.step('git checkout origin/main -- .claude/commands/cp-test.md .claude/settings.json && git commit -qm back');
  r = await g.report();
  assert.deepEqual([r.status, r.merged], ['done', true], r.message ?? '');
  assert.equal(readFileSync(join(g.jobWt, '.claude/settings.json'), 'utf8'), V2);
  assert.equal(readFileSync(join(g.jobWt, '.claude/commands/cp-test.md'), 'utf8'), 'cp test\n');
});

test("continuing Owner's pull request, the guard's message names the task branch for the pull request's files, and bringing one back from there passes", async () => {
  const g = await guarded(project => {
    sh('git checkout -qb feat/claude', project);
    put(project, { '.claude/agents/reviewer.md': 'review\n' });
    commitAll(project, 'pr');
    sh('git push -q origin feat/claude && git checkout -q main', project);
  });
  g.step('git rm -q .claude/agents/reviewer.md && git commit -qm drop');
  let r = await g.report();
  assert.deepEqual([r.status, r.named, r.merged], ['pending', ['.claude/agents/reviewer.md'], false]);
  assert.match(r.message ?? '', /it has to match origin\/main again, or the task branch nova\/1-g for a file the pull request you continue changes \(git checkout origin\/main -- <file>, or git checkout nova\/1-g -- <file>\)\. Then commit and report again\.$/);
  g.step('git checkout nova/1-g -- .claude/agents/reviewer.md && git commit -qm back');
  r = await g.report();
  assert.deepEqual([r.status, r.merged], ['done', true], r.message ?? '');
});

test('fetchBase leaves origin/main where main is on the remote: a moved ref, a missing fetch line or a tag named main there never stand', async () => {
  const { project } = makeRepo();
  // a tag named main on the remote, at an older commit than the branch
  sh('git commit -q --allow-empty -m two && git push -q origin main && git tag main HEAD~1 && git push -q origin refs/tags/main && git tag -d main', project);
  const real = () => sh('git ls-remote origin refs/heads/main', project).split('\t')[0];
  // a stray commit, with origin/main moved to it in the git folder all of a project's jobs share
  const stray = () => sh('git checkout -q --detach HEAD~1 && git commit -q --allow-empty -m stray && git update-ref refs/remotes/origin/main HEAD && git checkout -q main', project);
  stray();
  await git.fetchBase(project, 'origin', 'main', [1]);
  assert.equal(sh('git rev-parse origin/main', project), real(), 'the tag is never taken for the branch, and the moved ref goes back');
  assert.equal(sh('git tag -l', project), '', "and no tag comes into Owner's checkout, where main would then name it");
  sh('git config --unset-all remote.origin.fetch', project);
  sh('git commit -q --allow-empty -m three && git push -q origin main', project);
  stray();
  await git.fetchBase(project, 'origin', 'main', [1]);
  assert.equal(sh('git rev-parse origin/main', project), real(), 'with the fetch line gone too');
  await assert.rejects(git.fetchBase(project, 'origin', 'nope', [1]), /git fetch origin nope failed/);
});

test("with origin/main moved, and its fetch line gone or a tag named main on the remote, a new job's worktree, catchUp and together use main as the remote has it", async () => {
  const breakages: [string, string][] = [
    ['fetch line gone', 'git config --unset-all remote.origin.fetch'],
    ['tag named main', 'git tag main HEAD~1 && git push -q origin refs/tags/main && git tag -d main'],
  ];
  for (const [what, breakIt] of breakages) {
    const { project } = makeRepo();
    put(project, { 'shared.txt': 'top\n\n\n\n\nbottom\n' });
    commitAll(project, 'shared');
    sh(`git push -q origin main && ${breakIt}`, project);
    const h = new Harness(config(project), new Store(':memory:'));
    (h as any).tick = async () => {};
    const has = (dir: string, commit: string) => spawnSync('git', ['merge-base', '--is-ancestor', commit, 'HEAD'], { cwd: dir }).status === 0;
    // Owner lands a commit on main; then a stray commit without it, and origin/main moved to that, in the git folder all
    // of the project's jobs share
    let n = 0;
    const landThenStray = () => {
      n++;
      put(project, { [`real${n}.txt`]: 'real\n' });
      commitAll(project, `real${n}`);
      sh(`git push -q origin main && git checkout -q --detach HEAD~1 && echo stray > stray${n}.txt && git add -A && git commit -qm stray${n} && git update-ref refs/remotes/origin/main HEAD && git checkout -q main`, project);
      return { real: sh('git ls-remote origin refs/heads/main', project).split('\t')[0], stray: `stray${n}.txt` };
    };
    const begin = async (title: string) => {
      const o = await h.objectives.propose({ project: 'demo', title, objective: 'o', done_when: ['d'] });
      h.objectives.start(o.id, 'Owner', false);
      await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND (phase = 'team' OR status = 'failed')", o.id), title);
      const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id)!;
      assert.equal(job.status, 'running', job.result ?? '');
      return job;
    };

    let s = landThenStray();
    const a = await begin(`${what} a`);
    assert.equal(sh('git rev-parse HEAD', a.worktree), s.real, `${what}: a new job's worktree starts at main as the remote has it`);
    assert.equal(existsSync(join(a.worktree, s.stray)), false);

    put(a.worktree, { 'shared.txt': 'TOP from a\n\n\n\n\nbottom\n' });
    commitAll(a.worktree, 'a');
    s = landThenStray();
    assert.equal(await (h as any).catchUp(h.store.job(a.id)), true);
    assert.ok(has(a.worktree, s.real), `${what}: catchUp merges main as the remote has it`);
    assert.equal(existsSync(join(a.worktree, s.stray)), false, `${what}: and never the stray commit`);

    const b = await begin(`${what} b`);
    put(b.worktree, { 'shared.txt': 'top\n\n\n\n\nBOTTOM from b\n' });
    commitAll(b.worktree, 'b');
    h.store.updateStep(h.store.steps(b.id)[0].id, { status: 'done' });
    h.store.updateJob(b.id, { phase: 'verify' });
    s = landThenStray();
    let tried: { real: boolean; stray: boolean } | null = null;
    (h as any).setupCopy = async () => {};
    (h as any).runChecks = async (_job: unknown, dir: string) => { tried = { real: has(dir, s.real), stray: existsSync(join(dir, s.stray)) }; return []; };
    assert.equal(await (h as any).together(h.store.job(a.id), sh('git rev-parse HEAD', a.worktree)), null);
    assert.deepEqual(tried, { real: true, stray: false }, `${what}: together tries the two tasks on main as the remote has it`);
  }
});

test("a report with uncommitted changes goes back to its step with the files named, so one more run settles it", async () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  (h as any).tick = async () => {};
  await git.fetchBase(project, 'origin', 'main');
  const jobWt = join(home, 'wt-dirty-job'), s = join(home, 'wt-dirty-s');
  await git.addWorktree(project, jobWt, 'nova/6-d', 'origin/main');
  await git.addWorktree(project, s, 'nova/6-d--s', 'nova/6-d');
  writeFileSync(join(s, 'left.txt'), 'not committed\n');
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'd', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(id, { worktree: jobWt, branch: 'nova/6-d' });
  h.store.addStep(id, { key: 'expert', title: 's', role: 'expert', brief: 'x' });
  const step = h.store.steps(id)[0];
  h.store.updateStep(step.id, { status: 'running', worktree: s, branch: 'nova/6-d--s' });
  await (h as any).handleReport(id, step.id, { sessionId: null, text: '', structured: { status: 'done', summary: 'done', checks: [] }, isError: false, usageLimited: false, costUsd: 0 });
  const after = h.store.step(step.id)!;
  assert.equal(after.status, 'pending', 'back to the step, not to Nova');
  assert.match(after.next_message ?? '', /uncommitted changes:\n\?\? left\.txt\n/, 'with the file it left');
});

test('git fetch is tried again three times, with backoff, before a job fails to prepare', async () => {
  let calls = 0;
  assert.equal(await git.retry(async () => { if (++calls < 3) throw new Error(`try ${calls}`); return 'fetched'; }, [1, 1, 1]), 'fetched');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(git.retry(async () => { calls++; throw new Error(`try ${calls}`); }, [1, 1, 1]), /try 4/, 'the last error is the one that counts');
  assert.equal(calls, 4, 'three retries after the first try');
  assert.deepEqual(git.FETCH_WAITS, [2_000, 4_000, 8_000]);
  const { project } = makeRepo();
  sh('git remote set-url origin /nonexistent/nowhere.git', project);
  const started = Date.now();
  await assert.rejects(git.fetchBase(project, 'origin', 'main', [30, 30, 30]), /git fetch origin main failed/);
  assert.ok(Date.now() - started >= 90, 'it waited before each retry');
});

// what an install leaves: a package, a relative link to it, and a shim that names where it was installed, as pnpm's do
const INSTALL = `mkdir -p node_modules/pkg node_modules/.bin && echo one > node_modules/pkg/index.js && ln -sf ../pkg/index.js node_modules/.bin/pkg && printf '#!/bin/sh\\nexport NODE_PATH="%s/node_modules/.pnpm"\\n' "$PWD" > node_modules/.bin/shim`;

test("a job worktree installs once; its steps get its dependency folders by clone, and a new lockfile installs again", needsSeatbelt, async () => {
  const { project } = makeRepo();
  writeFileSync(join(project, 'package-lock.json'), '{"lockfileVersion":3}\n');
  sh('git add -A && git commit -qm lock && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], setup: [{ cwd: '.', command: INSTALL }] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const installs = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'setup' ORDER BY id").map(e => e.text);
  const o = await h.objectives.propose({ project: 'demo', title: 'deps', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), 'its task');
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id)!;
  assert.equal(job.status, 'running', job.result ?? '');
  assert.equal(installs().filter(t => t.endsWith(': ok')).length, 1);

  const [expert] = h.store.steps(job.id);
  await (h as any).runStep(job.id, expert.id);
  const wtA = h.store.step(expert.id)!.worktree!;
  assert.equal(readFileSync(join(wtA, 'node_modules/pkg/index.js'), 'utf8'), 'one\n');
  assert.equal(execSync(`readlink ${JSON.stringify(join(wtA, 'node_modules/.bin/pkg'))}`).toString().trim(), '../pkg/index.js', 'links stay links, pointing where they did');
  const shim = readFileSync(join(wtA, 'node_modules/.bin/shim'), 'utf8');
  assert.match(shim, new RegExp(`NODE_PATH="${wtA.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/node_modules/\\.pnpm"`), 'the shim names its new place');
  assert.doesNotMatch(shim, /\/main\/node_modules/);
  assert.equal(installs().filter(t => t.endsWith(': ok')).length, 1, 'no second install');
  assert.ok(installs().some(t => /^cloned node_modules from the job worktree into expert$/.test(t)), installs().join('\n'));

  // a change to the lockfile: the next copy (a second step's) installs for itself, and verify installs the job worktree again, once
  writeFileSync(join(job.worktree!, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  sh('git add package-lock.json && git -c user.email=t@e -c user.name=T commit -qm deps', job.worktree!);
  h.store.addStep(job.id, { key: 'expert-2', title: 'more', role: 'expert', brief: 'b' });
  await (h as any).runStep(job.id, h.store.steps(job.id).find(s => s.key === 'expert-2')!.id);
  assert.equal(installs().filter(t => t.endsWith(': ok')).length, 2, 'a lockfile the job worktree was not installed from is installed from scratch');
  await h.verify(h.store.job(job.id)!);
  assert.equal(installs().filter(t => t.endsWith(': ok')).length, 3);
  await h.verify(h.store.job(job.id)!);
  assert.equal(installs().filter(t => t.endsWith(': ok')).length, 3, 'once per change, not once per verify');
  assert.match(installs().at(-1)!, /unchanged since the last install/);
});

test("a cloned venv runs its own scripts and its own code: the paths naming the old place are moved, binary files left alone", needsSeatbelt, async () => {
  const { checkProfile } = await import('../src/sandbox.ts');
  const root = mkdtempSync(join(home, 'venv-'));
  const from = join(root, 'main'), to = join(root, 'step');
  const site = join(from, '.venv/lib/python3.12/site-packages');
  mkdirSync(site, { recursive: true }); mkdirSync(join(from, '.venv/bin'), { recursive: true }); mkdirSync(to);
  writeFileSync(join(from, '.venv/bin/pytest'), `#!${from}/.venv/bin/python\nimport pytest\n`);
  writeFileSync(join(site, '_project.pth'), `${from}/src\n`);
  writeFileSync(join(site, 'compiled.so'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`${from}/x`), Buffer.from([0])]));
  const gitDir = mkdtempSync(join(home, 'gitdir-'));
  await git.cloneDeps(from, to, ['.venv'], checkProfile({ novaHome: home, worktree: to, gitDir }));
  assert.equal(readFileSync(join(to, '.venv/bin/pytest'), 'utf8'), `#!${to}/.venv/bin/python\nimport pytest\n`);
  assert.equal(readFileSync(join(to, '.venv/lib/python3.12/site-packages/_project.pth'), 'utf8'), `${to}/src\n`, 'its editable install points at its own code');
  assert.ok(readFileSync(join(to, '.venv/lib/python3.12/site-packages/compiled.so')).includes(`${from}/x`), 'a binary file is copied as it is');
  assert.equal(readFileSync(join(from, '.venv/bin/pytest'), 'utf8'), `#!${from}/.venv/bin/python\nimport pytest\n`, 'the original is untouched');
});

test("an expert's done report is refused while work is uncommitted or its checks fail, so it fixes them in the same run", needsSeatbelt, async () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  await git.fetchBase(project, 'origin', 'main');
  const jobWt = join(home, 'wt-gate-job'), b = join(home, 'wt-gate-b');
  await git.addWorktree(project, jobWt, 'nova/7-g', 'origin/main');
  await git.addWorktree(project, b, 'nova/7-g--expert', 'nova/7-g');
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'g', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(id, { worktree: jobWt, branch: 'nova/7-g' });
  h.store.addStep(id, { key: 'expert', title: 'e', role: 'expert', brief: 'x' });
  h.store.addStep(id, { key: 'attack', title: 'Attack before review', role: 'tester', brief: 'x' });
  const [expert, attack] = h.store.steps(id);
  const job = h.store.job(id)!, step = h.store.step(expert.id)!;
  // it accounts for its brief's one point (test/verified-done.test.ts holds a report to that)
  const done = { status: 'done', summary: 'built', checks: [{ command: 'test -f done.txt', cwd: '.', passed: true }], done_when: [{ point: 'd', met: true, evidence: 'test -f done.txt' }] } as any;
  const commit = (m: string) => sh(`git -c user.email=t@e -c user.name=T commit -qm ${m}`, b);
  writeFileSync(join(b, 'done.txt'), 'yes\n');
  assert.match(await h.reportCheck(job, step, b, done) ?? '', /These aren't committed:\n\?\? done\.txt/);
  // a step waiting for Owner's yes on a github write (or a shell approval) is not refused, even with work left uncommitted
  assert.equal(await h.reportCheck(job, step, b, { status: 'waiting_approval', summary: 'approval #7: gh pr comment', approval_id: 7, checks: [] } as any), null, 'a step waiting on an approval passes straight through');
  sh('git add done.txt', b); commit('done');
  assert.equal(await h.reportCheck(job, step, b, done), null, "committed, the project's check and its own pass");
  sh('git rm -q done.txt', b); commit('undone');
  assert.match(await h.reportCheck(job, step, b, done) ?? '', /These checks fail:\n✗ test -f done\.txt \(in \.\)/, 'its own check, run in its own worktree');
  assert.equal(await h.reportCheck(job, step, b, { status: 'blocked', summary: 's', checks: [] } as any), null, 'a block or a question passes straight through');
  assert.equal(await h.reportCheck(job, h.store.step(attack.id)!, b, { ...done, checks: [{ command: 'test -f nope.txt', cwd: '.', passed: false }] }), null, "an attack's report is checked for commits only: its tests fail on purpose, for the expert to pass");
});

test('a writing agent gets a scratch folder git ignores, and refusals point to it, then hand the matter to Nova', async () => {
  const { scratchFolder, refusalHint } = await import('../src/runtime.ts');
  const { project } = makeRepo();
  const dir = scratchFolder(project)!;
  assert.equal(dir, join(project, '.nova-tmp'));
  writeFileSync(join(dir, 'x.json'), '{}');
  assert.equal(sh('git status --porcelain', project), '', 'git ignores it and everything in it');
  assert.equal(scratchFolder(join(project, 'nope')), null, 'no worktree, no folder');
  assert.match(refusalHint('cd $TMPDIR && mkdir x', dir, 1, 1), /For scratch files use .*\.nova-tmp, inside your worktree\./);
  assert.match(refusalHint('cat > /tmp/a.txt', dir, 1, 1), /\.nova-tmp/);
  assert.equal(refusalHint('git push origin main', dir, 1, 1), '', 'nothing to add to other refusals');
  assert.match(refusalHint('git push', dir, 3, 3), /3 refusals in a row: stop trying other ways and report status "blocked" with what you need, so Nova can decide\./);
  assert.match(refusalHint('git push', dir, 1, 20), /20 refusals in this run/);
});

test("every run is recorded, and a role's week reads as runs, typical and slow minutes, spend and outcomes", () => {
  const s = new Store(':memory:');
  const since = Date.now() - 1000;
  for (const [min, outcome] of [[10, 'done'], [20, 'done'], [30, 'blocked'], [90, 'timeout']] as const)
    s.recordRun({ address: 'demo/job1/build', role: 'builder', jobId: 1, stepId: 1, account: 'personal', startedAt: Date.now() - min * 60_000, costUsd: 1.5, turns: 10, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, outcome, sessionId: `s-${min}`, resumedFrom: null });
  s.recordRun({ address: 'demo/job1/reviewer', role: 'reviewer', jobId: 1, stepId: null, account: 'personal', startedAt: Date.now() - 5 * 60_000, costUsd: 0.5, turns: 4, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, outcome: 'approve', sessionId: 'r1', resumedFrom: null });
  const [builder, reviewer] = s.runSummary(since);
  assert.deepEqual([builder.role, builder.runs, Math.round(builder.medianMinutes), Math.round(builder.p90Minutes), builder.costUsd, builder.outputTokens], ['builder', 4, 30, 90, 6, 200]);
  assert.deepEqual(builder.outcomes, { done: 2, blocked: 1, timeout: 1 });
  assert.deepEqual([reviewer.role, reviewer.runs, reviewer.outcomes], ['reviewer', 1, { approve: 1 }]);
  assert.deepEqual(s.runSummary(Date.now() + 1000), [], 'nothing since now');

  // the SDK reports a resumed or forked conversation's running total: a run's own cost is what it added
  const run = (sessionId: string, resumedFrom: string | null, costUsd: number) => s.recordRun({ address: 'demo/lead.personal', role: 'lead', jobId: null, stepId: null, account: 'personal', startedAt: Date.now(), costUsd, turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, outcome: 'done', sessionId, resumedFrom });
  run('L', null, 2); run('L', 'L', 2.5); run('F', 'L', 3.25); run('old', 'never-seen', 40);
  const costs = s.all<{ cost_usd: number | null; session_cost_usd: number }>("SELECT cost_usd, session_cost_usd FROM runs WHERE role = 'lead' ORDER BY id");
  assert.deepEqual(costs.map(c => c.cost_usd), [2, 0.5, 0.75, null], 'fresh: the total; resumed: what it added; forked: what it added to its parent; unknown start: unknown');
  assert.equal(s.runSummary(since).find(x => x.role === 'lead')!.costUsd, 3.25);
});

test("an expert's task sent back a third time starts its last attempt afresh, from its brief and what failed, not the conversation that failed", () => {
  const { project } = makeRepo();
  const h = new Harness(config(project), new Store(':memory:'));
  (h as any).tick = async () => {};
  const id = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'q', brief: { goal: 'fix the thing', done_when: ['d'] }, kind: 'expert' });
  h.store.addStep(id, { key: 'expert', title: 'e', role: 'expert', brief: 'fix it' });
  const expert = h.store.steps(id)[0];
  h.store.updateStep(expert.id, { status: 'done', session_id: 's1' });
  (h as any).sendBack(h.store.job(id)!, 'fix_rounds', 'verify failed', '✗ npm test');
  let s = h.store.step(expert.id)!;
  assert.deepEqual([s.status, s.session_id], ['pending', 's1'], 'a send-back goes on in its conversation');
  assert.equal((h as any).stepRunPrompt(h.store.job(id)!, s, project), s.next_message, 'and hears only what is new');
  h.store.updateStep(expert.id, { status: 'done' });
  (h as any).sendBack(h.store.job(id)!, 'review_rounds', 'review asked for changes', '[major] x');
  assert.equal(h.store.step(expert.id)!.session_id, 's1', 'so does the second');
  h.store.updateStep(expert.id, { status: 'done' });
  (h as any).sendBack(h.store.job(id)!, 'fix_rounds', 'verify failed again', '✗ npm test, still');
  s = h.store.step(expert.id)!;
  assert.deepEqual([s.status, s.session_id], ['pending', null], 'the last attempt starts afresh');
  const prompt = (h as any).stepRunPrompt(h.store.job(id)!, s, project);
  assert.match(prompt, /Your brief:\nfix it/, 'from its whole brief');
  assert.match(prompt, /The task's brief:\nGoal: fix the thing/);
  assert.doesNotMatch(prompt, /\blead\b/, 'nothing in it speaks of a lead');
  assert.match(prompt, /sent back twice, the last time: verify failed again\.\n\n✗ npm test, still\n\nThis is its last attempt, in a fresh conversation/, 'and what failed');
});
