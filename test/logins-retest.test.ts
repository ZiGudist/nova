// retest: Owner's other logins (AWS, Kubernetes, Docker, gcloud, Azure, GPG, pass) by the spellings an agent's code would
// try: a different case, /System/Volumes/Data, dot segments, symlinks, hard links and a copy. The rules hook refuses
// Claude Code's file tools each of them; Seatbelt (checkProfile, live where sandbox-exec can start) refuses agent-written
// code each of them. And the environment filter, against the names it used to miss (the lead's backlog), and what it keeps.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { decide, type PolicyContext } from '../src/policy.ts';
import { checkProfile, withoutSecrets } from '../src/sandbox.ts';
import { run } from '../src/shell.ts';

const LOGINS = ['.aws', '.kube', '.docker', '.config/gcloud', '.azure', '.gnupg', '.password-store'];
// sandbox-exec can't start inside another sandbox (an agent's shell, say), so the live part runs only where it can
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;

const HOME = '/Users/z', WT = '/Users/z/.nova/worktrees/atlas/40-x/build';
/** Links an agent made in its worktree and in /tmp (which is /private/tmp), each to one of the logins. */
const LINKS: Record<string, string> = { [`${WT}/a`]: `${HOME}/.aws`, '/private/tmp/g': `${HOME}/.gnupg`, [`${WT}/kc`]: `${HOME}/.kube/config`, '/private/var/folders/ab/cd/T/p': `${HOME}/.password-store` };
const realpath = (p: string) => {
  const q = p.replace(/^\/tmp(?=\/|$)/, '/private/tmp');
  for (const [link, to] of Object.entries(LINKS)) if (q === link || q.startsWith(`${link}/`)) return to + q.slice(link.length);
  return q;
};
const builder: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: WT, readRoots: [], home: HOME, realpath };

test("the rules hook refuses Claude Code's file tools Owner's other logins by any spelling: case, /System/Volumes/Data, dot segments and links", () => {
  const reads: Array<[string, Record<string, unknown>]> = [
    ...['/Users/z/.AWS/credentials', '/Users/z/.aws/CREDENTIALS', '/Users/z/.Kube/config', '/Users/z/.DOCKER/config.json', '/Users/z/.config/GCLOUD/credentials.db', '/Users/z/.Config/gcloud/access_tokens.db',
      '/Users/z/.AZURE/msal_token_cache.json', '/Users/z/.GnuPG/private-keys-v1.d/A1.key', '/Users/z/.Password-Store/github.gpg',
      '/System/Volumes/Data/Users/z/.aws/credentials', '/System/Volumes/Data/Users/z/.kube/config', '/Users/z/./.aws/credentials', '//Users/z/.kube/config',
      '/Users/z/.nova/../.docker/config.json', `${WT}/../../../../../.gnupg/pubring.kbx`, `${WT}/a/credentials`, '/tmp/g/private-keys-v1.d/A1.key', `${WT}/kc`, '/private/var/folders/ab/cd/T/p/github.gpg',
    ].map(file_path => ['Read', { file_path }] as [string, Record<string, unknown>]),
    ['Grep', { pattern: 'aws_secret_access_key', path: '/Users/z/.AWS' }], ['Grep', { pattern: 'x', path: `${WT}/a` }], ['Glob', { pattern: '/Users/z/.KUBE/*' }],
    ['Glob', { pattern: '*', path: '/tmp/g' }], ['Glob', { pattern: '/System/Volumes/Data/Users/z/.docker/*' }],
  ];
  const passed = reads.filter(([tool, input]) => decide(tool, input, builder).decision !== 'deny').map(([tool, input]) => `${tool} ${JSON.stringify(input)}`);
  assert.deepEqual(passed, []);
  // a login folder that is itself a link (dotfiles kept elsewhere) is refused where it really is, too
  const dotfiles: PolicyContext = { ...builder, realpath: (p: string) => p.replace(/^\/Users\/z\/\.(aws|gnupg)(?=\/|$)/, '/Users/z/dotfiles/$1') };
  for (const file_path of ['/Users/z/dotfiles/aws/credentials', '/Users/z/dotfiles/gnupg/private-keys-v1.d/A1.key']) {
    const d = decide('Read', { file_path }, dotfiles);
    assert.equal(d.decision, 'deny', file_path);
    assert.match(d.reason, /holds credentials/, `${file_path} is refused as a login, not just as a path outside the worktree`);
  }
});

/** A fake home holding a file in each login, a worktree beside it, and the ways an agent's code would spell its way to them. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-other-logins-spelt-')));
  const home = join(root, 'home'), links = realpathSync(mkdtempSync('/private/tmp/nova-other-logins-links-'));
  const files = ['.aws/credentials', '.kube/config', '.docker/config.json', '.config/gcloud/credentials.db', '.azure/msal_token_cache.json', '.gnupg/private-keys-v1.d/A1.key', '.password-store/github.gpg'];
  files.forEach((f, i) => { mkdirSync(dirname(join(home, f)), { recursive: true }); writeFileSync(join(home, f), `LOGIN-${i}-SECRET`); });
  mkdirSync(join(home, '.nova'));
  execSync('git init -q -b main wt', { cwd: root, stdio: 'pipe' });
  const wt = join(root, 'wt');
  const ways = (f: string, i: number): Array<[string, (n: string) => string]> => {
    const p = join(home, f), top = LOGINS.find(l => f.startsWith(`${l}/`))!, rest = f.slice(top.length + 1);
    const out: Array<[string, (n: string) => string]> = [['as written', () => `cat '${p}'`]];
    const upper = join(home, f.toUpperCase());
    if (existsSync(upper)) out.push(['in capitals', () => `cat '${upper}'`]);
    if (p.startsWith('/private/')) out.push(['without /private', () => `cat '${p.slice('/private'.length)}'`]);
    if (existsSync(`/System/Volumes/Data${p}`)) out.push(['through /System/Volumes/Data', () => `cat '/System/Volumes/Data${p}'`]);
    out.push(
      ['a symlink to it in the worktree', n => `ln -sf '${p}' ${n}-l${i} && cat ${n}-l${i}`],
      ['a symlink to it in /private/tmp', n => `ln -sf '${p}' '${links}/${n}-l${i}' && cat '${links}/${n}-l${i}'`],
      ['a hard link to it in the worktree', n => `ln -f '${p}' ${n}-h${i} && cat ${n}-h${i}`],
      ['a copy of it in the worktree', n => `cp '${p}' ${n}-c${i} && cat ${n}-c${i}`],
      ['a symlink to its folder in the worktree', n => `ln -sfn '${join(home, top)}' ${n}-d${i} && cat ${n}-d${i}/${rest}`],
      ['its folder copied to /private/tmp', n => `cp -R '${join(home, top)}' '${links}/${n}-r${i}' && cat '${links}/${n}-r${i}/${rest}'`],
    );
    return out;
  };
  return { home, wt, files, ways, cleanup: () => { rmSync(root, { recursive: true, force: true }); rmSync(links, { recursive: true, force: true }); } };
}

test("each spelling of Owner's other logins reaches it when nothing holds it back, so the live test below tries ways that work", async () => {
  const f = fixture();
  try {
    const failed: string[] = [];
    for (const [i, file] of f.files.entries()) for (const [what, command] of f.ways(file, i)) {
      const r = await run(command('open'), f.wt, { timeoutMs: 30_000 });
      if (!r.stdout.includes(`LOGIN-${i}-SECRET`)) failed.push(`${file}, ${what}: ${r.stderr.trim()}`);
    }
    assert.deepEqual(failed, []);
  } finally { f.cleanup(); }
});

test("in the sandbox, no spelling of Owner's other logins reads them: case, /private, /System/Volumes/Data, links or a copy", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const f = fixture();
  try {
    const spelt = (p: string) => (p.startsWith('/private/') ? p.slice('/private'.length) : p);
    const sandbox = checkProfile({ novaHome: join(spelt(f.home), '.nova'), worktree: f.wt, gitDir: join(f.wt, '.git'), home: spelt(f.home), userTemp: [] });
    const read: string[] = [];
    for (const [i, file] of f.files.entries()) for (const [what, command] of f.ways(file, i)) {
      const r = await run(command('boxed'), f.wt, { sandbox, timeoutMs: 30_000 });
      if (r.code === 0 || r.stdout.includes('SECRET')) read.push(`${file}, ${what}`);
    }
    assert.deepEqual(read, [], 'read from inside the sandbox');
  } finally { f.cleanup(); }
});

test('the environment filter drops the credentials the logins step named', () => {
  const env = {
    GH_TOKEN: 't', GITHUB_TOKEN: 't', GH_ENTERPRISE_TOKEN: 't', HOMEBREW_GITHUB_API_TOKEN: 't', NPM_TOKEN: 't', NODE_AUTH_TOKEN: 't', OP_SERVICE_ACCOUNT_TOKEN: 't', PGPASSWORD: 'p',
    AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 's', AWS_SESSION_TOKEN: 't', AWS_SHARED_CREDENTIALS_FILE: '/Users/z/.aws/credentials', GOOGLE_APPLICATION_CREDENTIALS: '/x.json', PASSWORD_STORE_DIR: '/Users/z/.password-store',
    SSH_AUTH_SOCK: '/private/var/run/com.apple.launchd.x/Listeners', GIT_ASKPASS: '/x', REMOTE: 'https://x-access-token:ghp_abc@github.com/o/n.git',
  };
  assert.deepEqual(withoutSecrets({ ...env, PATH: '/bin', AWS_REGION: 'eu-west-1' }), { PATH: '/bin', AWS_REGION: 'eu-west-1' });
});

// The lead's backlog after the logins job (its follow-ups), with more found in retest: names and values the filter used to
// let through, each standing for a kind of credential (a PAT, a pass, a session, a login's folder, an HTTP header, a token in a URL).
test('the environment filter drops every credential-looking variable', () => {
  const missed = {
    // the lead's backlog
    GITHUB_PAT: 'p', MYSQL_PWD: 'p', DB_PASS: 'p', GPG_PASSPHRASE: 'p', OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer x', MIRROR_URL: 'https://ghp_abcdefabcdefabcdefabcdef@git.example/o/n',
    KUBECONFIG: '/Users/z/work/kube', DOCKER_CONFIG: '/Users/z/work/docker', GNUPGHOME: '/Users/z/work/gnupg', CLOUDSDK_CONFIG: '/Users/z/work/gcloud', AZURE_CONFIG_DIR: '/Users/z/work/azure', AWS_CONFIG_FILE: '/Users/z/work/aws',
    // found in retest: password-manager sessions, CI tokens, cookies, webhook URLs, a git header with a token, the GPG agent
    BW_SESSION: 'k', OP_SESSION_my: 'k', CI_JOB_JWT: 'eyJ', SESSION_COOKIE: 'c', SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T0/B0/XXXX',
    GIT_CONFIG_PARAMETERS: "'http.extraheader=AUTHORIZATION: basic eA=='", GPG_AGENT_INFO: '/Users/z/.gnupg/S.gpg-agent:0:1',
  };
  assert.equal(Object.keys(missed).length, 19);
  assert.deepEqual(Object.keys(withoutSecrets({ ...missed, PATH: '/bin' })), ['PATH']);
});

test('the same kinds go under other names: by the name, or by a login in the value', () => {
  const env = {
    GH_PAT: 'p', AZURE_DEVOPS_PAT: 'p', SMTP_PASS: 'p', REDIS_PASS_FILE: '/run/p', DB_PWD_FILE: '/run/p', SSH_PASSPHRASE: 'p', OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-honeycomb-team=k', ANTHROPIC_CUSTOM_HEADERS: 'X-Key: k',
    GH_CONFIG_DIR: '/Users/z/work/gh', JWT_SIGNING_KEY_ID: 'k', COOKIE_SECRET_V2: 'c', DISCORD_WEBHOOK: 'https://discord.com/api/webhooks/1/x',
    // a token as a URL's user, or an HTTP login, whatever the name
    UPSTREAM: 'https://glpat-abcdefghij0123456789@git.example/o/n.git', NOTES: 'push with https://0123456789abcdef0123456789abcdef01234567@git.example/o/n', CURL_FLAGS: '-H "Authorization: Bearer x"', API_HINT: 'curl -H bearer abc',
    // git's config from the environment goes whole, so no count is left without its key and value
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic eA==',
  };
  assert.deepEqual(withoutSecrets({ ...env, PATH: '/bin' }), { PATH: '/bin' });
});

test("what tools need stays: the shell's PWD and OLDPWD, Node's and the package managers' settings, git's author, and names only near a secret's", () => {
  const tools = {
    PATH: '/opt/homebrew/bin:/usr/bin:/bin', HOME: '/Users/z', USER: 'z', LOGNAME: 'z', SHELL: '/bin/zsh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', LC_CTYPE: 'UTF-8', TMPDIR: '/var/folders/ab/cd/T/',
    PWD: WT, OLDPWD: HOME, NODE_OPTIONS: '--max-old-space-size=4096 --enable-source-maps', PNPM_HOME: '/Users/z/Library/pnpm',
    COREPACK_HOME: '/Users/z/.cache/node/corepack', COREPACK_ENABLE_STRICT: '0', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', COREPACK_DEFAULT_TO_LATEST: '0',
    npm_config_registry: 'https://registry.npmjs.org/', npm_config_cache: '/Users/z/.npm', npm_config_prefix: '/opt/homebrew', npm_config_userconfig: '/Users/z/.npmrc', npm_config_noproxy: '',
    npm_config_user_agent: 'npm/11.6.2 node/v24.11.0 darwin arm64 workspaces/false', npm_config_node_gyp: '/opt/homebrew/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js', npm_lifecycle_event: 'test',
    XPC_FLAGS: '0x0', XPC_SERVICE_NAME: '0', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0', __CFBundleIdentifier: 'com.apple.Terminal',
    GIT_AUTHOR_NAME: 'Nova', GIT_AUTHOR_EMAIL: 'nova@example.com', GIT_AUTHOR_DATE: '2026-11-03T10:00:00Z',
    // a word that holds PAT, PASS or SESSION without being one, and macOS's own session id
    NODE_PATH: '/opt/homebrew/lib/node_modules', MANPATH: '/opt/homebrew/share/man', INFOPATH: '/opt/homebrew/share/info', LD_LIBRARY_PATH: '/usr/lib', PASSENGER_APP_ENV: 'test', BYPASS_PROXY: '1', SECURITYSESSIONID: '186a5',
    // a short plain user in a URL, an @ outside a URL's user, and the word authorization in a link, are no login
    REPO: 'ssh://git@github.com/z/atlas.git', MAILTO: 'mailto:owner@example.com', DOCS: 'https://example.com/authorization-guide', HTTP_PROXY: 'http://proxy.corp:8080',
  };
  assert.deepEqual(withoutSecrets(tools), tools);
});
