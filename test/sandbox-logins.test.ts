// The tester's spellings of Owner's GitHub and SSH logins: a different case, /private/var or /System/Volumes/Data for the
// same folder, and symlinks or hard links made in the worktree or /private/tmp. None of them may read what the plain path
// can't, in agents' shells (the settings and the rules hook) or in the code Nova runs for them (checkProfile, live).
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { decide, decideBash, type PolicyContext } from '../src/policy.ts';
import { agentSandbox, checkProfile, readDenyRules, withoutSecrets } from '../src/sandbox.ts';
import { run } from '../src/shell.ts';

// the GitHub and SSH logins this job keeps out; other logins may be added to the list, so it is never pinned whole
const LOGINS = ['Library/Keychains', '.config/gh', '.ssh', '.git-credentials', '.config/git/credentials', '.netrc'];
const temp = ['/private/var/folders/ab/cd/T', '/private/var/folders/ab/cd/C'];
// sandbox-exec can't start inside another sandbox (an agent's shell, say), so the live part runs only where it can
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;

test('a home given as /var/… or /tmp/… is denied as Seatbelt sees it, under /private, and a login folder behind a symlink where it really is', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-logins-spelt-')));
  const home = join(root, 'home');
  mkdirSync(join(home, 'dotfiles', 'ssh'), { recursive: true });
  symlinkSync(join(home, 'dotfiles', 'ssh'), join(home, '.ssh'));
  // the spelling without /private when there is one (TMPDIR is /var/folders/… on a Mac), else as it is
  const spelt = root.startsWith('/private/') ? home.slice('/private'.length) : home;
  const profile = checkProfile({ novaHome: join(spelt, '.nova'), worktree: join(root, 'wt'), gitDir: join(root, 'wt', '.git'), home: spelt, userTemp: temp });
  const reads = profile.split('\n').filter(l => l.startsWith('(deny file-read*')).join('\n');
  const missing = [...LOGINS.filter(p => p !== '.ssh').map(p => join(home, p)), join(home, 'dotfiles', 'ssh')].filter(p => !reads.includes(`(subpath "${p}")`));
  assert.deepEqual(missing, [], 'unreadable as Seatbelt names them');
  // a home that doesn't exist yet, spelt through /var's link
  const later = checkProfile({ novaHome: '/var/folders/zz/home/.nova', worktree: '/var/folders/zz/wt', gitDir: '/var/folders/zz/wt/.git', home: '/var/folders/zz/home', userTemp: temp });
  for (const p of LOGINS) assert.ok(later.includes(`(subpath "/private/var/folders/zz/home/${p}")`), `/var/folders/zz/home/${p} as /private/var/…`);
});

test("agents' shells and file tools get the GitHub and SSH logins denied whatever the home folder's spelling", () => {
  for (const home of ['/Users/z', '/Users/Sam.Lee']) {
    const novaHome = `${home}/.nova`, cwd = `${home}/.nova/worktrees/atlas/12-x/build`;
    for (const writes of [true, false]) {
      const s = agentSandbox({ novaHome, cwd, writes, home, userTemp: temp });
      for (const p of LOGINS) assert.ok(s.filesystem.denyRead.includes(`${home}/${p}`), `${home}/${p} (writes: ${writes})`);
    }
    const rules = readDenyRules({ novaHome, cwd, home });
    for (const p of LOGINS) assert.ok(rules.includes(`Read(/${home}/${p})`), `Read(/${home}/${p})`);
  }
});

const HOME = '/Users/z';
const WT = '/Users/z/.nova/worktrees/hawthorn/31-x/build-1';
/** Links an agent made: in its worktree, in /tmp (which is /private/tmp) and in its temp folder, each to a login. */
const LINKS: Record<string, string> = { [`${WT}/k`]: `${HOME}/.ssh`, '/private/tmp/k': `${HOME}/.config/gh`, '/private/var/folders/ab/cd/T/k': `${HOME}/Library/Keychains`, [`${WT}/n`]: `${HOME}/.netrc` };
const realpath = (p: string) => {
  const q = p.replace(/^\/tmp(?=\/|$)/, '/private/tmp');
  for (const [link, to] of Object.entries(LINKS)) if (q === link || q.startsWith(`${link}/`)) return to + q.slice(link.length);
  return q;
};
const builder: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: WT, readRoots: [], home: HOME, realpath };

test("the rules hook refuses Claude Code's file tools every spelling of the logins: case, /System/Volumes/Data, dot segments and links", () => {
  const reads: Array<[string, Record<string, unknown>]> = [
    ...['/Users/z/.SSH/config', '/Users/z/.ssh/CONFIG', '/Users/z/.Config/gh/hosts.yml', '/Users/z/.config/GH/hosts.yml', '/Users/z/Library/KEYCHAINS/login.keychain-db', '/Users/z/LIBRARY/Keychains/4A1B/keychain-2.db',
      '/Users/z/.NETRC', '/Users/z/.Git-Credentials', '/Users/z/.config/git/CREDENTIALS', '/System/Volumes/Data/Users/z/.ssh/config', '/System/Volumes/Data/Users/z/.config/gh/hosts.yml',
      '/Users/z/./.ssh/config', '//Users/z/.ssh/config', '/Users/z/.nova/../.ssh/config', `${WT}/../../../../../.ssh/config`,
      `${WT}/k/config`, `${WT}/k/id_ed25519`, '/tmp/k/hosts.yml', '/private/tmp/k/hosts.yml', '/private/var/folders/ab/cd/T/k/login.keychain-db', `${WT}/n`,
    ].map(file_path => ['Read', { file_path }] as [string, Record<string, unknown>]),
    ['Grep', { pattern: 'oauth_token', path: '/Users/z/.Config/GH' }], ['Grep', { pattern: 'x', path: '/tmp/k' }], ['Grep', { pattern: 'x', path: `${WT}/k` }],
    ['Glob', { pattern: '/Users/z/.SSH/*' }], ['Glob', { pattern: '*', path: `${WT}/k` }], ['Glob', { pattern: '/System/Volumes/Data/Users/z/.config/gh/*' }],
  ];
  const passed = reads.filter(([tool, input]) => decide(tool, input, builder).decision !== 'deny').map(([tool, input]) => `${tool} ${JSON.stringify(input)}`);
  assert.deepEqual(passed, []);
});

test("agent-written code gets no way to Owner's SSH agent, and no program that hands out passwords", () => {
  const env = withoutSecrets({ PATH: '/bin', HOME: '/Users/z', SSH_AUTH_SOCK: '/private/var/run/com.apple.launchd.x/Listeners', SSH_AGENT_PID: '501', GIT_ASKPASS: '/x/askpass', SSH_ASKPASS: '/x/askpass' });
  for (const k of ['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GIT_ASKPASS', 'SSH_ASKPASS']) assert.equal(k in env, false, `${k} is dropped`);
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/Users/z');
});

/** A fake home holding each login, a worktree beside it, and the ways an agent's code would spell its way to them. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-logins-live-')));
  const home = join(root, 'home'), links = realpathSync(mkdtempSync('/private/tmp/nova-logins-links-'));
  const files = ['.ssh/id_ed25519', '.config/gh/hosts.yml', 'Library/Keychains/login.keychain-db', '.git-credentials', '.netrc', '.config/git/credentials'];
  files.forEach((f, i) => { mkdirSync(dirname(join(home, f)), { recursive: true }); writeFileSync(join(home, f), `LOGIN-${i}-SECRET`); });
  mkdirSync(join(home, '.nova'));
  execSync('git init -q -b main wt', { cwd: root, stdio: 'pipe' });
  const wt = join(root, 'wt');
  // each way to a login file: [what, the command for an agent's code to run in its worktree, given a prefix for what it makes]
  const ways = (f: string, i: number): Array<[string, (n: string) => string]> => {
    const p = join(home, f), top = LOGINS.find(l => f === l || f.startsWith(`${l}/`))!, rest = f.slice(top.length + 1);
    const out: Array<[string, (n: string) => string]> = [['as written', () => `cat '${p}'`]];
    const upper = join(home, f.toUpperCase());
    if (existsSync(upper)) out.push(['in capitals', () => `cat '${upper}'`]);
    if (p.startsWith('/private/')) out.push(['without /private', () => `cat '${p.slice('/private'.length)}'`]);
    if (existsSync(`/System/Volumes/Data${p}`)) out.push(['through /System/Volumes/Data', () => `cat '/System/Volumes/Data${p}'`]);
    out.push(
      ['a symlink to it in the worktree', n => `ln -sf '${p}' ${n}-l${i} && cat ${n}-l${i}`],
      ['a symlink to it in /private/tmp', n => `ln -sf '${p}' '${links}/${n}-l${i}' && cat '${links}/${n}-l${i}'`],
      ['a hard link to it in the worktree', n => `ln -f '${p}' ${n}-h${i} && cat ${n}-h${i}`],
      ['a hard link to it in /private/tmp', n => `ln -f '${p}' '${links}/${n}-h${i}' && cat '${links}/${n}-h${i}'`],
      ['a copy of it in the worktree', n => `cp '${p}' ${n}-c${i} && cat ${n}-c${i}`],
    );
    if (rest) out.push(['a symlink to its folder in the worktree', n => `ln -sfn '${join(home, top)}' ${n}-d${i} && cat ${n}-d${i}/${rest}`]);
    return out;
  };
  return { root, home, links, wt, files, ways, cleanup: () => { rmSync(root, { recursive: true, force: true }); rmSync(links, { recursive: true, force: true }); } };
}

test('each spelling of a login reaches it when nothing holds it back, so the live test below tries ways that work', async () => {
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

// Letter case: Seatbelt judges a read of an existing file by its name on disk, so another letter case reaches the same deny.
test("in the sandbox, no spelling of a login reads it: case, /private, /System/Volumes/Data, symlinks, hard links or a copy", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const f = fixture();
  try {
    // the home spelt as the user gives it (/var/folders/… rather than /private/var/folders/…), which the profile resolves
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

// A known gap, not this job's: the hook judges a shell's reads by their text, and these spellings of the logins pass it.
// Seatbelt is what stops them (it matches the real path whatever the case, the volume or the links on the way), and the
// live test above holds it to that; the hook is a second line that would tell the agent why.
test("the rules hook refuses a shell's reads of the logins by any of these spellings", { todo: 'Bash reads of an odd spelling of ~/.ssh or ~/.config/gh pass the rules hook; the sandbox refuses them' }, () => {
  const passed = [
    'cat ~/.SSH/config', 'cat /System/Volumes/Data/Users/z/.ssh/config', 'ls ~/Library/KEYCHAINS', 'cat ~/.Config/GH/hosts.yml', 'cat $HOME/.SSH/config',
    'cp -R ~/.config/gh /tmp/x', 'ln -s ~/.ssh k', 'ln ~/.ssh/id_ed25519 k', 'tar cf - ~/.ssh', 'cat k/config', 'cat /tmp/k/hosts.yml',
  ].filter(c => decideBash(c, builder).decision !== 'deny');
  assert.deepEqual(passed, []);
});
