// A person's API key goes into secrets.json and into the environment of the program it pays for, and nowhere else. A real Nova
// with a real Mac listener and phone listener takes a unique key from Settings, runs a scripted job on it through the real
// gates, and then every GET route in src/api.ts is read on both listeners, every table of the database, every file in Nova's
// folder and everything it printed: the key is in none of them but secrets.json.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-public-login-leak-'));
process.env.NOVA_HOME = home;
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;

// keys' shapes, made at run time: unique, and nothing to find in the repository
const makeKey = (tag: string) => `${'sk-'}${'ant-'}${tag}-${randomBytes(18).toString('hex')}`;
const KEY = makeKey('saved'), FROM_SHELL = makeKey('shell');
// Nova started from a shell that holds a key of its own: that one must show nowhere either
process.env.ANTHROPIC_API_KEY = FROM_SHELL;

// what Nova prints, which is what its log keeps (the Mac app sends it to ~/.nova/daemon.log)
let printed = '';
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = ((chunk: any, ...rest: any[]) => { printed += String(chunk); return write(chunk, ...rest); }) as any;
}

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { Settings } = await import('../src/settings.ts');
const { Terminals } = await import('../src/terminal.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { ROUTES } = await import('../src/api.ts');
const { agentAddress } = await import('../src/mailbox.ts');
const { readSecrets, secretsPath } = await import('../src/secrets.ts');

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-public-login-leak-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
writeFileSync(join(project, '.env'), 'NOT_THE_KEY=1\n');
sh('git add a.txt && git commit -qm init && git push -q origin main', project);

const raw = {
  port, novaAccount: 'keyed',
  accounts: { keyed: { label: 'Keyed', auth: 'apiKey', configDir: join(home, 'accounts', 'keyed') }, plain: { label: 'Plain' } },
  projects: { demo: { label: 'Demo', path: project, accounts: ['keyed'] } },
  phone: { port: phonePort, hosts: [] },
};
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
const h = new Harness(parseConfig(structuredClone(raw)), new Store(join(home, 'nova.db')));
(h as any).tick = async () => {};
h.stopLeftovers = async () => [];
h.pulls.refresh = (async () => []) as any;
// nothing here reaches GitHub or a voice service: each would go out from this Mac
h.voice.fetch = (async () => { throw new Error('not in tests'); }) as any;
const nova = new Nova(h);
nova.runAgent = async () => ({ sessionId: 's', text: 'On it.', structured: null, isError: false, usageLimited: false, costUsd: 0 });
const settings = new Settings(h);
settings.repoInfo = async () => ({ found: false, error: 'not in tests' });
settings.githubBranches = async () => ({ repo: 'owner/name', defaultBranch: 'main', canPush: true, total: 0, branches: [] });
settings.githubRepos = async () => ({ login: null, repos: [], at: Date.now() });
settings.githubAuth = async () => ({ loggedIn: false, login: null, flow: null });
const terms = new Terminals(h.cfg);
const phones = new Phones(h.store);
const main = startServer(h, nova, settings, port, terms, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings });
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { terms.stopAll(); main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`, mainToken = loadToken(home);
const macHeaders = { 'x-nova-token': mainToken, 'content-type': 'application/json' };
const asMac = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: macHeaders });
const pairing = (await (await asMac('/api/phones/pair', { method: 'POST' })).json()) as { code: string };
const phoneToken = ((await (await fetch(`${P}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pairing.code, name: 'Test iPhone' }) })).json()) as { token: string }).token;
const phoneHeaders = { authorization: `Bearer ${phoneToken}`, 'content-type': 'application/json' };
const asPhone = (path: string, init: RequestInit = {}) => fetch(P + path, { ...init, headers: phoneHeaders });

const secretsIn = (text: string) => [KEY, FROM_SHELL, KEY.slice(-20), FROM_SHELL.slice(-20)].filter(k => text.includes(k));
const until = async (ok: () => unknown, what: string, ms = 90_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

test('saving the key from Settings: the answer holds no key, a phone is refused, and a bad one is refused without being quoted', async () => {
  const save = await asMac('/api/accounts/keyed/key', { method: 'POST', body: JSON.stringify({ key: KEY }) });
  const answer = await save.text();
  assert.equal(save.status, 200, answer);
  assert.deepEqual(secretsIn(answer), []);
  assert.deepEqual(JSON.parse(answer), { ok: true, key: 'saved' });
  assert.equal(readSecrets().anthropic.keyed, KEY);
  assert.equal(statSync(secretsPath()).mode & 0o777, 0o600);

  const phone = await asPhone('/api/accounts/keyed/key', { method: 'POST', body: JSON.stringify({ key: makeKey('phone') }) });
  assert.equal(phone.status, 403);
  assert.match(((await phone.json()) as { error: string }).error, /^That stays on your Mac: /);
  assert.equal(readSecrets().anthropic.keyed, KEY, 'a phone changes no key');

  const shaped = `not a key ${KEY}`;
  const bad = await asMac('/api/accounts/keyed/key', { method: 'POST', body: JSON.stringify({ key: shaped }) });
  const refused = await bad.text();
  assert.equal(bad.status, 400);
  assert.deepEqual(secretsIn(refused), [], 'its words quote nothing it was sent');
  const empty = await asMac('/api/accounts/keyed/key', { method: 'POST', body: '{}' });
  assert.equal(empty.status, 400, 'a request that says nothing about the key removes nothing');
  assert.equal(readSecrets().anthropic.keyed, KEY);
  const none = await asMac('/api/accounts/nobody/key', { method: 'POST', body: JSON.stringify({ key: makeKey('x') }) });
  assert.equal(none.status, 404);
  const inherited = await asMac('/api/accounts/constructor/key', { method: 'POST', body: JSON.stringify({ key: makeKey('x') }) });
  assert.equal(inherited.status, 404, 'a name every object inherits is no account');
  assert.equal(readSecrets().anthropic.keyed, KEY);
});

test('a scripted job on that account reaches done through the real gates, and its program got the key', async () => {
  const envs: Record<string, string>[] = [];
  h.query = ((args: any) => {
    envs.push(args.options.env);
    const cwd = args.options.cwd;
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's1', tools: [], mcp_servers: [] };
      yield { type: 'assistant', uuid: 'u1', message: { usage: {}, content: [{ type: 'text', text: 'Reading the code first.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } };
      writeFileSync(join(cwd, 'a.txt'), 'two\n');
      sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm work', cwd);
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1', total_cost_usd: 0.5, num_turns: 2, usage: { input_tokens: 1, output_tokens: 1 },
        structured_output: { status: 'done', summary: 'Changed a.txt.', checks: [], done_when: [{ point: 'a.txt says two', met: true, evidence: 'a.txt' }], peak: 'p', end: 'e' } };
    })();
  }) as any;
  h.critic = async () => ({ sessionId: 'c', text: '', structured: { points: [{ verdict: 'met', why: 'a.txt says it' }], findings: [], app: { state: 'nothing_to_run', how: 'a text file', saw: 'nothing to run' }, summary: 'Fine.' }, isError: false, usageLimited: false, costUsd: 0 });
  const o = await h.objectives.propose({ project: 'demo', title: 'A second line', objective: 'Make a.txt say two', done_when: ['a.txt says two'] });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), "the expert's task");
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id)!;
  await (h as any).runStep(job.id, h.store.steps(job.id)[0].id);
  assert.equal(h.store.steps(job.id)[0].status, 'done', JSON.stringify(h.store.steps(job.id)[0]));
  // what the scheduler does next once every step is done
  h.store.updateJob(job.id, { phase: 'verify', status: 'running' });
  await (h as any).runGates(job.id);
  await until(() => h.store.job(job.id)!.status === 'done', 'the job to end');
  assert.match(h.store.job(job.id)!.pr_url ?? '', /^pushed /);
  assert.equal(envs[0].ANTHROPIC_API_KEY, KEY, 'the program, and only the program, got it');
  assert.equal(envs[0].CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  await nova.hear('how did that go?');
  h.mail.send({ from: 'nova', to: agentAddress('demo', job.id, 'expert'), kind: 'message', subject: 'Thanks', body: 'That was it.' });
  await until(() => !nova.thinking, "Nova's turn to end");
});

/** What each part of a path is, on a real row of this Nova. */
function sampleParts() {
  const job = h.store.get<{ id: number; objective_id: number }>('SELECT id, objective_id FROM jobs ORDER BY id DESC LIMIT 1')!;
  const line = h.store.get<{ id: number }>('SELECT id FROM chat ORDER BY id DESC LIMIT 1')!;
  return { job: job.id, objective: job.objective_id, line: line.id, address: encodeURIComponent(agentAddress('demo', job.id, 'expert')) };
}
const QUERIES: Record<string, string> = { '/api/env': '?project=demo', '/api/env/file': '?project=demo&path=.env', '/api/github': '?repo=owner/name', '/api/github/branches': '?repo=owner/name' };
function pathOf(r: (typeof ROUTES)[number], s: ReturnType<typeof sampleParts>): string {
  const PARTS: Record<string, string> = { id: String(r.path.startsWith('/api/objectives') ? s.objective : r.path.startsWith('/api/voice/chat') ? s.line : s.job), line: String(s.line), address: s.address, account: 'keyed', project: 'demo', sample: 'x', voice: 'cedar', voiceId: 'abc' };
  return r.path.split('/').map(seg => {
    const m = /^:(\w+)/.exec(seg);
    if (!m) return seg;
    assert.ok(PARTS[m[1]], `${r.path}: say what :${m[1]} is here, so a new route is read too`);
    return PARTS[m[1]];
  }).join('/') + (QUERIES[r.path] ?? '');
}
/** A route's answer as text: a stream's first part, since it goes on. */
async function read(base: string, path: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  const ctl = new AbortController();
  const res = await fetch(base + path, { headers, signal: ctl.signal });
  if (!/event-stream/.test(res.headers.get('content-type') ?? '')) return { status: res.status, text: await res.text() };
  const reader = res.body!.getReader();
  const first = await reader.read();
  ctl.abort();
  return { status: res.status, text: new TextDecoder().decode(first.value) };
}

test('the key appears 0 times in every GET route of src/api.ts, on the Mac and on the phone', async () => {
  const s = sampleParts(), gets = ROUTES.filter(r => r.method === 'GET');
  assert.ok(gets.length >= 25, `the whole API is read (${gets.length} GET routes)`);
  const statuses: Record<string, number[]> = {};
  for (const r of gets) {
    const path = pathOf(r, s);
    const mac = await read(M, path, macHeaders), phone = await read(P, path, phoneHeaders);
    assert.deepEqual(secretsIn(mac.text), [], `the Mac's ${path}`);
    assert.deepEqual(secretsIn(phone.text), [], `the phone's ${path}`);
    statuses[r.path] = [mac.status, phone.status];
  }
  assert.equal(Object.keys(statuses).length, gets.length, 'each one was read');
  // the reads that say the most really answered, on both
  for (const p of ['/api/state', '/api/settings', '/api/activity', '/api/mail', '/api/jobs/:id', '/api/connectors', '/api/objectives/:id/thread', '/api/agents/:address/steps']) assert.deepEqual(statuses[p], [200, 200], p);
  assert.equal(statuses['/api/terminals'][1], 403, "a Mac-only route refuses the phone: it isn't read there");
  // what the pages and the phone fetch says which accounts have a key, never what it is
  for (const state of [await (await asMac('/api/state')).json(), await (await asPhone('/api/state')).json()] as any[]) {
    const row = state.usage.find((u: any) => u.account === 'keyed');
    assert.deepEqual([row.auth, row.status, row.key], ['apiKey', 'api-key', 'saved']);
    assert.equal(row.spend.all, 0.5, 'what the scripted run cost');
    assert.equal(state.usage.find((u: any) => u.account === 'plain').auth, undefined);
  }
});

test("the chat, mail, events, job boards, every other table and every file in Nova's folder but secrets.json hold 0 copies, and nor does what Nova printed", () => {
  for (const [table, what] of [['chat', 'the chat'], ['mail', 'mail'], ['events', 'events'], ['board', 'job boards'], ['runs', 'runs'], ['agent_state', 'agent states']] as const) {
    const rows = h.store.all(`SELECT * FROM ${table}`);
    assert.ok(rows.length > 0, `${what} has rows from the job`);
    assert.deepEqual(secretsIn(JSON.stringify(rows)), [], what);
  }
  const tables = h.store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map(t => t.name);
  assert.ok(tables.length > 20, `${tables.length} tables`);
  for (const t of tables) assert.deepEqual(secretsIn(JSON.stringify(h.store.all(`SELECT * FROM "${t}"`))), [], `table ${t}`);

  const files = readdirSync(home, { recursive: true, encoding: 'utf8' }).filter(f => { try { return statSync(join(home, f)).isFile(); } catch { return false; } });
  assert.ok(files.includes('nova.db') && files.includes('nova.config.json'), files.slice(0, 10).join(', '));
  const holding = files.filter(f => { const b = readFileSync(join(home, f)); return b.includes(KEY) || b.includes(FROM_SHELL); });
  assert.deepEqual(holding, ['secrets.json'], 'the one place, which the walk does see');
  assert.deepEqual(secretsIn(readFileSync(configPath, 'utf8')), [], 'not the config');
  assert.deepEqual(secretsIn(printed), [], 'not what Nova printed');
});

test('a settings save from the Mac writes no key into the config; from a phone, one that changes an account\'s way to Claude or drops an API-key account answers 403, and other edits save', async () => {
  const s = (await (await asMac('/api/settings')).json()) as { config: any };
  assert.deepEqual(secretsIn(JSON.stringify(s)), []);
  const saved = await asMac('/api/settings', { method: 'PUT', body: JSON.stringify({ config: s.config }) });
  assert.equal(saved.status, 200);
  assert.deepEqual(secretsIn(readFileSync(configPath, 'utf8')), []);
  assert.equal(readSecrets().anthropic.keyed, KEY, 'and its key stays');

  const onDisk = () => JSON.parse(readFileSync(configPath, 'utf8'));
  const phoneSave = (config: unknown) => asPhone('/api/settings', { method: 'PUT', body: JSON.stringify({ config }) });
  const toKey = onDisk(); toKey.accounts.plain.auth = 'apiKey';
  const a = await phoneSave(toKey);
  assert.equal(a.status, 403);
  assert.match(((await a.json()) as { error: string }).error, /Plain's way to Claude/);
  const toLogin = onDisk(); delete toLogin.accounts.keyed.auth;
  assert.equal((await phoneSave(toLogin)).status, 403);
  const dropped = onDisk(); dropped.novaAccount = 'plain'; dropped.projects.demo.accounts = ['plain']; delete dropped.accounts.keyed;
  const c = await phoneSave(dropped);
  assert.equal(c.status, 403);
  assert.match(((await c.json()) as { error: string }).error, /Keyed/);
  assert.equal(readSecrets().anthropic.keyed, KEY, 'its key stays');
  assert.equal(h.accounts.kind('keyed'), 'apiKey');
  assert.equal(h.accounts.kind('plain'), 'login');
  const renamed = onDisk(); renamed.accounts.keyed.label = 'My key';
  assert.equal((await phoneSave(renamed)).status, 200, 'its name is still the phone\'s to change');
  assert.equal(h.accounts.label('keyed'), 'My key');
  const removed = await asMac('/api/accounts/keyed/key', { method: 'POST', body: JSON.stringify({ key: '' }) });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true, key: 'environment' }, 'Remove takes the saved one, and Nova\'s own environment still holds one');
  assert.equal(readSecrets().anthropic, undefined);
});
