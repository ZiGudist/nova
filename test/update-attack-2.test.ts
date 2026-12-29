// Second attack on Nova's own update (src/selfupdate.ts), on what the fix for the double press changed: update() now
// takes the press before it asks GitHub for main's head, and an "Update now" that arrives during that read upgrades the
// press instead of being refused. The panel shows "Update now…" as soon as the first press is taken, so this is the
// path a quick second click takes. Whatever GitHub then says, each press must be told the truth: a press that ends in
// nothing (main moved, GitHub down) is refused, never answered with "Nova restarts on it".
import { after, test } from 'node:test';
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeTools, newFake, novaTarball, sha } from './update-fixture.ts';
import type { ToolCall } from '../src/releases.ts';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-update-attack2-first-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SelfUpdate } = await import('../src/selfupdate.ts');
const R = await import('../src/releases.ts');

const H1 = sha('1'), H2 = sha('2');
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'nova' }, 'node_modules/zod': { version: '4.6.7' } } }, null, 2) + '\n';
const card = (name: string) => `---\nname: ${name}\nmodel: claude-opus-5-5\neffort: high\nmaxMinutes: 30\nwrites: false\ncanAsk: false\ntools: Read\ndescription: ${name}\n---\nThe ${name}.\n`;

/** Nova running from Owner's checkout before its first release, with GitHub, npm and the trial start faked. */
function world() {
  const home = mkdtempSync(join(tmpdir(), 'nova-update-attack2-home-'));
  process.env.NOVA_HOME = home;
  const checkout = join(mkdtempSync(join(tmpdir(), 'nova-update-attack2-')), 'nova');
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
  const files = (tag: string) => ({ 'package.json': '{"name":"nova","type":"module"}\n', 'package-lock.json': LOCK, 'src/main.ts': `// ${tag}\n`, 'src/db.ts': 'export const DB_FORMAT = 1;\n', 'roles/expert.md': card('expert') });
  fake.releases.set(H1, { tarball: novaTarball(H1, files('H1')), lock: LOCK });
  fake.releases.set(H2, { tarball: novaTarball(H2, files('H2')), lock: LOCK });
  fake.compare.set(H1, { commits: [], files: ['src/a.ts'] });
  fake.compare.set(H2, { commits: [], files: ['src/b.ts'] });
  const self = new SelfUpdate(h, checkout);
  const exits: number[] = [];
  const base = fakeTools(fake);
  // GitHub's answer for main's head is held until the test lets it go, as a slow network holds it
  let answer: () => void = () => {};
  const held = () => new Promise<void>(r => { answer = r; });
  let hold: Promise<void> | null = null;
  self.tools = async (c: ToolCall) => {
    if (c.file === 'gh' && c.args.at(-1)?.includes('/git/ref/heads/') && hold) await hold;
    return base(c);
  };
  self.trial = async () => {};
  self.exit = () => { exits.push(Date.now()); };
  self.startedByApp = () => true;
  self.atWork = () => [];
  self.idleCheckMs = 10;
  after(() => self.stop());
  const lines = () => h.store.all<{ text: string }>('SELECT text FROM chat ORDER BY id').map(r => r.text);
  const holdHead = () => { hold = held(); };
  const letHeadGo = () => { answer(); hold = null; };
  return { home, checkout, h, fake, self, exits, lines, holdHead, letHeadGo };
}

const said = (r: PromiseSettledResult<string>) => (r.status === 'fulfilled' ? `accepted: ${r.value}` : `refused: ${String((r.reason as Error).message)}`);
const downloads = (w: ReturnType<typeof world>) => w.fake.calls.filter(c => c.args.some(a => a.includes('/tarball/'))).length;

test('BREAK: Update, then Update now while Nova still asks GitHub for main, and main has moved: the Update now press is refused too, never told Nova restarts on it', async () => {
  const w = world();
  await w.self.check();
  assert.equal(w.self.view().available?.sha, H1, 'the panel shows main at H1');
  // Owner presses Update; GitHub takes a moment to say where main is
  w.holdHead();
  const first = w.self.update(H1, { by: 'Owner' }).then(t => t);
  // the panel now shows the press as under way, with its "Update now…" button: he taps it
  assert.equal(w.self.view().job?.sha, H1);
  const second = w.self.update(H1, { now: true, by: 'Owner' }).then(t => t);
  // meanwhile a merge moved main on
  w.fake.head = H2;
  w.letHeadGo();
  const [a, b] = await Promise.allSettled([first, second]);
  await w.self.settled();
  assert.equal(downloads(w), 0, 'nothing was built: main moved');
  assert.equal(w.exits.length, 0, 'and nothing switched');
  assert.equal(a.status, 'rejected', `the first press is refused (${said(a)})`);
  assert.equal(b.status, 'rejected', `the Update now press, which ends in nothing as well, is refused, not told it happens: it was ${said(b)}`);
  assert.match(String((b as PromiseRejectedResult).reason?.message), /main moved/, 'and it says why');
});

test('BREAK: Update, then Update now while Nova still asks GitHub for main, and GitHub fails: the Update now press is refused with GitHub\'s failure, never told Nova restarts on it', async () => {
  const w = world();
  await w.self.check();
  w.holdHead();
  const first = w.self.update(H1, { by: 'Owner' }).then(t => t);
  const second = w.self.update(H1, { now: true, by: 'Owner, on iPhone,' }).then(t => t);
  w.fake.down = true;
  w.letHeadGo();
  const [a, b] = await Promise.allSettled([first, second]);
  await w.self.settled();
  w.fake.down = false;
  assert.equal(downloads(w), 0, 'nothing was built');
  assert.equal(w.exits.length, 0, 'and nothing switched');
  assert.equal(w.self.view().job, null, 'nothing is under way');
  assert.equal(a.status, 'rejected', `the first press is refused (${said(a)})`);
  assert.equal(b.status, 'rejected', `the Update now press is refused as well, not told it happens: it was ${said(b)}`);
});

test('held: Update, then Update now while Nova still asks GitHub, and main is where the panel said: one build, and Nova restarts on it at once', async () => {
  const w = world();
  await w.self.check();
  // something at work: only "now" switches without waiting for it
  w.self.atWork = () => ["Nova's turn"];
  w.holdHead();
  const first = w.self.update(H1, { by: 'Owner' });
  const second = w.self.update(H1, { now: true, by: 'Owner' });
  w.letHeadGo();
  const [a, b] = await Promise.allSettled([first, second]);
  assert.equal(a.status, 'fulfilled', said(a));
  assert.equal(b.status, 'fulfilled', said(b));
  await w.self.settled();
  assert.equal(downloads(w), 1, 'one build');
  assert.equal(w.exits.length, 1, 'restarted at once, though something was at work');
  assert.equal(R.currentTarget(w.home), H1);
});

test('held: a press that slipped in during the read is refused as under way, and a press after a failed read starts afresh', async () => {
  const w = world();
  await w.self.check();
  w.holdHead();
  const first = w.self.update(H1, { by: 'Owner' });
  await assert.rejects(w.self.update(H1, { by: 'Owner, on iPhone,' }), /under way already/);
  await assert.rejects(w.self.rollback(H1, { by: 'Owner' }), /under way|isn't one of the releases/);
  w.fake.down = true;
  w.letHeadGo();
  await assert.rejects(first, /GitHub didn't answer/);
  w.fake.down = false;
  assert.equal(w.self.view().job, null, 'the failed read gave the press back');
  assert.equal(await w.self.update(H1, { now: true, by: 'Owner' }).then(() => 'ok'), 'ok');
  await w.self.settled();
  assert.equal(downloads(w), 1);
  assert.equal(R.currentTarget(w.home), H1);
  assert.equal(w.lines().filter(l => /stopped at the .* step/.test(l)).length, 0, 'no failure line');
});
