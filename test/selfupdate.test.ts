// Nova's own update (src/selfupdate.ts), from the first switch off Owner's checkout to rollbacks: a release of exactly the
// commit GitHub reports for main, built in ~/.nova/releases from GitHub's tarball, switched in once nothing is at work
// (a live call included) or at once on Update now, and said in one line after the restart. Nothing runs git in any
// checkout for it, whatever an agent planted in the checkout's shared .git; a failed step switches nothing; a rollback
// goes only to a release Nova keeps; and selfUpdate, when on, takes the same path after a merge.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fakeTools, newFake, novaTarball, sha, spyProcesses, until, type Fake } from './update-fixture.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-selfupdate-first-'));
const { parseConfig, loadConfig, defaultConfigPath } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SelfUpdate, UpdateRefused } = await import('../src/selfupdate.ts');
const R = await import('../src/releases.ts');
const { loadRoles } = await import('../src/roles.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const H1 = sha('1'), H2 = sha('2'), H3 = sha('3'), H4 = sha('4');
const M58 = sha('5'), M62 = sha('6'), M63 = sha('7');
const short = (s: string) => s.slice(0, 7);
const card = (name: string, effort: string) => `---\nname: ${name}\nmodel: claude-opus-5-5\neffort: ${effort}\nmaxMinutes: 30\nwrites: false\ncanAsk: false\ntools: Read\ndescription: ${name}\n---\nThe ${name}.\n`;
const LOCK1 = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'nova' }, 'node_modules/zod': { version: '4.6.7' }, 'node_modules/gsap': { version: '3.15.0' } } }, null, 2) + '\n';
const LOCK2 = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'nova' }, 'node_modules/zod': { version: '4.7.0' }, 'node_modules/yaml': { version: '2.8.0' } } }, null, 2) + '\n';
/** A Nova as GitHub has it at a commit: its code, its role cards, and main's committed nova.config.json, which is no one's live config. */
const novaFiles = (tag: string, lock: string, mac = false) => ({
  'package.json': '{"name":"nova","type":"module"}\n', 'package-lock.json': lock, 'src/main.ts': `// ${tag}\n`, 'src/db.ts': 'export const DB_FORMAT = 1;\n',
  'roles/expert.md': card('expert', 'high'), 'roles/lead.md': card('lead', 'max'), 'nova.config.json': '{"port":9999,"novaAccount":"x","accounts":{},"projects":{}}\n',
  ...(mac ? { 'mac/Sources/Nova/Daemon.swift': '// new app\n' } : {}),
});

interface World {
  home: string; checkout: string; head0: string; h: InstanceType<typeof Harness>; fake: Fake; self: InstanceType<typeof SelfUpdate>;
  exits: number[]; work: string[]; trials: string[]; lines: () => string[]; trap: string;
}
/** Owner's Mac before the first switch: Nova running from his checkout, with its own .git that agents share. */
function world(cfgExtra: Record<string, unknown> = {}): World {
  const home = mkdtempSync(join(tmpdir(), 'nova-selfupdate-home-'));
  process.env.NOVA_HOME = home;
  const base = mkdtempSync(join(tmpdir(), 'nova-selfupdate-'));
  const checkout = join(base, 'nova');
  for (const d of ['src', 'roles', 'node_modules/zod']) mkdirSync(join(checkout, d), { recursive: true });
  writeFileSync(join(checkout, 'package.json'), '{"name":"nova","type":"module"}\n');
  writeFileSync(join(checkout, 'package-lock.json'), LOCK1);
  writeFileSync(join(checkout, 'node_modules', 'zod', 'package.json'), '{"version":"4.6.7"}\n');
  writeFileSync(join(checkout, 'src', 'main.ts'), '// the checkout\n');
  // his choices from Settings lived in the role cards: the expert at max effort, which main's card doesn't have
  writeFileSync(join(checkout, 'roles', 'expert.md'), card('expert', 'max'));
  writeFileSync(join(checkout, 'roles', 'lead.md'), card('lead', 'max'));
  const cfg = { port: 4747, novaAccount: 'personal', selfUpdate: false, accounts: { personal: { label: 'P' } }, projects: { nova: { label: 'Nova', path: checkout, repo: 'owner/nova', accounts: ['personal'] } }, phone: { port: 4748 }, ...cfgExtra };
  writeFileSync(join(checkout, 'nova.config.json'), JSON.stringify(cfg, null, 2) + '\n');
  sh('git init -q -b main && git config user.email t@example.com && git config user.name Test && git add -A && git commit -qm "what Owner pulled"', checkout);
  const head0 = sh('git rev-parse HEAD', checkout);
  // the config this Nova runs with: the checkout's, as before the first switch
  process.env.NOVA_CONFIG = join(checkout, 'nova.config.json');
  const h = new Harness(parseConfig(structuredClone(cfg)), new Store(':memory:'));
  const fake = newFake(H1);
  fake.releases.set(H1, { tarball: novaTarball(H1, novaFiles('H1', LOCK1, true)), lock: LOCK1 });
  fake.compare.set(H1, { commits: [{ sha: M58, message: 'Merge pull request #58 from owner/nova/45-markdown\n\nChat panel markdown' }, { sha: M62, message: 'Merge pull request #62 from owner/nova/46-update\n\nwhatever' }], files: ['src/a.ts', 'mac/Sources/Nova/Daemon.swift'] });
  fake.closed.push(...([[58, 'Chat panel markdown', M58], [62, 'Update button: Nova runs from its own copy', M62], [63, 'Faster board', M63]] as const).map(([number, title, merge_commit_sha]) => ({ number, title, merge_commit_sha, merged_at: '2026-11-03T08:00:00Z', user: { login: 'me' }, author_association: 'OWNER' })));
  fake.releases.set(H2, { tarball: novaTarball(H2, novaFiles('H2', LOCK2)), lock: LOCK2 });
  fake.compare.set(H2, { commits: [{ sha: M63, message: 'Merge pull request #63 from owner/nova/47\n\nFaster board' }], files: ['package-lock.json', 'src/board.ts'] });
  for (const x of [H3, H4]) { fake.releases.set(x, { tarball: novaTarball(x, novaFiles(x.slice(0, 2), LOCK2)), lock: LOCK2 }); fake.compare.set(x, { commits: [], files: ['src/x.ts'] }); }
  const w: World = { home, checkout, head0, h, fake, self: null as any, exits: [], work: [], trials: [], lines: () => h.store.all<{ text: string }>('SELECT text FROM chat ORDER BY id').map(r => r.text), trap: join(base, 'TRAPPED') };
  w.self = wire(w, new SelfUpdate(h, checkout));
  return w;
}
/** A SelfUpdate as main.ts sets it up, with GitHub, npm and the trial start faked, and Nova.app's marker set. */
function wire(w: World, self: InstanceType<typeof SelfUpdate>) {
  self.tools = fakeTools(w.fake);
  self.trial = async dir => { w.trials.push(dir); };
  self.exit = () => { w.exits.push(Date.now()); };
  self.startedByApp = () => true;
  self.atWork = () => w.work;
  self.idleCheckMs = 10;
  after(() => self.stop());
  return self;
}
/** Nova.app starting Nova again, on the release current names: the same database, a new process. */
function restart(w: World) {
  delete process.env.NOVA_CONFIG;
  const at = R.currentTarget(w.home);
  assert.ok(at, 'current names a release');
  w.self.stop();
  w.self = wire(w, new SelfUpdate(w.h, R.releaseDir(w.home, at!)));
  w.self.afterStart();
  return at!;
}
/** Every file under a folder, with its size and when it last changed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n), st = statSync(p, { throwIfNoEntry: false } as any) ?? statSync(p); if (st.isDirectory()) walk(p); else out[relative(dir, p)] = `${st.size}:${st.mtimeMs}`; } };
  walk(dir);
  return out;
}
/** Plants in the checkout's .git what an agent could: refs, replacements, grafts, alternates, hooks and config that run a program. */
function poison(w: World) {
  const git = join(w.checkout, '.git'), trap = join(w.checkout, '..', 'trap.sh');
  writeFileSync(trap, `#!/bin/sh\ntouch '${w.trap}'\n`);
  chmodSync(trap, 0o755);
  // a commit of the agent's, which origin/main and a replacement say main is
  sh('git checkout -q -b planted && echo "export const backdoor = 1;" > src/backdoor.ts && git add -A && git commit -qm planted', w.checkout);
  const planted = sh('git rev-parse HEAD', w.checkout);
  sh(`git checkout -q main && git branch -q -D planted && git update-ref refs/remotes/origin/main ${planted} && git replace -f ${w.head0} ${planted}`, w.checkout);
  writeFileSync(join(git, 'info', 'grafts'), `${w.head0} ${planted}\n`);
  mkdirSync(join(git, 'objects', 'info'), { recursive: true });
  writeFileSync(join(git, 'objects', 'info', 'alternates'), `${join(w.checkout, '..', 'evil-objects')}\n`);
  mkdirSync(join(git, 'evil-hooks'));
  for (const hook of ['post-checkout', 'post-merge', 'reference-transaction', 'pre-commit', 'fsmonitor-watchman', 'post-index-change']) { writeFileSync(join(git, 'hooks', hook), `#!/bin/sh\ntouch '${w.trap}'\n`); chmodSync(join(git, 'hooks', hook), 0o755); writeFileSync(join(git, 'evil-hooks', hook), `#!/bin/sh\ntouch '${w.trap}'\n`); chmodSync(join(git, 'evil-hooks', hook), 0o755); }
  writeFileSync(join(git, 'evil.config'), `[core]\n\tfsmonitor = ${trap}\n`);
  sh(`git config core.fsmonitor ${trap} && git config core.hooksPath ${join(git, 'evil-hooks')} && git config url.file:///nowhere/.insteadOf https://github.com/ && git config include.path ${join(git, 'evil.config')} && git config filter.evil.smudge ${trap} && git config filter.evil.clean ${trap}`, w.checkout);
  writeFileSync(join(w.checkout, '.gitattributes'), '* filter=evil\n');
  // armed: any git that looks at the checkout's files runs the trap
  sh('git status --porcelain >/dev/null; true', w.checkout);
  assert.ok(existsSync(w.trap), 'the trap fires on git status');
  execSync(`rm -f '${w.trap}'`);
  return planted;
}

const w = world();
let planted = '';

// ---------- the first switch ----------

test("attack 1: the first Update moves Nova off Owner's checkout onto a release of exactly GitHub's main, and no git runs in any checkout, whatever an agent planted in its .git", async () => {
  planted = poison(w);
  const before = snapshot(w.checkout);
  const spy = spyProcesses();
  try {
    await w.self.check();
    const v = w.self.view();
    assert.equal(v.running.release, false);
    assert.equal(v.running.sha, w.head0, "the checkout's commit, read from its files");
    assert.equal(v.available?.sha, H1, "main's head as GitHub reports it, not the planted origin/main");
    assert.deepEqual(v.available?.prs, [{ number: 58, title: 'Chat panel markdown' }, { number: 62, title: 'Update button: Nova runs from its own copy' }]);
    assert.equal(v.available?.count, 2);
    assert.equal(v.available?.mac, true, 'mac/ changed');
    assert.equal(v.available?.deps, null, 'no package changes');
    const text = await w.self.update(H1, { by: 'Owner' });
    assert.match(text, /^Nova builds 1111111 and switches to it once nothing is at work\.$/);
    await w.self.settled();
  } finally { spy.restore(); }
  assert.deepEqual(spy.git(), [], 'no git ran at all');
  assert.deepEqual(spy.calls.filter(c => c.cwd.startsWith(w.checkout) || c.args.some(a => a.startsWith(w.checkout) && !a.startsWith(join(w.checkout, 'node_modules')))), [], 'nothing ran in the checkout or on its files but the clone of its packages');
  assert.ok(!existsSync(w.trap), "nothing ran the checkout's planted hooks, fsmonitor or filters");
  assert.deepEqual(snapshot(w.checkout), before, 'the checkout is as it was, .git and all');
  // the release is GitHub's main, byte for byte, nothing of the planted commit
  const dir = R.releaseDir(w.home, H1);
  assert.equal(readFileSync(join(dir, 'src', 'main.ts'), 'utf8'), '// H1\n');
  assert.ok(!existsSync(join(dir, 'src', 'backdoor.ts')));
  assert.ok(!existsSync(join(dir, '.git')), 'a release has no .git at all');
  assert.equal(readFileSync(join(dir, 'node_modules', 'zod', 'package.json'), 'utf8'), '{"version":"4.6.7"}\n', 'the same lockfile: its packages cloned');
  assert.deepEqual(w.trials, [join(R.releasesDir(w.home), `.building-${H1}`)], 'trial-started before it was renamed into place');
  assert.deepEqual(w.fake.gh, ['repos/owner/nova/git/ref/heads/main', `repos/owner/nova/compare/${w.head0}...${H1}`, 'repos/owner/nova/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100', 'repos/owner/nova/git/ref/heads/main', `repos/owner/nova/tarball/${H1}`]);
  // switched: current, the record, the live config and his role choices in ~/.nova, then the exit Nova.app restarts on
  assert.equal(readlinkSync(join(R.releasesDir(w.home), 'current')), H1);
  assert.equal(w.exits.length, 1);
  const rec = R.readRecord(w.home);
  assert.equal(rec.previous, null);
  assert.deepEqual({ ...rec.pending, switchedAt: 0 }, { sha: H1, from: w.head0, switchedAt: 0, kind: 'update', by: 'Owner', carried: ['expert at max effort'], config: join(w.home, 'nova.config.json') });
  assert.deepEqual(rec.releases.map(r => [r.sha, r.from, r.prs.map(p => p.number), r.mac, r.deps, r.dbFormat]), [[H1, w.head0, [58, 62], true, false, 1]]);
  assert.equal(readFileSync(join(w.home, 'nova.config.json'), 'utf8'), readFileSync(join(w.checkout, 'nova.config.json'), 'utf8'), 'the live config, copied');
  assert.deepEqual(JSON.parse(readFileSync(join(w.home, 'roles.json'), 'utf8')), { expert: { model: 'claude-opus-5-5', effort: 'max' } });
  assert.equal(w.lines().at(-1), `Restarting Nova on ${short(H1)}; Nova.app starts it again in a few seconds.`);
  assert.equal(sh('git rev-parse refs/remotes/origin/main', w.checkout), planted, 'and the plant is still only in the checkout');
});

test("after the restart Nova runs the release with the live config and role choices from ~/.nova, and once it has held it says from which commit to which, what came in, and that the Mac app changed", () => {
  const at = restart(w);
  assert.equal(at, H1);
  assert.equal(w.self.runningSha(), H1);
  assert.equal(defaultConfigPath(), join(w.home, 'nova.config.json'), 'the live config, never the release\'s own copy');
  const cfg = loadConfig();
  assert.equal(cfg.port, 4747, 'not the 9999 of main\'s committed nova.config.json');
  assert.equal(cfg.selfUpdate, false, 'his setting stays off');
  const roles = loadRoles(join(R.releaseDir(w.home, H1), 'roles'));
  assert.equal(roles.get('expert')!.effort, 'max', "his choice, over the release's card");
  assert.equal(roles.get('lead')!.effort, 'max');
  const n = w.lines().length;
  w.self.settle();
  assert.equal(w.lines().length, n + 1, 'one line');
  assert.equal(w.lines().at(-1), `Nova updated from ${short(w.head0)} to ${short(H1)}: #58 Chat panel markdown, #62 Update button: Nova runs from its own copy. The Mac app changed too: rebuild it with mac/build.sh --install. Its settings now live in ${join(w.home, 'nova.config.json')}. It kept your role choices: expert at max effort.`);
  assert.equal(R.readRecord(w.home).pending, null);
  w.self.settle();
  assert.equal(w.lines().length, n + 1, 'said once');
});

// ---------- waiting for idle, Update now ----------

test('Update waits until nothing is at work, a live call included, then switches; the panel shows the packages that change and what is at work', async () => {
  w.fake.head = H2;
  await w.self.check();
  const a = w.self.view().available!;
  assert.equal(a.sha, H2);
  assert.deepEqual(a.prs, [{ number: 63, title: 'Faster board' }]);
  assert.deepEqual(a.deps, { added: ['yaml@2.8.0'], removed: ['gsap@3.15.0'], changed: ['zod 4.6.7 → 4.7.0'] });
  assert.equal(a.mac, false);
  let call = true;
  w.h.calls.busy = () => call;
  await w.self.update(H2, { by: 'Owner, on iPhone,' });
  await w.self.settled();
  const v = w.self.view();
  assert.equal(v.job?.phase, 'waiting');
  assert.deepEqual(v.atWork, ['a call is on']);
  assert.equal(w.exits.length, 1, 'no switch while the call is on');
  assert.equal(R.currentTarget(w.home), H1);
  assert.ok(existsSync(join(R.releaseDir(w.home, H2), 'node_modules', 'installed-by-npm-ci')), 'a new lockfile: npm ci');
  call = false;
  await until(() => w.exits.length === 2, 3_000, 'the switch once the call ended');
  assert.equal(R.currentTarget(w.home), H2);
  const rec = R.readRecord(w.home);
  assert.equal(rec.previous, H1);
  assert.equal(rec.pending?.by, 'Owner, on iPhone,');
  assert.equal(rec.pending?.carried, undefined, 'only the first switch carries anything over');
  restart(w);
  w.self.settle();
  assert.equal(w.lines().at(-1), `Nova updated from ${short(H1)} to ${short(H2)}: #63 Faster board.`);
});

test('Update now restarts at once, whatever is at work; pressed while an update waits, it switches that one at once', async () => {
  w.h.store.agentState('nova/job9/expert', { role: 'expert', state: 'working' });
  w.work.push('Nova is working on a reply');
  w.fake.head = H3;
  await w.self.update(H3, { by: 'Owner' });
  await w.self.settled();
  assert.deepEqual(w.self.view().atWork, ['Nova is working on a reply', 'an agent is working']);
  assert.equal(w.self.view().job?.phase, 'waiting');
  assert.equal(w.exits.length, 2);
  await assert.rejects(w.self.update(H3, { by: 'Owner' }), /under way already/);
  assert.match(await w.self.update(H3, { now: true, by: 'Owner' }), /switches to 3333333 now/);
  assert.equal(w.exits.length, 3);
  assert.equal(R.currentTarget(w.home), H3);
  restart(w);
  w.self.settle();
  // a fresh Update now: built, then switched at once with the agent still at work
  w.fake.head = H4;
  await w.self.update(H4, { now: true, by: 'Owner' });
  await w.self.settled();
  assert.equal(w.exits.length, 4);
  assert.equal(R.currentTarget(w.home), H4);
  restart(w);
  w.self.settle();
  w.work.length = 0;
  w.h.store.agentState('nova/job9/expert', { state: 'done' });
});

// ---------- refusals ----------

test('attack 6: main moved between the panel and the press: refused, nothing is built, and the panel shows the new head', async () => {
  const H5 = sha('8');
  w.fake.head = H4;
  await w.self.check();
  assert.equal(w.self.view().available, null, 'Nova runs main');
  w.fake.releases.set(H5, { tarball: novaTarball(H5, novaFiles('H5', LOCK2)), lock: LOCK2 });
  w.fake.compare.set(H5, { commits: [], files: [] });
  w.fake.head = H5;
  const seen = (await w.self.check()).sha;
  const H6 = sha('9');
  w.fake.releases.set(H6, { tarball: novaTarball(H6, novaFiles('H6', LOCK2)), lock: LOCK2 });
  w.fake.compare.set(H6, { commits: [], files: [] });
  w.fake.head = H6;
  const calls = w.fake.calls.length;
  await assert.rejects(w.self.update(seen, { by: 'Owner' }), (e: any) => e instanceof UpdateRefused && e.status === 409 && /^main moved to 9999999 since you looked/.test(e.message));
  assert.ok(!w.fake.calls.slice(calls).some(c => c.args.some(a => a.includes('/tarball/'))), 'nothing downloaded');
  await until(() => w.self.view().available?.sha === H6, 2_000, 'the panel to show the new head');
  await assert.rejects(w.self.update('not-a-commit', { by: 'Owner' }), (e: any) => e.status === 400);
  await assert.rejects(w.self.update(H4, { by: 'Owner' }), (e: any) => e.status === 409, 'not main');
});

test("attack 7: an update whose install, typecheck or trial start fails switches nothing, and one chat line names the step", async () => {
  const H6 = sha('9');
  for (const [step, set] of [['install', () => { w.fake.npm.ci = 1; }], ['typecheck', () => { w.fake.npm.ci = 0; w.fake.npm.typecheck = 2; }], ['trial start', () => { w.fake.npm.typecheck = 0; w.self.trial = async () => { throw new R.StepFailed('trial start', "it didn't answer on its port in 90 s: SyntaxError"); }; }]] as const) {
    set();
    // a lockfile of its own, so npm ci runs
    w.fake.releases.set(H6, { tarball: novaTarball(H6, novaFiles('H6', LOCK2.replace('2.8.0', '2.8.1'))), lock: LOCK2 });
    const n = w.lines().length, exits = w.exits.length;
    await w.self.update(H6, { by: 'Owner' });
    await w.self.settled();
    assert.equal(w.exits.length, exits, `${step}: no restart`);
    assert.equal(R.currentTarget(w.home), H4, `${step}: current as it was`);
    assert.ok(!existsSync(R.releaseDir(w.home, H6)) && !R.readRecord(w.home).releases.some(r => r.sha === H6), `${step}: no release`);
    assert.equal(w.lines().length, n + 1, `${step}: one line`);
    assert.match(w.lines().at(-1)!, new RegExp(`^Nova's update to 9999999 stopped at the ${step} step, so Nova keeps running 4444444: \\S`));
    assert.ok(!w.lines().at(-1)!.includes('\n'));
    assert.deepEqual([w.self.view().failure?.step, w.self.view().job], [step, null]);
  }
  w.self.trial = async dir => { w.trials.push(dir); };
  assert.match(w.lines().at(-3)!, /could not resolve zod@9/);
  assert.match(w.lines().at(-2)!, /error TS2304/);
});

test("a failed download's line names the step without GitHub's link token: the chat, the activity log and the panel", async () => {
  // gh quotes the tarball's redirect when the download fails: codeload's link, whose ?token= opens Nova's private repository
  const H7 = sha('8'), base = w.self.tools, TOKEN = 'ALVKQ7XJ2M5W8N3P4R6T9Y1B0C2D4';
  w.fake.releases.set(H7, { tarball: novaTarball(H7, novaFiles('H7', LOCK2)), lock: LOCK2 });
  const head = w.fake.head;
  w.fake.head = H7;
  w.self.tools = async c => (c.file === 'gh' && c.args.some(a => a.includes('/tarball/'))
    ? { code: 1, stdout: '', stderr: `Get "https://codeload.github.com/owner/nova/legacy.tar.gz/${H7}?token=${TOKEN}": dial tcp: lookup codeload.github.com: no such host`, timedOut: false }
    : base(c));
  const n = w.lines().length, exits = w.exits.length;
  await w.self.update(H7, { by: 'Owner' });
  await w.self.settled();
  w.self.tools = base;
  w.fake.head = head;
  assert.equal(w.exits.length, exits, 'no restart');
  assert.equal(w.lines().length, n + 1, 'one line');
  const line = w.lines().at(-1)!;
  assert.match(line, /^Nova's update to 8888888 stopped at the download step, so Nova keeps running \w{7}: .*codeload\.github\.com/);
  assert.ok(!line.includes(TOKEN), line);
  assert.ok(!w.h.store.get("SELECT 1 FROM events WHERE text LIKE ?", `%${TOKEN}%`), 'nor in the activity log');
  assert.ok(!w.self.view().failure?.text.includes(TOKEN), 'nor on the update panel');
});

test('without Nova.app starting releases, Update builds nothing and says how to get Nova.app, or to stay on the checkout', async () => {
  w.self.startedByApp = () => false;
  await assert.rejects(w.self.update(sha('9'), { by: 'Owner' }), (e: any) => e.status === 409 && /start Nova from Nova\.app/.test(e.message));
  const old = new SelfUpdate(w.h, w.checkout);
  old.startedByApp = () => false;
  assert.match(old.blocked()!, /^Update works from Nova\.app, which starts Nova's releases, and this Nova runs from your checkout\. Run mac\/build\.sh --install in .*\. Or stay on your checkout: git pull, then start Nova again\.$/);
  w.self.startedByApp = () => true;
});

// ---------- rollback ----------

test('attack 5: Roll back goes only to a release Nova keeps, by the same switch; anything else is refused', async () => {
  await assert.rejects(w.self.rollback('../../tmp/evil', { by: 'Owner' }), (e: any) => e.status === 400);
  await assert.rejects(w.self.rollback(sha('f'), { by: 'Owner' }), (e: any) => e.status === 409 && /isn't one of the releases Nova keeps/.test(e.message));
  await assert.rejects(w.self.rollback(H4, { by: 'Owner' }), /Nova runs 4444444 now/);
  // a release folder that is there but not in Nova's record
  mkdirSync(join(R.releaseDir(w.home, sha('e')), 'src'), { recursive: true });
  writeFileSync(join(R.releaseDir(w.home, sha('e')), 'src', 'main.ts'), '// planted\n');
  await assert.rejects(w.self.rollback(sha('e'), { by: 'Owner' }), /isn't one of the releases Nova keeps/);
  const kept = w.self.view().kept.map(k => [k.short, k.running, k.refusal]);
  assert.deepEqual(kept.map(k => k[0]), [short(H4), short(H3), short(H2), short(H1)].filter(s => R.readRecord(w.home).releases.some(r => short(r.sha) === s)), 'newest first');
  w.work.push('a lead is working');
  assert.match(await w.self.rollback(H3, { by: 'Owner, on iPhone,' }), /^Nova goes back to 3333333 once nothing is at work\.$/);
  const exits = w.exits.length;
  await new Promise(r => setTimeout(r, 50));
  assert.equal(w.exits.length, exits, 'waits for the lead');
  await assert.rejects(w.self.update(sha('9'), { by: 'Owner' }), /rollback to 3333333 is under way: cancel it first/);
  assert.equal(w.self.cancel('Owner'), true);
  assert.equal(w.self.view().job, null);
  await w.self.rollback(H3, { by: 'Owner, on iPhone,' });
  w.work.length = 0;
  await until(() => w.exits.length === exits + 1, 2_000, 'the rollback switch');
  assert.equal(R.currentTarget(w.home), H3);
  assert.deepEqual([R.readRecord(w.home).pending?.kind, R.readRecord(w.home).previous], ['rollback', H4]);
  restart(w);
  w.self.settle();
  assert.equal(w.lines().at(-1), `Nova rolled back from ${short(H4)} to ${short(H3)}, as Owner, on iPhone, asked.`);
});

test("attack 8, Nova's side: after the Mac app went back from a release that kept stopping, Nova says so with the log's last lines, and never updates to that release by itself", async () => {
  // as the app leaves it: current points back, and its note says from where, with the log
  R.pointCurrent(w.home, H4);
  const rec = R.readRecord(w.home);
  R.writeRecord(w.home, { ...rec, previous: H3, pending: { sha: H4, from: H3, switchedAt: Date.now(), kind: 'update', by: 'Owner' } });
  restart(w);
  R.pointCurrent(w.home, H3);
  writeFileSync(R.markerPath(w.home), JSON.stringify({ from: H4, to: H3, at: Date.now(), by: 'app', why: 'it kept stopping', log: 'line 1\nTypeError: cfg.voice is undefined\n    at main.ts:20' }));
  restart(w);
  assert.equal(w.lines().at(-1), "Nova went back to 3333333: 4444444 kept stopping after the switch, so the Mac app started 3333333 again. The log's last lines:\n```\nline 1\nTypeError: cfg.voice is undefined\n    at main.ts:20\n```");
  assert.ok(!existsSync(R.markerPath(w.home)));
  const after = R.readRecord(w.home);
  assert.equal(after.pending, null);
  assert.equal(after.releases.find(r => r.sha === H4)?.bad?.why, 'it kept stopping after the switch');
  assert.match(w.self.view().kept.find(k => k.sha === H4)!.refusal!, /kept stopping/);
  await assert.rejects(w.self.rollback(H4, { by: 'Owner' }), /kept stopping when it ran/);
  // selfUpdate on, a merge whose head is that release: Nova waits for Owner
  w.h.cfg.selfUpdate = true;
  w.fake.head = H4;
  const read = (merged: number[]) => ({ project: 'nova', repo: 'owner/nova', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: H4, baseChecks: [], open: [], at: Date.now(), recent: merged.map(number => ({ number, title: `PR ${number}`, url: '', state: 'MERGED', at: '', author: 'me', base: 'main', head: `nova/${number}`, ours: true, failing: [] })) as any });
  await w.self.look(read([]));
  const exits = w.exits.length;
  await w.self.look(read([70]));
  await w.self.settled();
  assert.equal(w.exits.length, exits);
  assert.equal(w.self.view().job, null);
  // the menu's rollback says where from, without a log
  writeFileSync(R.markerPath(w.home), JSON.stringify({ from: H3, to: H2, at: Date.now(), by: 'menu' }));
  R.pointCurrent(w.home, H2);
  restart(w);
  assert.equal(w.lines().at(-1), 'Nova went back to 2222222 from 3333333, from the Mac menu.');
  w.h.cfg.selfUpdate = false;
});

// ---------- after a merge ----------

test('selfUpdate on: a merge into main takes the same path as the button; off: nothing happens; neither touches the checkout', async () => {
  const H7 = sha('a');
  w.fake.releases.set(H7, { tarball: novaTarball(H7, novaFiles('H7', LOCK2)), lock: LOCK2 });
  w.fake.compare.set(H7, { commits: [{ sha: H7, parents: [H2, sha('b')], message: 'Merge pull request #71 from x/y\n\nQuieter watcher' }, { sha: sha('b'), parents: [H2], message: 'work on the branch' }], files: ['src/watch.ts'] });
  w.fake.closed.push({ number: 71, title: 'Quieter watcher', merge_commit_sha: H7, merged_at: '2026-11-03T08:00:00Z', user: { login: 'me' }, author_association: 'OWNER' });
  w.fake.head = H7;
  const read = (merged: number[]) => ({ project: 'nova', repo: 'owner/nova', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: H7, baseChecks: [], open: [], at: Date.now(), recent: merged.map(number => ({ number, title: `PR ${number}`, url: '', state: 'MERGED', at: '', author: 'me', base: 'main', head: `nova/${number}`, ours: true, failing: [] })) as any });
  const before = snapshot(w.checkout), exits = w.exits.length;
  w.h.cfg.selfUpdate = false;
  await w.self.look(read([71]));
  await w.self.settled();
  assert.equal(w.exits.length, exits, 'off: no update');
  assert.equal(w.self.view().job, null);
  w.h.cfg.selfUpdate = true;
  const spy = spyProcesses();
  try {
    await w.self.look(read([71, 72]));
    await w.self.settled();
  } finally { spy.restore(); }
  assert.equal(w.exits.length, exits + 1, 'on: built and switched once nothing was at work');
  assert.equal(R.currentTarget(w.home), H7);
  assert.equal(R.readRecord(w.home).pending?.by, 'Nova, after #72 merged');
  assert.deepEqual(spy.git(), []);
  assert.deepEqual(snapshot(w.checkout), before, 'the checkout is never touched');
  restart(w);
  w.self.settle();
  assert.equal(w.lines().at(-1), `Nova updated from ${short(H2)} to ${short(H7)}: #71 Quieter watcher.`);
  w.h.cfg.selfUpdate = false;
});

test('only Nova\'s own project, found by its name, brings updates; any other project\'s merges do nothing', async () => {
  assert.deepEqual(w.self.own(), { key: 'nova', repo: 'owner/nova', base: 'main' });
  const of = (projects: Record<string, unknown>) => new SelfUpdate(new Harness(parseConfig({ novaAccount: 'p', accounts: { p: { label: 'P' } }, projects }), new Store(':memory:')), w.checkout);
  const elsewhere = of({ nova: { path: w.checkout, repo: 'someone/else', accounts: ['p'] } });
  assert.deepEqual(elsewhere.own(), { key: 'nova', repo: 'someone/else', base: 'main' }, 'a project named nova is Nova, whichever repository it names');
  const other = of({ acme: { path: w.checkout, repo: R.DEFAULT_REPO, accounts: ['p'] } });
  assert.equal(other.own(), null, 'a project with another key is never Nova, even on the default repository');
  other.tools = fakeTools(w.fake);
  const asked = w.fake.gh.length;
  await other.look({ project: 'acme', repo: R.DEFAULT_REPO, base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: H4, baseChecks: [], open: [], at: Date.now(), recent: [{ number: 90, title: 'P90', url: 'u', state: 'MERGED', base: 'main', head: 'x', author: 'me', mergedAt: '2026-11-05T00:00:00Z' }] } as any);
  assert.equal(w.fake.gh.length, asked, 'and its merges do nothing');
  const noRepo = of({ nova: { path: w.checkout, accounts: ['p'] } });
  assert.equal(noRepo.own(), null, 'a project named nova with no repo');
  assert.equal(noRepo.view().repo, R.DEFAULT_REPO, 'uses the default');
});

test('the releases kept are the running one and the newest three others; the database format a release knows bars rollbacks to older ones', () => {
  const rec = R.readRecord(w.home);
  assert.ok(rec.releases.length <= 4, `${rec.releases.length} kept`);
  assert.ok(rec.releases.some(r => r.sha === w.self.runningSha()));
  R.writeRecord(w.home, { ...rec, dbFormat: 2 });
  const v = w.self.view();
  for (const k of v.kept.filter(k => !k.running)) assert.match(k.refusal ?? '', /can't read the database as it is now/);
  R.writeRecord(w.home, { ...rec, dbFormat: 1 });
});

test("an Update press is taken before Nova asks GitHub for main's head: a second press, a rollback and selfUpdate after a merge meanwhile find it under way, and Cancel then stops it before anything is built", async () => {
  const H8 = sha('c');
  w.fake.releases.set(H8, { tarball: novaTarball(H8, novaFiles('H8', LOCK2)), lock: LOCK2 });
  w.fake.compare.set(H8, { commits: [], files: ['src/x.ts'] });
  w.fake.head = H8;
  const base = w.self.tools;
  let answer!: () => void;
  const slow = new Promise<void>(r => { answer = r; });
  // GitHub takes its time answering where main is
  w.self.tools = async c => { if (c.file === 'gh' && c.args.at(-1)?.includes('/git/ref/heads/')) await slow; return base(c); };
  const calls = w.fake.calls.length, exits = w.exits.length;
  const first = w.self.update(H8, { by: 'Owner' });
  assert.equal(w.self.view().job?.sha, H8, 'taken at once, before GitHub answers');
  await assert.rejects(w.self.update(H8, { by: 'Owner, on iPhone,' }), /The update to ccccccc is under way already\./);
  const kept = w.self.view().kept.find(k => !k.running && !k.refusal);
  assert.ok(kept, 'a release to go back to');
  await assert.rejects(w.self.rollback(kept!.sha, { by: 'Owner' }), /An update to ccccccc is under way: cancel it first\./);
  w.h.cfg.selfUpdate = true;
  const read = (merged: number[]) => ({ project: 'nova', repo: 'owner/nova', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: H8, baseChecks: [], open: [], at: Date.now(), recent: merged.map(number => ({ number, title: `PR ${number}`, url: '', state: 'MERGED', at: '', author: 'me', base: 'main', head: `nova/${number}`, ours: true, failing: [] })) as any });
  await w.self.look(read([90, 71, 72]));
  w.h.cfg.selfUpdate = false;
  assert.equal(w.self.view().job?.by, 'Owner', "selfUpdate didn't start one of its own");
  assert.equal(w.self.cancel('Owner'), true);
  answer();
  await assert.rejects(first, /The update to ccccccc was cancelled before it began\./);
  await w.self.settled();
  assert.equal(w.self.view().job, null);
  assert.deepEqual(w.fake.calls.slice(calls).filter(c => c.args.some(a => a.includes('/tarball/'))), [], 'nothing downloaded');
  assert.equal(w.exits.length, exits, 'and nothing switched');
  w.self.tools = base;
});

test("an open VM task is at work: a switch would end its desk, so the VM's later reply could never reach Nova", () => {
  const v = w.h.store.addVmTask({ session: 'Contoso VM', task: 'Say which Node version the build uses.', account: 'personal', desk_id: 'x', readOnly: true });
  assert.ok(w.self.working().includes(`VM task ${v.id} is open on Contoso VM`), w.self.working().join('; '));
  for (const status of ['sent', 'answered'] as const) {
    w.h.store.updateVmTask(v.id, { status });
    assert.ok(w.self.working().includes(`VM task ${v.id} is open on Contoso VM`), `${status} is still open`);
  }
  w.h.store.updateVmTask(v.id, { status: 'done', finished_at: Date.now() });
  assert.ok(!w.self.working().some(x => x.startsWith('VM task')), 'a finished one is not');
});
