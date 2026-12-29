// Attacks on Nova's own update (src/selfupdate.ts, src/releases.ts) beyond the expert's own tests: what happens when
// Update is pressed twice at once (a double click, the Mac and the phone together, or Owner's press racing selfUpdate
// after a merge). update() checks for an update under way, then awaits GitHub for main's head, then starts its build:
// both presses pass the check before either sets its job, and two builds share one .building-<sha> folder.
import { after, test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeTools, newFake, novaTarball, sha, until } from './update-fixture.ts';
import type { ToolCall } from '../src/releases.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-update-attack-first-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SelfUpdate } = await import('../src/selfupdate.ts');
const R = await import('../src/releases.ts');

const H1 = sha('1');
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'nova' }, 'node_modules/zod': { version: '4.6.7' } } }, null, 2) + '\n';
const card = (name: string) => `---\nname: ${name}\nmodel: claude-opus-5-5\neffort: high\nmaxMinutes: 30\nwrites: false\ncanAsk: false\ntools: Read\ndescription: ${name}\n---\nThe ${name}.\n`;

/** Nova running from Owner's checkout before its first release, with GitHub, npm and the trial start faked. */
function world() {
  const home = mkdtempSync(join(tmpdir(), 'nova-update-attack-home-'));
  process.env.NOVA_HOME = home;
  const checkout = join(mkdtempSync(join(tmpdir(), 'nova-update-attack-')), 'nova');
  for (const d of ['src', 'roles', 'node_modules/zod']) mkdirSync(join(checkout, d), { recursive: true });
  writeFileSync(join(checkout, 'package.json'), '{"name":"nova","type":"module"}\n');
  writeFileSync(join(checkout, 'package-lock.json'), LOCK);
  writeFileSync(join(checkout, 'node_modules', 'zod', 'package.json'), '{"version":"4.6.7"}\n');
  writeFileSync(join(checkout, 'src', 'main.ts'), '// the checkout\n');
  writeFileSync(join(checkout, 'roles', 'expert.md'), card('expert'));
  const cfg = { port: 4747, novaAccount: 'personal', selfUpdate: false, accounts: { personal: { label: 'P' } }, projects: { nova: { label: 'Nova', path: checkout, repo: 'owner/nova', accounts: ['personal'] } } };
  writeFileSync(join(checkout, 'nova.config.json'), JSON.stringify(cfg, null, 2) + '\n');
  execSync('git init -q -b main && git config user.email t@example.com && git config user.name Test && git add -A && git commit -qm pulled', { cwd: checkout, stdio: 'pipe' });
  process.env.NOVA_CONFIG = join(checkout, 'nova.config.json');
  const h = new Harness(parseConfig(structuredClone(cfg)), new Store(':memory:'));
  const fake = newFake(H1);
  fake.releases.set(H1, { tarball: novaTarball(H1, { 'package.json': '{"name":"nova","type":"module"}\n', 'package-lock.json': LOCK, 'src/main.ts': '// H1\n', 'src/db.ts': 'export const DB_FORMAT = 1;\n', 'roles/expert.md': card('expert') }), lock: LOCK });
  fake.compare.set(H1, { commits: [], files: ['src/a.ts'] });
  const self = new SelfUpdate(h, checkout);
  const trials: string[] = [], exits: number[] = [];
  const base = fakeTools(fake);
  // GitHub answers main's head after a moment, as it does over the network
  self.tools = async (c: ToolCall) => {
    if (c.file === 'gh' && c.args.at(-1)?.includes('/git/ref/heads/')) await new Promise(r => setTimeout(r, 30));
    return base(c);
  };
  self.trial = async dir => { trials.push(dir); await new Promise(r => setTimeout(r, 20)); };
  self.exit = () => { exits.push(Date.now()); };
  self.startedByApp = () => true;
  self.atWork = () => [];
  self.idleCheckMs = 10;
  after(() => self.stop());
  const lines = () => h.store.all<{ text: string }>('SELECT text FROM chat ORDER BY id').map(r => r.text);
  return { home, checkout, h, fake, self, trials, exits, lines };
}

test('BREAK: Update pressed twice at once (a double click, or the Mac and the phone together) builds once, and the second press is told an update is under way', async () => {
  const w = world();
  await w.self.check();
  const results = await Promise.allSettled([w.self.update(H1, { by: 'Owner' }), w.self.update(H1, { by: 'Owner, on iPhone,' })]);
  // let whatever the presses started run out
  await until(() => w.self.view().job === null || w.exits.length > 0, 5_000, 'the update to finish').catch(() => {});
  await new Promise(r => setTimeout(r, 200));
  const downloads = w.fake.calls.filter(c => c.args.some(a => a.includes('/tarball/'))).length;
  const refused = results.filter(r => r.status === 'rejected' && /under way/.test(String((r.reason as Error).message)));
  const failures = w.lines().filter(l => /stopped at the .* step/.test(l));
  assert.deepEqual(failures, [], 'no press ends in a failure line');
  assert.equal(downloads, 1, `one build, not two in the same .building-${H1.slice(0, 7)} folder (GitHub's tarball was downloaded ${downloads} times)`);
  assert.equal(refused.length, 1, `the second press is refused as under way; the presses got: ${JSON.stringify(results.map(r => r.status === 'fulfilled' ? r.value : String((r.reason as Error).message)))}`);
  assert.equal(R.currentTarget(w.home), H1, 'and Nova switched to the release');
  assert.equal(w.exits.length, 1, 'restarting once');
});

test('BREAK: a second press that slips in while the first build is at its trial start never leaves Nova recording, and later switching to, a release whose packages were never installed', async () => {
  const w = world();
  await w.self.check();
  const base = w.self.tools;
  let heads = 0, bAtInstall = false, releaseB!: () => void;
  const bHeld = new Promise<void>(r => { releaseB = r; });
  let gate!: () => void;
  const aHeld = new Promise<void>(r => { gate = r; });
  // the second press's read of main's head comes back later than the first's, as it can over the network
  w.self.tools = async (c: ToolCall) => {
    if (c.file === 'gh' && c.args.at(-1)?.includes('/git/ref/heads/')) await new Promise(r => setTimeout(r, heads++ === 0 ? 0 : 150));
    // the second build reaches its install while the first is still at its trial start
    if (c.file === '/bin/cp' && w.trials.length >= 1) { bAtInstall = true; await bHeld; }
    return base(c);
  };
  w.self.trial = async dir => { w.trials.push(dir); if (w.trials.length === 1) await aHeld; };
  const presses = Promise.allSettled([w.self.update(H1, { by: 'Owner' }), w.self.update(H1, { by: 'Owner, on iPhone,' })]);
  await until(() => w.trials.length === 1, 5_000, 'the first trial start');
  // a fair chance for a second build to start on the same folder
  await until(() => bAtInstall, 1_000, 'a second build').catch(() => {});
  gate();
  await until(() => R.readRecord(w.home).releases.some(r => r.sha === H1), 2_000, 'the first build to finish').catch(() => {});
  releaseB();
  await presses;
  await until(() => w.self.view().job === null || w.exits.length > 0, 5_000, 'the builds to end').catch(() => {});
  await new Promise(r => setTimeout(r, 100));
  const dir = R.releaseDir(w.home, H1);
  if (R.readRecord(w.home).releases.some(r => r.sha === H1)) {
    assert.ok(existsSync(join(dir, 'node_modules', 'zod', 'package.json')), `a release Nova records as built has the packages its install gave it (it holds: ${existsSync(dir) ? readdirSync(dir).join(', ') : 'nothing'})`);
  }
  // Owner presses Update again after the failure line: whatever Nova switches to passed every step
  if (!w.exits.length) {
    w.self.tools = base;
    w.self.trial = async d => { w.trials.push(d); };
    await w.self.update(H1, { now: true, by: 'Owner' }).catch(() => {});
    await w.self.settled();
  }
  if (R.currentTarget(w.home) === H1) assert.ok(existsSync(join(dir, 'node_modules', 'zod', 'package.json')), 'the release switched to has its packages installed');
  assert.equal(w.lines().filter(l => /stopped at the .* step/.test(l)).length, 0, `no failure line from a build pulled out from under another: ${w.lines().join(' | ')}`);
});
