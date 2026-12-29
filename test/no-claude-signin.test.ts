// Nova offers no Claude sign-in and handles no login token: a person signs in with the unmodified `claude` program, in
// their own terminal app, outside Nova, through Anthropic's own flow. The source is scanned for a sign-in started in
// Nova and for a read of a login token, each scan proven on a planted line. Settings.login, `nova login` and the login
// route are gone. One press of Check sign-in asks Claude once and reads the account once, since no process of Nova's
// ends when someone signs in outside it. GitHub's own sign-in stays, and a login folder is only ever read.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'nova-no-signin-'));
process.env.NOVA_HOME = home;
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Settings } = await import('../src/settings.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { signInCommand, signInOf, signInReason, signInWords } = await import('../src/signin.ts');

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---------- the scans ----------

type Source = { file: string; text: string };
type Hit = { file: string; line: number; text: string };
/** Every file under `folders` of `root`, by its path from there, whatever its kind and however deep. */
function sources(root: string, folders: string[]): Source[] {
  const out: Source[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${e.name}`;
      if (e.isDirectory()) { if (!e.name.startsWith('.') && e.name !== 'node_modules') walk(path); }
      else if (e.isFile()) out.push({ file: path, text: readFileSync(join(root, path), 'utf8') });
    }
  };
  for (const f of folders) walk(f);
  return out;
}
/** Each place in `files` a pattern matches, across lines too, with the line it starts on. */
function find(files: Source[], patterns: RegExp[]): Hit[] {
  const hits: Hit[] = [];
  for (const { file, text } of files) {
    const lines = text.split('\n');
    for (const re of patterns) for (const m of text.matchAll(re)) {
      const line = text.slice(0, m.index).split('\n').length;
      hits.push({ file, line, text: lines[line - 1].trim() });
    }
  }
  return hits;
}

/**
 * Starting Claude's own sign-in. As a command line, however the program is named ("claude auth login", `'${path}' auth
 * login`), where only GitHub's `gh auth login` is left alone; as spawn's arguments (['auth', 'login']), in any quotes;
 * by its flag; and by typing /login in the program, which no URL path counts as (/api/github/login, github.com/login).
 */
const STARTS_SIGN_IN = [/(?<!\bgh\s+)\bauth\s+login\b/g, /['"`]auth['"`]\s*,\s*['"`]login['"`]/g, /--claudeai\b/g, /(?<![\w.\/:\\-])\/login\b(?![\w\/-])/g];

test("0 places in src/ and web/ start Claude's own sign-in or pass its flag", () => {
  assert.deepEqual(find(sources(ROOT, ['src', 'web']), STARTS_SIGN_IN), []);
});

test("the sign-in scan flags a planted line of each form, across lines and folders, and leaves GitHub's own at src/settings.ts alone", () => {
  // each form as it stood in the code: the Terminal page's chip, and Settings.login's spawn
  const plant = (line: string) => find([{ file: 'planted.ts', text: `const before = 1;\n${line}\n` }], STARTS_SIGN_IN);
  const STRING = "  ['Sign in', 'claude auth login', false],";
  const ARRAY = "const child = spawn(claudePath ?? 'claude', ['auth', 'login'], { env });";
  assert.deepEqual(plant(STRING), [{ file: 'planted.ts', line: 2, text: STRING.trim() }]);
  assert.deepEqual(plant(ARRAY), [{ file: 'planted.ts', line: 2, text: ARRAY.trim() }]);
  for (const line of [
    "const child = spawn(claudePath, ['--claudeai']);",
    "const r = await run(`'${claudePath}' auth login`, home);",
    'run(`${claude}  auth   login --console`);',
    'spawn("claude", ["auth", "login"]);',
    "spawn(claude, [ 'auth' ,'login' ]);",
    'spawn(claude, [\n  `auth`,\n  `login`,\n]);',
    "  ['Sign in', 'claude /login', false],",
    'termSend(t, "/login\\r");',
    "termSend(t, '/login' + '\\r');",
  ]) assert.ok(plant(line).length >= 1, line);
  // a URL's path isn't a command typed in Claude
  for (const line of ["mac('signing in to GitHub.', 'POST', '/api/github/login', handler)", 'const url = "https://github.com/login/device";', "fetch('/api/accounts/x/login')", "see github.com/login"]) assert.deepEqual(plant(line), [], line);

  // in real files, under each folder, however deep
  const tree = mkdtempSync(join(tmpdir(), 'nova-signin-scan-'));
  mkdirSync(join(tree, 'src'));
  mkdirSync(join(tree, 'web', 'app'), { recursive: true });
  writeFileSync(join(tree, 'src', 'planted.ts'), `${ARRAY}\n`);
  writeFileSync(join(tree, 'web', 'app', 'planted.js'), `${STRING}\n`);
  assert.deepEqual(find(sources(tree, ['src', 'web']), STARTS_SIGN_IN).map(h => `${h.file}:${h.line}`).sort(), ['src/planted.ts:1', 'web/app/planted.js:1']);

  // GitHub's own stays, and it is not what the scan means: the real line, read from the code
  const settings = readFileSync(join(ROOT, 'src/settings.ts'), 'utf8');
  const github = settings.split('\n').find(l => l.includes('gh auth login'));
  assert.ok(github, "GitHub's sign-in is still in src/settings.ts");
  assert.deepEqual(plant(github), []);
  // beside a Claude one on its line, a planted sign-in still shows
  assert.equal(plant(`${github} // and 'claude auth login'`).length, 1);
});

/** Reading a login token: Claude's credentials file, or its Keychain entry by name or by the calls that read one. */
const READS_TOKEN = [/\.credentials\b/g, /Claude Code-credentials/g, /find-generic-password/g, /dump-keychain/g, /SecItemCopyMatching/g, /SecKeychainFind/g, /kSecClassGenericPassword/g];
/** The only lines that may name them, each a list that keeps an agent out of the file. */
const DENY_LISTS: [string, RegExp][] = [
  ['src/policy.ts', /^const secretFiles = \[.*'\.claude\/\.credentials\.json'.*\];$/],
  ['src/sandbox.ts', /^return \[.*join\(home, '\.claude', '\.credentials\.json'\).*\];$/],
  ['src/sandbox.ts', /^\/\/ what in an account's folder is its login: .*\.credentials\.json$/],
  ['src/sandbox.ts', /^const LOGIN = \[.*'\.credentials\.json'.*\];$/],
];
/** The places a token scan found that no deny list names. */
const notDenyLists = (hits: Hit[]) => hits.filter(h => !DENY_LISTS.some(([file, line]) => file === h.file && line.test(h.text)));

test("0 places in src/, web/, mac/ and bin/ read Claude's credentials file or Keychain entry: only the deny lists name them", () => {
  const hits = find(sources(ROOT, ['src', 'web', 'mac', 'bin']), READS_TOKEN);
  assert.deepEqual(notDenyLists(hits), []);
  // each deny list is still there, once: the file stays out of agents' reach
  for (const [file, line] of DENY_LISTS) assert.equal(hits.filter(h => h.file === file && line.test(h.text)).length, 1, `${file}: ${line}`);
  assert.equal(hits.length, DENY_LISTS.length);
});

test('the token scan flags a planted read, in a file with a deny list too, under each folder', () => {
  const READ = "const token = JSON.parse(readFileSync(join(home, '.claude', '.credentials.json'), 'utf8'));";
  const plant = (file: string, line: string) => notDenyLists(find([{ file, text: `const before = 1;\n${line}\n` }], READS_TOKEN));
  assert.deepEqual(plant('src/sandbox.ts', READ), [{ file: 'src/sandbox.ts', line: 2, text: READ }]);
  // by the Keychain entry's name, by the security command, and by the Mac's own calls
  for (const line of ["readFileSync(join(home, '.claude', '.credentials' + '.json'));", 'execSync(`security find-generic-password -s "Claude Code-credentials" -w`);', 'security dump-keychain', 'let found = SecItemCopyMatching(query as CFDictionary, &item)', 'kSecClass: kSecClassGenericPassword,']) {
    assert.ok(plant('mac/Sources/Nova/Planted.swift', line).length >= 1, line);
  }
  const tree = mkdtempSync(join(tmpdir(), 'nova-token-scan-'));
  for (const f of ['src/planted.ts', 'web/app/planted.js', 'mac/Sources/Nova/Planted.swift', 'bin/planted']) {
    mkdirSync(join(tree, dirname(f)), { recursive: true });
    writeFileSync(join(tree, f), `${READ}\n`);
  }
  assert.deepEqual(notDenyLists(find(sources(tree, ['src', 'web', 'mac', 'bin']), READS_TOKEN)).map(h => h.file).sort(), ['bin/planted', 'mac/Sources/Nova/Planted.swift', 'src/planted.ts', 'web/app/planted.js']);
});

// ---------- a real Nova, on the Mac's listener and the phone's, with a stand-in for the `claude` program ----------

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const workDir = join(home, 'accounts', 'work');
mkdirSync(workDir, { recursive: true });
writeFileSync(join(workDir, 'kept.json'), 'what Claude keeps here\n');

// every call of the program, with its arguments and the login folder it was given
const claudeLog = join(home, 'claude.log'), claudeAnswer = join(home, 'claude-answer.json');
const claudePath = join(home, 'fake-claude');
writeFileSync(claudePath, `#!/bin/sh\necho "\${CLAUDE_CONFIG_DIR:-default}|$*" >> '${claudeLog}'\ncat '${claudeAnswer}'\n`);
chmodSync(claudePath, 0o755);
writeFileSync(claudeAnswer, JSON.stringify({ loggedIn: true, email: 'sam@example.com', authMethod: 'claude.ai' }));
const claudeCalls = () => (existsSync(claudeLog) ? readFileSync(claudeLog, 'utf8').trim().split('\n').filter(Boolean) : []);

const raw = {
  port, novaAccount: 'personal', claudePath,
  accounts: { personal: { label: 'Personal' }, work: { label: 'Work', configDir: workDir } },
  projects: {},
  phone: { port: phonePort, hosts: ['mac.tail1234.ts.net'] },
};
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
const nova = { status: () => 'idle', thinking: false, live: null } as any;
const settings = new Settings(h);
const refreshed: unknown[][] = [];
const realRefresh = h.accounts.refresh.bind(h.accounts);
// reading an account's limits starts Claude's own program; here it only says it was asked
h.accounts.refresh = (async (...a: unknown[]) => { refreshed.push(a); return null; }) as any;
const phones = new Phones(h.store);
const main = startServer(h, nova, settings, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings });
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' }, mainToken = loadToken(home);
const asMac = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: { 'x-nova-token': mainToken, ...json } });
const { code } = await (await asMac('/api/phones/pair', { method: 'POST' })).json() as any;
const phoneToken = (await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Test iPhone' }) })).json() as any).token as string;
const asPhone = (path: string, init: RequestInit = {}) => fetch(P + path, { ...init, headers: { authorization: `Bearer ${phoneToken}`, ...json } });

/** The nova command, as bin/nova runs it, on a home of its own. */
function cli(args: string[], own: string, config = configPath) {
  const r = spawnSync(process.execPath, [join(ROOT, 'src/cli.ts'), ...args], { encoding: 'utf8', env: { ...process.env, HOME: own, NOVA_HOME: join(own, '.nova'), NOVA_CONFIG: config } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

// ---------- what is gone ----------

test('Settings.login is undefined, and what the settings page reads has no sign-in in it', () => {
  assert.equal((settings as any).login, undefined);
  assert.equal((Settings.prototype as any).login, undefined);
  assert.equal((settings as any).logins, undefined);
  const view = settings.view() as any;
  assert.ok(!('logins' in view));
  assert.ok('auth' in view, 'whether each account is signed in stays');
});

test('nova login prints the usage with no login line, and starts nothing', () => {
  const before = claudeCalls().length;
  const usage = cli(['help'], mkdtempSync(join(tmpdir(), 'nova-cli-')));
  assert.match(usage.out, /nova account add <name>/);
  assert.doesNotMatch(usage.out, /nova login/);
  assert.doesNotMatch(usage.out, /sign an account in/i);
  for (const args of [['login'], ['login', 'work'], ['login', 'personal']]) {
    const r = cli(args, mkdtempSync(join(tmpdir(), 'nova-cli-')));
    assert.equal(r.status, 0, r.err);
    assert.equal(r.out, usage.out, `nova ${args.join(' ')} is the usage text`);
  }
  assert.equal(claudeCalls().length, before, 'no Claude program ran');
});

test('POST /api/accounts/<account>/login answers 404 on the Mac listener and on the phone listener', async () => {
  const before = claudeCalls().length;
  for (const account of ['work', 'personal', 'nosuchaccount']) {
    const mac = await asMac(`/api/accounts/${account}/login`, { method: 'POST', body: '{}' });
    assert.equal(mac.status, 404, `the Mac, ${account}`);
    const phone = await asPhone(`/api/accounts/${account}/login`, { method: 'POST', body: '{}' });
    assert.equal(phone.status, 404, `the phone, ${account}`);
  }
  assert.equal(claudeCalls().length, before, 'no Claude program ran');
});

// ---------- Check sign-in ----------

test('1 press of Check sign-in runs checkAuth once and accounts.refresh once, for that account, and answers what Claude said', async () => {
  const checked: string[] = [], real = settings.checkAuth.bind(settings);
  settings.checkAuth = async (account: string) => { checked.push(account); return real(account); };
  refreshed.length = 0;
  try {
    const r = await asMac('/api/accounts/work/auth', { method: 'POST', body: '{}' });
    assert.equal(r.status, 200);
    const said = await r.json() as any;
    assert.deepEqual([said.loggedIn, said.email, said.method], [true, 'sam@example.com', 'claude.ai']);
    assert.deepEqual(checked, ['work']);
    assert.deepEqual(refreshed, [['work', claudePath]]);
    // what the settings page reads now has it, without waiting for the next look
    assert.equal((settings.view() as any).auth.work.loggedIn, true);
  } finally { settings.checkAuth = real; }
});

test("a read of the account that fails still answers what Claude said, with the mark it left: the press is not lost, and doesn't claim the mark is gone", async () => {
  const was = h.accounts.refresh;
  const mark = (status: string) => h.accounts.save('work', { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status, at: Date.now() });
  const press = async () => {
    const r = await asMac('/api/accounts/work/auth', { method: 'POST', body: '{}' });
    assert.equal(r.status, 200);
    const said = await r.json() as any;
    return [said.loggedIn, said.status];
  };
  try {
    // the real read, on a program that answers nothing, ends as a hung one does after its wait: the mark stays as it was
    h.accounts.refresh = realRefresh;
    mark('signed-out');
    assert.deepEqual(await press(), [true, 'signed-out']);
    assert.equal(h.accounts.usage('work')!.status, 'signed-out');
    // a first read that fails leaves no mark to keep
    h.store.run('DELETE FROM usage WHERE account = ?', 'work');
    assert.deepEqual(await press(), [true, 'unknown']);
    // a read that throws
    mark('signed-out');
    h.accounts.refresh = (async () => { throw new Error('no answer'); }) as any;
    assert.deepEqual(await press(), [true, 'signed-out']);
    // a read that works: the mark it left, and none at all when nothing was ever read
    h.accounts.refresh = (async () => { mark('allowed'); return null; }) as any;
    assert.deepEqual(await press(), [true, 'allowed']);
    h.store.run('DELETE FROM usage WHERE account = ?', 'work');
    h.accounts.refresh = (async () => null) as any;
    assert.deepEqual(await press(), [true, null]);
  } finally {
    h.accounts.refresh = was;
    h.store.run('DELETE FROM usage WHERE account = ?', 'work');
  }
});

test('Check sign-in stays on the Mac: a phone gets 403 and nothing runs; an account Nova has not got is 404', async () => {
  const before = claudeCalls().length;
  refreshed.length = 0;
  const phone = await asPhone('/api/accounts/work/auth', { method: 'POST', body: '{}' });
  assert.equal(phone.status, 403);
  assert.match(((await phone.json()) as any).error, /^That stays on your Mac: /);
  assert.equal((await asMac('/api/accounts/nosuchaccount/auth', { method: 'POST', body: '{}' })).status, 404);
  assert.equal(claudeCalls().length, before);
  assert.deepEqual(refreshed, []);
});

test("Check sign-in runs `claude auth status` with the account's own folder, and nothing else; a login folder is only read", async () => {
  const before = claudeCalls().length;
  const folder = () => readdirSync(workDir).map(f => [f, readFileSync(join(workDir, f), 'utf8')]);
  const inside = folder();
  await asMac('/api/accounts/work/auth', { method: 'POST', body: '{}' });
  await asMac('/api/accounts/personal/auth', { method: 'POST', body: '{}' });
  assert.deepEqual(claudeCalls().slice(before), [`${workDir}|auth status`, 'default|auth status']);
  assert.deepEqual(folder(), inside, 'what the folder holds is as it was');
});

test("a person's own login stays theirs: a save keeps every folder, and still makes a new account's", async () => {
  const fresh = join(home, 'accounts', 'fresh');
  const inside = readdirSync(workDir);
  assert.ok(!existsSync(fresh));
  const next = { ...raw, accounts: { ...raw.accounts, fresh: { label: 'Fresh', configDir: fresh } } };
  const saved = await asMac('/api/settings', { method: 'PUT', body: JSON.stringify({ config: next }) });
  assert.equal(saved.status, 200, await saved.clone().text());
  try {
    assert.ok(existsSync(fresh), "the new account's folder is there to sign in with");
    assert.deepEqual(readdirSync(fresh), [], 'Nova puts nothing in it');
    assert.deepEqual(readdirSync(workDir), inside);
    // the state says it at once: the plain words carry the new folder
    const state = await (await asMac('/api/state')).json() as any;
    assert.equal(state.usage.find((u: any) => u.account === 'fresh').signIn.command, `CLAUDE_CONFIG_DIR=${fresh} claude`);
  } finally { settings.save(structuredClone(raw)); }
});

// ---------- the plain words, from one place ----------

test('the plain words name your own terminal app, outside Nova, the command with the folder, and Check sign-in', () => {
  const dir = '/Users/z/.nova/accounts/work';
  assert.equal(signInCommand(dir), `CLAUDE_CONFIG_DIR=${dir} claude`);
  assert.equal(signInCommand(undefined), 'claude');
  assert.equal(signInWords(dir), `Open your own terminal app, outside Nova, and run \`CLAUDE_CONFIG_DIR=${dir} claude\`. Sign in there, then press Check sign-in.`);
  assert.equal(signInWords(undefined), 'Open your own terminal app, outside Nova, and run `claude`. Sign in there, then press Check sign-in.');
  // said where no button is near, they also say where it is, and leave the full stop to the sentence they end up in
  assert.equal(signInReason(dir), `Open your own terminal app, outside Nova, and run \`CLAUDE_CONFIG_DIR=${dir} claude\`. Sign in there, then press Check sign-in in Nova's Settings, under Projects & accounts`);
  assert.deepEqual(signInOf(dir), { command: signInCommand(dir), words: signInWords(dir) });
});

test('the command works as written in a real shell, for any folder', () => {
  const bin = mkdtempSync(join(tmpdir(), 'nova-signin-bin-'));
  // a stand-in for the program: it says which folder it was given
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nprintf %s "$CLAUDE_CONFIG_DIR"\n');
  chmodSync(join(bin, 'claude'), 0o755);
  for (const dir of ['/Users/z/.nova/accounts/work', '/Users/z/My Accounts/work', "/Users/z/Sam's/work", '/Users/z/a$HOME`b`/"c"/d;e&f', '/Users/z/ünï/*', '/Users/z/=x/~y/#z']) {
    for (const shell of ['/bin/sh', '/bin/zsh', '/bin/bash']) {
      if (!existsSync(shell)) continue;
      const got = execFileSync(shell, ['-c', signInCommand(dir)], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
      assert.equal(got, dir, `${shell}: ${signInCommand(dir)}`);
    }
  }
});

test("blocked says the plain words, for an account signed out and for one not checked yet; never a Nova sign-in", () => {
  const save = (status: string) => h.accounts.save('work', { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status, at: Date.now() });
  try {
    save('signed-out');
    assert.equal(h.accounts.blocked('work'), `Work is not signed in. ${signInReason(workDir)}`);
    save('unknown');
    assert.equal(h.accounts.blocked('work'), `Work hasn't been checked yet. ${signInReason(workDir)}`);
    h.accounts.save('personal', { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status: 'signed-out', at: Date.now() });
    assert.equal(h.accounts.blocked('personal'), `Personal is not signed in. ${signInReason(undefined)}`);
  } finally {
    for (const a of ['work', 'personal']) h.store.run('DELETE FROM usage WHERE account = ?', a);
  }
});

test('nova account add says the plain words with the new folder, and makes that folder', () => {
  const own = mkdtempSync(join(tmpdir(), 'nova-cli-add-'));
  mkdirSync(join(own, '.nova'));
  const config = join(own, '.nova', 'nova.config.json');
  writeFileSync(config, JSON.stringify({ port: 1, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {} }));
  const r = cli(['account', 'add', 'side', 'Side', 'work'], own, config);
  assert.equal(r.status, 0, r.err);
  const dir = join(own, '.nova', 'accounts', 'side');
  assert.equal(r.out.trim(), `Added side. Restart Nova to apply. ${signInReason(dir)}.`);
  assert.ok(existsSync(dir), 'the folder the command names is there');
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).accounts.side, { label: 'Side work', configDir: '~/.nova/accounts/side' });
});

test("the state gives every account its words, from the Mac's listener and the phone's", async () => {
  const check = (s: any) => {
    const byName = Object.fromEntries(s.usage.map((u: any) => [u.account, u.signIn]));
    assert.deepEqual(byName.work, signInOf(workDir));
    assert.deepEqual(byName.personal, signInOf(undefined));
  };
  check(await (await asMac('/api/state')).json());
  check(await (await asPhone('/api/state')).json());
});
