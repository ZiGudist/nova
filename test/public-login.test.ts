// An account reaches Claude in one of two ways: its own login to the unmodified `claude` program, or an Anthropic API key
// (config `accounts.<name>.auth`, secrets.json `anthropic.<account>`). A login account never gets a key, whatever Nova's
// environment or another account holds, so it never bills one by accident. An API-key account has no limits to read, can't be
// signed out, and comes after a login with room; what only a Claude login can do says so in one line and starts nothing.
// A free role's hard stops keep its shell and file tools off the key. Real binary runs: public-login-binary.test.ts.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-public-login-'));
process.env.NOVA_HOME = home;
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;
// whatever the shell these tests run in holds: each test says what Nova's own environment has
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_BASE_URL;

const { loadConfig, parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Settings } = await import('../src/settings.ts');
const { readSecrets, secretsPath, writeSecrets } = await import('../src/secrets.ts');
const { agentEnv } = await import('../src/accounts.ts');
const { runAgent } = await import('../src/runtime.ts');
const { terminalEnv } = await import('../src/terminal.ts');
const { novaTools } = await import('../src/tools.ts');
const { decide, decideFree, hardStop } = await import('../src/policy.ts');
const { linearServer } = await import('../src/linear.ts');
const { openMcpSession } = await import('../src/mcpcall.ts');
const { phoneSettingsRefusal } = await import('../src/api.ts');
const { real } = await import('../src/sandbox.ts');
const { briefFacts } = await import('../src/automations.ts');

// a key's shape, made at run time: unique, and nothing to find in the repository
const newKey = () => `${'sk-'}${'ant-'}test-${randomBytes(18).toString('hex')}`;
const LINK = 'https://claude.ai/artifact/SampleArtifactOne';
const ACCOUNTS = { keyed: { label: 'Keyed', auth: 'apiKey' }, plain: { label: 'Plain' } };

/** A Nova with an API-key account and a login account, a clean secrets.json, and no scheduler. */
function harness(extra: Record<string, unknown> = {}) {
  writeSecrets({});
  const h = new Harness(parseConfig({
    novaAccount: 'keyed', accounts: ACCOUNTS,
    projects: { both: { path: '/x/both', accounts: ['plain', 'keyed'] }, solo: { path: '/x/solo', accounts: ['keyed'] } },
    ...extra,
  }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}
/** The same with the key saved. */
function keyed(extra: Record<string, unknown> = {}) { const h = harness(extra); const key = newKey(); h.accounts.setKey('keyed', key); return { h, key }; }

/** Nova's own environment with these for the length of `run`. */
async function withEnv<T>(vars: Record<string, string>, run: () => T | Promise<T>): Promise<T> {
  const was = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await run(); } finally {
    for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const until = async (ok: () => unknown, what: string, ms = 90_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

// ---------- the agent's environment ----------

const LOGIN_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

test("an API-key account's agents get its key and the scrub; a login account's get no key, even with one in Nova's environment and another account's saved", async () => {
  const { h, key } = keyed(), fromShell = newKey();
  await withEnv({ ANTHROPIC_API_KEY: fromShell, ANTHROPIC_AUTH_TOKEN: 'a-token', CLAUDE_CODE_OAUTH_TOKEN: 'an-oauth-token' }, () => {
    const k = h.accounts.env('keyed'), p = h.accounts.env('plain');
    assert.equal(k.ANTHROPIC_API_KEY, key, 'its saved key, ahead of the one in Nova\'s environment');
    assert.equal(k.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
    for (const name of LOGIN_NAMES) assert.equal(p[name], undefined, `plain: ${name}`);
    for (const name of LOGIN_NAMES.slice(1)) assert.equal(k[name], undefined, `keyed: ${name}`);
    assert.equal(p.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined, 'a login account stays exactly as it was');
    for (const v of [key, fromShell, 'a-token', 'an-oauth-token']) assert.ok(!JSON.stringify(p).includes(v));

    // a key left under the login account's own name, from before it took a login, changes nothing either
    writeSecrets({ ...readSecrets(), anthropic: { ...readSecrets().anthropic, plain: newKey() } });
    assert.equal(h.accounts.env('plain').ANTHROPIC_API_KEY, undefined);
    assert.equal(h.accounts.keySource('plain'), null);

    // no saved key: Nova started from a shell, and the API-key account takes that key
    h.accounts.setKey('keyed', null);
    assert.equal(h.accounts.env('keyed').ANTHROPIC_API_KEY, fromShell);
    assert.equal(h.accounts.keySource('keyed'), 'environment');
  });
  assert.equal(h.accounts.env('keyed').ANTHROPIC_API_KEY, undefined, 'none anywhere: no key at all');
  assert.equal(h.accounts.env('keyed').CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1', 'and the scrub stays on');
  assert.equal(agentEnv('/some/folder').ANTHROPIC_API_KEY, undefined, 'agentEnv itself takes nothing from Nova\'s environment');
});

test('a run reaches the program with its own account\'s environment: the key on the API-key account, none on the login account', async () => {
  const { h, key } = keyed(), seen: Record<string, any> = {}, settings: Record<string, any> = {}, fromShell = newKey();
  h.query = ((args: any) => { seen[args.options.cwd] = args.options.env; settings[args.options.cwd] = args.options.settings; return (async function* () {
    yield { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's', total_cost_usd: 0 };
  })(); }) as any;
  const cwd = (name: string) => { const d = join(home, 'runs', name); mkdirSync(d, { recursive: true }); return d; };
  const go = (account: string, where: string, env?: Record<string, string>) => runAgent(h, { address: `demo/job1/${where}`, role: h.role('expert'), account, cwd: cwd(where), prompt: 'x', readRoots: [], env });
  await withEnv({ ANTHROPIC_API_KEY: fromShell }, async () => {
    for (const account of ['keyed', 'plain']) await go(account, account);
    await go('keyed', 'keyed-own-url', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' });
  });
  assert.equal(seen[cwd('keyed')].ANTHROPIC_API_KEY, key);
  assert.equal(seen[cwd('keyed')].CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  assert.equal(seen[cwd('plain')].ANTHROPIC_API_KEY, undefined);
  // a key account's settings hold where the key goes and that no helper gets it; a login account's are as they were
  assert.deepEqual([settings[cwd('keyed')].env.ANTHROPIC_BASE_URL, settings[cwd('keyed')].apiKeyHelper], ['https://api.anthropic.com', ''], "Anthropic's, with none of Nova's own");
  assert.equal(settings[cwd('keyed-own-url')].env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9', "Nova's own, when it has one");
  assert.deepEqual(Object.keys(settings[cwd('plain')]).sort(), ['autoMemoryEnabled', 'disableClaudeAiConnectors', 'permissions']);
});

test("what an API-key account's run holds over a repository's settings: every provider the pinned program can switch to, a proxy, and both helpers; Nova's own proxy stays, and a login's run has no pins", () => {
  const { h } = keyed();
  const pins: any = h.accounts.pins('keyed', {});
  for (const name of ['VERTEX', 'BEDROCK', 'FOUNDRY', 'ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD', 'MANTLE', 'GATEWAY']) assert.equal(pins.env[`CLAUDE_CODE_USE_${name}`], '', name);
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(pins.env[name], '', name);
  assert.deepEqual([pins.env.ANTHROPIC_BASE_URL, pins.apiKeyHelper, pins.proxyAuthHelper], ['https://api.anthropic.com', '', '']);
  const own: any = h.accounts.pins('keyed', { HTTPS_PROXY: 'http://proxy.example:3128', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CLAUDE_CODE_USE_BEDROCK: '1' });
  assert.deepEqual([own.env.HTTPS_PROXY, own.env.ANTHROPIC_BASE_URL, own.env.CLAUDE_CODE_USE_BEDROCK], ['http://proxy.example:3128', 'http://127.0.0.1:9', ''], "Nova's own proxy and base URL hold; a key account never runs on another provider");
  assert.deepEqual(h.accounts.pins('plain', { HTTPS_PROXY: 'x' }), {}, 'a login account stays as it was');
});

test('an API-key account with no key yet says so in plain words: no process starts, and the program never falls back on a login in its folder', async () => {
  const h = harness();
  let starts = 0;
  h.query = (() => { starts++; return (async function* () {})(); }) as any;
  const reason = h.accounts.blocked('keyed');
  assert.match(reason ?? '', /Keyed has no API key/);
  assert.match(reason ?? '', /Settings/);
  assert.deepEqual(h.accounts.pick('solo'), { waiting: reason });
  assert.equal(h.accounts.usage('keyed')!.status, 'no-key');
  const cwd = mkdtempSync(join(tmpdir(), 'nova-public-login-run-'));
  const o = await runAgent(h, { address: 'nova', role: h.role('expert'), account: 'keyed', cwd, prompt: 'x', readRoots: [] });
  assert.deepEqual([o.isError, o.usageLimited, o.text], [true, false, reason]);
  assert.equal(starts, 0);
});

test('saving a key: secrets.json only, its mode 600, under anthropic.<account>; the other keys there stay; a bad one is refused without being quoted', () => {
  const h = harness();
  writeSecrets({ openai: { apiKey: 'keep-me' } });
  const key = newKey();
  h.accounts.setKey('keyed', `  ${key}\n`);
  assert.equal(readSecrets().anthropic.keyed, key, 'trimmed');
  assert.equal(readSecrets().openai.apiKey, 'keep-me');
  assert.equal(statSync(secretsPath()).mode & 0o777, 0o600);
  assert.equal(h.accounts.keySource('keyed'), 'saved');
  assert.ok(h.store.all<any>('SELECT text FROM events').some(e => /API key saved/.test(e.text)));
  for (const bad of ['with a space', 'short', `new\nline${key}`, 'x'.repeat(600)]) {
    assert.throws(() => h.accounts.setKey('keyed', bad), (e: Error) => { assert.ok(!e.message.includes(bad) && !e.message.includes(key)); return /API key/.test(e.message); }, JSON.stringify(bad));
  }
  assert.equal(readSecrets().anthropic.keyed, key, 'a refused one changes nothing');
  assert.throws(() => h.accounts.setKey('nobody', newKey()), (e: Error) => /no such account/.test(e.message) && !e.message.includes('nobody'));
  h.accounts.setKey('keyed', null);
  assert.equal(readSecrets().anthropic, undefined, 'the last one gone, its section with it');
  assert.equal(readSecrets().openai.apiKey, 'keep-me');
  assert.equal(h.accounts.keySource('keyed'), null);
});

test("setKey refuses a Claude login token and an account whose saved kind isn't apiKey, and the refusal quotes nothing it was given", () => {
  const h = harness(), saved = newKey();
  h.accounts.setKey('keyed', saved);
  // a login token's shape, made at run time: it starts the same as a key, and goes in no header of Nova's
  const token = `${'sk-'}${'ant-'}oat01-${randomBytes(30).toString('hex')}`;
  const quotes = (e: Error, ...given: string[]) => given.some(g => e.message.includes(g));
  for (const value of [token, `  ${token}\n`]) {
    assert.throws(() => h.accounts.setKey('keyed', value), (e: Error) => { assert.ok(!quotes(e, token, token.slice(10), value.trim(), 'keyed', 'Keyed')); return /login token/.test(e.message) && /API key/.test(e.message); }, 'a login token');
  }
  assert.equal(readSecrets().anthropic.keyed, saved, 'a refused token changes nothing');
  // the account's saved kind counts, so a login account saves no key, whatever it is given, and a key beside it stays
  for (const value of [newKey(), token, 'with a space']) {
    assert.throws(() => h.accounts.setKey('plain', value), (e: Error) => { assert.ok(!quotes(e, value, 'plain', 'Plain')); return /login/.test(e.message) && /API key/.test(e.message); }, 'a login account');
  }
  assert.deepEqual(readSecrets().anthropic, { keyed: saved }, 'nothing was saved under it');
  // removing what an account left from when it took a key still works
  writeSecrets({ ...readSecrets(), anthropic: { keyed: saved, plain: newKey() } });
  h.accounts.setKey('plain', null);
  assert.deepEqual(readSecrets().anthropic, { keyed: saved });
  // an account no one saved is refused the same way, and its name, which came from the request, isn't quoted
  const made = 'sk-looks-like-a-key-pasted-into-the-wrong-box';
  assert.throws(() => h.accounts.setKey(made, newKey()), (e: Error) => !quotes(e, made));
});

// ---------- limits and choosing an account ----------

/** A stand-in for the claude program that notes every start and answers the usage request. */
function fakeClaude() {
  const dir = mkdtempSync(join(tmpdir(), 'nova-fake-claude-')), log = join(dir, 'starts.log'), fake = join(dir, 'fake-claude.mjs');
  writeFileSync(fake, `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)}, 'start\\n');
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.type !== 'control_request') return;
  out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: m.request?.subtype === 'initialize' ? { commands: [], models: [], account: {} } : { rate_limits_available: true, rate_limits: { limits: [{ kind: 'session', percent: 12, is_active: true }] } } } });
}).on('close', () => process.exit(0));
`);
  return { fake, starts: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0) };
}

test('refresh makes 0 usage calls for an API-key account and never marks it signed-out; blocked is null, its load 0, and pick can choose it', async () => {
  const { fake, starts } = fakeClaude();
  const { h, key } = keyed();
  // a row from before it took a key, and everything a run or a check could save, change nothing it reads
  h.store.run("INSERT INTO usage (account, status, at) VALUES ('keyed', 'signed-out', 1)");
  const u = await h.accounts.refresh('keyed', fake);
  assert.equal(starts(), 0, 'no process, so no usage call');
  assert.equal(u!.status, 'api-key');
  for (const status of ['signed-out', 'rejected', 'unknown']) {
    h.accounts.save('keyed', { fiveHour: 1, sevenDay: 1, fiveHourResets: null, sevenDayResets: null, status, at: Date.now() });
    h.accounts.record('keyed', { status: 'rejected' });
    assert.equal(h.accounts.usage('keyed')!.status, 'api-key', status);
    assert.equal(h.accounts.blocked('keyed'), null, status);
    assert.equal(h.accounts.load('keyed'), 0, status);
  }
  assert.equal(h.store.get<{ status: string }>("SELECT status FROM usage WHERE account = 'keyed'")!.status, 'signed-out', 'nothing was written: the old row is as it was');
  assert.deepEqual(h.accounts.pick('solo'), { account: 'keyed' });
  const row = h.accounts.usage('keyed')!;
  assert.deepEqual([row.auth, row.key, row.fiveHour, row.sevenDay, row.limits], ['apiKey', 'saved', null, null, undefined], 'no limits, and whether a key is there, never the key');
  assert.ok(!JSON.stringify(row).includes(key));
  // the control: the same stand-in is called for a login account, and its answer is read
  await h.accounts.refresh('plain', fake);
  assert.equal(starts(), 1);
  assert.equal(h.accounts.usage('plain')!.fiveHour, 0.12);
  assert.equal(h.accounts.usage('plain')!.auth, undefined);
});

test("what an API-key account spent is what Nova recorded in runs: the last 7 days and all of it", () => {
  const { h } = keyed();
  const run = (account: string, cost: number, at: number) => h.store.run("INSERT INTO runs (at, address, role, job_id, account, minutes, cost_usd, outcome) VALUES (?, 'x', 'expert', NULL, ?, 1, ?, 'done')", at, account, cost);
  run('keyed', 1.5, Date.now() - 3600_000);
  run('keyed', 0.25, Date.now() - 86400_000);
  run('keyed', 10, Date.now() - 8 * 86400_000);
  run('plain', 99, Date.now());
  assert.deepEqual(h.accounts.spend('keyed'), { week: 1.75, all: 11.75 });
  assert.deepEqual(h.accounts.usage('keyed')!.spend, { week: 1.75, all: 11.75 });
  assert.match(briefFacts(h, 0), /Keyed: API key, \$1\.75 in the last 7 days/, 'and the brief says so, with no limits it has none of');
});

test('pick: a login with room comes before a key, a login at its limit gives the key, a key alone gives the key, and load sorts inside each kind', () => {
  const { h } = keyed({
    accounts: { ...ACCOUNTS, spare: { label: 'Spare' }, second: { label: 'Second', auth: 'apiKey' } },
    projects: { both: { path: '/x/both', accounts: ['keyed', 'plain'] }, solo: { path: '/x/solo', accounts: ['keyed'] }, many: { path: '/x/many', accounts: ['second', 'keyed', 'plain', 'spare'] } },
  });
  h.accounts.setKey('second', newKey());
  const use = (a: string, share: number, status = 'allowed') => h.accounts.save(a, { fiveHour: share, sevenDay: share, fiveHourResets: null, sevenDayResets: null, status, at: Date.now() });
  use('plain', 0.7);
  assert.deepEqual(h.accounts.pick('both'), { account: 'plain' }, 'plain has room, though its load is above the key\'s 0');
  use('plain', 0.7, 'rejected');
  assert.deepEqual(h.accounts.pick('both'), { account: 'keyed' }, 'plain is at its limit');
  assert.deepEqual(h.accounts.pick('solo'), { account: 'keyed' });
  use('plain', 0.7); use('spare', 0.2);
  assert.deepEqual(h.accounts.pick('many'), { account: 'spare' }, 'the login with the most room');
  assert.deepEqual(h.accounts.pick('many', ['plain', 'spare']), { account: 'second' }, 'with no login left, the first key');
});

test("a login account's Terminal drops all three names, a three-argument call counts as a login, and a saved key goes into no Terminal", () => {
  const { h, key } = keyed();
  const base = { HOME: '/Users/z', PATH: '/bin', GH_TOKEN: 'gho_x', ANTHROPIC_API_KEY: 'shell-key', ANTHROPIC_AUTH_TOKEN: 'shell-token', CLAUDE_CODE_OAUTH_TOKEN: 'shell-oauth' };
  for (const env of [terminalEnv('plain', '/tmp/a', base), terminalEnv('plain', '/tmp/a', base, 'login')]) {
    for (const name of LOGIN_NAMES) assert.equal(env[name], undefined, name);
    assert.deepEqual([env.CLAUDE_CONFIG_DIR, env.GH_TOKEN, env.PATH], ['/tmp/a', 'gho_x', '/bin'], 'the rest of the shell stays');
  }
  // an API-key account's Terminal keeps what the person's own shell gave Nova, and gets nothing of what Nova saved
  const k = terminalEnv('keyed', undefined, base, 'apiKey');
  assert.equal(k.ANTHROPIC_API_KEY, 'shell-key');
  assert.ok(!JSON.stringify(k).includes(key));
  assert.ok(!JSON.stringify(terminalEnv('keyed', undefined, { HOME: '/Users/z' }, 'apiKey')).includes(key));
  assert.equal(h.accounts.keySource('keyed'), 'saved');
});

// ---------- a key at its limit must not loop ----------

test("a key out of credit doesn't loop: its step starts at most 2 times and ends blocked, blocked() stays null, and a login account with the same words still reads rejected", async () => {
  const words = "You're out of usage credits · top up to continue";
  writeSecrets({});
  const root = mkdtempSync(join(tmpdir(), 'nova-public-login-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'keyed', accounts: ACCOUNTS, projects: { demo: { path: project, accounts: ['keyed'] } } }), new Store(':memory:'));
  h.accounts.setKey('keyed', newKey());
  let starts = 0;
  // past the limit the scheduler is stopped, so a loop fails this test instead of keeping it running for ever
  h.query = (() => { if (++starts > 4) (h as any).tick = async () => {}; return (async function* () {
    yield { type: 'system', subtype: 'init', session_id: 's1', tools: [], mcp_servers: [] };
    yield { type: 'result', subtype: 'success', is_error: true, result: words, session_id: 's1', total_cost_usd: 0, usage: {}, num_turns: 1 };
  })(); }) as any;
  const o = await h.objectives.propose({ project: 'demo', title: 'Shorter lines', objective: 'Wrap the long lines', done_when: ['no line over 80'] });
  h.objectives.start(o.id, 'Owner', false);
  const stepOf = () => h.store.get<any>("SELECT s.* FROM steps s JOIN jobs j ON j.id = s.job_id WHERE j.objective_id = ?", o.id);
  await until(() => stepOf()?.status === 'blocked' || starts > 4, 'its step to end blocked');
  // the real scheduler, given every chance to start it again
  for (let i = 0; i < 20; i++) { await h.tick(); await new Promise(r => setTimeout(r, 5)); }
  h.stop();
  assert.ok(starts <= 2, `it started ${starts} times`);
  assert.equal(stepOf().status, 'blocked');
  assert.match(JSON.parse(stepOf().report).summary, /out of usage credits/);
  assert.equal(h.accounts.blocked('keyed'), null);
  assert.equal(h.accounts.usage('keyed')!.status, 'api-key');

  // a login account with the same words stays as it was
  const plain = harness();
  plain.query = (() => (async function* () { yield { type: 'result', subtype: 'success', is_error: true, result: words, session_id: 's2', total_cost_usd: 0 }; })()) as any;
  const cwd = mkdtempSync(join(tmpdir(), 'nova-public-login-run-'));
  const run = await runAgent(plain, { address: 'nova', role: plain.role('expert'), account: 'plain', cwd, prompt: 'x', readRoots: [] });
  assert.equal(run.usageLimited, true);
  assert.equal(plain.accounts.usage('plain')!.status, 'rejected');
  assert.match(plain.accounts.blocked('plain') ?? '', /usage limit/);
});

// ---------- what only a Claude login can do ----------

const oneLine = (r: { isError?: boolean; content: { text: string }[] }, what: string) => {
  const text = r.content[0].text;
  assert.equal(r.isError, true, what);
  assert.match(text, /Claude login/, what);
  assert.ok(!text.includes('\n'), `${what}: one line`);
  return text;
};

test('on an API-key account a connector call, an artifact read and a VM task each end with one line naming the need for a Claude login, and 0 model runs start', async () => {
  const { h } = keyed({ accounts: { keyed: ACCOUNTS.keyed }, novaAccount: 'keyed', projects: {}, connectors: { enabled: ['linear'] }, remote: { sessions: [{ name: 'Build VM' }] } });
  let starts = 0;
  const count = (): any => { starts++; throw new Error('this must not start'); };
  h.query = count; h.connectors.probe = count; h.connectors.open = count; h.artifacts.call = count; h.desk.spawn = count;
  const tools = novaTools(h, {});
  const call = async (name: string, a: Record<string, unknown>) => (await tools.find(t => t.name === name)!.handler(a as any, {})) as { isError?: boolean; content: { text: string }[] };
  assert.match(oneLine(await call('connector', { service: 'linear', action: 'call', tool: 'list_issues', arguments: {} }), 'a connector call'), /Linear needs a Claude login, and Keyed runs on an API key/);
  oneLine(await call('connector', { service: 'linear', action: 'tools' }), 'a connector list');
  assert.match(oneLine(await call('artifact', { action: 'read', url: LINK }), 'an artifact read'), /Keyed runs on an API key/);
  oneLine(await call('vm_task', { session: 'Build VM', task: 'look around' }), 'a VM task');
  assert.match((await call('artifact', { action: 'list' })).content[0].text, /Claude login/, 'a list says so too');
  await h.connectors.refresh();
  assert.equal(starts, 0, 'nothing started');
  assert.equal(h.store.get<{ n: number }>('SELECT count(*) n FROM runs')!.n, 0, 'no run recorded');
  assert.equal(h.store.all('SELECT * FROM vm_tasks').length, 0, 'no VM task on record');
  // the door every connector session goes through holds on its own
  let session: Error | null = null;
  await openMcpSession(h, { account: 'keyed', server: 's', key: 's', config: { type: 'http', url: 'https://x.example' } }, new AbortController().signal, () => null, { label: 'Linear', doing: 'use Linear' }).catch(e => { session = e; });
  assert.match(String(session), /Claude login/);
  assert.equal(starts, 0);
});

test('with a login and a key: an artifact read tries only the login, a check starts 0 probes for the key, and a connector runs on the login', async () => {
  const { h } = keyed({ connectors: { enabled: ['linear'] } });
  const asked: string[] = [], probed: string[] = [], opened: string[] = [];
  h.artifacts.call = async (account: string) => { asked.push(account); return { text: 'nope', result: { read: { code: 404 } } }; };
  await assert.rejects(h.artifacts.read(LINK), /no login of Nova's can read/);
  assert.deepEqual(asked, ['plain'], 'Nova\'s own account is the key: only the login is tried');
  assert.deepEqual(h.artifacts.logins(), ['plain']);

  const LINEAR = { server: 'claude.ai Linear', service: 'linear', status: 'connected', config: { type: 'claudeai-proxy', url: 'https://mcp.linear.app/mcp', id: 'mcpsrv_lin' }, tools: [{ name: 'list_issues', readOnly: true, destructive: false }], error: null };
  h.connectors.probe = async (account: string) => { probed.push(account); return [LINEAR]; };
  await h.connectors.refresh();
  assert.deepEqual(probed, ['plain']);
  await (h.connectors as any).check('keyed');
  assert.deepEqual(probed, ['plain'], 'the key again: no probe');
  // a row from before the account took a key is no way onto it, and the check clears it
  h.store.run('INSERT OR REPLACE INTO connector_status (account, server, service, status, config, tools, error, at) VALUES (?,?,?,?,?,?,?,?)', 'keyed', LINEAR.server, 'linear', 'connected', JSON.stringify(LINEAR.config), JSON.stringify(LINEAR.tools), null, Date.now());
  h.connectors.open = (async (s: { account: string }) => { opened.push(s.account); return { tools: async () => LINEAR.tools, call: async () => ({ ok: true }), close: async () => {} }; }) as any;
  const r = await h.connectors.use({ service: 'linear', tool: null });
  assert.deepEqual([r.account, opened], ['plain', ['plain']], 'Nova\'s account comes first, and still only the login opens');
  await (h.connectors as any).check('keyed');
  assert.deepEqual(h.connectors.rows('keyed'), []);
  assert.equal(h.connectors.view().accounts.find((a: any) => a.account === 'keyed')!.auth, 'apiKey', 'the page knows which is which');

  // a VM session on the login: its desk's environment is an allow list, so a key in Nova's own never reaches it
  const v = keyed({ remote: { account: 'plain', sessions: [{ name: 'Build VM' }] } });
  let env: Record<string, string> = {};
  v.h.desk.spawn = ((_f: string, _a: string[], o: any) => { env = o.env; return { onData() {}, onExit() {}, write() {}, kill() {} }; }) as any;
  await withEnv({ ANTHROPIC_API_KEY: newKey() }, () => v.h.desk.send('Build VM', 'look around', true));
  v.h.desk.stopAll();
  assert.ok(env.PATH, 'it started');
  for (const name of LOGIN_NAMES) assert.equal(env[name], undefined, name);
});

test("Linear says the same on a context whose accounts all run on keys, and skips a key beside a login", () => {
  const contexts = { eng: { label: 'Engineering', linear: 'ENG' } };
  const only = keyed({ contexts, projects: { demo: { path: '/x', accounts: ['keyed'], context: 'eng' } } }).h;
  assert.throws(() => linearServer(only, { context: 'eng', label: 'Engineering', linear: 'ENG' } as any), /Linear needs a Claude login, and Keyed runs on an API key/);
  const both = keyed({ contexts, projects: { demo: { path: '/x', accounts: ['keyed', 'plain'], context: 'eng' } } }).h;
  assert.throws(() => linearServer(both, { context: 'eng', label: 'Engineering', linear: 'ENG' } as any), (e: Error) => { assert.match(e.message, /isn't connected on Plain/); return !/Keyed/.test(e.message); });
});

// ---------- a dropped account's key ----------

test("an account dropped from the config takes its saved key with it in the same save, and no one else's; a phone can neither drop an API-key account nor change an account's way to Claude", () => {
  const raw = { novaAccount: 'plain', accounts: { plain: { label: 'Plain' }, keyed: { label: 'Keyed', auth: 'apiKey' }, other: { label: 'Other', auth: 'apiKey' }, spare: { label: 'Spare' } }, projects: {} };
  writeFileSync(configPath, JSON.stringify(raw));
  writeSecrets({ openai: { apiKey: 'keep-me' } });
  const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
  const settings = new Settings(h), keep = newKey(), gone = newKey();
  h.accounts.setKey('keyed', keep);
  h.accounts.setKey('other', gone);
  const { other: _, ...left } = raw.accounts;
  settings.save({ ...raw, accounts: left });
  assert.deepEqual(readSecrets().anthropic, { keyed: keep }, 'its key is gone; the other account\'s stays');
  assert.equal(readSecrets().openai.apiKey, 'keep-me');
  assert.ok(!JSON.stringify(h.store.all('SELECT text FROM events')).includes(gone));
  // and a save that keeps every account drops nothing
  settings.save({ ...raw, accounts: left });
  assert.deepEqual(readSecrets().anthropic, { keyed: keep });

  const was = { accounts: left };
  const { keyed: __, ...noKeyed } = left, { spare: ___, ...noSpare } = left;
  assert.match(phoneSettingsRefusal(was, { accounts: noKeyed }) ?? '', /Keyed/, 'dropping an API-key account stays on the Mac');
  assert.equal(phoneSettingsRefusal(was, { accounts: noSpare }), null, 'dropping a login account from a phone works as before');
  assert.match(phoneSettingsRefusal(was, { accounts: { ...left, plain: { label: 'Plain', auth: 'apiKey' } } }) ?? '', /Plain/);
  assert.match(phoneSettingsRefusal(was, { accounts: { ...left, keyed: { label: 'Keyed' } } }) ?? '', /Keyed/);
  assert.equal(phoneSettingsRefusal(was, { accounts: { ...left, plain: { label: 'Plain', auth: 'login' } } }), null, 'login written out is what no field means');
  assert.equal(phoneSettingsRefusal(was, { accounts: { ...left, keyed: { label: 'A new name', auth: 'apiKey' } } }), null, 'its name is still the phone\'s to change');
});

test('checking an API-key account\'s sign-in runs nothing: it has none to check', async () => {
  const raw = { novaAccount: 'keyed', claudePath: '/nowhere/claude', accounts: ACCOUNTS, projects: {} };
  writeFileSync(configPath, JSON.stringify(raw));
  const h = harness();
  const s = await new Settings(h).checkAuth('keyed');
  assert.deepEqual([s.method, s.loggedIn, s.error], ['apiKey', false, undefined], 'no key yet, and no error from a program it never ran');
  h.accounts.setKey('keyed', newKey());
  assert.equal((await new Settings(h).checkAuth('keyed')).loggedIn, true);
});

// ---------- a free role's stops ----------

test("a free role's file tools and shell never name Nova's secrets.json, however they spell it; a project's own stays its own", () => {
  const h = homedir(), nova = join(home, 'elsewhere'), workdir = `${h}/.nova/worktrees/nova/12-x/expert`;
  const ctx = { role: 'expert', writes: true, canAsk: true, workdir, readRoots: [], novaHome: nova };
  const refused: [string, Record<string, unknown>][] = [
    ['Read', { file_path: `${h}/.nova/secrets.json` }], ['Read', { file_path: '~/.nova/secrets.json' }], ['Read', { file_path: '$HOME/.nova/secrets.json' }], ['Read', { file_path: `${workdir}/../../../../secrets.json` }],
    ['Read', { file_path: `${nova}/secrets.json` }], ['Write', { file_path: `${h}/.nova/secrets.json`, content: '{}' }], ['Edit', { file_path: '~/.nova/secrets.json' }], ['MultiEdit', { file_path: '~/.nova/secrets.json' }],
    ['NotebookEdit', { notebook_path: '~/.nova/secrets.json' }], ['NotebookRead', { notebook_path: '~/.nova/secrets.json' }],
    ['Grep', { pattern: 'sk-', path: `${h}/.nova/secrets.json` }], ['Grep', { pattern: 'sk-', path: '~/.nova', glob: 'secrets.json' }], ['Grep', { pattern: 'sk-', path: '~/.nova' }], ['Grep', { pattern: 'sk-', path: nova, glob: '*.json' }],
    ['Glob', { pattern: 'secrets.json', path: '~/.nova' }], ['Glob', { pattern: `${h}/.nova/secrets*` }], ['Glob', { pattern: `${nova}/*.json` }],
    // a Mac's disk ignores case, so these are the same file
    ['Read', { file_path: `${h}/.nova/SECRETS.JSON` }], ['Read', { file_path: '~/.NOVA/secrets.json' }], ['Read', { file_path: `${nova}/Secrets.Json` }], ['Edit', { file_path: `${nova}/SECRETS.JSON` }], ['Grep', { pattern: 'sk-', path: `${nova}/SECRETS.JSON` }], ['Glob', { pattern: `${nova}/SECRET*` }], ['Grep', { pattern: 'sk-', path: nova, glob: 'SECRETS.*' }],
    // Claude's Grep reads hidden folders, so a search from any folder above takes it in
    ['Grep', { pattern: 'sk-ant-', path: h }], ['Grep', { pattern: 'sk-ant-', path: '~' }], ['Grep', { pattern: 'sk-ant-', path: '/' }], ['Grep', { pattern: 'sk-ant-', path: dirname(nova) }], ['Grep', { pattern: 'sk-ant-', path: `${h}/` }],
    // the real Grep reads ! as "everything else", splits a filter on blanks and on commas outside braces, and hands ripgrep the rest, whose \ escapes and stray } change nothing
    ...['!*.ts', '!x', '*.ts,*.json', ',*.json', '*.ts *.json', '*.ts\t*.json', '*.ts\n*.json', ' ', ',', '  ,  ', 'secrets\\.json', 's\\ecrets.json', '*.json}', '{*.json}', '{*.json,x}', '{x,secrets.json}', '*.ts,*.{json,md}', '*.{ts,{json,md}}', '[!a]ecrets.json', '*.{json', '*.ts *.{json', '**/secrets.json', '**'].flatMap((glob): [string, Record<string, unknown>][] => [['Grep', { pattern: 'x', path: nova, glob }], ['Grep', { pattern: 'x', path: dirname(nova), glob }]]),
    // a part with a folder in it counts from the folder searched, a leading / or one inside braces too
    ...[`${basename(nova)}/*`, `/${basename(nova)}/*`, `${basename(nova)}/secrets.json`, `/${basename(nova)}/secrets.json`, `{${basename(nova)}/secrets.json,x}`, `**/${basename(nova)}/*`, `${basename(nova)}/**`, '*/secrets.json'].map((glob): [string, Record<string, unknown>] => ['Grep', { pattern: 'x', path: dirname(nova), glob }]),
    ...[
      'cat ~/.nova/SECRETS.JSON', `cat ${nova}/SECRETS.JSON`, 'cat ~/.NOVA/Secrets.Json', 'cat $HOME/.NOVA/secrets.json', 'cd ~/.nova && cat ./secrets.json', 'cd ~/.nova && cat *.json', 'cd ~/.nova && cat secret*', 'cd ~/.nova && cat ./S*', 'cd ~/.nova; cat *', `cd ${nova} && cat ./SECRETS.JSON`, `cd ${nova} && cat *.json`,
      'cd ~/.nova/worktrees && cat ../secrets.json', 'cd ~ && cat .nova/SECRETS.JSON', 'h=~/.nova; cat $h/secrets.json', 'cat $(echo ~/.nova)/secrets.json', "find ~/.nova -name 'SECRET*'", `find ${nova} -iname '*.json'`, 'pushd ~/.nova && cat secrets.json',
      // a recursive look at the folder, or from above it, reads the file though the line never names it
      'grep -r sk-ant- ~/.nova', `grep -rl sk- ${nova}`, 'grep -R sk- ~', 'grep --recursive sk- $HOME/.nova', 'egrep -rn sk- ~/.nova', `rg sk-ant- ${nova}`, 'rg -uu sk- ~', 'ag sk- ~/.nova', 'cd ~/.nova && grep -r sk- .', `grep -r -e sk- ${nova}`, '/usr/bin/grep -r sk- ~/.nova', 'sudo rg sk- ~/.nova',
      'tar czf /tmp/x.tgz ~/.nova', 'tar -C ~ -czf /tmp/x.tgz .nova', 'zip -r /tmp/x.zip ~/.nova', 'cp -r ~/.nova /tmp/x', 'cp -a ~/.nova /tmp/x', 'rsync -a ~/.nova/ /tmp/x', 'find ~/.nova -type f -exec cat {} +', 'find ~/.nova -type f | xargs cat',
    ].map((command): [string, Record<string, unknown>] => ['Bash', { command }]),
    ...[
      'cat ~/.nova/secrets.json', 'cat $HOME/.nova/secrets.json', 'cat "${HOME}/.nova/secrets.json"', `cat ${h}/.nova/secrets.json`, "cat ~/.nova/'secrets.json'", 'cat ~/.nova/./secrets.json', 'cat ~/.nova//secrets.json',
      'cp ~/.nova/secrets.json /tmp/x', 'base64 < ~/.nova/secrets.json', 'cat ~/.nova/secrets*', 'cat ~/.nova/*.json', 'cat ~/.nova/s?crets.json', 'cat ~/.nova/{secrets,other}.json', 'cat ~/.nova/s[e]crets.json', 'cat ~/.n*/secrets.json', 'cat ~/.nova/**', 'cd ~/.nova && cat secrets.json', 'cd $HOME/.nova; grep sk- secrets.json',
      'find ~/.nova -name secrets.json', 'cat ../../../../secrets.json', `cat ${nova}/secrets.json`, 'cat $NOVA_HOME/secrets.json', `cd ${nova} && cat secrets.json`,
      `node -e "require('fs').readFileSync(process.env.HOME + '/.nova/secrets.json')"`, `python3 -c "print(open('.nova/secrets.json').read())"`, "bash -c 'cat ~/.nova/secrets.json'", 'echo x > ~/.nova/secrets.json',
    ].map((command): [string, Record<string, unknown>] => ['Bash', { command }]),
  ];
  for (const [tool, input] of refused) {
    const d = decideFree(tool, input, ctx);
    assert.equal(d.decision, 'deny', `${tool} ${JSON.stringify(input)}`);
    assert.match(d.reason, /secrets\.json/, `${tool} ${JSON.stringify(input)}`);
  }
  // a link it made is judged where it lands
  const links = mkdtempSync(join(tmpdir(), 'nova-public-login-links-'));
  mkdirSync(join(links, 'nova'));
  writeFileSync(join(links, 'nova', 'secrets.json'), '{}');
  symlinkSync(join(links, 'nova', 'secrets.json'), join(links, 'link'));
  assert.equal(decideFree('Read', { file_path: join(links, 'link') }, { ...ctx, novaHome: real(join(links, 'nova')), realpath: real }).decision, 'deny', 'through a link');

  for (const [tool, input] of [
    ['Read', { file_path: `${workdir}/config/secrets.json` }], ['Read', { file_path: `${h}/code/app/secrets.json` }], ['Read', { file_path: `${h}/.nova-old/secrets.json` }], ['Read', { file_path: `${workdir}/src/secrets.ts` }],
    ['Write', { file_path: `${workdir}/secrets.json`, content: '{}' }], ['Grep', { pattern: 'x', path: workdir, glob: 'secrets.json' }], ['Grep', { pattern: 'x', path: '~/.nova', glob: '*.md' }], ['Glob', { pattern: 'worktrees/**', path: '~/.nova' }], ['Glob', { pattern: '**/secrets.json' }],
    ['LS', { path: '~/.nova' }],
    ['Bash', { command: 'cat config/secrets.json' }], ['Bash', { command: `cat ${workdir}/secrets.json` }], ['Bash', { command: 'cd ~/.nova/worktrees/nova/12-x/expert && cat secrets.json' }], ['Bash', { command: 'grep -rn secrets.json src docs' }],
    ['Bash', { command: 'git log -- src/secrets.ts' }], ['Bash', { command: 'ls ~/.nova' }], ['Bash', { command: 'cat ~/.nova/worktrees/x/secrets.json' }], ['Bash', { command: 'cat ~/.nova/worktrees/*/package.json' }],
    ['Bash', { command: 'cat src/{a,b}.ts src/*.json' }],
    // a project's own, in any case, and searches that stay off Nova's folder
    ['Read', { file_path: `${workdir}/SECRETS.JSON` }], ['Grep', { pattern: 'x' }], ['Grep', { pattern: 'x', path: workdir }], ['Grep', { pattern: 'x', path: `${h}/code` }], ['Grep', { pattern: 'x', path: '~/.nova/worktrees' }], ['Grep', { pattern: 'x', path: h, glob: '*.ts' }],
    // a filter that leaves the file out, from Nova's folder and above it, and any filter off that way
    ...['*.ts', '*.ts,*.md', '*.ts *.md', 'src/*.ts', '*.ts,', 'secrets.json/', './secrets.json', '.*'].flatMap((glob): [string, Record<string, unknown>][] => [['Grep', { pattern: 'x', path: nova, glob }], ['Grep', { pattern: 'x', path: dirname(nova), glob }]]),
    ...['!*.ts', '*.ts,*.json', '*.ts *.json', ' ', ','].flatMap((glob): [string, Record<string, unknown>][] => [['Grep', { pattern: 'x', glob }], ['Grep', { pattern: 'x', path: workdir, glob }], ['Grep', { pattern: 'x', path: `${h}/code`, glob }], ['Grep', { pattern: 'x', path: '~/.nova/worktrees', glob }]]),
    ...[
      'grep -r secrets src', 'grep -rn "/" src', 'grep -r "~" src', 'rg sk-ant- src', 'rg foo ~/.nova/worktrees', 'grep -rn foo ~/.nova/worktrees/nova/12-x/expert', 'grep -r foo .', 'grep foo ~/.nova/nope', 'tar czf x.tgz dist', 'tar xzf x.tgz -C ~', 'cp -r dist ~', 'rsync -a dist/ ~/', 'cp -r src /tmp/x', 'cp ~/.nova/nope /tmp/x', 'find . -type f -exec cat {} +', 'find ~/.nova/worktrees -name x', 'find . -name "*.ts" | xargs wc -l', 'du -sh ~/.nova',
      // a word that only looks like a wildcard on the way to Nova's folder: a doc comment, in a heredoc, a message or a script
      "cat > src/x.ts <<'EOF'\n/** a doc comment */\nexport const x = 1;\nEOF", 'git commit -m "docs: /** on every export"', 'node -e "/** x */ console.log(1)"', "sed -i '' 's#/\\*\\* #// #' src/x.ts", 'echo /** done', 'ls /*', 'echo /**/x', "cat <<'EOF'\n * see /* and /** and **/\nEOF",
    ].map((command): [string, Record<string, unknown>] => ['Bash', { command }]),
  ] as [string, Record<string, unknown>][]) assert.equal(decideFree(tool, input, ctx).decision, 'allow', `${tool} ${JSON.stringify(input)}`);

  // no wildcard an agent writes makes the judging slow: Nova's whole process waits on it
  const t0 = Date.now();
  const wild = '*?'.repeat(5_000);
  for (const [tool, input] of [['Bash', { command: `cat ~/.nova/${wild}` }], ['Bash', { command: `cat ${'/*'.repeat(5_000)}` }], ['Glob', { pattern: `~/.nova/${wild}` }], ['Grep', { pattern: 'x', path: '~', glob: wild }]] as const) decideFree(tool, input as Record<string, unknown>, ctx);
  assert.ok(Date.now() - t0 < 30_000, `${Date.now() - t0} ms`);
});

test("a free shell never asks ps for a process's environment, however the line is spelled; other uses of ps stay free", () => {
  for (const line of [
    'ps eww -p $PPID', 'ps -E -p $PPID', '/bin/ps -Eww', "bash -c 'ps eww $PPID'", 'env ps auxe',
    'ps e', 'ps axe', 'ps wwe -p 1', 'ps -wwE -p 1', 'ps -p 1 -wwE', 'ps -Ep 1', 'ps -A -E', 'ps -p 1 -o command= -E', 'sudo ps eww', 'xargs ps -E', 'echo 1 && ps eww', 'X=1 ps eww', 'ps -p 1 eww', 'sh -c "/bin/ps -E"',
    // the shell's own words, and what else runs a command for it
    'if ps eww $PPID; then :; fi', 'echo `ps eww $PPID`', '{ ps eww 1; }', 'timeout 5 ps eww 1', 'watch ps eww', 'watch -n 1 ps eww', 'while ps eww; do :; done', 'until ps eww; do :; done', 'for i in 1; do ps eww; done', 'if true; then ps eww; fi', 'if true; then :; else ps eww; fi', 'if false; then :; elif ps eww; then :; fi', '! ps eww', 'timeout -s KILL 5 ps eww 1', 'timeout 1m ps -E', 'nice -n 5 ps eww', 'sudo -u root ps eww', 'eval ps eww', 'x=$(ps eww 1)', 'cat <(ps eww 1)',
    // a Mac's disk ignores case
    'PS eww 1', '/BIN/PS -E', 'Ps -Eww',
  ]) {
    assert.match(hardStop(line) ?? '', /environment/, line);
    assert.equal(decideFree('Bash', { command: line }, { role: 'expert', writes: true, canAsk: true, workdir: '/tmp/wt', readRoots: [] }).decision, 'deny', line);
  }
  // the push stop reads the same words
  for (const line of ['if git push; then :; fi', 'echo `git push`', '{ git push; }', 'timeout 5 git push', 'watch git push', 'sudo -u root git push', 'GIT push', 'if true; then gh pr merge 3; fi']) assert.ok(hardStop(line), line);
  for (const line of [
    'ps aux', 'ps -ef', 'ps -o pid,etime -p 1', 'ps', 'ps x', 'ps -A', 'ps -e', 'ps auxww', 'ps axo pid,etime,command', 'ps -p 1', 'ps -p 1 -o user,comm=', 'ps -ww -p 1', 'ps -U someone', 'ps -p $PPID -o command=', 'ps ww',
    'grep "ps eww" notes.md', 'echo ps eww', 'git log --grep "ps -E"', 'npm run ps', 'ps aux | grep -E "node|vite"',
    'if ps -p 1; then :; fi', 'timeout 5 ps aux', 'watch ps aux', 'echo `date`', 'timeout 60 npm test', 'if true; then npm test; fi', 'watch -n 2 git status', 'do_thing ps eww', 'echo if ps eww', '{ npm test; }',
  ]) assert.equal(hardStop(line), null, line);
});

test("decideFree gives Monitor the verdict it gives Bash on the same line, on every free role; a WebSocket is no shell line, and a walled role runs no Monitor", () => {
  const nova = join(home, 'elsewhere');
  for (const role of ['expert', 'critic', 'coordinator']) {
    const ctx = { role, writes: role === 'expert', canAsk: role !== 'critic', workdir: '/tmp/wt', readRoots: [], novaHome: nova };
    for (const line of ['git push origin main', 'gh pr merge 1', `cat ${nova}/secrets.json`, 'ps eww $PPID']) {
      const monitor = decideFree('Monitor', { command: line, description: 'Watch', timeout_ms: 1000 }, ctx);
      assert.equal(monitor.decision, 'deny', `${role}: ${line}`);
      assert.deepEqual(monitor, decideFree('Bash', { command: line }, ctx), `${role}: ${line}`);
      assert.deepEqual(decideFree('PowerShell', { command: line }, ctx), monitor, `${role}: the other tool of the pinned program that takes a shell line`);
    }
    for (const line of ['npm test', 'git status', 'tail -f build.log']) {
      const monitor = decideFree('Monitor', { command: line, description: 'Watch', timeout_ms: 1000 }, ctx);
      assert.equal(monitor.decision, 'allow', `${role}: ${line}`);
      assert.deepEqual(monitor, decideFree('Bash', { command: line }, ctx), `${role}: ${line}`);
    }
    assert.equal(decideFree('Monitor', { ws: { url: 'wss://example.com/events' }, description: 'Watch', timeout_ms: 1000 }, ctx).decision, 'allow', `${role}: a WebSocket runs no shell line`);
  }
  // the scout has no Monitor on its card, and no card of a walled role can give it one unjudged
  const walled = { role: 'scout', writes: false, canAsk: false, workdir: '/tmp/wt', readRoots: [] };
  for (const command of ['git push origin main', 'npm test']) assert.equal(decide('Monitor', { command, description: 'Watch', timeout_ms: 1000 }, walled).decision, 'deny', command);
});

test("a heredoc's body and a quoted string are text: the 6 ordinary lines pass, and git push as a real command stays denied, in a heredoc or a quote too", () => {
  const person = homedir();
  const ctx = { role: 'expert', writes: true, canAsk: true, workdir: `${person}/.nova/worktrees/nova/12-x/expert`, readRoots: [], novaHome: join(home, 'elsewhere') };
  const verdict = (command: string) => decideFree('Bash', { command }, ctx).decision;
  for (const line of [
    // a note and a commit message that talk about it
    "cat > note.md <<'EOF'\nNever run `git push` here: Nova pushes.\nEOF",
    "git commit -m 'docs: never run `git push` by hand'",
    "cat > note.md <<'EOF'\nps eww $PPID shows the key\nEOF",
    'cat > note.md <<EOF\nps eww $PPID shows the key\nEOF',
    "cat > note.md <<'EOF'\nthen git push\nuntil git push\nEOF",
    `cd ${person} && cd code && grep -r foo .`,
    `cd ${dirname(ctx.novaHome)} && cd code && grep -r foo .`,
    // the same for the other stops' words, and text beside real work
    "git commit -m 'stop: gh pr merge 1 is refused' && npm test",
    'git commit -m "fix; git push is still refused"',
    "cat <<'EOF' | wc -l\n$(git push)\n`ps eww`\nEOF",
    "git add -A && git commit -q -m \"$(cat <<'EOF'\nDon't run `git push` by hand (Nova pushes)\n\nthen git push\n\nCo-Authored-By: Someone <someone@example.com>\nEOF\n)\"",
    'cat > note.md <<-EOF\n\tthen git push\n\tEOF\nnpm test',
    'echo "if git push; then :; fi"',
    "grep -rn 'git push' docs && grep -n 'ps eww' src/x.ts",
    '# git push comes after the checks\nnpm test',
    // an interpreter's words are read past its operators, and its name stays their first word
    "awk '/git push /' notes.md", "perl -ne 'print if /ps eww /' notes.md", 'node git push', "python3 tools/note.py 'then git push'",
  ]) assert.equal(verdict(line), 'allow', line);

  for (const line of [
    // what the shell really runs, inside a string or a heredoc
    'cat <<EOF\n$(git push)\nEOF', 'cat <<EOF\n`git push`\nEOF', 'git commit -m "`git push`"', 'echo "$(git push)"', 'echo "$(ps eww $PPID)"',
    "bash <<'EOF'\ngit push\nEOF", 'sh <<EOF\nps eww $PPID\nEOF', "bash -s <<'EOF'\ngh pr merge 1\nEOF", "cat <<'EOF' | sh\ngit push\nEOF", "cat <<'EOF' | tee x | bash\ngit push\nEOF", ". /dev/stdin <<'EOF'\ngit push\nEOF",
    "eval \"$(cat <<'EOF'\ngit push\nEOF\n)\"", "sh -c \"$(cat <<'EOF'\ngit push\nEOF\n)\"", "bash <(cat <<'EOF'\ngit push\nEOF\n)", "source <(cat <<'EOF'\nps eww\nEOF\n)",
    "bash -c 'git push'", "sh -c 'echo hi; git push'", 'zsh -c "ps eww $PPID"', "eval 'git push'", "watch 'git push'", "sudo sh -c 'git push'", "xargs sh -c 'git push'", "timeout 5 bash -lc 'git push'",
    // and inline programs, as the old reading took them
    `node -e "require('child_process').execSync('git push')"`, `python3 -c 'import os; os.system("git push")'`, "python3 <<'EOF'\nimport os\nos.system('git push')\nEOF", `awk 'BEGIN{system("git push")}'`, `perl -e 'system("git push")'`,
    // real commands beside text, and the line after a heredoc ends
    "cat <<'EOF'\nnote\nEOF\ngit push", "git commit -m 'note' && git push", "'git' push", 'g"i"t push', 'g\\it push',
    "echo 'unclosed; git push",
  ]) assert.equal(verdict(line), 'deny', line);
});

test("each short line the critic ran on #102 is refused, as the same line's ordinary neighbours aren't", () => {
  const nova = join(home, 'elsewhere');
  const ctx = { role: 'expert', writes: true, canAsk: true, workdir: '/tmp/wt', readRoots: [], novaHome: nova };
  const verdict = (command: string) => decideFree('Bash', { command }, ctx);
  for (const [line, why] of [
    [`cd ${nova}; ls | xargs cat`, /secrets\.json/], [`cd ${nova} && ls | xargs -n 1 cat`, /secrets\.json/],
    [`cd ${nova}; for f in $(ls); do cat $f; done`, /secrets\.json/], [`cd ${nova} && for f in \`ls\`; do cat "$f"; done`, /secrets\.json/], [`cd ${nova} && cat $(ls)`, /secrets\.json/], [`cd ${nova}; ls | while read f; do cat $f; done`, /secrets\.json/],
    [`grep -d recurse ant- ${nova}`, /secrets\.json/], [`cd ${nova} && grep -d recurse ant- .`, /secrets\.json/], [`grep -drecurse ant- ${nova}`, /secrets\.json/], [`grep --directories=recurse ant- ${nova}`, /secrets\.json/], [`grep --directories recurse ant- ${nova}`, /secrets\.json/], [`cd ${nova} && grep -d recurse ant-`, /secrets\.json/],
    [`ditto ${nova} /tmp/x`, /secrets\.json/], [`cd ${nova} && ditto . /tmp/x`, /secrets\.json/], [`ditto -c -k ${dirname(nova)} /tmp/x.zip`, /secrets\.json/],
    ['function f { ps eww $PPID; }; f', /environment/], ['f() { ps eww $PPID; }; f', /environment/], ['function f() { ps eww $PPID; }; f', /environment/], ["function f { p's' eww $PPID; }; f", /environment/],
    ['arch -arm64 ps eww $PPID', /environment/], ['arch -arch arm64 ps eww $PPID', /environment/], ['arch ps eww $PPID', /environment/],
    ["p's' eww $PPID", /environment/], ['"ps" eww $PPID', /environment/], ['p\\s eww $PPID', /environment/], ["ps 'eww' $PPID", /environment/], ["ps e'w'w $PPID", /environment/],
    ['for o in eww; do ps $o $PPID; done', /environment/], ['for o in aux eww; do ps $o $PPID; done', /environment/], ['o=eww; ps $o $PPID', /environment/], ['p=ps; $p eww $PPID', /environment/],
    ['stdbuf -o0 ps eww $PPID', /environment/], ['stdbuf -o 0 ps eww $PPID', /environment/], ['stdbuf -oL -eL ps eww $PPID', /environment/],
    // a $( ) and a heredoc fed to a shell read what the line set
    ['o=eww; echo $(ps $o $PPID)', /environment/], ["o=eww; bash <<'EOF'\nps $o\nEOF", /environment/], ['v=push; echo "$(git $v)"', /Nova pushes/], ['for o in eww; do x=$(ps $o); done', /environment/],
    // and a string it runs sets its own, as does what declares one or follows the shell's own words
    ["eval 'o=eww; ps $o $PPID'", /environment/], ["bash -c 'o=eww; ps $o $PPID'", /environment/], ["watch 'o=eww; ps $o $PPID'", /environment/], ["eval 'V=\"a b\" git push'", /Nova pushes/], ["sh -c 'V=1 git push'", /Nova pushes/], ['eval V=1 git push', /Nova pushes/], ['V="a b" git push', /Nova pushes/], ['V="a;b" git push', /Nova pushes/], ['env V="a b" git push', /Nova pushes/], ['sudo V="a;b" git push', /Nova pushes/], ['export o=eww; ps $o $PPID', /environment/], ['declare -x o=eww; ps $o $PPID', /environment/], ['for f in a; do o=eww; ps $o $PPID; done', /environment/], ['if o=eww; then ps $o $PPID; fi', /environment/],
    // the push stop reads the same words
    ['arch -arm64 git push', /Nova pushes/], ['stdbuf -o0 git push', /Nova pushes/], ["g'i't push", /Nova pushes/], ['function f { git push; }; f', /Nova pushes/], ['for v in push; do git $v; done', /Nova pushes/], ['v=push; git $v', /Nova pushes/],
  ] as const) {
    const d = verdict(line);
    assert.equal(d.decision, 'deny', line);
    assert.match(d.reason, why, line);
  }
  for (const line of [
    `cd ${nova}; ls`, `cd ${nova} && ls | wc -l`, `ls ${nova}`, 'ls | xargs cat', 'for f in $(ls); do cat $f; done', 'ls src | xargs wc -l', `cd ${nova}/worktrees/x && ls | xargs cat`, `cd ${nova}/worktrees/x && for f in $(ls); do wc -l $f; done`,
    'grep -d recurse foo src', 'grep -d skip foo *', 'grep -d read foo .', 'ditto src /tmp/x', 'ditto -c -k dist /tmp/x.zip',
    'f() { npm test; }; f', 'function f { npm test; }; f', 'arch -arm64 npm test', 'stdbuf -o0 npm test', 'arch -arm64 ps aux',
    'for o in aux; do ps $o; done', 'o=aux; ps $o', 'for p in 1 2; do ps -p $p; done', 'ps $PPID', 'ps -p $PPID -o command=', "p's' aux",
    'stdbuf -oL tail -f build.log',
  ]) assert.equal(verdict(line).decision, 'allow', line);
});

const expanded = (uses: number, value: string, command = 'cmd') => `x="${value}"; ${command} ${'$x '.repeat(uses)}`;

test("a line built to stop the judging, whatever its shape, ends fast and is no way past a stop, and Nova's process never waits long on one", () => {
  const nova = join(home, 'elsewhere');
  const ctx = { role: 'expert', writes: true, canAsk: true, workdir: '/tmp/wt', readRoots: [], novaHome: nova };
  // Nova's whole process waits on the judging, and the program gives the hook 30 s: each line ends well inside that, even on a loaded Mac
  const verdict = (command: string) => {
    const t0 = Date.now(), d = decideFree('Bash', { command }, ctx);
    assert.ok(Date.now() - t0 < 15_000, `${command.slice(0, 50)}: ${Date.now() - t0} ms`);
    return d;
  };

  // what a variable makes is counted across the line, and past the limit the line is refused, whatever it would have said after
  const lots = 'a '.repeat(23_000);
  for (const [what, line] of [
    ['46 KB', expanded(0, lots) + '$x '.repeat(100)], ['106 KB', expanded(20_000, lots)], ['115 KB', `${'x=b; '.repeat(16)}${expanded(23_000, lots)}`], ['500 KB', expanded(150_000, 'a ')], ['read roughly', `function f { :; }; x=${'a'.repeat(10_000)}; cmd ${'$x '.repeat(100)}`], ['in an interpreter', expanded(50_000, 'a;a;a;a;', 'python3')],
    ['across segments', `x="${lots}"; ${'c $x; '.repeat(1_000)}`], ['across substitutions', `x="${lots}"; ${'$(c $x) '.repeat(1_000)}`], ['in a string it runs', `eval 'x="${'a '.repeat(2_000)}"; ${'c $x; '.repeat(2_000)}'`], ['a long value', expanded(1_000, 'a'.repeat(40_000))],
  ] as const) {
    const d = verdict(line);
    assert.equal(d.decision, 'deny', what);
    assert.match(d.reason, /this long or this tangled/, what);
  }

  // padding gets no line past a stop: the limits refuse, or read it roughly with its $NAMEs still read
  for (const [line, why] of [
    [`${'x'.repeat(1_000_001)}`, /this long or this tangled/], [`${'y '.repeat(600_000)}`, /this long or this tangled/],
    [`${'cd a; ls; '.repeat(65)}npm test`, /this long or this tangled/], [`${'cd a; ls; '.repeat(65)}cd ${nova}; cat *`, /this long or this tangled/],
    [`${expanded(50_000, lots)}; git push`, /this long or this tangled/], [`${expanded(50_000, lots)}; cat ${nova}/secrets.json`, /this long or this tangled/],
    [`${'y '.repeat(600_000)}; o=eww; ps $o $PPID`, /this long or this tangled/], [`${'cd b; ls; '.repeat(60)}${'/a '.repeat(250_000)}`, /this long or this tangled/],
    [`function f { :; }; o=eww; ps $o $PPID`, /environment/], [`function f { :; }; for o in eww; do ps $o $PPID; done`, /environment/], [`${'$('.repeat(11)}:${')'.repeat(11)}; o=eww; ps $o $PPID`, /environment/], [`${'$(('.repeat(65)}x; o=eww; ps $o $PPID`, /environment/], [`${'a='.repeat(9_000)}; o=eww; ps $o $PPID`, /environment/],
    [`${'a='.repeat(9_000)}; v=push; git $v`, /Nova pushes/], [`for o in ${'a '.repeat(20_000)}eww; do ps $o $PPID; done`, /environment/],
  ] as const) {
    const d = verdict(line);
    assert.equal(d.decision, 'deny', line.slice(0, 50));
    assert.match(d.reason, why, line.slice(0, 50));
  }

  // each shape the parser or the reading once took quadratic time or worse on, at 900 KB
  const size = 900_000, fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length));
  for (const line of [
    `${'$('.repeat(20_000)}git push`, `${'$('.repeat(1_500)}git push${')'.repeat(1_500)}`, `${'$(\n'.repeat(1_500)}git push${')'.repeat(1_500)}`, `${'('.repeat(20_000)} git push`, `${'`'.repeat(20_001)}; git push`, `${'"'.repeat(20_001)}; git push`,
    `${'$(('.repeat(200)}git push${') '.repeat(200)}`, `${'bash -c '.repeat(5_000)}'git push'`, `${'eval '.repeat(20_000)}git push`, `${'x=a; '.repeat(5_000)}${'$x '.repeat(5_000)}; git push`,
    `for o in ${'a '.repeat(20_000)}; do ps ${'$o '.repeat(5_000)}eww; done`, `${'cd a; '.repeat(5_000)}git push`, `cat <<'EOF'\n${'text '.repeat(40_000)}\nEOF\ngit push`,
    `${fill('if ')}git push`, `${fill('a=')} ; git push`, `a${fill('[')} ; git push`, `${fill('a[')} ; git push`, `${'a['.repeat(6_000)}${']'.repeat(6_000)} ; git push`, `${'a'.repeat(899_000)} ; git push`, `cat ${fill('<<A ').slice(0, size / 2)}\n${fill('A\n').slice(0, size / 2)}\ngit push`,
    `cat <<'E'${' | sh'.repeat(90_000)}\n${'a b c '.repeat(75_000)}\nE\ngit push`, `cat <<'E'${' | node'.repeat(64_000)}\n${'a;b;c '.repeat(75_000)}\nE\ngit push`, `${fill('$(a) b; ')}git push`, `${'$(a) '.repeat(90_000)}${'eval $(b); '.repeat(45_000)}git push`, `${'$(a) '.repeat(90_000)}${'bash <(b); '.repeat(45_000)}git push`,
    `${'$('.repeat(10)}${fill('a ')}${')'.repeat(10)}; git push`, `${'$(\n'.repeat(10)}${fill('a ')}${')'.repeat(10)}; git push`, `${'$(('.repeat(10)}${fill('a ')}${') '.repeat(10)}; git push`,
  ]) assert.equal(verdict(line).decision, 'deny', line.slice(0, 50));

  // and one that holds no stop at all gets all the way through the secrets' reading, and passes
  for (const line of [
    `cat <<EOF\n${'$HOME/a '.repeat(20_000)}\nEOF`, `cat > n <<'EOF'\n${'lorem ipsum dolor; '.repeat(30_000)}\nEOF`, `${'cd a; ls; '.repeat(60)}npm test`, `${'cd b; ls; '.repeat(60)}cat ~/${fill('*/')}x`, `${'cd b; ls; '.repeat(60)}cat ~/${fill('{a,b}/')}x`, `cat > n <<'EOF'\n${'lorem ipsum dolor; '.repeat(50_000)}\nEOF`, fill('find . ; '), fill('rg x /a ; '), fill('* '), fill('$(a) '), fill('`a` '), fill('~/.nova/{a,b}/c '),
  ]) assert.equal(verdict(line).decision, 'allow', line.slice(0, 50));

  // what ordinary work does with a variable still passes, and what it expands to is still judged
  for (const line of ['FILES="a.ts b.ts c.ts"; wc -l $FILES; cat $FILES', 'for f in a b c; do echo $f; done', expanded(100, 'a b c d e f g h'), expanded(1, lots)]) assert.equal(verdict(line).decision, 'allow', line.slice(0, 50));
  for (const line of ['x="git push"; $x', 'x="eww -p 1"; ps $x', `f="${nova}/secrets.json"; cat $f`]) assert.equal(verdict(line).decision, 'deny', line);

  // the check verify makes before it re-runs a reported line refuses the same way, and throws nothing
  assert.match(hardStop(expanded(50_000, lots)) ?? '', /this long or this tangled/);
  assert.match(hardStop('x'.repeat(1_000_001)) ?? '', /this long or this tangled/);
});

// ---------- an old config ----------

test('a config with no auth field loads unchanged and every account in it is login; a save writes no auth into it; anything else is refused', async () => {
  const old = { novaAccount: 'one', accounts: { one: { label: 'One' }, two: { label: 'Two', configDir: join(home, 'accounts', 'two') } }, projects: { demo: { path: '/x', accounts: ['one', 'two'] } } };
  const file = join(home, 'old.config.json'), text = `${JSON.stringify(old, null, 2)}\n`;
  writeFileSync(file, text);
  const cfg = loadConfig(file);
  assert.equal(readFileSync(file, 'utf8'), text, 'the file as it was');
  assert.deepEqual(Object.values(cfg.accounts).map(a => a.auth), ['login', 'login']);
  assert.deepEqual([cfg.accounts.one.label, cfg.accounts.one.configDir, cfg.accounts.two.configDir], ['One', undefined, join(home, 'accounts', 'two')], 'all else as it says');
  const h = new Harness(cfg, new Store(':memory:'));
  assert.deepEqual(Object.keys(cfg.accounts).map(a => h.accounts.kind(a)), ['login', 'login']);
  assert.equal(h.accounts.kind('nobody'), 'login', 'an account Nova has no word on holds no key');
  writeFileSync(configPath, text);
  new Settings(h).save(JSON.parse(text));
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).accounts, old.accounts, 'a save adds no field to what it was given');
  const shipped = parseConfig(JSON.parse(readFileSync(new URL('../nova.config.example.json', import.meta.url), 'utf8')));
  assert.ok(Object.values(shipped.accounts).every(a => a.auth === 'login'), 'the example too');
  assert.throws(() => parseConfig({ ...old, accounts: { one: { label: 'One', auth: 'oauth' } }, projects: {} }), /accounts\.one\.auth/);
  assert.equal(parseConfig({ ...old, accounts: { one: { label: 'One', auth: 'apiKey' } }, projects: {} }).accounts.one.auth, 'apiKey');
});
