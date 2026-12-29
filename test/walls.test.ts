import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'nova-test-')));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { agentSandbox, checkProfile, readDenyRules } = await import('../src/sandbox.ts');
const { run } = await import('../src/shell.ts');
const { decide } = await import('../src/policy.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
// checks run under sandbox-exec, which can't start inside another sandbox (an agent's shell, say)
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
const needsSeatbelt = { skip: !seatbelt && 'sandbox-exec is not usable here' };

/** Two organisations' projects, side by side as on Owner's Mac: Sample Client's orbit_app and Hawthorn's. */
function twoProjects() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-walls-')));
  const repo = (name: string, secret: string) => {
    sh(`git init -q --bare -b main ${name}.git && git clone -q ${name}.git ${name}`, root);
    const dir = join(root, name);
    sh('git config user.email t@example.com && git config user.name Test', dir);
    writeFileSync(join(dir, 'code.txt'), `${secret}\n`);
    writeFileSync(join(dir, '.env.example'), `EXAMPLE=${secret}\n`);
    sh('git add -A && git commit -qm init && git push -q origin main', dir);
    return dir;
  };
  const orbit = repo('orbit_app', 'SAMPLE-CLIENT-ONLY'), hawthorn = repo('hawthorn', 'HAWTHORN-ONLY');
  const h = new Harness(parseConfig({
    novaAccount: 'personal',
    accounts: { personal: { label: 'Personal' }, a: { label: 'Orbit A', configDir: join(home, 'accounts', 'a') } },
    projects: { orbit_app: { mode: 'teams', path: orbit, accounts: ['a'], neverAccounts: ['personal'] }, hawthorn: { mode: 'teams', path: hawthorn, accounts: ['personal'] } },
  }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return { h, orbit, hawthorn };
}

test("Nova and its look-ups still read every project; a project's agents read only their own", () => {
  const { h, orbit, hawthorn } = twoProjects();
  assert.deepEqual(h.readRoots(), [orbit, hawthorn, join(home, 'worktrees'), join(home, 'handoffs'), join(home, 'notes'), join(home, 'browser', 'shots'), join(home, 'artifacts')], "Nova's own view is as before");
  assert.deepEqual(h.readRoots('orbit_app'), [orbit, join(home, 'worktrees', 'orbit_app'), join(home, 'browser', 'shots', 'orbit_app')]);
  const hidden = h.hidden('orbit_app');
  for (const p of [hawthorn, join(home, 'worktrees', 'hawthorn'), join(home, 'browser', 'shots', 'hawthorn'), join(home, 'browser', 'shots', '@nova'), join(home, 'artifacts'), join(home, 'handoffs'), join(home, 'notes')]) assert.ok(hidden.includes(p), `hidden from orbit_app: ${p}`);
  for (const p of h.readRoots('orbit_app')) assert.ok(!hidden.includes(p), `never its own: ${p}`);
});

test("a project agent's shell sandbox and Claude Code's own read rules keep the other projects and Nova's folders out, and Nova's don't", () => {
  const { h, hawthorn } = twoProjects();
  const hidden = h.hidden('orbit_app');
  const boxed = agentSandbox({ novaHome: home, cwd: join(home, 'worktrees', 'orbit_app', '1-x', 'build'), writes: true, hidden });
  for (const p of [hawthorn, join(home, 'worktrees', 'hawthorn'), join(home, 'artifacts')]) assert.ok(boxed.filesystem.denyRead.includes(p), `the shell never reads ${p}`);
  const rules = readDenyRules({ novaHome: home, cwd: join(home, 'worktrees', 'orbit_app', '1-x', 'build'), hidden });
  assert.ok(rules.includes(`Read(/${hawthorn}/**)`), rules.join('\n'));
  assert.ok(rules.includes(`Read(/${join(home, 'worktrees', 'hawthorn')}/**)`));
  const nova = agentSandbox({ novaHome: home, cwd: home, writes: false });
  assert.ok(!nova.filesystem.denyRead.includes(hawthorn), "Nova's own sandbox reads every project");
  assert.ok(!readDenyRules({ novaHome: home, cwd: home }).some(r => r.includes(hawthorn)));
});

test("a step's expert works as plain Claude Code does: no sandbox and no read rules wall it off from another project", async () => {
  const { h, orbit, hawthorn } = twoProjects();
  const runs: any[] = [];
  h.query = ((args: any) => { runs.push(args); return (async function* () {})(); }) as any;
  const o = await h.objectives.propose({ project: 'orbit_app', title: 'w', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND status != 'running' OR (objective_id = ? AND phase = 'team')", o.id, o.id); i++) await new Promise(r => setTimeout(r, 25));
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  assert.equal(job.status, 'running', job.result ?? '');
  h.accounts.save('a', { fiveHour: 0.1, sevenDay: 0.1, fiveHourResets: null, sevenDayResets: null, status: 'allowed', at: Date.now() } as any);
  await (h as any).runStep(job.id, h.store.steps(job.id)[0].id);
  assert.equal(runs.length, 1, 'its expert ran');
  const opts = runs[0].options;
  assert.deepEqual([opts.sandbox, opts.settings.permissions.deny], [undefined, []], 'no sandbox and no read rules: the owner chose plain Claude Code\'s way for the roles that do the work');
  const hook = (tool: string, input: Record<string, unknown>) => opts.hooks.PreToolUse[0].hooks[0]({ tool_name: tool, tool_input: input }).then((r: any) => r.hookSpecificOutput);
  assert.equal((await hook('Read', { file_path: join(orbit, 'code.txt') })).permissionDecision, 'allow', 'its own checkout');
  assert.equal((await hook('Read', { file_path: join(hawthorn, 'code.txt') })).permissionDecision, 'allow', "and another project's, as in plain Claude Code");
});

test("the rules hook refuses a project agent another project's files by every tool, and lets Nova read them", () => {
  // where the checkouts really are: the hook lets every agent read the temp folders, so a test's own would prove nothing
  const elsewhere = '/Applications/Projects/NovaWallsTest';
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { orbit_app: { path: `${elsewhere}/orbit_app`, accounts: ['personal'] }, hawthorn: { path: `${elsewhere}/hawthorn`, accounts: ['personal'] } } }), new Store(':memory:'));
  const builder = { role: 'builder', writes: true, canAsk: false, workdir: join(home, 'worktrees', 'orbit_app', '1-x', 'build'), readRoots: h.readRoots('orbit_app') };
  const theirs = `${elsewhere}/hawthorn/src/app.ts`;
  // a shell's plain reads (cat, grep) are held by its sandbox, as the tests above show; the hook judges where a shell goes
  for (const [tool, input] of [['Read', { file_path: theirs }], ['Grep', { pattern: 'key', path: `${elsewhere}/hawthorn` }], ['Glob', { pattern: '**/*', path: `${elsewhere}/hawthorn` }], ['Bash', { command: `cd ${elsewhere}/hawthorn && ls` }]] as const) {
    const d = decide(tool, input as Record<string, unknown>, builder);
    assert.equal(d.decision, 'deny', `${tool} ${JSON.stringify(input)}`);
  }
  assert.equal(decide('Read', { file_path: `${elsewhere}/orbit_app/src/app.ts` }, builder).decision, 'allow', 'its own project');
  assert.equal(decide('Read', { file_path: theirs }, { ...builder, role: 'nova', writes: false, readRoots: h.readRoots() }).decision, 'allow', 'Nova reads every project');
});

test("the checks Nova runs in a project's worktree can't read another project's files, not even its .env.example", needsSeatbelt, async () => {
  const { h, orbit, hawthorn } = twoProjects();
  const wt = join(home, 'worktrees', 'orbit_app', 'check');
  mkdirSync(join(home, 'worktrees', 'orbit_app'), { recursive: true });
  sh(`git worktree add -q --detach ${wt}`, orbit);
  const sandbox = await h.checkSandbox(h.project('orbit_app'), wt);
  const theirs = await run(`cat ${join(hawthorn, 'code.txt')}`, wt, { sandbox });
  assert.notEqual(theirs.code, 0);
  assert.doesNotMatch(theirs.stdout, /HAWTHORN-ONLY/);
  const example = await run(`cat ${join(hawthorn, '.env.example')}`, wt, { sandbox });
  assert.doesNotMatch(example.stdout, /HAWTHORN-ONLY/, "the .env.example allow doesn't reopen another project");
  const node = await run(`node -e "process.stdout.write(require('fs').readFileSync('${join(hawthorn, 'code.txt')}', 'utf8'))"`, wt, { sandbox });
  assert.doesNotMatch(node.stdout, /HAWTHORN-ONLY/, 'nor does code the rules hook cannot read');
  const mine = await run('cat code.txt', wt, { sandbox });
  assert.match(mine.stdout, /SAMPLE-CLIENT-ONLY/, 'its own worktree reads as before');
  // the profile with no walls, as for a project without others, still reads it: the deny is what stops it
  const open = checkProfile({ novaHome: home, worktree: wt, gitDir: join(orbit, '.git') });
  assert.match((await run(`cat ${join(hawthorn, 'code.txt')}`, wt, { sandbox: open })).stdout, /HAWTHORN-ONLY/);
});

test("screenshots go to their project's folder, Nova's look-ups' to its own, and the old ones join Nova's", () => {
  const { h } = twoProjects();
  assert.equal(h.shotsFolder('hawthorn'), join(home, 'browser', 'shots', 'hawthorn'));
  assert.equal(h.shotsFolder(), join(home, 'browser', 'shots', '@nova'));
  const shots = join(home, 'browser', 'shots');
  mkdirSync(join(shots, 'hawthorn'), { recursive: true });
  writeFileSync(join(shots, '2026-11-01T01-10-13-775Z-nova-job9-build.jpg'), 'jpg');
  writeFileSync(join(shots, 'hawthorn', 'kept.jpg'), 'jpg');
  (h as any).fileOldShots();
  assert.deepEqual(readdirSync(shots).sort(), ['@nova', 'hawthorn']);
  assert.ok(existsSync(join(shots, '@nova', '2026-11-01T01-10-13-775Z-nova-job9-build.jpg')));
  assert.ok(existsSync(join(shots, 'hawthorn', 'kept.jpg')), "a project's own folder stays as it is");
});
