import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { agentSandbox, checkProfile, readDenyRules, withoutSecrets } from '../src/sandbox.ts';
import { run } from '../src/shell.ts';

// Owner's logins besides GitHub and SSH: AWS, Kubernetes, Docker, gcloud and Azure sign-ins, his GPG keys and his pass store
const home = '/Users/z', novaHome = '/Users/z/.nova';
const worktree = '/Users/z/.nova/worktrees/atlas/12-fix-login/builder';
const temp = ['/private/var/folders/ab/cd/T', '/private/var/folders/ab/cd/C'];
const OTHER_LOGINS = ['.aws', '.kube', '.docker', '.config/gcloud', '.azure', '.gnupg', '.password-store'].map(p => `${home}/${p}`);
// what in them holds a key, a token or a password
const INSIDE = ['.aws/credentials', '.aws/config', '.aws/sso/cache/x.json', '.kube/config', '.docker/config.json', '.config/gcloud/application_default_credentials.json', '.config/gcloud/credentials.db', '.azure/msal_token_cache.json', '.gnupg/private-keys-v1.d/A1.key', '.password-store/github.gpg'].map(p => `${home}/${p}`);
// near them, but none of them
const BESIDE = ['/Users/z/.config/git/config', '/Users/z/.config/gcloudx', '/Users/z/.awsrc', '/Users/z/.kubeconfig', '/Users/z/.dockerignore', `${worktree}/.docker/Dockerfile`, `${worktree}/.aws-notes.md`];
const SYSTEM_KEYCHAINS = ['/Library/Keychains', '/System/Library/Keychains'];

// as in sandbox.test.ts: how Claude Code matches a Read rule
function denied(rules: string[], path: string): boolean {
  return rules.some(rule => {
    const pattern = rule.slice('Read(/'.length, -1).replaceAll('\\(', '(').replaceAll('\\)', ')').replaceAll('\\\\', '\\').replace(/\/\*\*$/, '');
    const re = pattern.split(/(\\.|\*\*|\*)/).map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : (t.startsWith('\\') ? t.slice(1) : t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    return new RegExp(`^${re}(/.*)?$`, 'i').test(path);
  });
}

test("no agent's shell reads Owner's cloud, Docker, GPG or pass logins", () => {
  for (const writes of [true, false]) {
    const s = agentSandbox({ novaHome, cwd: worktree, writes, home, userTemp: temp });
    for (const p of OTHER_LOGINS) assert.ok(s.filesystem.denyRead.includes(p), `${p} is unreadable (writes: ${writes})`);
    assert.ok(!s.filesystem.allowRead.some(p => OTHER_LOGINS.some(l => p.startsWith(l))), 'nothing of them is given back');
    for (const p of SYSTEM_KEYCHAINS) assert.ok(!s.filesystem.denyRead.some(d => d === p || d.startsWith(`${p}/`) || p.startsWith(`${d}/`)), `${p} stays readable: TLS needs it`);
  }
});

test("Claude Code's own file tools can't read them either, and what is only near them reads as usual", () => {
  for (const configDir of [undefined, '/Users/z/.nova/accounts/orbit-a']) {
    const rules = readDenyRules({ novaHome, cwd: worktree, home, configDir });
    for (const p of OTHER_LOGINS) assert.ok(rules.includes(`Read(/${p})`), `${p} is denied as the sandbox denies it`);
    for (const p of INSIDE) assert.ok(denied(rules, p), `${p} can't be read`);
    for (const p of [...BESIDE, '/Library/Keychains/System.keychain']) assert.ok(!denied(rules, p), `${p} reads as usual`);
  }
});

test('checks Nova runs read none of them', () => {
  const lines = checkProfile({ novaHome, worktree: '/Users/z/.nova/worktrees/atlas/12-fix-login/main', gitDir: '/Users/z/code/atlas/.git', home, userTemp: temp }).split('\n');
  const reads = lines.filter(l => l.startsWith('(deny file-read*')).join('\n');
  for (const p of OTHER_LOGINS) assert.ok(reads.includes(`(subpath "${p}")`), `${p} is unreadable`);
  for (const p of SYSTEM_KEYCHAINS) assert.ok(!lines.some(l => l.startsWith('(deny') && l.includes(`"${p}`)), `${p} stays readable: TLS needs it`);
});

test('agent-written code gets no variable named like a key, a sign-in or a DSN, nor a URL with a password in it', () => {
  const secret = {
    STRIPE_KEY: 'k', OPENAI_KEYS: 'k1,k2', npm_config_key: 'k', SENTRY_AUTH: 'a', NPM_AUTH: 'a', npm_config__auth: 'a', BASIC_AUTH_USER: 'u', GOOGLE_OAUTH_CLIENT_ID: 'i', HTTP_AUTHORIZATION: 'Bearer x',
    SENTRY_DSN: 'https://abc@o1.ingest.sentry.example/1', DATABASE_DSN: 'pgsql:host=db', AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 's', AWS_SESSION_TOKEN: 't',
    DATABASE_URL: 'postgres://app:hunter2@db.internal:5432/app', REDIS_URL: 'redis://:hunter2@cache:6379', HTTPS_PROXY: 'http://me:pw@proxy.corp:8080', MIRRORS: 'https://a.example https://u:p@b.example/x',
    // a password with an unencoded ? or # in it still counts
    LEGACY_DB: 'mysql://app:p#ss?w0rd@db:3306/app', PROXY_URL: 'socks5h://u:p:q@[::1]:1080',
  };
  const ordinary = {
    PATH: '/bin', HOME: '/Users/z', USER: 'z', LOGNAME: 'z', SHELL: '/bin/zsh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', LC_CTYPE: 'UTF-8', TMPDIR: '/var/folders/ab/cd/T/',
    XPC_FLAGS: '0x0', XPC_SERVICE_NAME: '0', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0', __CFBundleIdentifier: 'com.apple.Terminal',
    GIT_AUTHOR_NAME: 'Nova', GIT_AUTHOR_EMAIL: 'nova@example.com', GIT_TERMINAL_PROMPT: '0', NODE_ENV: 'test', EDITOR: 'vim', AWS_REGION: 'me-central-1', TERM_PROGRAM: 'Apple_Terminal', KEYBOARD_LAYOUT: 'us',
    DATABASE_URL_TEST: 'postgres://localhost:5432/test', NO_PROXY: 'localhost,127.0.0.1', HTTP_PROXY: 'http://proxy.corp:8080', REPO: 'git@github.com:z/atlas.git', SITE: 'https://example.com/a:b@c',
    LOGIN_PAGE: 'https://example.com?next=mailto:a@b.example', ANCHOR: 'https://example.com#x:y@z',
  };
  assert.deepEqual(withoutSecrets({ ...secret, ...ordinary }), ordinary);
});

test("what tools need to run stays whatever its value looks like, but not under a secret's name", () => {
  const env = { PATH: '/bin', HOME: '/Users/z', LANG: 'en_US.UTF-8', LC_MESSAGES: 'x://u:p@h', TMPDIR: '/tmp/x://u:p@h/', XPC_SERVICE_NAME: 'application.com.x://u:p@h', __CF_USER_TEXT_ENCODING: '0x0' };
  assert.deepEqual(withoutSecrets(env), env);
  assert.deepEqual(withoutSecrets({ ...env, LC_GITHUB_TOKEN: 't', LC_AUTH: 'a', XPC_API_KEY: 'k', __CF_SECRET: 's' }), env, 'SSH passes LC_* along, so a key can hide there');
});

test('a long value is judged at once', () => {
  const started = Date.now();
  for (const v of ['a'.repeat(1_000_000), `x://${'a'.repeat(1_000_000)}`, `x://u:${'a'.repeat(1_000_000)}`]) assert.deepEqual(withoutSecrets({ V: v }), { V: v });
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
});

const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
test("in the sandbox, checks read none of Owner's other logins and see none of the new variables", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-other-logins-')));
  const fakeHome = join(root, 'home');
  for (const p of INSIDE) { const f = join(fakeHome, p.slice(home.length + 1)); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, 'SECRET'); }
  mkdirSync(join(fakeHome, '.config', 'git'), { recursive: true });
  writeFileSync(join(fakeHome, '.config', 'git', 'config'), '[core]\n');
  execSync('git init -q -b main wt', { cwd: root, stdio: 'pipe' });
  const wt = join(root, 'wt');
  const sandbox = checkProfile({ novaHome: join(fakeHome, '.nova'), worktree: wt, gitDir: join(wt, '.git'), home: fakeHome, userTemp: [] });
  const ok = async (command: string) => (await run(`${command} >/dev/null 2>&1`, wt, { sandbox })).code === 0;
  for (const p of INSIDE) { const f = join(fakeHome, p.slice(home.length + 1)); assert.equal(await ok(`cat '${f}'`), false, `${f} can't be read`); }
  for (const d of OTHER_LOGINS) assert.equal(await ok(`ls '${join(fakeHome, d.slice(home.length + 1))}'`), false, `${d} can't be listed`);
  assert.equal(await ok(`cat '${join(fakeHome, '.config', 'git', 'config')}'`), true, 'what is beside them reads as usual');
  const seen = await run('echo "[$STRIPE_KEY$SENTRY_DSN$NPM_AUTH$AWS_ACCESS_KEY_ID$DATABASE_URL]" "$LANG"', wt, { sandbox, env: { ...process.env, STRIPE_KEY: 'k', SENTRY_DSN: 'd', NPM_AUTH: 'a', AWS_ACCESS_KEY_ID: 'AKIA', DATABASE_URL: 'postgres://u:p@h/db', LANG: 'en_US.UTF-8' } });
  assert.equal(seen.stdout.trim(), '[] en_US.UTF-8');
});
