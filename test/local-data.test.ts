// What the owner keeps on their own Mac stays through every update and rollback: the live config, the role choices, the
// secrets, the token, the push key, the terms file and the account folders byte for byte, the database row for row, and
// prune takes nothing but release folders. It runs Nova's own Update and Roll back (src/selfupdate.ts) on a Nova home of
// its own, with GitHub and npm faked and the rest real: tar, cp, the release folders, the `current` link and the database.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fakeTools, newFake, novaTarball, sha, type Fake } from './update-fixture.ts';

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
/** This test writes in its Nova home and asks an update to leave it alone: it never does that to the real one. */
function notTheRealHome(home: string) {
  const mine = real(join(homedir(), '.nova')), it = real(home);
  assert.ok(it !== mine && !it.startsWith(`${mine}/`), "this test's NOVA_HOME resolves to the real ~/.nova");
}
const newHome = (name: string) => {
  const home = mkdtempSync(join(tmpdir(), `nova-local-data-${name}-`));
  notTheRealHome(home);
  process.env.NOVA_HOME = home;
  return home;
};
newHome('first');
const { novaHome, parseConfig } = await import('../src/config.ts');
const { DB_FORMAT, Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SelfUpdate } = await import('../src/selfupdate.ts');
const R = await import('../src/releases.ts');

const H1 = sha('1'), H2 = sha('2');
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'nova' } } }) + '\n';
const card = (name: string, effort: string) => `---\nname: ${name}\nmodel: claude-opus-5-5\neffort: ${effort}\nmaxMinutes: 30\nwrites: false\ncanAsk: false\ntools: Read\ndescription: ${name}\n---\nThe ${name}.\n`;
/** A Nova as GitHub has it: its own role cards, and a committed config and secrets that are no one's. */
const novaFiles = (tag: string) => ({
  'package.json': '{"name":"nova","type":"module"}\n', 'package-lock.json': LOCK, 'src/main.ts': `// ${tag}\n`, 'src/db.ts': `export const DB_FORMAT = ${DB_FORMAT};\n`,
  'roles/expert.md': card('expert', 'high'), 'roles/lead.md': card('lead', 'max'),
  'nova.config.json': '{"port":9999,"novaAccount":"x","accounts":{},"projects":{}}\n', 'secrets.json': '{"from":"the tarball"}\n', 'token': 'from the tarball\n',
});

/** The owner's local files, each written in a way nothing but this file would write it, so any rewrite shows. */
function seedFiles(home: string, cfg: unknown) {
  const files: Record<string, string> = {
    // two spaces after the colons and no newline at its end: no writer of Nova's writes this
    'nova.config.json': JSON.stringify(cfg, null, 3).replace(/": /g, '":  '),
    'roles.json': '{ "lead":   { "model": "claude-opus-5-5", "effort": "high" },\n  "scout": { "model": "claude-sonnet-5-5", "effort": null } }',
    'secrets.json': '{"openai":"seeded-not-a-key",  "elevenlabs":"seeded-not-a-key"}\n\n',
    'token': 'seeded-token-without-a-newline',
    'push-key.json': '{ "publicKey":"seeded", "privateKey":"seeded" }',
    'public-terms.txt': '# the owner\'s words\nquillfeather\nkey:QQZ\n',
    'accounts/work/.credentials.json': '{"seeded":"login"}',
    'accounts/work/settings.json': '{"seeded":"settings"}\n',
    'mail/seeded/1.md': 'a seeded letter\n',
    'artifacts/seeded/page.html': '<p>seeded</p>\n',
    'nova.db.before-abcdef1': 'a seeded copy from before a migration\n',
  };
  for (const [f, body] of Object.entries(files)) { mkdirSync(join(home, f, '..'), { recursive: true }); writeFileSync(join(home, f), body, { mode: 0o600 }); }
  return Object.keys(files);
}
const hash = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const hashes = (home: string, files: string[]) => Object.fromEntries(files.map(f => [f, existsSync(join(home, f)) ? hash(join(home, f)) : 'GONE']));
/** Every path under a Nova home outside its releases and its live database: links as where they go, files by their bytes. */
function everything(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n), r = relative(home, p), st = lstatSync(p);
      if (r === 'releases' || /^nova\.db(-wal|-shm)?$/.test(r)) continue;
      if (st.isSymbolicLink()) out[r] = `link ${readlinkSync(p)}`;
      else if (st.isDirectory()) { out[`${r}/`] = 'folder'; walk(p); } else out[r] = hash(p);
    }
  };
  walk(home);
  return out;
}

/** Every row of every table, as its values read. */
function allRows(store: InstanceType<typeof Store>): Record<string, string[]> {
  const tables = store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map(t => t.name);
  return Object.fromEntries(tables.map(t => [t, store.all(`SELECT * FROM "${t}"`).map(r => JSON.stringify(r))]));
}
/** Each seeded row is still there with the same values. An update adds chat and event rows, so a count would hide a lost one. */
function rowsKept(store: InstanceType<typeof Store>, seeded: Record<string, string[]>) {
  const now = allRows(store);
  for (const [t, rows] of Object.entries(seeded)) {
    const have = new Set(now[t] ?? []);
    for (const r of rows) assert.ok(have.has(r), `a row of ${t} changed or went: ${r.slice(0, 200)}`);
  }
}
function seedRows(h: InstanceType<typeof Harness>) {
  const s = h.store;
  s.say('ziad', 'A seeded line from the owner.');
  s.say('system', 'A seeded line from plain code.', { project: 'nova' });
  const job = s.createJob({ project: 'nova', account: 'personal', lead: 'nova', title: 'A seeded job', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  s.updateJob(job, { status: 'done', result: 'seeded' });
  s.event('seeded', 'a seeded event', { job });
  s.setKv('seeded-key', 'seeded value');
  h.mail.send({ from: 'nova', to: 'nova/job1/expert', kind: 'message', subject: 'seeded', body: 'seeded' });
  s.run("INSERT INTO objectives (at, project, base, account, lead, title, objective, done_when, status) VALUES (?, 'nova', 'main', 'personal', 'nova', 'A seeded objective', 'x', '[]', 'merged')", Date.now());
  s.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, session_cost_usd, outcome) VALUES (?, 'x', 'expert', ?, 'personal', 1, 2.5, 2.5, 'done')", Date.now(), job);
  return allRows(s);
}

interface World { home: string; checkout: string; fake: Fake; h: InstanceType<typeof Harness>; dbPath: string; files: string[]; bytes: Record<string, string>; seeded: Record<string, string[]>; self: InstanceType<typeof SelfUpdate>; exits: number }

function wire(w: Pick<World, 'fake' | 'exits'>, self: InstanceType<typeof SelfUpdate>) {
  self.tools = fakeTools(w.fake);
  self.trial = async () => {};
  self.exit = () => { w.exits++; };
  self.startedByApp = () => true;
  self.idleCheckMs = 10;
  after(() => self.stop());
  return self;
}

/** The owner's Mac before the first switch: a Nova home full of their data, and Nova running from their checkout. */
function world(name: string, checkoutExpert: string): World {
  const home = newHome(name);
  assert.equal(novaHome(), home);
  const base = mkdtempSync(join(tmpdir(), `nova-local-data-${name}-checkout-`));
  const checkout = join(base, 'nova');
  for (const d of ['src', 'roles', 'node_modules/zod']) mkdirSync(join(checkout, d), { recursive: true });
  for (const [f, body] of Object.entries({ 'package.json': '{"name":"nova","type":"module"}\n', 'package-lock.json': LOCK, 'src/main.ts': '// the checkout\n', 'node_modules/zod/package.json': '{}\n', 'roles/expert.md': card('expert', checkoutExpert), 'roles/lead.md': card('lead', 'max') })) writeFileSync(join(checkout, f), body);
  const cfg = { port: 4747, novaAccount: 'personal', selfUpdate: false, accounts: { personal: { label: 'P' }, work: { label: 'W', configDir: join(home, 'accounts', 'work') } }, projects: { nova: { label: 'Nova', path: checkout, repo: 'owner/nova', accounts: ['personal'] } } };
  const files = seedFiles(home, cfg);
  // the checkout's own config says something else: the first switch copies it only when the Nova home has none
  writeFileSync(join(checkout, 'nova.config.json'), JSON.stringify({ ...cfg, port: 1111 }));
  process.env.NOVA_CONFIG = join(checkout, 'nova.config.json');
  const dbPath = join(home, 'nova.db');
  const h = new Harness(parseConfig(structuredClone(cfg)), new Store(dbPath));
  assert.equal(h.home, home);
  const seeded = seedRows(h);
  const fake = newFake(H1);
  for (const x of [H1, H2]) { fake.releases.set(x, { tarball: novaTarball(x, novaFiles(x.slice(0, 2))), lock: LOCK }); fake.compare.set(x, { commits: [], files: ['src/x.ts'] }); }
  const w: World = { home, checkout, fake, h, dbPath, files, bytes: hashes(home, files), seeded, self: null as any, exits: 0 };
  w.self = wire(w, new SelfUpdate(h, checkout));
  return w;
}
/** Nova.app starting Nova again on the release `current` names: the same database, a new process's view of it. */
function restart(w: World) {
  delete process.env.NOVA_CONFIG;
  const at = R.currentTarget(w.home);
  assert.ok(at, 'current names a release');
  w.self.stop();
  w.self = wire(w, new SelfUpdate(w.h, R.releaseDir(w.home, at!)));
  w.self.afterStart();
  // the switch holds: this is where Nova tidies up its releases by itself
  w.self.settle();
  return at!;
}
function allKept(w: World) {
  assert.deepEqual(hashes(w.home, w.files), w.bytes, 'every local file, byte for byte');
  rowsKept(w.h.store, w.seeded);
}

const w = world('update', 'high');

test('a first switch from a checkout, whose cards are the release\'s, leaves every local file byte for byte and every row', async () => {
  await w.self.update(H1, { now: true, by: 'Owner' });
  await w.self.settled();
  assert.equal(w.exits, 1, 'it switched');
  assert.equal(R.currentTarget(w.home), H1);
  allKept(w);
  assert.equal(readFileSync(join(R.releaseDir(w.home, H1), 'secrets.json'), 'utf8'), '{"from":"the tarball"}\n', 'what the tarball holds stays in the release folder');
});

test('an Update from a release leaves them all too', async () => {
  assert.equal(restart(w), H1);
  allKept(w);
  w.fake.head = H2;
  await w.self.update(H2, { now: true, by: 'Owner' });
  await w.self.settled();
  assert.equal(w.exits, 2);
  assert.equal(R.currentTarget(w.home), H2);
  allKept(w);
  assert.ok(w.h.store.all('SELECT id FROM chat').length > w.seeded.chat.length, 'an update adds lines of its own, so counting rows would prove nothing');
});

test('a Roll back leaves them all too', async () => {
  assert.equal(restart(w), H2);
  await w.self.rollback(H1, { now: true, by: 'Owner' });
  assert.equal(w.exits, 3);
  assert.equal(R.currentTarget(w.home), H1);
  allKept(w);
  assert.equal(restart(w), H1);
  allKept(w);
});

test('prune removes only release folders: past the kept ones, unknown ones and a cut-off build, and never what a link there leads to', () => {
  const dir = R.releasesDir(w.home);
  const rec = R.readRecord(w.home);
  const old = ['a', 'b', 'c', 'd', 'e'].map(sha);
  for (const [i, s] of old.entries()) {
    mkdirSync(join(R.releaseDir(w.home, s), 'src'), { recursive: true });
    writeFileSync(join(R.releaseDir(w.home, s), 'src', 'main.ts'), '// old\n');
    rec.releases.push({ sha: s, builtAt: 1000 + i, from: null, prs: [], mac: false, deps: false, dbFormat: 1 });
  }
  R.writeRecord(w.home, rec);
  const unknown = sha('f'), link = sha('9');
  mkdirSync(R.releaseDir(w.home, unknown));
  // a folder named like a release that leads to the owner's data: the link goes, the data doesn't
  symlinkSync(join(w.home, 'accounts'), R.releaseDir(w.home, link));
  for (const leftover of [`.building-${sha('8')}`, '.trial-x', '.current-1']) mkdirSync(join(dir, leftover));
  writeFileSync(join(dir, `.download-${sha('8')}.tar.gz`), 'cut off');
  mkdirSync(R.buildCache(w.home), { recursive: true });
  writeFileSync(join(R.buildCache(w.home), 'kept.txt'), 'a cache of its own\n');
  const before = everything(w.home);

  const gone = R.prune(w.home, H1, false);

  assert.ok(gone.length >= 4, 'it did remove releases');
  for (const g of gone) assert.match(g, R.SHA, 'only folders named by a whole commit');
  assert.ok(gone.includes(unknown) && gone.includes(link));
  assert.deepEqual(everything(w.home), before, 'nothing outside the releases folder moved');
  allKept(w);
  const left = readdirSync(dir);
  for (const s of [H1, H2]) assert.ok(left.includes(s), `${s.slice(0, 7)} is kept for rollback`);
  for (const f of ['current', 'releases.json', '.cache']) assert.ok(left.includes(f), f);
  assert.ok(!left.includes(unknown) && !left.includes(link));
  assert.deepEqual(left.filter(n => /^\.(building|download|trial|current)-/.test(n)), [], 'and the leftovers of a cut-off build');
  assert.ok(existsSync(join(w.home, 'accounts', 'work', '.credentials.json')));
  assert.equal(readFileSync(join(R.buildCache(w.home), 'kept.txt'), 'utf8'), 'a cache of its own\n');
});

test('the database as a new start opens it holds every seeded row, with the same values', () => {
  w.h.store.db.close();
  const again = new Store(w.dbPath);
  rowsKept(again, w.seeded);
  assert.equal(again.getKv('seeded-key'), 'seeded value');
  assert.deepEqual(again.all<{ text: string }>("SELECT text FROM chat WHERE who = 'ziad'").map(c => c.text), ['A seeded line from the owner.']);
  again.db.close();
});

test('a first switch that carries a role choice over adds only that one: the seeded entries of roles.json stay as they were, and every other file byte for byte', async () => {
  const c = world('carry', 'max');
  const seededRoles = JSON.parse(readFileSync(join(c.home, 'roles.json'), 'utf8'));
  // the checkout's lead card differs from the release's too, but the owner already chose: their choice stands
  writeFileSync(join(c.checkout, 'roles', 'lead.md'), card('lead', 'low'));
  await c.self.update(H1, { now: true, by: 'Owner' });
  await c.self.settled();
  assert.equal(c.exits, 1);
  const roles = JSON.parse(readFileSync(join(c.home, 'roles.json'), 'utf8'));
  assert.deepEqual(roles, { ...seededRoles, expert: { model: 'claude-opus-5-5', effort: 'max' } }, 'only the role it had no entry for');
  const others = c.files.filter(f => f !== 'roles.json');
  assert.deepEqual(hashes(c.home, others), Object.fromEntries(others.map(f => [f, c.bytes[f]])));
  rowsKept(c.h.store, c.seeded);
  // and from then on it is the owner's file like the others: an Update and a Roll back leave it byte for byte
  const carried = hash(join(c.home, 'roles.json'));
  restart(c);
  c.fake.head = H2;
  await c.self.update(H2, { now: true, by: 'Owner' });
  await c.self.settled();
  restart(c);
  await c.self.rollback(H1, { now: true, by: 'Owner' });
  assert.equal(hash(join(c.home, 'roles.json')), carried);
  assert.deepEqual(hashes(c.home, others), Object.fromEntries(others.map(f => [f, c.bytes[f]])));
  rowsKept(c.h.store, c.seeded);
});

test('this test refuses to run on the real ~/.nova', () => {
  assert.throws(() => notTheRealHome(join(homedir(), '.nova')), /resolves to the real/);
  assert.throws(() => notTheRealHome(join(homedir(), '.nova', 'nested')), /resolves to the real/);
  assert.doesNotThrow(() => notTheRealHome(w.home));
});
