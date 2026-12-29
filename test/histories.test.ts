// What holds every organisation's work at once besides Nova's records: every Claude Code session's transcripts on the
// owner's own login (~/.claude/projects: Nova's own conversations and its desks' VM tasks when it ran there, and every
// other session the owner ran), and Nova's caches (gh's answers for every project, its spoken replies, its log). No
// agent's shell reads them, nor the code Nova runs for agents (checkProfile, live where sandbox-exec can start). An agent
// gets back only its own transcripts, where the CLI saves its big tool output, which Claude Code's own Read keeps reading.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { decide, type PolicyContext } from '../src/policy.ts';
import { agentSandbox, checkProfile, readDenyRules, transcriptDir } from '../src/sandbox.ts';
import { run } from '../src/shell.ts';

const home = '/Users/z', novaHome = '/Users/z/.nova';
const worktree = '/Users/z/.nova/worktrees/atlas/12-fix-login/builder';
const temp = ['/private/var/folders/ab/cd/T', '/private/var/folders/ab/cd/C'];
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;

/** Other sessions' transcripts on the owner's own login: Nova's own conversation, a desk's VM task, a session on another project, and the folder itself. */
const OTHERS = ['/Users/z/.claude/projects/-Users-z--nova-nova/0d1e.jsonl', '/Users/z/.claude/projects/-Users-z--nova-desk-4/s.jsonl', '/Users/z/.claude/projects/-Users-z-code-hawthorn/x/tool-results/a.txt', '/Users/z/.claude/projects'];
/** Nova's caches: gh's state and answers, its spoken replies, its log. */
const CACHES = ['/Users/z/.nova/github/hosts.yml', '/Users/z/.nova/voice/cache/a.mp3', '/Users/z/.nova/daemon.log'];
/** Big tool output the CLI saved for this very agent, in its own transcripts, on the owner's own login and on an account Nova keeps. */
const ownOutput = (config: string) => `${config}/projects/${transcriptDir(worktree)}/s1/tool-results/b1.txt`;

// as the CLI reads the sandbox's lists: a path takes in everything under it, a * is any part of one name, case ignored;
// what allowRead names is given back from under what denyRead takes in
function shellReads(fs: { denyRead: string[]; allowRead: string[] }, path: string): boolean {
  const takes = (p: string) => new RegExp(`^${p.split(/(\*\*|\*)/).map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}(/.*)?$`, 'i').test(path);
  return !fs.denyRead.some(takes) || fs.allowRead.some(takes);
}
// as in records.test.ts: how Claude Code matches a Read rule
function denied(rules: string[], path: string): boolean {
  return rules.some(rule => {
    const pattern = rule.slice('Read(/'.length, -1).replaceAll('\\(', '(').replaceAll('\\)', ')').replaceAll('\\\\', '\\').replace(/\/\*\*$/, '');
    const re = pattern.split(/(\\.|\*\*|\*)/).map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : (t.startsWith('\\') ? t.slice(1) : t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    return new RegExp(`^${re}(/.*)?$`, 'i').test(path);
  });
}
/** Whether a check profile's read deny takes in a path, read as Seatbelt reads its subpath and regex filters. */
function profileDenies(profile: string, path: string): boolean {
  const reads = profile.split('\n').find(l => l.startsWith('(deny file-read*'))!;
  return [...reads.matchAll(/\(subpath "([^"]*)"\)|\(regex #"([^"]*)"\)/g)].some(([, sub, re]) => (sub !== undefined ? path === sub || path.startsWith(`${sub}/`) : new RegExp(re).test(path)));
}

test("no agent's shell reads another session's transcripts or Nova's caches, on any login; it reads its own big tool output", () => {
  for (const configDir of [undefined, '/Users/z/.nova/accounts/orbit-a']) {
    for (const writes of [true, false]) {
      const fs = agentSandbox({ novaHome, cwd: worktree, writes, home, userTemp: temp, configDir }).filesystem;
      const on = `${configDir ?? 'own login'}, writes: ${writes}`;
      assert.ok(fs.denyRead.includes('/Users/z/.claude/projects'), on);
      for (const p of [...OTHERS, ...CACHES]) assert.ok(!shellReads(fs, p), `${p} is unreadable (${on})`);
      assert.ok(shellReads(fs, ownOutput(configDir ?? '/Users/z/.claude')), `its own big tool output reads (${on})`);
      assert.ok(shellReads(fs, `${worktree}/src/index.ts`), `its worktree reads (${on})`);
    }
  }
});

test("Claude Code's Read rules deny Nova's caches but not the transcripts, where it reads an agent's big tool output itself", () => {
  for (const configDir of [undefined, '/Users/z/.nova/accounts/orbit-a']) {
    const rules = readDenyRules({ novaHome, cwd: worktree, home, configDir });
    for (const p of CACHES) assert.ok(denied(rules, p), `${p} can't be read`);
    assert.ok(!denied(rules, ownOutput(configDir ?? '/Users/z/.claude')), 'its own big tool output reads');
    assert.ok(!rules.some(r => r.includes('/.claude/projects')), 'no Read rule takes in the transcripts: none could give the agent its own back');
  }
});

test("the rules hook refuses the file tools another session's transcripts and Nova's caches, and gives an agent its own big tool output", () => {
  const builder: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: worktree, readRoots: [], home };
  const reviewer: PolicyContext = { ...builder, role: 'reviewer', writes: false, canAsk: false };
  for (const ctx of [builder, reviewer]) {
    for (const p of ['/Users/z/.claude/projects/-Users-z--nova-nova/0d1e.jsonl', '/Users/z/.claude/projects/-Users-z--nova-desk-4/s.jsonl', ...CACHES]) {
      assert.equal(decide('Read', { file_path: p }, ctx).decision, 'deny', `${ctx.role}: Read ${p}`);
    }
    assert.equal(decide('Grep', { pattern: 'THE-', path: '/Users/z/.claude/projects' }, ctx).decision, 'deny', `${ctx.role}: Grep the transcripts`);
    assert.equal(decide('Read', { file_path: ownOutput('/Users/z/.claude') }, ctx).decision, 'allow', `${ctx.role}: its own big tool output`);
  }
});

test('checks Nova runs read none of them either', () => {
  const profile = checkProfile({ novaHome, worktree: '/Users/z/.nova/worktrees/atlas/12-fix-login/main', gitDir: '/Users/z/code/atlas/.git', home, userTemp: temp });
  for (const p of [...OTHERS, ...CACHES]) assert.ok(profileDenies(profile, p), `${p} is unreadable`);
  for (const p of ['/Users/z/.nova/worktrees/atlas/12-fix-login/main/README.md', '/Users/z/.nova/errands/3/notes.md', '/Users/z/.claude/settings.json']) assert.ok(!profileDenies(profile, p), `${p} reads as usual`);
});

test("in the sandbox, a check can't read another session's transcript or Nova's caches, and reads its own worktree", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-histories-')));
  try {
    const homeDir = join(root, 'home'), nova = join(homeDir, '.nova');
    const files: Record<string, string> = {
      [join(homeDir, '.claude', 'projects', '-Users-z--nova-nova', '0d1e.jsonl')]: 'NOVA-CONVERSATION-SECRET',
      [join(homeDir, '.claude', 'projects', '-Users-z--nova-desk-4', 's.jsonl')]: 'MALVERN-VM-SECRET',
      [join(nova, 'github', 'hosts.yml')]: 'GH-STATE-SECRET',
      [join(nova, 'voice', 'cache', 'a.txt')]: 'SPOKEN-REPLY-SECRET',
      [join(nova, 'daemon.log')]: 'DAEMON-LOG-SECRET',
    };
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, `${text}\n`); }
    const wt = join(nova, 'worktrees', 'orbit_app', '1-x', 'main');
    mkdirSync(wt, { recursive: true });
    execSync('git init -q -b main', { cwd: wt, stdio: 'pipe' });
    writeFileSync(join(wt, 'README.md'), 'OWN-WORKTREE\n');
    const sandbox = checkProfile({ novaHome: nova, worktree: wt, gitDir: join(wt, '.git'), home: homeDir, userTemp: [] });
    // each file reads when nothing holds it back, so the refusals below are the sandbox's
    for (const [f, text] of Object.entries(files)) assert.match((await run(`cat '${f}'`, wt)).stdout, new RegExp(text), `${f} reads outside the sandbox`);
    const read: string[] = [];
    for (const [f, text] of Object.entries(files)) {
      const r = await run(`cat '${f}'`, wt, { sandbox, timeoutMs: 30_000 });
      if (r.code === 0 || r.stdout.includes(text)) read.push(f);
    }
    assert.deepEqual(read, [], 'read from inside the sandbox');
    assert.notEqual((await run(`ls '${join(homeDir, '.claude', 'projects')}'`, wt, { sandbox })).code, 0, "the transcripts can't be listed");
    assert.match((await run('cat README.md', wt, { sandbox })).stdout, /OWN-WORKTREE/, 'its own worktree reads as usual');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
