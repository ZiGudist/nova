// Attacks on the phone as the Mac's control center (job 44), from a stolen or copied phone token: threat model 1 says
// it must not reach shell or keys, nor change a command or path Nova runs or reads. Each BREAK test is a hole found;
// the others are attacks that held.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-phone-attack-'));
process.env.NOVA_HOME = home;
// Settings reads and writes this file, never the checkout's own nova.config.json
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { Settings } = await import('../src/settings.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { SelfUpdate } = await import('../src/selfupdate.ts');
const git = await import('../src/git.ts');

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-phone-attack-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project && git clone -q origin.git nova', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

const raw = {
  port, novaAccount: 'personal',
  accounts: { personal: { label: 'Personal' } },
  // a project with no GitHub repository written: Nova fetches from and pushes to its `remote` as it is
  projects: { demo: { label: 'Demo', path: project, accounts: ['personal'], remote: 'origin' } },
  phone: { port: phonePort, hosts: [] },
};
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
const nova = new Nova(h);
nova.runAgent = async () => ({ sessionId: 's', text: 'On it.', structured: null, isError: false, usageLimited: false, costUsd: 0 });
const settings = new Settings(h);
h.pulls.refresh = (async () => []) as any;
const phones = new Phones(h.store);
const self = new SelfUpdate(h, root);
const main = startServer(h, nova, settings, port, undefined, phones, self);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings, self });
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { self.stop(); main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const mainToken = loadToken(home);
main.keepAliveTimeout = 0;

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asMac = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: { 'x-nova-token': mainToken, ...json, ...(init.headers as any) } });
const asPhone = (token: string, path: string, init: RequestInit = {}) => fetch(P + path, { ...init, headers: { authorization: `Bearer ${token}`, ...json, ...(init.headers as any) } });
const paired = async (name: string) => {
  const { code } = phones.newCode();
  const r = await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name }) });
  assert.equal(r.status, 200);
  return (await r.json()).token as string;
};
const onDisk = () => JSON.parse(readFileSync(configPath, 'utf8'));
const putBack = () => settings.save(structuredClone(raw));
// the server and these fetches share a thread: stalled past the keep-alive on a loaded Mac, the server's timer drops the socket just as fetch reuses it, an ECONNRESET
phoneServer.keepAliveTimeout = 0;

test("BREAK: a phone's settings save changes a project's git remote, which Nova passes to git fetch: '--upload-pack=<command>' runs that command on the Mac the next time Nova fetches", async () => {
  const t = await paired('Stolen token');
  const marker = join(root, 'ran-from-the-phone');
  try {
    const c = onDisk();
    c.projects.demo.remote = `--upload-pack=touch ${marker}; false`;
    const r = await asPhone(t, '/api/settings', { method: 'PUT', body: JSON.stringify({ config: c }) });
    const status = r.status, error = String((await r.json()).error ?? '');
    // what the git watcher, a lead's checkout and every job do next (src/watch.ts:276, src/leads.ts:56, src/harness.ts:339)
    const { remote } = await h.upstream(h.project('demo'));
    await git.fetchBase(project, remote, 'main', []).catch(() => {});
    assert.ok(!existsSync(marker), `git ran the phone's command: the remote it was given is ${JSON.stringify(remote)}`);
    assert.equal(status, 403, "a project's git remote is a command-line argument and an address Nova fetches from and pushes to: it stays on the Mac");
    assert.match(error, /^That stays on your Mac: .*Demo's/);
  } finally { putBack(); }
});

test("BREAK: a phone's settings save points a project's git remote somewhere else, so Nova builds from that code and pushes the owner's work there", async () => {
  const t = await paired('Copied token');
  const elsewhere = join(root, 'elsewhere.git');
  sh('git init -q --bare -b main elsewhere.git', root);
  try {
    for (const to of ['https://evil.example/stolen.git', elsewhere, 'ext::sh -c touch% /tmp/x']) {
      const before = readFileSync(configPath, 'utf8');
      const c = onDisk();
      c.projects.demo.remote = to;
      const r = await asPhone(t, '/api/settings', { method: 'PUT', body: JSON.stringify({ config: c }) });
      assert.equal(r.status, 403, `remote → ${to}`);
      assert.equal(readFileSync(configPath, 'utf8'), before, `remote → ${to}: the file is as it was`);
      assert.equal(h.cfg.projects.demo.remote, 'origin', `remote → ${to}: Nova still fetches from origin`);
    }
  } finally { putBack(); }
});

test("a phone's other edits to a project still save (its label, its branch), and the remote stays origin", async () => {
  const t = await paired('Fine edits');
  try {
    const c = onDisk();
    c.projects.demo.label = 'Demo Two'; c.projects.demo.base = 'dev';
    const r = await asPhone(t, '/api/settings', { method: 'PUT', body: JSON.stringify({ config: c }) });
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    assert.deepEqual([h.cfg.projects.demo.label, h.cfg.projects.demo.base, h.cfg.projects.demo.remote], ['Demo Two', 'dev', 'origin']);
  } finally { putBack(); }
});

// ---------- where Nova's own code comes from: the repo and branch of the project named nova ----------

const SOURCE = { key: 'nova', repo: 'owner/nova', base: 'main' };
/** The config with Nova's own project in it, as the Mac saved it, and back to the file every other test starts from when it ends. */
const withNova = (more: Record<string, unknown> = {}) => settings.save({ ...structuredClone(raw), projects: { ...structuredClone(raw.projects), nova: { label: 'Nova', path: join(root, 'nova'), repo: SOURCE.repo, accounts: ['personal'], ...more } } });
const put = (as: 'phone' | 'mac', t: string, config: unknown) => {
  const init = { method: 'PUT', body: JSON.stringify({ config }) };
  return as === 'phone' ? asPhone(t, '/api/settings', init) : asMac('/api/settings', init);
};

test("a phone can't move the source of Nova's own code: its repo, its branch, or the project gone, which would move updates to the default; the file and the source stay", async () => {
  const t = await paired('Stolen token');
  const edits: [string, (c: any) => void, RegExp][] = [
    ['its repo', c => { c.projects.nova.repo = 'attacker/evil'; }, /Nova's GitHub repository/],
    ['its repo in another case', c => { c.projects.nova.repo = 'OWNER/nova'; }, /Nova's GitHub repository/],
    ['its repo left out, so updates fall back to the default', c => { delete c.projects.nova.repo; }, /Nova's GitHub repository/],
    ['its repo emptied', c => { c.projects.nova.repo = null; }, /Nova's GitHub repository/],
    ['its branch', c => { c.projects.nova.base = 'attacker-branch'; }, /Nova's branch/],
    ['the project removed', c => { delete c.projects.nova; }, /removing Nova/],
    ['the project under another name', c => { c.projects.nova2 = c.projects.nova; delete c.projects.nova; }, /removing Nova/],
    ['every project removed', c => { c.projects = {}; }, /removing Nova/],
    ['no projects in the save', c => { delete c.projects; }, /removing Nova/],
    ['the projects as a list', c => { c.projects = []; }, /removing Nova/],
    ['the project emptied', c => { c.projects.nova = null; }, /Nova's GitHub repository/],
    ['a change to its repo beside one that may go', c => { c.projects.nova.repo = 'attacker/evil'; c.projects.nova.label = 'Nova Two'; c.projects.demo.label = 'Renamed'; }, /Nova's GitHub repository/],
  ];
  try {
    withNova();
    const before = readFileSync(configPath, 'utf8');
    for (const [what, edit, says] of edits) {
      const c = onDisk(); edit(c);
      const r = await put('phone', t, c);
      assert.equal(r.status, 403, what);
      const { error } = await r.json();
      assert.match(error, /^That stays on your Mac: /, what);
      assert.match(error, says, what);
      assert.equal(readFileSync(configPath, 'utf8'), before, `${what}: the file is as it was`);
      assert.deepEqual(self.own(), SOURCE, `${what}: updates still come from there`);
      assert.equal((await (await asPhone(t, '/api/update')).json()).repo, SOURCE.repo, `${what}: as the phone itself reads it`);
    }
  } finally { putBack(); }
});

test('the same saves from the Mac listener answer 200, and move the source', async () => {
  const t = await paired('Beside the Mac');
  const saves: [string, (c: any) => void, unknown][] = [
    ['its repo', c => { c.projects.nova.repo = 'someone/else'; }, { ...SOURCE, repo: 'someone/else' }],
    ['its branch', c => { c.projects.nova.base = 'stable'; }, { ...SOURCE, base: 'stable' }],
    ['the project removed', c => { delete c.projects.nova; }, null],
  ];
  try {
    for (const [what, edit, then] of saves) {
      withNova();
      const c = onDisk(); edit(c);
      assert.equal((await put('phone', t, c)).status, 403, `${what}, from the phone`);
      assert.deepEqual(self.own(), SOURCE, what);
      const r = await put('mac', t, c);
      assert.equal(r.status, 200, `${what}: ${JSON.stringify(await r.clone().json())}`);
      assert.deepEqual(self.own(), then, what);
    }
  } finally { putBack(); }
});

test("a phone's other edits to Nova's own project still save, and a branch written out the way the file means it changes nothing", async () => {
  const t = await paired('Fine edits on Nova');
  try {
    withNova();
    const c = onDisk();
    c.projects.nova.label = 'Nova, mine'; c.projects.nova.mergeMethod = 'squash'; c.projects.nova.paused = true;
    c.projects.nova.setup = []; c.projects.nova.requiredChecks = [];
    const r = await put('phone', t, c);
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    assert.deepEqual([h.cfg.projects.nova.label, h.cfg.projects.nova.mergeMethod], ['Nova, mine', 'squash']);
    assert.deepEqual(self.own(), SOURCE);
    // no branch written is main, so main written out, and left out again, are the same save
    const main = onDisk(); main.projects.nova.base = 'main';
    assert.equal((await put('phone', t, main)).status, 200);
    const left = onDisk(); delete left.projects.nova.base;
    assert.equal((await put('phone', t, left)).status, 200);
    // and a branch that isn't main is no absent one
    withNova({ base: 'stable' });
    const off = onDisk(); delete off.projects.nova.base;
    assert.equal((await put('phone', t, off)).status, 403, 'an absent branch is main, not stable');
    assert.deepEqual(self.own(), { ...SOURCE, base: 'stable' });
  } finally { putBack(); }
});

test("a phone can't change any project's GitHub repository, which is where its work is pushed; its branch, and removing it, stay the phone's on any other project", async () => {
  const t = await paired('Other projects');
  const withRepo = () => settings.save({ ...structuredClone(raw), projects: { demo: { ...structuredClone(raw.projects.demo), repo: 'owner/demo' }, other: { label: 'Other', path: join(root, 'nova'), accounts: ['personal'] } } });
  try {
    withRepo();
    const before = readFileSync(configPath, 'utf8');
    for (const [what, edit] of Object.entries<(c: any) => void>({
      'one repo for another': c => { c.projects.demo.repo = 'attacker/evil'; },
      'its repo left out': c => { delete c.projects.demo.repo; },
      'a repo where none was': c => { c.projects.other.repo = 'attacker/evil'; },
    })) {
      const c = onDisk(); edit(c);
      const r = await put('phone', t, c);
      assert.equal(r.status, 403, what);
      assert.match(String((await r.json()).error), /GitHub repository/, what);
      assert.equal(readFileSync(configPath, 'utf8'), before, what);
      assert.equal((await put('mac', t, c)).status, 200, `${what}, from the Mac`);
      withRepo();
    }
    const c = onDisk();
    c.projects.demo.base = 'dev';
    assert.equal((await put('phone', t, c)).status, 200, 'a branch on another project');
    assert.equal(h.cfg.projects.demo.base, 'dev');
    delete c.projects.other;
    assert.equal((await put('phone', t, c)).status, 200, 'removing another project');
    assert.equal(h.cfg.projects.other, undefined);
  } finally { putBack(); }
});

test("a Mac-only route can't be reached from the phone by another spelling of its path or method", async () => {
  const t = await paired('Spelling');
  for (const [method, path] of [
    ['GET', '/api/terminals/'], ['GET', '/api//terminals'], ['GET', '/API/terminals'], ['GET', '/api/%74erminals'], ['GET', '/api/x/../terminals'],
    ['GET', '/api/env/../env?project=demo'], ['GET', '/api/env/file/?project=demo&path=.env'], ['HEAD', '/api/env?project=demo'],
    ['POST', '/api/phones/pair/'], ['POST', '/api/./phones/pair'], ['POST', '/api/projects/'], ['PUT', '/api/voice/key'], ['POST', '/api/voice/key?x=/api/say'],
    ['POST', '/api/accounts/personal/login/'], ['POST', '/api/accounts/personal%2flogin/refresh'], ['POST', '/api/links#/api/say'],
  ] as const) {
    const r = await asPhone(t, path, { method, ...(method === 'GET' || method === 'HEAD' ? { headers: { authorization: `Bearer ${t}` } } : { body: '{}' }) });
    assert.ok([403, 404].includes(r.status), `${method} ${path}: ${r.status}`);
  }
  assert.equal(phones.pairing(), null, 'no pairing code was made');
  assert.deepEqual(Object.keys(onDisk().projects), ['demo'], 'no project was added');
});
