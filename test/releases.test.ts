// Nova's releases (src/releases.ts): GitHub's tarball of exactly one commit, read before anything of it is written and
// refused when an entry is an absolute path, climbs out with .., is a device or a hard link, or links anywhere but down
// from where it is; packages cloned or installed with tools from system and Homebrew folders and caches of Nova's own;
// the `current` link swapped in one rename; and the kept releases pruned to the last three besides the running one.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { newFake, novaTarball, sha, tarGz, fakeTools } from './update-fixture.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-releases-test-'));
process.env.NOVA_HOME = home;
const R = await import('../src/releases.ts');
const { agentSandbox } = await import('../src/sandbox.ts');
const { within } = await import('../src/policy.ts');

const A = sha('a'), B = sha('b'), C = sha('c'), D = sha('d'), E = sha('e');
const top = `owner-nova-${A.slice(0, 7)}/`;
const files = { 'package.json': '{"name":"nova"}\n', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{},"node_modules/zod":{"version":"4.6.7"}}}\n', 'src/main.ts': '// A\n', 'src/db.ts': 'export const DB_FORMAT = 1;\n', 'roles/expert.md': '---\nname: expert\nmodel: claude-opus-5-5\neffort: high\ntools: Read\ndescription: x\n---\nhi\n', 'nova.config.json': '{"port":9999}\n' };

/** The code Nova runs now: its lockfile and packages, which a build clones when the lockfile is the same. */
function running(lock = files['package-lock.json']) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-running-'));
  writeFileSync(join(dir, 'package-lock.json'), lock);
  mkdirSync(join(dir, 'node_modules', 'zod'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'zod', 'package.json'), '{"version":"4.6.7"}');
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  symlinkSync('../zod/package.json', join(dir, 'node_modules', '.bin', 'zod-link'));
  return dir;
}
function build(sha_: string, tarball: Buffer, o: { lock?: string; trial?: (dir: string) => Promise<void>; npm?: { ci: number; typecheck: number }; down?: boolean } = {}) {
  const fake = newFake(sha_);
  fake.releases.set(sha_, { tarball });
  if (o.npm) fake.npm = o.npm;
  fake.down = !!o.down;
  const run = running(o.lock);
  const trials: string[] = [];
  const steps: string[] = [];
  const p = R.buildRelease({ home, sha: sha_, repo: 'owner/nova', running: run, tools: fakeTools(fake), gh: { cwd: join(home, 'github'), env: { PATH: R.BUILD_PATH } }, trial: o.trial ?? (async dir => { trials.push(dir); }), onStep: s => steps.push(s) });
  return { p, fake, trials, steps, run };
}
/** What is in the releases folder but the build's private caches. */
const leftovers = () => readdirSync(R.releasesDir(home)).filter(n => n !== '.cache' && n !== 'releases.json');

// ---------- the tarball ----------

test("a GitHub tarball of exactly the commit is read whole: its entries, pax long names, and the commit in its global header", () => {
  const long = `${top}${'deep/'.repeat(30)}file.ts`;
  const t = R.tarEntries(tarGz([{ path: top, type: 'dir' }, { path: `${top}src/main.ts`, body: 'x' }, { path: long, body: 'y' }, { path: `${top}link`, type: 'symlink', link: 'src/main.ts' }], A));
  assert.equal(t.comment, A);
  assert.deepEqual(t.entries.map(e => [e.path, e.type]), [[top, 'dir'], [`${top}src/main.ts`, 'file'], [long, 'file'], [`${top}link`, 'symlink']]);
  assert.equal(R.tarRefusal(t, A), null);
  assert.match(R.tarRefusal(t, B)!, /^the tarball is of another commit/);
  assert.throws(() => R.tarEntries(Buffer.from('not gzip')));
  // a header whose checksum doesn't add up
  const raw = gunzipSync(tarGz([{ path: `${top}x`, body: 'x' }]));
  raw[0] ^= 1;
  assert.throws(() => R.tarEntries(gzipSync(raw)), /checksum/);
});

test('attack 3: a tarball entry with an absolute path, a .., a link out, a hard link or a device is refused, whole', () => {
  const ok = [{ path: top, type: 'dir' as const }, { path: `${top}src/main.ts`, body: '//' }];
  const refused = (extra: any[], why: RegExp) => assert.match(R.tarRefusal(R.tarEntries(tarGz([...ok, ...extra], A)), A) ?? 'accepted', why, JSON.stringify(extra));
  refused([{ path: '/etc/evil', body: 'x' }], /is an absolute path/);
  refused([{ path: `${top}../evil`, body: 'x' }], /climbs out with \.\./);
  refused([{ path: `${top}src/../../evil`, body: 'x' }], /climbs out with \.\./);
  refused([{ path: 'elsewhere/evil', body: 'x' }], /outside the tarball's top folder/);
  refused([{ path: `${top}l`, type: 'symlink', link: '/Users/sam/.ssh' }], /links to an absolute path/);
  refused([{ path: `${top}l`, type: 'symlink', link: '../../.nova/token' }], /links outside its folder/);
  // lexically inside, but through a link that points up it would leave: any .. in a link is refused
  refused([{ path: `${top}a/s`, type: 'symlink', link: 'x/..' }], /links outside its folder/);
  refused([{ path: `${top}h`, type: 'hardlink', link: `${top}src/main.ts` }], /is a hard link/);
  refused([{ path: `${top}p`, type: 'fifo' }], /special file/);
  refused([{ path: `${top}./x`, body: 'x' }], /not a plain path/);
  assert.equal(R.tarRefusal(R.tarEntries(tarGz([...ok, { path: `${top}l`, type: 'symlink', link: 'src/main.ts' }], A)), A), null, 'a link down into the release is fine');
});

test('attack 3: a refused tarball builds nothing: the half-built folder goes, nothing lands outside, and the step says why', async () => {
  const outside = join(home, 'planted');
  const base = [{ path: top, type: 'dir' as const }, { path: `${top}package.json`, body: '{}' }, { path: `${top}src/`, type: 'dir' as const }, { path: `${top}src/main.ts`, body: '//' }];
  for (const [i, extra] of [
    { path: `${top}x`, type: 'symlink', link: outside },
    { path: `${top}../planted`, body: 'gotcha' },
    { path: '/tmp/nova-planted-by-a-tarball', body: 'gotcha' },
    { path: `${top}dev`, type: 'fifo' },
  ].entries()) {
    const b = build(A, tarGz([...base, extra as any], A));
    await assert.rejects(b.p, (e: any) => e instanceof R.StepFailed && e.step === 'unpack' && /refused the tarball/.test(e.message), `case ${i}`);
    assert.deepEqual(leftovers(), [], `case ${i}: no .building or .download left, and no release`);
    assert.ok(!existsSync(outside) && !existsSync('/tmp/nova-planted-by-a-tarball'), `case ${i}: nothing written outside`);
    assert.equal(b.trials.length, 0, 'never got as far as a trial');
    assert.ok(!b.fake.calls.some(c => c.file === '/usr/bin/tar'), 'tar never ran on it');
  }
  // a tarball of another commit than the one asked for
  const other = build(A, novaTarball(B, files));
  await assert.rejects(other.p, /tarball is of another commit/);
});

// ---------- the build ----------

test('a release is GitHub\'s tarball unpacked without its top folder, packages cloned when the lockfile is the same, typechecked and trial-started, then renamed whole', async () => {
  const b = build(A, novaTarball(A, files));
  const r = await b.p;
  assert.equal(r.dir, R.releaseDir(home, A));
  assert.equal(r.cloned, true);
  assert.equal(r.dbFormat, 1);
  assert.deepEqual(b.steps, ['download', 'unpack', 'install', 'typecheck', 'trial start']);
  assert.equal(readFileSync(join(r.dir, 'src', 'main.ts'), 'utf8'), '// A\n');
  assert.equal(readFileSync(join(r.dir, 'node_modules', 'zod', 'package.json'), 'utf8'), '{"version":"4.6.7"}', 'cloned from the running code');
  assert.ok(lstatSync(join(r.dir, 'node_modules', '.bin', 'zod-link')).isSymbolicLink(), 'links kept as links');
  assert.equal(b.trials.length, 1);
  assert.match(b.trials[0], /\/\.building-a{40}$/, 'the trial ran on the half-built folder, before the rename');
  assert.ok(!b.fake.calls.some(c => c.args.includes('ci')), 'no npm ci for an unchanged lockfile');
  assert.deepEqual(leftovers(), [A]);
});

test('attack 2: a changed lockfile is installed by npm ci with npm\'s cache, node-gyp\'s headers and TMPDIR in Nova\'s own folder, never the caches and temp folders agents may write', async () => {
  // what an agent could have left in the environment Nova itself was started with
  process.env.npm_config_cache = join(homedir(), '.npm');
  process.env.NODE_OPTIONS = '--require /private/tmp/evil.js';
  try {
    const lock = '{"lockfileVersion":3,"packages":{"":{},"node_modules/zod":{"version":"4.7.0"}}}\n';
    const b = build(B, novaTarball(B, { ...files, 'package-lock.json': lock }));
    const r = await b.p;
    assert.equal(r.cloned, false);
    assert.ok(existsSync(join(r.dir, 'node_modules', 'installed-by-npm-ci')));
    const npm = b.fake.calls.filter(c => c.file === process.execPath);
    assert.deepEqual(npm.map(c => c.args.slice(1, 3)), [['ci', '--no-audit'], ['run', 'typecheck']]);
    const own = R.buildCache(home);
    for (const c of npm) {
      assert.match(c.args[0], /\/npm-cli\.js$/);
      assert.ok(isAbsolute(c.args[0]), 'npm by absolute path, run by the node Nova runs on');
      assert.deepEqual(c.env, R.buildEnv(home), 'exactly the build environment, nothing of Nova\'s own');
      for (const k of ['npm_config_cache', 'npm_config_devdir', 'TMPDIR', 'XDG_CACHE_HOME']) assert.ok(within(c.env[k], own), `${k}=${c.env[k]} is in Nova's own folder`);
      assert.equal(c.env.NODE_OPTIONS, undefined, "Nova's own NODE_OPTIONS doesn't reach the install");
      assert.equal(c.env.PYTHONNOUSERSITE, '1', "node-gyp's python skips the user's site-packages");
      assert.equal(c.env.xcrun_nocache, '1', "xcrun never reads its lookups from the user temp folder, where agents write");
    }
    // with a real home, no folder the install reads or writes is one an agent's sandbox may write: not ~/.npm,
    // ~/Library/Caches/node-gyp, ~/.cache, /private/tmp or the user temp folders (this test's own home, and this suite's HOME, may be temp folders)
    const real = '/Users/z/.nova', env = R.buildEnv(real);
    const agentWrites = agentSandbox({ novaHome: real, home: '/Users/z', cwd: join(real, 'worktrees', 'x'), writes: true }).filesystem.allowWrite;
    assert.ok(agentWrites.some(w => w.endsWith('/.npm')) && agentWrites.includes('/private/tmp'), 'the shared caches are what agents write');
    const shared = [...agentWrites, '/tmp', '/var/folders'];
    for (const [k, v] of Object.entries(env)) {
      if (!v.startsWith('/') || k === 'HOME') continue;
      for (const part of k === 'PATH' ? v.split(':') : [v]) assert.ok(!shared.some(w => within(part, w) || within(w, part)), `${k}=${part} is no folder an agent writes`);
    }
    assert.ok(within(env.npm_config_cache, join(real, 'releases')) && within(env.npm_config_devdir, join(real, 'releases')) && within(env.TMPDIR, join(real, 'releases')));
    for (const d of ['npm', 'node-gyp', 'tmp', 'xdg']) assert.equal(statSync(join(own, d)).mode & 0o777, 0o700, `${d} is Nova's alone`);
  } finally { delete process.env.npm_config_cache; delete process.env.NODE_OPTIONS; }
});

test('attack 10: every tool a build runs is by absolute path, or gh on the system and Homebrew PATH, and no folder on that PATH is one an agent writes', async () => {
  const b = build(C, novaTarball(C, { ...files, 'package-lock.json': '{"changed":true}' }));
  await b.p;
  assert.ok(b.fake.calls.length >= 4);
  for (const c of b.fake.calls) {
    assert.ok(c.file === 'gh' || isAbsolute(c.file), `${c.file} by absolute path`);
    assert.equal(c.env.PATH, R.BUILD_PATH, `${c.file}'s PATH`);
  }
  assert.equal(R.BUILD_PATH, '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  const agentWrites = agentSandbox({ novaHome: home, cwd: join(home, 'worktrees', 'x'), writes: true }).filesystem.allowWrite;
  for (const dir of R.BUILD_PATH.split(':')) assert.ok(!agentWrites.some(w => within(dir, w) || within(w, dir)), `${dir} is no agent's`);
});

test('attack 7: a release that fails its install, typecheck or trial start is never renamed into place, and the step says why', async () => {
  const lock = '{"lockfileVersion":3,"packages":{"node_modules/x":{"version":"1"}}}';
  for (const [step, o] of [
    ['install', { npm: { ci: 1, typecheck: 0 } }],
    ['typecheck', { npm: { ci: 0, typecheck: 2 } }],
    ['trial start', { npm: { ci: 0, typecheck: 0 }, trial: async () => { throw new Error('it stopped (exit 1) before it answered: SyntaxError'); } }],
  ] as const) {
    const b = build(D, novaTarball(D, { ...files, 'package-lock.json': lock }), o as any);
    await assert.rejects(b.p, (e: any) => e instanceof R.StepFailed && e.step === step, step);
    assert.ok(!existsSync(R.releaseDir(home, D)), `${step}: no release`);
    assert.ok(!leftovers().some(n => n.includes(D)), `${step}: nothing of it left`);
  }
  const b = build(D, novaTarball(D, files), { npm: { ci: 0, typecheck: 2 } });
  await assert.rejects(b.p, /error TS2304/, 'the error\'s tail is in the message');
  // GitHub down
  const down = build(E, novaTarball(E, files), { down: true });
  await assert.rejects(down.p, (e: any) => e.step === 'download' && /HTTP 503/.test(e.message));
  assert.ok(!existsSync(R.releaseDir(home, E)));
});

// ---------- the link, the record, the checkout's commit ----------

test('current is a link swapped in one rename, to a release folder only; a code folder is a release only inside this home\'s releases', () => {
  assert.equal(R.currentTarget(home), null);
  R.pointCurrent(home, A);
  assert.equal(readlinkSync(join(R.releasesDir(home), 'current')), A, 'relative: the folder beside it');
  assert.equal(R.currentTarget(home), A);
  assert.throws(() => R.pointCurrent(home, E), /no release/);
  assert.throws(() => R.pointCurrent(home, '../../etc'), /no release/);
  assert.equal(R.currentTarget(home), A);
  assert.equal(R.releaseOf(R.releaseDir(home, A), home), A);
  assert.equal(R.releaseOf(R.releaseDir(home, A) + '/', home), A);
  assert.equal(R.releaseOf(join(home, 'releases', 'current'), home), A, 'through the link, the release it names');
  assert.equal(R.releaseOf(mkdtempSync(join(tmpdir(), 'nova-checkout-')), home), null);
  R.pointCurrent(home, null);
  assert.equal(R.currentTarget(home), null);
});

test("a checkout's commit is read from its .git files without git: for what Nova says only", () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-head-'));
  assert.equal(R.checkoutHead(dir), null);
  mkdirSync(join(dir, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(dir, '.git', 'packed-refs'), `# pack-refs\n${B} refs/heads/main\n`);
  assert.equal(R.checkoutHead(dir), B);
  writeFileSync(join(dir, '.git', 'refs', 'heads', 'main'), `${C}\n`);
  assert.equal(R.checkoutHead(dir), C, 'a loose ref first');
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/../../../etc/passwd\n');
  assert.equal(R.checkoutHead(dir), null);
});

test("what came in: pull requests GitHub's list says merged at one of the commits, never one a commit's message names; packages by the lockfiles", () => {
  const prs = R.prsBetween([{ sha: A }, { sha: B }, { sha: C }], [
    { number: 61, title: 'Live calls on ElevenLabs', merge_commit_sha: C, merged_at: '2026-11-02', user: { login: 'me' }, author_association: 'OWNER' },
    { number: 9, title: 'old', merge_commit_sha: D, merged_at: '2026-01-01', user: { login: 'me' }, author_association: 'OWNER' },
    { number: 12, title: 'closed, never merged', merge_commit_sha: A, merged_at: null, user: { login: 'me' }, author_association: 'OWNER' },
  ]);
  assert.deepEqual(prs, [{ number: 61, title: 'Live calls on ElevenLabs' }]);
  const lock = (p: Record<string, string>) => JSON.stringify({ packages: { '': {}, ...Object.fromEntries(Object.entries(p).map(([k, v]) => [`node_modules/${k}`, { version: v }])), 'node_modules/a/node_modules/b': { version: '9' } } });
  assert.deepEqual(R.lockDiff(lock({ zod: '4.6.7', gsap: '3.15.0', '@xterm/xterm': '6.0.0' }), lock({ zod: '4.7.0', '@xterm/xterm': '6.0.0', yaml: '2.0.0' })), { added: ['yaml@2.0.0'], removed: ['gsap@3.15.0'], changed: ['zod 4.6.7 → 4.7.0'] });
});

test("the first switch: the live config is copied into ~/.nova only when none is there, and the checkout's role choices that differ from the release's are carried over and named", () => {
  const checkout = mkdtempSync(join(tmpdir(), 'nova-checkout-'));
  mkdirSync(join(checkout, 'roles'));
  writeFileSync(join(checkout, 'nova.config.json'), '{"mine":true}');
  const card = (name: string, model: string, effort?: string) => `---\nname: ${name}\nmodel: ${model}\n${effort ? `effort: ${effort}\n` : ''}tools: Read\ndescription: x\n---\nhi\n`;
  writeFileSync(join(checkout, 'roles', 'expert.md'), card('expert', 'claude-opus-5-5', 'max'));
  writeFileSync(join(checkout, 'roles', 'lead.md'), card('lead', 'claude-sonnet-5-5'));
  writeFileSync(join(checkout, 'roles', 'nova.md'), card('nova', 'claude-opus-5-5', 'max'));
  const release = mkdtempSync(join(tmpdir(), 'nova-rel-'));
  mkdirSync(join(release, 'roles'));
  writeFileSync(join(release, 'roles', 'expert.md'), card('expert', 'claude-opus-5-5', 'high'));
  writeFileSync(join(release, 'roles', 'lead.md'), card('lead', 'claude-opus-5-5', 'max'));
  writeFileSync(join(release, 'roles', 'nova.md'), card('nova', 'claude-opus-5-5', 'max'));
  writeFileSync(join(release, 'roles', 'scout.md'), card('scout', 'claude-opus-5-5', 'high'));
  const where = mkdtempSync(join(tmpdir(), 'nova-home-'));
  const file = join(where, 'roles.json');
  assert.deepEqual(R.carryRoleChoices(checkout, release, file), ['expert at max effort', 'lead on claude-sonnet-5-5']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { expert: { model: 'claude-opus-5-5', effort: 'max' }, lead: { model: 'claude-sonnet-5-5', effort: null } });
  // his own choice already in ~/.nova is never overwritten
  writeFileSync(file, JSON.stringify({ expert: { model: 'claude-haiku-5-5', effort: 'low' } }));
  assert.deepEqual(R.carryRoleChoices(checkout, release, file), ['lead on claude-sonnet-5-5']);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).expert.model, 'claude-haiku-5-5');
  const live = join(where, 'nova.config.json');
  assert.equal(R.copyLiveConfig(join(checkout, 'nova.config.json'), live), live);
  assert.equal(readFileSync(live, 'utf8'), '{"mine":true}');
  assert.equal(statSync(live).mode & 0o777, 0o600);
  writeFileSync(join(checkout, 'nova.config.json'), '{"newer":true}');
  assert.equal(R.copyLiveConfig(join(checkout, 'nova.config.json'), live), null, 'never over one');
  assert.equal(readFileSync(live, 'utf8'), '{"mine":true}');
});

test('pruning keeps the running release, the previous one and the newest others up to three, and removes only release folders', () => {
  const h2 = mkdtempSync(join(tmpdir(), 'nova-prune-'));
  const shas = ['1', '2', '3', '4', '5', '6'].map(sha);
  for (const s of shas) mkdirSync(join(R.releaseDir(h2, s), 'src'), { recursive: true });
  mkdirSync(join(R.releasesDir(h2), `.building-${sha('7')}`));
  mkdirSync(join(R.releasesDir(h2), 'not-a-release'));
  R.writeRecord(h2, { releases: shas.map((s, i) => ({ sha: s, builtAt: i, from: null, prs: [], mac: false, deps: false, dbFormat: 1 })), previous: shas[0], pending: null });
  R.pointCurrent(h2, shas[1]);
  const gone = R.prune(h2, shas[1]);
  assert.deepEqual(gone.sort(), [shas[2]].sort(), 'running 2 and previous 1 stay, and the newest three others: 6, 5, 4');
  assert.deepEqual(R.readRecord(h2).releases.map(r => r.sha).sort(), [shas[0], shas[1], shas[3], shas[4], shas[5]].sort());
  assert.ok(!existsSync(join(R.releasesDir(h2), `.building-${sha('7')}`)), "a build that was cut off doesn't linger");
  assert.ok(existsSync(join(R.releasesDir(h2), 'not-a-release')), 'only what Nova made goes');
});

// ---------- one build at a time, and nothing of it outlives Nova ----------

test("two builds of one commit at once: the second is refused before it touches anything, and the first's folder and download stay its own", async () => {
  const F = sha('f');
  let hold!: () => void;
  const held = new Promise<void>(r => { hold = r; });
  const first = build(F, novaTarball(F, files), { trial: async () => { await held; } });
  await new Promise(r => setTimeout(r, 50));
  assert.ok(existsSync(join(R.releasesDir(home), `.building-${F}`)), 'the first is at its trial start');
  const second = build(F, novaTarball(F, files));
  await assert.rejects(second.p, (e: any) => e instanceof R.StepFailed && e.step === 'download' && /a build of fffffff is under way already/.test(e.message));
  assert.equal(second.fake.calls.length, 0, 'it ran nothing');
  // and pruning while it builds leaves its folder alone; afterwards, leftovers of a build cut off go
  assert.equal(R.building(home), true);
  mkdirSync(join(R.releasesDir(home), `.building-${sha('9')}`));
  R.prune(home, null);
  assert.ok(existsSync(join(R.releasesDir(home), `.building-${F}`)), "a build's own folder is its own until it ends");
  hold();
  const r = await first.p;
  assert.ok(existsSync(join(r.dir, 'node_modules', 'zod', 'package.json')));
  assert.equal(R.building(home), false);
  R.prune(home, null);
  assert.ok(!existsSync(join(R.releasesDir(home), `.building-${sha('9')}`)), 'a leftover goes once nothing builds');
});

test('stopTools stops what a build has running, its tools and its trial start, as Nova shuts down', async () => {
  const t0 = Date.now();
  const tool = R.runTool({ file: '/bin/sleep', args: ['30'], cwd: home, env: { PATH: R.BUILD_PATH }, timeoutMs: 60_000 });
  const d = mkdtempSync(join(tmpdir(), 'nova-trial-stop-'));
  mkdirSync(join(d, 'src'));
  writeFileSync(join(d, 'src', 'main.ts'), 'setInterval(() => {}, 1000);\n');
  writeFileSync(join(home, 'stop.config.json'), JSON.stringify({ port: 1, novaAccount: 'p', accounts: { p: { label: 'P' } }, projects: {} }));
  const trial = R.trialStart(d, { home, config: join(home, 'stop.config.json'), timeoutMs: 60_000 });
  await new Promise(r => setTimeout(r, 500));
  R.stopTools();
  const [t, s] = await Promise.allSettled([tool, trial]);
  assert.equal(t.status, 'fulfilled');
  assert.notEqual((t as PromiseFulfilledResult<any>).value.code, 0, 'the tool was stopped');
  assert.equal(s.status, 'rejected', 'the trial start stopped before it answered');
  assert.ok(Date.now() - t0 < 15_000, 'at once, not at their time limits');
  assert.ok(!readdirSync(R.releasesDir(home)).some(n => n.startsWith('.trial-')), 'its throwaway home is gone');
});
