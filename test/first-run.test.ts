// A stranger's first start, the real way: ./bin/nova with a clean HOME and NOVA_HOME in a temp folder, the example config on a
// spare port, and none of this shell's environment. A local stand-in for Anthropic's API sits on ANTHROPIC_BASE_URL, so nothing
// here can spend, and the Nova it starts has no NOVA_NO_AGENTS, so its 0 model runs mean what they say: a key saved later does
// start one, on the same stand-in. test/first-run-audit.ts lists what Nova's own process writes and which programs it starts, and
// the code folder is compared before and after. Then each way the start steps can go wrong says what to do, in one line.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const AUDIT = pathToFileURL(join(ROOT, 'test', 'first-run-audit.ts')).href;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-first-run-')));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async <T>(ok: () => T | Promise<T>, what: string, ms = 60_000): Promise<NonNullable<T>> => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) { const v = await ok(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
};
const spare = () => new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });

// ---------- the stand-in for Anthropic's API ----------

const seen: { method: string; url: string; key: string | null; bearer: boolean }[] = [];
/** What reached the API that a model answers: a model run makes at least one of these, and nothing else does. */
const modelCalls = () => seen.filter(r => r.method === 'POST' && r.url.startsWith('/v1/messages') && !r.url.includes('count_tokens'));
const REPLY = 'Hello from the stand-in.';
const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const EVENTS = [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
];
const stub = createHttp((req, res) => {
  req.resume();
  req.on('end', () => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', key: (req.headers['x-api-key'] as string) ?? null, bearer: !!req.headers.authorization });
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not here' } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const e of EVENTS) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
});
await new Promise<void>(r => stub.listen(0, '127.0.0.1', r));
const stubPort = (stub.address() as any).port as number;

// ---------- a stranger's machine ----------

const tmp = join(root, 'tmp'), bin = join(root, 'bin'), auditLog = join(root, 'audit.log'), opened = join(root, 'opened.log');
mkdirSync(tmp); mkdirSync(bin);
writeFileSync(auditLog, '');
// `open` would put the link on this Mac's screen: the stand-in keeps it for the test
writeFileSync(join(bin, 'open'), `#!/bin/sh\necho "$1" >> '${opened}'\n`, { mode: 0o755 });
/** Nothing of this shell's environment but where node is: a clean home, and the API on the stand-in. */
const envOf = (home: string, path = `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`) => ({
  HOME: home, NOVA_HOME: join(home, '.nova'), TMPDIR: `${tmp}/`, PATH: path, LANG: 'en_US.UTF-8',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${stubPort}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  NODE_OPTIONS: `--import=${AUDIT}`, NOVA_AUDIT_LOG: auditLog,
});
const newHome = (name: string) => { const home = join(root, name); mkdirSync(join(home, '.nova'), { recursive: true }); return home; };
const example = () => JSON.parse(readFileSync(join(ROOT, 'nova.config.example.json'), 'utf8'));
/** The start steps' copy of the example, with only the port its own. */
const copyExample = (home: string, port: number) => writeFileSync(join(home, '.nova', 'nova.config.json'), JSON.stringify({ ...example(), port }, null, 2) + '\n');
const nova = (home: string, ...args: string[]) => spawnSync(join(ROOT, 'bin', 'nova'), args, { cwd: ROOT, env: envOf(home), encoding: 'utf8', timeout: 90_000 });

/** Every file of the code folder but what git keeps or installs, with its size and time: what a write there would change. */
function tree(dir: string) {
  const out = new Map<string, string>();
  for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (/^(\.git|node_modules|\.nova-tmp|mac\/\.build|mac\/build)(\/|$)/.test(f)) continue;
    const s = statSync(join(dir, f), { throwIfNoEntry: false });
    if (s?.isFile()) out.set(f, `${s.size}:${s.mtimeMs}`);
  }
  return out;
}
const changed = (a: Map<string, string>, b: Map<string, string>) => [...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k)).sort();
const inside = (dir: string, p: string) => p === dir || p.startsWith(dir + sep);
/** What the audit lists, in writes and in programs started. */
const audited = (log = auditLog) => {
  const all = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { writes: all.filter(e => e.op !== 'start'), starts: all.filter(e => e.op === 'start') };
};
/** The one thing in the code folder Nova writes to: node-pty's helper gets back its execute bit when npm left it off (src/terminal.ts). */
const HELPER = /\/node_modules\/node-pty\/(prebuilds\/[^/]+|build\/Release)\/spawn-helper$/;
const outside = (log = auditLog) => audited(log).writes.filter(w => !inside(root, w.path) && !w.path.startsWith('/dev/') && !(w.op === 'chmod' && HELPER.test(w.path))).map(w => `${w.op} ${w.path}`);

// ---------- the first start ----------

const home = newHome('stranger'), novaHome = join(home, '.nova'), port = await spare();
const before = tree(ROOT);
copyExample(home, port);
const KEY = `${'sk-'}${'ant-'}first-run-${randomBytes(18).toString('hex')}`;
let started: ChildProcess | null = spawn(join(ROOT, 'bin', 'nova'), ['start'], { cwd: ROOT, env: envOf(home), stdio: ['ignore', 'pipe', 'pipe'] });
let printed = '';
started.stdout!.on('data', d => { printed += d; });
started.stderr!.on('data', d => { printed += d; });
after(() => { started?.kill('SIGKILL'); stub.close(); stub.closeAllConnections(); });

const token = () => readFileSync(join(novaHome, 'token'), 'utf8').trim();
const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { 'x-nova-token': token(), 'content-type': 'application/json' } });
const state = async () => (await api('/api/state')).json() as Promise<any>;
const say = (text: string) => api('/api/say', { method: 'POST', body: JSON.stringify({ text }) });
const counted = (table: string) => { const db = new DatabaseSync(join(novaHome, 'nova.db'), { readOnly: true }); try { return (db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); } };

test('./bin/nova start from a clean HOME and NOVA_HOME, with the example config on a spare port: /api/state answers', async () => {
  await until(() => /Nova is up/.test(printed), `Nova to say it is up; it printed: ${printed}`);
  await until(() => /run \.\/bin\/nova open in another terminal/.test(printed), 'its next step: the address alone only reaches the locked page');
  assert.deepEqual(JSON.parse(readFileSync(join(novaHome, 'nova.config.json'), 'utf8')), { ...example(), port }, 'only the port is this test\'s');
  const r = await api('/api/state');
  assert.equal(r.status, 200);
  const s = await r.json() as any;
  assert.equal(s.owner, example().owner);
  assert.deepEqual(s.projects.map((p: any) => p.key), Object.keys(example().projects));
  assert.deepEqual(s.usage.map((u: any) => u.account), Object.keys(example().accounts));
  assert.deepEqual([s.jobs, s.objectives], [[], []]);
});

test('./bin/nova status and ./bin/nova open work as the start steps say, and the link from open works once', async () => {
  const status = nova(home, 'status');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /^No job is running\./);
  const open = nova(home, 'open');
  assert.equal(open.status, 0, open.stderr);
  const link = readFileSync(opened, 'utf8').trim();
  assert.match(link, new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?link=`));
  const page = await fetch(link);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes(token()), 'the dashboard, with its token');
  const again = await fetch(link);
  assert.equal(again.status, 401);
  const locked = await again.text();
  assert.ok(!locked.includes(token()));
  assert.match(locked, /\.\/bin\/nova open/, "the locked page's words work with only the start steps done: `nova` isn't on the PATH yet");
});

test('0 model runs start by themselves: every account read, a tick past, the stand-in has no model call and the tables no run', async () => {
  // the reads at the start end in a mark on each account, or after 30 s at worst; the harness ticks every 2 s
  await until(async () => (await state()).usage.every((u: any) => u.status), 'each account to be read');
  await sleep(3000);
  assert.deepEqual(modelCalls(), []);
  const s = await state();
  assert.equal(s.agents, 0);
  assert.deepEqual(s.agentStates, []);
  assert.equal(s.automationSoon, false);
  const { automations } = await (await api('/api/automations')).json() as any;
  assert.deepEqual(automations.map((a: any) => [a.kind, a.paused, a.next]), [['digest', 1, null], ['brief', 1, null], ['improve', 1, null], ['evaluate', 1, null]]);
  assert.deepEqual(['runs', 'automation_runs', 'jobs', 'objectives'].map(counted), [0, 0, 0, 0]);
});

test("saying hello before signing in: Nova's words on how to sign in, in the chat, not Claude's own, and no model call", async () => {
  const before = (await state()).chat.length;
  await say('Hello');
  const line = await until(async () => (await state()).chat.slice(before).find((c: any) => c.who === 'system'), 'the line that says why nothing answered');
  assert.equal(line.text, "Personal is not signed in. Open your own terminal app, outside Nova, and run `claude`. Sign in there, then press Check sign-in in Nova's Settings, under Projects & accounts.");
  const said = JSON.stringify((await state()).chat);
  assert.doesNotMatch(said, /\/login/, 'no sign-in inside the program');
  assert.doesNotMatch(said, /Nova hit an error|Not logged in/);
  assert.deepEqual(modelCalls(), []);
});

test('that count can see a run: with no key Nova says so and starts nothing, and with a key saved the same message starts one on the stand-in', async () => {
  const { config } = await (await api('/api/settings')).json() as any;
  config.accounts.personal.auth = 'apiKey';
  assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ config }) })).status, 200);
  const personal = async () => (await state()).usage.find((u: any) => u.account === 'personal');
  assert.equal((await personal()).status, 'no-key');
  await say('Hello');
  const none = await until(async () => (await state()).chat.find((c: any) => /has no API key yet/.test(c.text)), 'its one line');
  assert.equal(none.text, 'Personal has no API key yet: save it in Settings → Projects & accounts, or start Nova with ANTHROPIC_API_KEY set.', 'what to do, and not as an error of Nova\'s');
  assert.deepEqual(modelCalls(), []);

  assert.equal((await api('/api/accounts/personal/key', { method: 'POST', body: JSON.stringify({ key: KEY }) })).status, 200);
  assert.deepEqual([(await personal()).status, (await personal()).key], ['api-key', 'saved']);
  await say('Hello again');
  await until(async () => (await state()).chat.some((c: any) => c.who === 'nova' && c.text === REPLY), 'the reply from the stand-in');
  assert.ok(modelCalls().length >= 1);
  assert.ok(modelCalls().every(c => c.key === KEY && !c.bearer), 'on the key saved, with no Bearer token');
  assert.ok(counted('runs') >= 1, 'and the table has it');
});

test('an account saved in Settings is read at once, and GitHub not signed in is said in words a person can act on', async () => {
  const { config } = await (await api('/api/settings')).json() as any;
  config.accounts.side = { label: 'Side', configDir: '~/.nova/accounts/side' };
  assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ config }) })).status, 200);
  const side = await until(async () => (await state()).usage.find((u: any) => u.account === 'side' && u.status), 'its mark, well before the 5-minute look');
  assert.equal(side.status, 'signed-out');
  assert.equal(side.signIn.command, `CLAUDE_CONFIG_DIR=${join(novaHome, 'accounts', 'side')} claude`);
  const view = await until(async () => { const v = await (await api('/api/settings')).json() as any; return v.auth.side && v; }, "Claude's word on it");
  // no remotes to read in a folder that isn't there, so its card can't offer a `git -C` that fails
  assert.deepEqual(view.projectChecks['my-app'], { exists: false, git: false, remotes: null });
  const repo = await (await api(`/api/github?repo=${encodeURIComponent(example().projects['my-app'].repo)}`)).json() as any;
  assert.equal(repo.found, false);
  assert.match(repo.error, /GitHub isn't signed in on this Mac: |The GitHub CLI is not installed/);
});

test('nothing is written outside the temp folders: not by Nova, not in the code folder, and every program it starts has its home and temp folder there', async () => {
  const child = started!;
  assert.equal(child.exitCode, null, `Nova stopped by itself: ${printed}`);
  const code = new Promise<number | null>(r => child.once('exit', c => r(c)));
  child.kill('SIGTERM');
  assert.equal(await code, 0, 'SIGTERM ends it cleanly');
  started = null;
  assert.deepEqual(outside(), []);
  assert.deepEqual(changed(before, tree(ROOT)), []);
  const { writes, starts } = audited();
  // what the audit saw of what it should see, or an empty list above would prove nothing
  assert.ok(writes.some(w => w.path === join(novaHome, 'token')), 'the token');
  assert.ok(existsSync(join(novaHome, 'nova.db')), 'the database, which the audit can\'t see: the counts above read it');
  assert.ok(writes.some(w => w.path.startsWith(join(novaHome, 'secrets.json'))), 'the key saved');
  assert.ok(starts.length >= 1, 'the programs it started');
  for (const s of starts) {
    const what = `${s.file} ${JSON.stringify(s.args).slice(0, 200)}`;
    assert.ok(inside(root, s.home), `${what} has its home at ${s.home}`);
    assert.ok(inside(root, String(s.tmp).replace(/\/$/, '')), `${what} has its temp folder at ${s.tmp}`);
    assert.ok(inside(root, s.cwd) || s.cwd === ROOT, `${what} runs in ${s.cwd}`);
  }
});

test('the audit and the comparison see what they are for: a planted write of each kind, outside the folder they allow', () => {
  const log = join(root, 'planted.log'), out = realpathSync(mkdtempSync(join(tmpdir(), 'nova-first-run-planted-')));
  writeFileSync(log, '');
  const script = `
    import { appendFileSync, createWriteStream, mkdirSync, openSync, renameSync, writeFile, writeFileSync } from 'node:fs';
    import { writeFile as asyncWrite } from 'node:fs/promises';
    import { spawnSync } from 'node:child_process';
    const out = ${JSON.stringify(out)};
    writeFileSync(out + '/sync', 'x');
    appendFileSync(out + '/append', 'x');
    mkdirSync(out + '/folder');
    openSync(out + '/opened', 'w');
    renameSync(out + '/sync', out + '/moved');
    createWriteStream(out + '/stream').end('x');
    await asyncWrite(out + '/promised', 'x');
    await new Promise(r => writeFile(out + '/called', 'x', r));
    spawnSync('/usr/bin/true', [], { env: { HOME: '/nowhere', TMPDIR: '/nowhere' } });
  `;
  const r = spawnSync(process.execPath, ['--import', AUDIT, '--input-type=module', '-e', script], { env: { PATH: process.env.PATH, NOVA_AUDIT_LOG: log }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const flagged = outside(log).map(l => relative(out, l.slice(l.indexOf(' ') + 1)));
  assert.deepEqual(new Set(flagged), new Set(['sync', 'moved', 'append', 'folder', 'opened', 'stream', 'promised', 'called']));
  assert.deepEqual(audited(log).starts.map(s => [s.file, s.home]), [['/usr/bin/true', '/nowhere']]);
  const was = tree(out);
  appendFileSync(join(out, 'append'), 'more');
  writeFileSync(join(out, 'new'), 'x');
  assert.deepEqual(changed(was, tree(out)), ['append', 'new']);
});

// ---------- each way the start steps can go wrong says what to do, in one line ----------

/** One line that says it, with no trace of the code behind it. */
function oneLine(r: ReturnType<typeof nova>, what: RegExp) {
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  assert.match(r.stderr, what);
  assert.doesNotMatch(r.stderr, /node:|EADDRINUSE|ENOENT|fetch failed|\bat .*:\d+:\d+/);
  assert.doesNotMatch(r.stdout, /Nova is up/);
}

test('no settings yet: start and status say where to copy the example, and never to start Nova to fix it', () => {
  const fresh = join(root, 'no-config');
  mkdirSync(fresh);
  const where = join(fresh, '.nova', 'nova.config.json').replace(/[/.]/g, '\\$&');
  for (const cmd of ['start', 'status']) oneLine(nova(fresh, cmd), new RegExp(`aren't at ${where}\\. Copy nova\\.config\\.example\\.json there from Nova's folder`));
  assert.doesNotMatch(nova(fresh, 'start').stderr, /start Nova once/);
});

test('a settings file with a stray comma or a missing field: start names the file and what is wrong with it', () => {
  const broken = newHome('broken'), file = join(broken, '.nova', 'nova.config.json');
  writeFileSync(file, '{ "novaAccount": "personal", }\n');
  oneLine(nova(broken, 'start'), new RegExp(`${file.replace(/[/.]/g, '\\$&')} isn't valid JSON: `));
  writeFileSync(file, '{ "accounts": {}, "projects": {} }\n');
  oneLine(nova(broken, 'start'), new RegExp(`${file.replace(/[/.]/g, '\\$&')}: novaAccount: `));
});

test("Nova not running: status and open say so and how to start it, before a first start and after one", async () => {
  const idle = newHome('idle'), links = readFileSync(opened, 'utf8');
  copyExample(idle, await spare());
  const words = /Nova isn't running on port \d+\. Start it with \.\/bin\/nova start/;
  // no token yet: Nova has never run here
  for (const cmd of ['status', 'open', 'accounts']) oneLine(nova(idle, cmd), words);
  writeFileSync(join(idle, '.nova', 'token'), 'from-an-earlier-run');
  for (const cmd of ['status', 'open']) oneLine(nova(idle, cmd), words);
  assert.equal(readFileSync(opened, 'utf8'), links, 'nothing opened in a browser');
});

test('the port is taken: start says so in one line, and never that Nova is up', () => {
  const taken = newHome('taken');
  copyExample(taken, stubPort);
  const r = nova(taken, 'start');
  oneLine(r, new RegExp(`Nova can't start: port ${stubPort} is in use\\. It may be running already: try \\./bin/nova status\\. To use another port, change "port" in .*nova\\.config\\.json`));
});

test('an older Node: bin/nova says what it needs before Node fails on a .ts file', () => {
  const old = join(root, 'old-node');
  mkdirSync(old);
  writeFileSync(join(old, 'node'), '#!/bin/sh\n[ "$1" = "-v" ] && { echo v20.11.0; exit 0; }\necho "node should not have been started" >&2; exit 3\n', { mode: 0o755 });
  const r = spawnSync(join(ROOT, 'bin', 'nova'), ['status'], { cwd: ROOT, env: { HOME: root, PATH: `${old}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^Nova needs Node 24 or later, and this is v20\.11\.0\.$/m);
});

test('a task on a project with no folder yet says to clone it or point Settings at it, and offers no git command that fails there', async () => {
  process.env.NOVA_NO_AGENTS = '1';
  process.env.NOVA_HOME = join(newHome('in-process'), '.nova');
  const { parseConfig } = await import('../src/config.ts');
  const { Store } = await import('../src/db.ts');
  const { Harness } = await import('../src/harness.ts');
  const path = join(root, 'no-folder-yet'), project = { ...example().projects['my-app'], path };
  const h = new Harness(parseConfig({ ...example(), projects: { 'my-app': project, 'no-repo': { path, accounts: ['personal'] } } }), new Store(':memory:'));
  const propose = (name: string) => h.objectives.propose({ project: name, title: 'A route', objective: 'Add a route', done_when: ['It answers'] });
  await assert.rejects(propose('my-app'), (e: Error) => {
    assert.equal(e.message, `There is no checkout at ${path} yet. Clone it there (gh repo clone your-github-name/my-app '${path}'), or point the project at your checkout in Settings, under Projects & accounts: its Repository folder.`);
    return true;
  });
  await assert.rejects(propose('no-repo'), /^Error: There is no checkout at .* yet\. Clone the repository there, or point the project at your checkout/);
});

test("what a run's error says, when the error is the account's: Nova's words for what to do, on what the real program says; any other error keeps its own", async () => {
  process.env.NOVA_NO_AGENTS = '1';
  process.env.NOVA_HOME = join(newHome('run-errors'), '.nova');
  const { parseConfig } = await import('../src/config.ts');
  const { Store } = await import('../src/db.ts');
  const { Harness } = await import('../src/harness.ts');
  const { runAgent } = await import('../src/runtime.ts');
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const folder = join(root, 'run-errors-login'), cwd = join(root, 'run-errors-cwd');
  mkdirSync(folder); mkdirSync(cwd);
  const h = new Harness(parseConfig({ novaAccount: 'plain', claudePath: join(root, 'nowhere', 'claude'), accounts: { plain: { label: 'Plain', configDir: folder }, keyed: { label: 'Keyed', auth: 'apiKey' } }, projects: {} }), new Store(':memory:'));
  (h as any).tick = async () => {};
  // the program isn't there: the SDK's own words name an option of its own
  h.query = query;
  const o = await runAgent(h, { address: 'demo/job1/expert', role: h.role('expert'), account: 'plain', cwd, prompt: 'Say done.', readRoots: [] });
  assert.equal(o.isError, true);
  assert.equal(o.plain, true);
  assert.equal(o.text, `Nova can't run the Claude program (${join(root, 'nowhere', 'claude')}). Install Claude Code, or set its path in Settings, under General, Advanced.`);
  assert.match(h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'agent-error'").at(-1)!.text, /native binary not found/i, "the log keeps the program's own words");

  const NOT_IN = `Plain is not signed in. Open your own terminal app, outside Nova, and run \`CLAUDE_CONFIG_DIR=${folder} claude\`. Sign in there, then press Check sign-in in Nova's Settings, under Projects & accounts.`;
  for (const said of ['Claude Code returned an error result: Not logged in · Please run /login', 'OAuth token revoked · Please run /login']) assert.equal(h.accounts.runError('plain', said), NOT_IN, said);
  assert.equal(h.accounts.runError('keyed', 'Claude Code returned an error result: Invalid API key · Fix external API key'), "Keyed's API key was refused: save a new one in Settings → Projects & accounts.");
  // the same words on an account they don't fit, another program's sign-in, and an ordinary error: its own words stand
  assert.equal(h.accounts.runError('plain', 'Invalid API key · Fix external API key'), null);
  assert.equal(h.accounts.runError('keyed', 'Not logged in · Please run /login'), null);
  assert.equal(h.accounts.runError('plain', 'gh: not logged in to any GitHub hosts'), null);
  assert.equal(h.accounts.runError('plain', 'the model fell over'), null);
});

test('the example config leaves the Claude program to the machine: its old path is only where Homebrew puts it', () => {
  assert.equal('claudePath' in example(), false);
});
