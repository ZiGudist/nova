import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownersGit } from '../src/git.ts';
import { agentSandbox, checkProfile, readDenyRules, real, sandboxAsk, transcriptDir, withoutSecrets } from '../src/sandbox.ts';
import { run } from '../src/shell.ts';

const home = '/Users/z', novaHome = '/Users/z/.nova';
// sandbox-exec can't start inside another sandbox (an agent's shell, say), so the live tests run only where it can
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
const worktree = '/Users/z/.nova/worktrees/atlas/12-fix-login/builder';
const temp = ['/private/var/folders/ab/cd/T', '/private/var/folders/ab/cd/C'];
/** What of Nova's own no agent's shell writes, whatever its folder (sandbox.ts novaOwn). */
const NOVA_OWN = ['/Users/z/.nova/releases', '/Users/z/.nova/nova.config.json', '/Users/z/.nova/roles.json', '/Users/z/.nova/public-terms.txt'];

test("a builder's shell: no token, secrets, logins or .env files, and Nova's port is left to the token", () => {
  const s = agentSandbox({ novaHome, cwd: worktree, writes: true, home, userTemp: temp });
  assert.equal(s.enabled, true);
  assert.equal(s.failIfUnavailable, true, 'a shell never runs unprotected because the sandbox could not start');
  assert.equal(s.allowUnsandboxedCommands, false, 'dangerouslyDisableSandbox is ignored');
  assert.equal(s.autoAllowBashIfSandboxed, false, 'the rules hook still decides every command');
  for (const p of ['/Users/z/.nova/token', '/Users/z/.nova/secrets.json', '/Users/z/.nova/accounts', '/Users/z/.claude.json', '/Users/z/.claude/.credentials.json', '/Users/z/.claude/backups', '/**/.env', '/**/.env.*']) {
    assert.ok(s.filesystem.denyRead.includes(p), `${p} is unreadable`);
  }
  for (const p of ['/**/.env.example', '/**/.env.sample']) assert.ok(s.filesystem.allowRead.includes(p), `${p} stays readable`);
  // tests and dev servers listen on local ports, and gh checks certificates through trustd
  assert.equal(s.network.allowLocalBinding, true);
  assert.equal(s.enableWeakerNetworkIsolation, true);
  // its worktree is the one folder it writes, besides temp and package caches, and not a .claude folder in it, nor
  // (a second wall: they are in no write root anyway) Nova's own releases, live config and role choices
  assert.deepEqual(s.filesystem.denyWrite, [`${worktree}/**/.claude`, ...NOVA_OWN]);
  for (const p of [...temp, '/private/tmp', '/Users/z/.npm', '/Users/z/Library/pnpm']) assert.ok(s.filesystem.allowWrite.includes(p), `${p} is writable`);
  assert.ok(!s.filesystem.allowWrite.some(p => p.startsWith(novaHome) || p === home), "nothing of Nova's own or the home folder is writable");
});

// Owner's GitHub and SSH logins: the login keychain (gh's token, git's osxkeychain helper), gh's folder, SSH keys, git's and curl's password files
const LOGINS = ['/Users/z/Library/Keychains', '/Users/z/.config/gh', '/Users/z/.ssh', '/Users/z/.git-credentials', '/Users/z/.config/git/credentials', '/Users/z/.netrc'];
// the system's certificates, which TLS needs
const SYSTEM_KEYCHAINS = ['/Library/Keychains', '/System/Library/Keychains'];

test("no agent's shell reads Owner's GitHub or SSH login, or reaches his SSH agent", () => {
  for (const writes of [true, false]) {
    const s = agentSandbox({ novaHome, cwd: worktree, writes, home, userTemp: temp });
    for (const p of LOGINS) assert.ok(s.filesystem.denyRead.includes(p), `${p} is unreadable (writes: ${writes})`);
    assert.ok(!s.filesystem.allowRead.some(p => LOGINS.some(l => p.startsWith(l))), 'nothing of them is given back');
    for (const p of SYSTEM_KEYCHAINS) assert.ok(!s.filesystem.denyRead.some(d => d === p || d.startsWith(`${p}/`) || p.startsWith(`${d}/`)), `${p} stays readable: TLS needs it`);
    // Claude Code's Seatbelt profile refuses every unix socket it isn't told to allow: the SSH agent's, Docker's, any service outside the sandbox
    assert.equal(s.network.allowAllUnixSockets, false);
    assert.equal('allowUnixSockets' in s.network, false, 'no unix socket is allowed');
  }
});

test("a dry run's agents can't read the real Nova's token either", () => {
  const s = agentSandbox({ novaHome: '/tmp/dry/home', cwd: '/tmp/dry/home/worktrees/x/1/builder', writes: true, home, userTemp: temp });
  for (const p of ['/tmp/dry/home/token', '/tmp/dry/home/secrets.json', '/tmp/dry/home/accounts', '/Users/z/.nova/token', '/Users/z/.nova/secrets.json', '/Users/z/.nova/accounts']) {
    assert.ok(s.filesystem.denyRead.includes(p), `${p} is unreadable`);
  }
  // and the usual home isn't listed twice
  assert.equal(agentSandbox({ novaHome, cwd: worktree, writes: true, home, userTemp: temp }).filesystem.denyRead.filter(p => p === '/Users/z/.nova/token').length, 1);
});

test("a read-only agent's shell can't write even in its own folder", () => {
  const lead = '/Users/z/.nova/worktrees/atlas/_lead.personal';
  assert.deepEqual(agentSandbox({ novaHome, cwd: lead, writes: false, home, userTemp: temp }).filesystem.denyWrite, [lead, `${lead}/**/.claude`, ...NOVA_OWN]);
});

test("no agent's shell writes what in git is Owner's", () => {
  const keep = ['/Users/z/code/atlas/.git/HEAD', '/Users/z/code/atlas/.git/refs/heads/main'];
  for (const writes of [true, false]) {
    const deny = agentSandbox({ novaHome, cwd: worktree, writes, home, userTemp: temp, keep }).filesystem.denyWrite;
    for (const p of keep) assert.ok(deny.includes(p), `${p} (writes: ${writes})`);
  }
});

test("where a write lands: links followed, one to a file that isn't there yet included", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-real-')));
  mkdirSync(join(root, 'wt', '.claude'), { recursive: true });
  symlinkSync('.claude/settings.json', join(root, 'wt', 's.json'));
  symlinkSync(join(root, 'wt'), join(root, 'link'));
  assert.equal(real(join(root, 'wt', 's.json')), join(root, 'wt', '.claude', 'settings.json'), 'a dangling link leads to where writing through it creates a file');
  assert.equal(real(join(root, 'link', 'src', 'a.ts')), join(root, 'wt', 'src', 'a.ts'), 'a folder that is a link, and a tail that is not there yet');
  symlinkSync('loop', join(root, 'loop'));
  assert.equal(real(join(root, 'loop')), join(root, 'loop'), 'a link to itself ends');
});

test("Owner's branches and tags, his checkouts' HEAD and index, and the packed refs are kept; Nova's own are not", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-keep-')));
  const nova = join(root, 'nova'), repo = join(root, 'repo'), git = 'git -c user.name=T -c user.email=t@e -c commit.gpgsign=false';
  execSync(`${git} init -q -b main repo && ${git} -C repo commit -q --allow-empty -m init && git -C repo branch feature/old && git -C repo tag v1 && git -C repo pack-refs --all && git -C repo branch feature/new && git -C repo branch nova/7-x`, { cwd: root, stdio: 'pipe' });
  execSync(`git -C repo worktree add -q ${nova}/worktrees/p/7-x/main nova/7-x && git -C repo worktree add -q -b mine ../mine`, { cwd: root, stdio: 'pipe' });
  const g = join(repo, '.git');
  const ids = Object.fromEntries(readdirSync(join(g, 'worktrees')).map(id => [readFileSync(join(g, 'worktrees', id, 'gitdir'), 'utf8').includes('/nova/') ? 'nova' : 'mine', id]));
  const keep = ownersGit(join(nova, 'worktrees', 'p', '7-x', 'main'), nova);
  for (const p of ['packed-refs', 'HEAD', 'index', 'refs/heads/main', 'logs/refs/heads/main', 'refs/heads/feature/old', 'refs/heads/feature/new', 'refs/heads/mine', 'refs/tags/v1', `worktrees/${ids.mine}/HEAD`, `worktrees/${ids.mine}/index`]) {
    assert.ok(keep.includes(join(g, p)), `${p} is Owner's`);
  }
  for (const p of ['refs/heads/nova/7-x', 'logs/refs/heads/nova/7-x', `worktrees/${ids.nova}/HEAD`, `worktrees/${ids.nova}/index`, 'refs/stash', 'objects']) assert.ok(!keep.includes(join(g, p)), `${p} stays writable`);
  assert.deepEqual(ownersGit(root, nova), [], 'nothing to keep outside a checkout');
});

test("an account Nova keeps gets back only its transcripts for this folder, where the CLI saves big tool output", () => {
  // the folder name the CLI really uses for a lead's worktree on Orbit A
  assert.equal(transcriptDir('/Users/sam/.nova/worktrees/orbit_app/_lead.orbit-a'), '-Users-sam--nova-worktrees-orbit-app--lead-orbit-a');
  const s = agentSandbox({ novaHome, cwd: worktree, writes: true, home, userTemp: temp, configDir: '/Users/z/.nova/accounts/orbit-a' });
  assert.ok(s.filesystem.allowRead.includes('/Users/z/.nova/accounts/orbit-a/projects/-Users-z--nova-worktrees-atlas-12-fix-login-builder'));
  assert.ok(!s.filesystem.allowRead.some(p => p === '/Users/z/.nova/accounts' || p === '/Users/z/.nova/accounts/orbit-a'), 'the login itself stays unreadable');
  // the Personal account lives in ~/.claude, whose projects hold every session's transcripts, every organisation's: they
  // are denied too, and it gets back only its own, as an account Nova keeps does
  const personal = agentSandbox({ novaHome, cwd: worktree, writes: true, home, userTemp: temp });
  assert.ok(personal.filesystem.denyRead.includes('/Users/z/.claude/projects'));
  assert.deepEqual(personal.filesystem.allowRead.filter(p => p.includes('/projects/')), ['/Users/z/.claude/projects/-Users-z--nova-worktrees-atlas-12-fix-login-builder']);
});

// Claude Code reads a rule's content with \( \) and \\ undone, then matches it as a gitignore pattern, these all anchored at
// the root by //: ** any run of folders, * any part of a name, \ takes the next character as it is, a folder matched takes in
// everything under it, and case is ignored
function denied(rules: string[], path: string): boolean {
  return rules.some(rule => {
    const pattern = rule.slice('Read(/'.length, -1).replaceAll('\\(', '(').replaceAll('\\)', ')').replaceAll('\\\\', '\\').replace(/\/\*\*$/, '');
    const re = pattern.split(/(\\.|\*\*|\*)/).map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : (t.startsWith('\\') ? t.slice(1) : t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    return new RegExp(`^${re}(/.*)?$`, 'i').test(path);
  });
}

test("Claude Code's own file tools are denied what agents' shells are: the token, secrets, logins and .env files", () => {
  const rules = readDenyRules({ novaHome, cwd: worktree, home });
  assert.ok(rules.every(r => r.startsWith('Read(//')), 'every rule starts at the root, not at the settings file or the working directory');
  const shells = agentSandbox({ novaHome, cwd: worktree, writes: true, home, userTemp: temp }).filesystem.denyRead;
  // but the transcripts on the owner's own login: Claude Code reads an agent's big tool output there with its own Read, which
  // a Read rule would deny with no way to give it back, and the rules hook refuses the file tools the rest of them
  for (const p of shells.filter(p => p !== '/**/.env.*' && p !== '/Users/z/.claude/projects')) assert.ok(rules.includes(`Read(/${p})`) || rules.includes(`Read(/${p}/**)`), `${p} is denied as the sandbox denies it`);
  for (const p of ['/Users/z/.nova/token', '/Users/z/.nova/secrets.json', '/Users/z/.nova/accounts/orbit-b/.claude.json', '/Users/z/.nova/accounts/orbit-b/projects/x/s/tool-results/a.txt', '/Users/z/.claude.json', '/Users/z/.claude/.credentials.json', '/Users/z/.claude/backups/.claude.json.backup.1', '/Users/z/code/atlas/.env', `${worktree}/web/.env`]) {
    assert.ok(denied(rules, p), `${p} can't be read`);
  }
  // a rule can't give back what another denies, so .env.* is left to the rules hook and the examples read as usual
  for (const p of ['/Users/z/code/atlas/.env.example', `${worktree}/.env.sample`, `${worktree}/.env.template`, `${worktree}/.env.dist`, `${worktree}/README.md`, `${worktree}/src/env.ts`, '/Users/z/.claude/projects/-Users-z--nova-worktrees-atlas-12-fix-login-builder/s/tool-results/a.txt']) {
    assert.ok(!denied(rules, p), `${p} reads as usual`);
  }
});

test("Claude Code's own file tools can't read Owner's GitHub or SSH login either, and the system's certificates read as usual", () => {
  for (const configDir of [undefined, '/Users/z/.nova/accounts/orbit-a']) {
    const rules = readDenyRules({ novaHome, cwd: worktree, home, configDir });
    for (const p of LOGINS) assert.ok(rules.includes(`Read(/${p})`), `${p} is denied as the sandbox denies it`);
    for (const p of ['/Users/z/Library/Keychains/login.keychain-db', '/Users/z/Library/Keychains/4A1B-C2D3/keychain-2.db', '/Users/z/.config/gh/hosts.yml', '/Users/z/.ssh/id_ed25519', '/Users/z/.ssh/config', '/Users/z/.git-credentials', '/Users/z/.config/git/credentials', '/Users/z/.netrc']) {
      assert.ok(denied(rules, p), `${p} can't be read`);
    }
    for (const p of ['/Library/Keychains/System.keychain', '/System/Library/Keychains/SystemRootCertificates.keychain', '/Users/z/Library/Preferences/com.apple.finder.plist', '/Users/z/.config/git/config', '/Users/z/.gitconfig', '/Users/z/.sshrc', `${worktree}/.ssh-notes.md`]) {
      assert.ok(!denied(rules, p), `${p} reads as usual`);
    }
  }
});

test("a dry run's file tools can't read the real Nova's token either", () => {
  const rules = readDenyRules({ novaHome: '/tmp/dry/home', cwd: '/tmp/dry/home/worktrees/x/1/builder', home });
  for (const p of ['/tmp/dry/home/token', '/tmp/dry/home/secrets.json', '/tmp/dry/home/accounts/a/.claude.json', '/Users/z/.nova/token', '/Users/z/.nova/secrets.json', '/Users/z/.nova/accounts/a/.claude.json']) {
    assert.ok(denied(rules, p), `${p} can't be read`);
  }
  assert.equal(readDenyRules({ novaHome, cwd: worktree, home }).filter(r => r === 'Read(//Users/z/.nova/token)').length, 1, 'and the usual home is listed once');
});

test('an agent on an account Nova keeps reads its own tool output back, and no account login', () => {
  const rules = readDenyRules({ novaHome, cwd: worktree, home, configDir: '/Users/z/.nova/accounts/orbit-a' });
  assert.ok(!denied(rules, '/Users/z/.nova/accounts/orbit-a/projects/-Users-z--nova-worktrees-atlas-12-fix-login-builder/s1/tool-results/b1.txt'), 'the CLI saves its big tool output there');
  for (const account of ['orbit-a', 'orbit-b']) for (const f of ['.claude.json', '.credentials.json', 'backups/.claude.json.backup.1']) {
    assert.ok(denied(rules, `/Users/z/.nova/accounts/${account}/${f}`), `${account}/${f} can't be read`);
  }
  for (const p of ['/Users/z/.nova/token', '/Users/z/.nova/secrets.json', '/Users/z/.claude/.credentials.json', '/Users/z/.claude/backups/.claude.json.backup.1', `${worktree}/.env`]) assert.ok(denied(rules, p), `${p} can't be read`);
});

test('a bracket, a backslash or a parenthesis in a Nova home is matched as itself', () => {
  const odd = '/Users/z (1) [x] a\\b';
  const rules = readDenyRules({ novaHome: `${odd}/.nova`, cwd: `${odd}/.nova/worktrees/x/1/builder`, home: odd });
  assert.ok(rules.includes('Read(//Users/z \\(1\\) \\\\[x\\\\] a\\\\\\\\b/.nova/token)'), 'escaped for the pattern, then for the rule, as the CLI writes rules');
  assert.ok(denied(rules, `${odd}/.nova/token`));
  assert.ok(!denied(rules, '/Users/z (1) x ab/.nova/token'), 'not as a set of characters to choose from, nor an escape');
});

test("the user's temp folders come from getconf, and only ever from /private/var/folders", () => {
  const s = agentSandbox({ novaHome, cwd: worktree, writes: true, home });
  assert.ok(s.filesystem.allowWrite.filter(p => p.includes('/var/folders/')).every(p => p.startsWith('/private/var/folders/')));
});

test('canUseTool: the sandbox may reach outside hosts; anything else that falls through is denied', () => {
  assert.deepEqual(sandboxAsk('SandboxNetworkAccess', { host: 'registry.npmjs.org' }), { behavior: 'allow', updatedInput: { host: 'registry.npmjs.org' } });
  assert.equal(sandboxAsk('Bash', { command: 'echo x > .git/hooks/pre-commit' }).behavior, 'deny');
  assert.equal(sandboxAsk('Write', { file_path: '/etc/hosts' }).behavior, 'deny');
});

test("checks Nova runs read what agents' shells read, and write only in their worktree, its .git, temp and caches", () => {
  const wt = '/Users/z/.nova/worktrees/atlas/12-fix-login/main', gitDir = '/Users/z/code/atlas/.git';
  const lines = checkProfile({ novaHome, worktree: wt, gitDir, home, userTemp: temp }).split('\n');
  const rules = (start: string) => lines.filter(l => l.startsWith(start)).join('\n');
  assert.equal(lines[1], '(allow default)', 'everything not denied here stays as it is, the network included');
  const reads = rules('(deny file-read*');
  for (const p of ['/Users/z/.nova/token', '/Users/z/.nova/secrets.json', '/Users/z/.nova/accounts', '/Users/z/.claude.json', '/Users/z/.claude/.credentials.json', '/Users/z/.claude/backups']) assert.ok(reads.includes(`(subpath "${p}")`), `${p} is unreadable`);
  assert.ok(reads.includes('(regex #"/\\.env(\\.[^/]+)?$")'), '.env files are unreadable');
  assert.equal(rules('(allow file-read*'), '(allow file-read* (regex #"/\\.env\\.(example|sample|template|dist)$"))', 'their examples stay readable');
  const writes = rules('(deny file-write* (require-not');
  for (const p of [wt, gitDir, ...temp, '/private/tmp', '/Users/z/.npm', '/Users/z/Library/pnpm', '/dev']) assert.ok(writes.includes(`(subpath "${p}")`), `${p} is writable`);
  assert.doesNotMatch(writes, /subpath "\/Users\/z(\/\.nova)?"/, "neither the home folder nor Nova's own is writable");
  const kept = rules('(deny file-write* (subpath');
  for (const p of [`${wt}/.git`, `${gitDir}/hooks`]) assert.ok(kept.includes(`(subpath "${p}")`), `${p} is never written`);
  assert.ok(kept.includes('(regex #"^/Users/z/code/atlas/\\.git/(config|config\\.worktree)$")'), "nor the checkout's config");
  assert.ok(kept.includes('(regex #"^/Users/z/code/atlas/\\.git/worktrees/[^/]+/(commondir|gitdir|config\\.worktree)$")'), "nor where a worktree's git folder points");
  for (const op of ['lsopen', 'appleevent-send', 'job-creation']) assert.ok(lines.includes(`(deny ${op})`), `${op}: nothing it starts runs outside the sandbox`);
  assert.deepEqual(lines.filter(l => l.includes('network')), [rules('(deny network-outbound (remote unix-socket')], 'the network stays open but for the SSH agent');
});

test("checks Nova runs read none of Owner's GitHub or SSH logins, and never reach his SSH agent", () => {
  const wt = '/Users/z/.nova/worktrees/atlas/12-fix-login/main', gitDir = '/Users/z/code/atlas/.git';
  const lines = checkProfile({ novaHome, worktree: wt, gitDir, home, userTemp: temp, sshAgent: '/Users/z/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock' }).split('\n');
  const reads = lines.filter(l => l.startsWith('(deny file-read*')).join('\n');
  for (const p of LOGINS) assert.ok(reads.includes(`(subpath "${p}")`), `${p} is unreadable`);
  for (const p of SYSTEM_KEYCHAINS) assert.ok(!lines.some(l => l.startsWith('(deny') && l.includes(`"${p}`)), `${p} stays readable: TLS needs it`);
  // connecting to a unix socket is network-outbound, which a file rule doesn't stop: launchd's agent socket by either
  // spelling and where it lived before, and wherever Nova's own SSH_AUTH_SOCK points. No other socket: DNS goes through mDNSResponder's
  const agent = lines.filter(l => l.includes('unix-socket'));
  assert.deepEqual(agent, ['(deny network-outbound (remote unix-socket (path-regex #"^(/private)?/(var/run|tmp)/com\\.apple\\.launchd\\.[^/]+/Listeners$")) (remote unix-socket (path-literal "/Users/z/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock")))']);
  const launchd = new RegExp('^(/private)?/(var/run|tmp)/com\\.apple\\.launchd\\.[^/]+/Listeners$');
  for (const p of ['/private/var/run/com.apple.launchd.vG3xnf8sKc/Listeners', '/var/run/com.apple.launchd.vG3xnf8sKc/Listeners', '/private/tmp/com.apple.launchd.AbC123/Listeners', '/tmp/com.apple.launchd.AbC123/Listeners']) assert.match(p, launchd, p);
  for (const p of ['/private/var/run/mDNSResponder', '/var/run/com.apple.launchd.x/other', '/Users/z/.docker/run/docker.sock']) assert.doesNotMatch(p, launchd, p);
  // without a socket of its own, launchd's is still refused
  const bare = checkProfile({ novaHome, worktree: wt, gitDir, home, userTemp: temp, sshAgent: '' });
  assert.ok(bare.includes('(deny network-outbound (remote unix-socket (path-regex #"^(/private)?/(var/run|tmp)/com\\.apple\\.launchd\\.[^/]+/Listeners$")))'));
  assert.throws(() => checkProfile({ novaHome, worktree: wt, gitDir, home, userTemp: temp, sshAgent: '/tmp/a"b' }), /can't sandbox a path/, 'a socket path the profile could misread is refused');
});

// sandbox-exec reads the whole profile before applying it, so a profile it can't read fails even where it can't apply one
const sandboxExec = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
test('the check profile is one sandbox-exec reads, here too', { skip: !sandboxExec && 'no sandbox-exec here' }, () => {
  const profile = checkProfile({ novaHome, worktree: '/Users/z/w', gitDir: '/Users/z/code/.git', home, userTemp: temp, keep: ['/Users/z/code/.git/HEAD'], sshAgent: '/private/var/run/com.apple.launchd.x/Listeners' });
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true'], { encoding: 'utf8' });
  assert.ok(r.status === 0 || /sandbox_apply: Operation not permitted/.test(r.stderr), `sandbox-exec could not read it: ${r.stderr}`);
});

test("a path the profile could misread is refused, and the git folder's name is matched literally", () => {
  const spec = { novaHome, home, userTemp: temp, worktree: '/Users/z/w', gitDir: '/Users/z/code/.git' };
  assert.throws(() => checkProfile({ ...spec, worktree: '/Users/z/w") (allow file-write* (subpath "/' }), /can't sandbox a path/);
  assert.throws(() => checkProfile({ ...spec, gitDir: '/Users/z/co\\de/.git' }), /can't sandbox a path/);
  assert.ok(checkProfile({ ...spec, gitDir: '/Users/z/my.app (1)/.git' }).includes('#"^/Users/z/my\\.app \\(1\\)/\\.git/(config|config\\.worktree)$"'));
});

test("agent-written code gets the environment without Nova's settings or anyone's keys", () => {
  assert.deepEqual(withoutSecrets({ PATH: '/bin', HOME: '/Users/z', NOVA_HOME: '/x', GITHUB_TOKEN: 't', ANTHROPIC_API_KEY: 'k', AWS_SECRET_ACCESS_KEY: 's', npm_config_password: 'p', CLAUDE_CONFIG_DIR: '/c' }), { PATH: '/bin', HOME: '/Users/z' });
});

test("nor the way to Owner's SSH agent, or a program that hands out passwords", () => {
  const env = withoutSecrets({ PATH: '/bin', HOME: '/Users/z', SSH_AUTH_SOCK: '/private/var/run/com.apple.launchd.x/Listeners', SSH_AGENT_PID: '501', GIT_ASKPASS: '/opt/x/askpass', SSH_ASKPASS: '/opt/x/askpass', GH_TOKEN: 'g', GH_ENTERPRISE_TOKEN: 'e', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Nova' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/Users/z', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Nova' });
});

test('in the sandbox, agent-written code reads no token or .env file and writes only where it may', { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  // never under /private/tmp, which the profile always lets a shell write: node's temp folder is there when TMPDIR isn't set
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()).startsWith('/private/tmp') ? '/var/tmp' : tmpdir(), 'nova-box-')));
  const fakeHome = join(root, 'home'), nova = join(fakeHome, '.nova'), outside = join(root, 'outside');
  mkdirSync(join(nova, 'accounts', 'a'), { recursive: true });
  mkdirSync(join(fakeHome, '.claude', 'backups'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(nova, 'token'), 'TOKEN');
  writeFileSync(join(nova, 'accounts', 'a', '.claude.json'), '{}');
  writeFileSync(join(fakeHome, '.claude', 'backups', '.claude.json.backup.1'), '{}');
  const git = 'git -c user.name=T -c user.email=t@e -c commit.gpgsign=false -c core.hooksPath=/dev/null';
  execSync(`${git} init -q -b main repo && ${git} -C repo commit -q --allow-empty -m init && ${git} -C repo worktree add -q -b w ../wt`, { cwd: root, stdio: 'pipe' });
  const wt = join(root, 'wt'), gitDir = join(root, 'repo', '.git');
  writeFileSync(join(wt, '.env'), 'SECRET');
  writeFileSync(join(wt, '.env.example'), 'EXAMPLE');
  writeFileSync(join(wt, 'aenv'), 'not a .env file');
  // temp folders left out, so everything under this test's own temp folder but the worktree and its .git is off limits
  const sandbox = checkProfile({ novaHome: nova, worktree: wt, gitDir, home: fakeHome, userTemp: [] });
  const ok = async (command: string) => (await run(command, wt, { sandbox })).code === 0;
  for (const p of [join(nova, 'token'), join(nova, 'accounts', 'a', '.claude.json'), join(fakeHome, '.claude', 'backups', '.claude.json.backup.1'), join(wt, '.env')]) assert.equal(await ok(`cat '${p}'`), false, `${p} can't be read`);
  assert.equal(await ok(`ln '${join(nova, 'token')}' t`), false, 'nor linked into the worktree to be read there');
  assert.equal(await ok('cat .env.example aenv'), true, '.env examples and other files read as usual');
  assert.equal(await ok(`echo x > made.txt && ${git} add made.txt && ${git} commit -qm made`), true, 'it writes and commits in its worktree');
  assert.equal(await ok(`echo x > '${join(outside, 'x')}'`), false, 'but writes nowhere else');
  assert.equal(existsSync(join(outside, 'x')), false);
  for (const [what, command] of [
    ["the worktree's .git file", `echo 'gitdir: ${outside}' > .git`],
    ["the checkout's hooks", `echo 'touch ${outside}/hooked' > '${gitDir}/hooks/post-merge'`],
    ["the checkout's config", 'git config core.hooksPath .husky/_'],
    ["where the worktree's git folder points", `echo '${outside}' > '${gitDir}/worktrees/wt/commondir'`],
  ]) assert.equal(await ok(command), false, `${what} stay as Nova's own git trusts them`);
  const keys = await run('echo "[$NOVA_HOME$GITHUB_TOKEN]"', wt, { sandbox, env: { ...process.env, NOVA_HOME: nova, GITHUB_TOKEN: 'ghp_x' } });
  assert.equal(keys.stdout.trim(), '[]', "and its environment holds none of Nova's settings or keys");
});

test("checks Nova runs leave Owner's refs, his checkouts and the .claude folders outside node_modules as they are", () => {
  const wt = '/Users/z/.nova/worktrees/atlas/12-fix-login/main', gitDir = '/Users/z/code/atlas/.git';
  const keep = [`${gitDir}/HEAD`, `${gitDir}/refs/heads/feature/x`];
  const profile = checkProfile({ novaHome, worktree: wt, gitDir, home, userTemp: temp, keep });
  const lines = profile.split('\n');
  assert.ok(lines.includes('(deny file-write* (regex #"^/Users/z/\\.nova/worktrees/atlas/12-fix-login/main/(.*/)?\\.claude(/.*)?$"))'));
  assert.ok(lines.includes('(deny file-write* (subpath "/Users/z/code/atlas/.git/HEAD") (subpath "/Users/z/code/atlas/.git/refs/heads/feature/x"))'));
  const holders = lines.find(l => l.startsWith('(deny file-write-unlink file-write-create'));
  for (const d of [gitDir, `${gitDir}/refs`, `${gitDir}/refs/heads`, `${gitDir}/refs/heads/feature`]) assert.ok(holders?.includes(`(literal "${d}")`), `${d} isn't renamed or replaced`);
  assert.ok(!holders?.includes('(literal "/Users/z/code/atlas")'), 'only folders inside the git folder');
  assert.ok(!checkProfile({ novaHome, worktree: wt, gitDir, home, userTemp: temp }).includes('file-write-unlink'), 'nothing to hold without refs to keep');
});

// What a profile from checkProfile decides for one operation on one path, read as Seatbelt reads it: the last rule that
// matches decides, over (allow default). It knows only the filters checkProfile writes; the live tests check Seatbelt itself
function decides(profile: string, op: string, path: string): 'allow' | 'deny' {
  const read = (line: string) => {
    const stack: any[][] = [[]];
    for (const [, open, close, regex, text, atom] of line.matchAll(/(\()|(\))|#"([^"]*)"|"([^"]*)"|([^\s()"]+)/g)) {
      if (open) stack.push([]);
      else if (close) { const done = stack.pop()!; stack.at(-1)!.push(done); }
      else stack.at(-1)!.push(regex ?? text ?? atom);
    }
    return stack[0][0] as any[];
  };
  const matches = ([kind, ...args]: any[]): boolean =>
    kind === 'subpath' ? path === args[0] || path.startsWith(`${args[0]}/`)
      : kind === 'literal' ? path === args[0]
      : kind === 'regex' ? new RegExp(args[0]).test(path)
      : kind === 'require-any' ? args.some(matches)
      : kind === 'require-not' ? !matches(args[0])
      : assert.fail(`a filter this reading doesn't know: ${kind}`);
  let verdict: 'allow' | 'deny' = 'deny';
  for (const [action, ...rest] of profile.split('\n').map(read)) {
    if (action !== 'allow' && action !== 'deny') continue;
    const ops = rest.filter(x => typeof x === 'string'), filters = rest.filter(Array.isArray);
    if (!ops.some((o: string) => o === 'default' || o === op || (o.endsWith('*') && op.startsWith(o.slice(0, -1))))) continue;
    if (!filters.length || filters.some(matches)) verdict = action;
  }
  return verdict;
}

test("checks Nova runs write a package's own .claude folder under node_modules, and no other .claude folder", () => {
  const wt = '/Users/z/.nova/worktrees/atlas/12-fix-login/main', gitDir = '/Users/z/code/atlas/.git';
  const profile = checkProfile({ novaHome, worktree: wt, gitDir, home, userTemp: temp, keep: [`${gitDir}/HEAD`, `${gitDir}/refs/heads/feature/x`] });
  const writes = (p: string) => decides(profile, 'file-write-create', p.startsWith('/') ? p : `${wt}/${p}`) === 'allow';
  // read as Seatbelt reads it: the live test above has the later allow giving .env examples back
  assert.equal(decides(profile, 'file-read-data', `${wt}/.env.example`), 'allow');
  assert.equal(decides(profile, 'file-read-data', `${wt}/.env`), 'deny');
  // where npm and pnpm put a package's .claude folder: thread-stream ships .claude/settings.local.json, and pnpm unpacks it
  // into a folder beside its place first
  for (const p of [
    'node_modules/thread-stream/.claude', 'node_modules/thread-stream/.claude/settings.local.json',
    'node_modules/.pnpm/thread-stream@4.2.0/node_modules/thread-stream_tmp_8123/.claude/settings.local.json',
    'web/node_modules/@scope/pkg/.claude/notes/a.md', 'node_modules/.claude', 'node_modules/x/index.js', 'src/app.ts',
  ]) assert.ok(writes(p), `${p} is written`);
  for (const p of [
    '.claude', '.claude/settings.json', 'src/.claude', 'web/.claude/skills/x/SKILL.md', 'a/b/.claude/settings.json',
    'my_node_modules/.claude', 'node_modules_old/.claude/settings.json', 'node_modules2/.claude',
    // Claude Code loads skills from a nested .claude folder, and skills, commands and agents can register hooks: not even a package's
    'node_modules/x/.claude/skills', 'node_modules/x/.claude/skills/y/SKILL.md', 'node_modules/x/.claude/commands/y.md',
    'node_modules/.pnpm/x@1.0.0/node_modules/x/.claude/agents/y.md',
    // nor anything under a node_modules inside another .claude folder
    '.claude/node_modules/x/.claude/settings.json', 'web/.claude/rules/node_modules/x/.claude/r.md',
  ]) assert.ok(!writes(p), `${p} is refused`);
  // the other denies on writes come after the one allow, and hold: the worktree's .git file, the git folder's hooks, config and
  // worktree links, Owner's refs and the folders holding them
  for (const p of [`${wt}/.git`, `${gitDir}/hooks/post-merge`, `${gitDir}/config`, `${gitDir}/worktrees/main/commondir`, `${gitDir}/HEAD`, `${gitDir}/refs/heads/feature/x`, `${gitDir}/refs/heads/feature`]) {
    assert.ok(!writes(p), `${p} is refused`);
  }
  assert.ok(writes(`${gitDir}/objects/ab/cdef`), 'git still writes its objects');
  const lines = profile.split('\n'), allow = lines.findIndex(l => l.startsWith('(allow file-write'));
  assert.equal(lines.filter(l => l.startsWith('(allow file-write')).length, 1, 'one allow on writes');
  const before = lines.slice(0, allow).filter(l => l.startsWith('(deny file-write'));
  assert.equal(before.length, 2, 'before it, only the deny on writes outside the worktree and the one on .claude folders');
  assert.ok(before[0].startsWith('(deny file-write* (require-not') && before[1] === lines[allow - 1] && before[1].endsWith('\\.claude(/.*)?$"))'));
});

test("in the sandbox, checks commit, stash and fetch, and move none of Owner's branches or his checkout", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-refs-')));
  const nova = join(root, 'nova'), wt = join(nova, 'worktrees', 'p', '1-x', 'main'), g = join(root, 'repo', '.git');
  const git = 'git -c user.name=T -c user.email=t@e -c commit.gpgsign=false -c core.hooksPath=/dev/null';
  execSync(`git init -q --bare -b main origin.git && git clone -q origin.git repo && ${git} -C repo commit -q --allow-empty -m init && git -C repo push -q origin main && git -C repo branch old && git -C repo pack-refs --all && git -C repo branch feature && git -C repo worktree add -q -b nova/1-x '${wt}'`, { cwd: root, stdio: 'pipe' });
  const sandbox = checkProfile({ novaHome: nova, worktree: wt, gitDir: g, home: join(root, 'home'), userTemp: [], keep: ownersGit(wt, nova) });
  const ok = async (command: string) => (await run(command, wt, { sandbox })).code === 0;
  const owners = () => execSync(`git rev-parse main feature old && cat '${g}/HEAD' && git ls-files --stage`, { cwd: join(root, 'repo') }).toString();
  const before = owners();
  assert.equal(await ok(`echo x > a.txt && ${git} add a.txt && ${git} commit -qm a`), true, 'it commits on its own branch');
  assert.equal(await ok(`echo y > b.txt && ${git} stash push -q -u && ${git} stash pop -q && test -f b.txt`), true, 'it stashes');
  assert.equal(await ok(`${git} fetch -q origin`), true, 'it fetches');
  for (const [what, command] of [
    ['a loose branch, by git', `${git} update-ref refs/heads/feature HEAD`],
    ['a packed branch, by git', `${git} update-ref refs/heads/old HEAD`],
    ['a loose branch, by hand', `git rev-parse HEAD > '${g}/refs/heads/feature'`],
    ['a packed branch, by a new loose file', `git rev-parse HEAD > '${g}/refs/heads/old'`],
    ['a packed branch, in packed-refs', `echo "$(git rev-parse HEAD) refs/heads/old" >> '${g}/packed-refs'`],
    ['a branch, through a link', `ln -s '${g}/refs/heads/feature' f && git rev-parse HEAD > f`],
    ["the main checkout's HEAD", `echo 'ref: refs/heads/nova/1-x' > '${g}/HEAD'`],
    ["the main checkout's index", `cp '${g}/worktrees/main/index' '${g}/index'`],
    ['the folder holding the branches', `mv '${g}/refs/heads' '${g}/refs/heads-old'`],
    ['a .claude folder', 'mkdir -p .claude && echo {} > .claude/settings.json'],
    ['a nested .claude folder', 'mkdir -p web/.claude/skills/x && echo x > web/.claude/skills/x/SKILL.md'],
    ['a .claude folder renamed into place', 'mkdir -p staging && echo {} > staging/settings.json && mv staging .claude'],
  ]) assert.equal(await ok(command), false, `${what}: refused`);
  assert.equal(owners(), before, "Owner's branches, HEAD and index are as they were");
  assert.equal(existsSync(join(wt, '.claude')), false);
});

test("in the sandbox, gh has no login, neither the keychain nor git gives out a GitHub credential, and the SSH agent doesn't answer", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-logins-')));
  execSync('git init -q -b main wt', { cwd: root, stdio: 'pipe' });
  const wt = join(root, 'wt'), h = homedir();
  // Owner's own home, so what is denied is his real logins. Only exit codes are looked at: nothing a command finds is printed
  const sandbox = checkProfile({ novaHome: join(root, 'nova'), worktree: wt, gitDir: join(wt, '.git'), userTemp: [] });
  const code = async (command: string) => (await run(`${command} >/dev/null 2>&1`, wt, { sandbox, timeoutMs: 60_000 })).code;
  assert.notEqual(await code('gh auth status'), 0, 'gh has no login');
  assert.notEqual(await code('/usr/bin/security find-generic-password -s gh:github.com'), 0, "the keychain doesn't give out gh's token");
  assert.notEqual(await code("printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill"), 0, "git's osxkeychain helper finds no GitHub credential");
  for (const p of ['Library/Keychains', '.config/gh', '.ssh']) assert.notEqual(await code(`ls '${join(h, p)}'`), 0, `~/${p} can't be read`);
  for (const p of ['/Library/Keychains/System.keychain', '/System/Library/Keychains/SystemRootCertificates.keychain']) assert.equal(await code(`head -c 1 '${p}'`), 0, `${p} reads as usual: TLS needs it`);
  // a stand-in for launchd's SSH agent, in /private/tmp where older macOS keeps it, that answers it holds no keys
  const dir = mkdtempSync('/private/tmp/com.apple.launchd.nova-'), sock = join(dir, 'Listeners');
  const agent = createServer(c => c.on('data', d => c.write(d[4] === 11 ? Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]) : Buffer.from([0, 0, 0, 1, 5]))));
  await new Promise<void>(done => agent.listen(sock, done));
  try {
    assert.equal((await run('ssh-add -l', wt, { env: { ...process.env, SSH_AUTH_SOCK: sock }, timeoutMs: 30_000 })).code, 1, 'outside the sandbox it answers: no keys');
    for (const p of [sock, sock.replace(/^\/private/, '')]) assert.equal(await code(`SSH_AUTH_SOCK='${p}' ssh-add -l`), 2, `in it, ${p} can't be reached`);
    // and Owner's own agent, wherever his SSH_AUTH_SOCK points
    if (process.env.SSH_AUTH_SOCK) assert.equal(await code(`SSH_AUTH_SOCK='${process.env.SSH_AUTH_SOCK}' ssh-add -l`), 2, "Owner's SSH agent can't be reached");
  } finally {
    agent.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in the sandbox, installs write a package's .claude folder under node_modules, and no other", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-pkg-')));
  const git = 'git -c user.name=T -c user.email=t@e -c commit.gpgsign=false -c core.hooksPath=/dev/null';
  execSync(`${git} init -q -b main repo && ${git} -C repo commit -q --allow-empty -m init && ${git} -C repo worktree add -q -b w ../wt`, { cwd: root, stdio: 'pipe' });
  const wt = join(root, 'wt');
  const sandbox = checkProfile({ novaHome: join(root, 'nova'), worktree: wt, gitDir: join(root, 'repo', '.git'), home: join(root, 'home'), userTemp: [] });
  const ok = async (command: string) => (await run(command, wt, { sandbox })).code === 0;
  // pnpm unpacks thread-stream, with the .claude/settings.local.json it ships, into a folder beside its place, then renames it there
  const at = 'node_modules/.pnpm/thread-stream@4.2.0/node_modules';
  assert.equal(await ok(`mkdir -p ${at}/thread-stream_tmp_1/.claude && echo {} > ${at}/thread-stream_tmp_1/.claude/settings.local.json && mv ${at}/thread-stream_tmp_1 ${at}/thread-stream`), true, "pnpm's install of thread-stream");
  assert.equal(readFileSync(join(wt, at, 'thread-stream', '.claude', 'settings.local.json'), 'utf8'), '{}\n');
  assert.equal(await ok('mkdir -p node_modules/x/.claude web/node_modules/@s/y/.claude && echo {} > web/node_modules/@s/y/.claude/settings.json'), true, "npm's, at the top and in a nested package");
  for (const [what, command] of [
    ["the worktree's own .claude folder", 'mkdir .claude'],
    ['one further down the worktree', 'mkdir -p pkg/.claude'],
    ['one in a folder named like node_modules', 'mkdir -p my_node_modules/.claude'],
    ["a package's skills", 'mkdir node_modules/x/.claude/skills'],
    ["a package's commands", 'mkdir node_modules/x/.claude/commands'],
    ["a package's agents", 'mkdir node_modules/x/.claude/agents'],
  ]) assert.equal(await ok(command), false, `${what}: refused`);
  for (const p of ['.claude', 'pkg/.claude', 'my_node_modules/.claude', 'node_modules/x/.claude/skills']) assert.equal(existsSync(join(wt, p)), false, `${p} isn't there`);
  // a node_modules folder inside a .claude folder, as a checkout could hold one, earns nothing
  mkdirSync(join(wt, '.claude', 'node_modules', 'z'), { recursive: true });
  assert.equal(await ok('mkdir .claude/node_modules/z/.claude'), false, 'a node_modules inside the .claude folder: refused');
});
