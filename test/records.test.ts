// Nova's records: its database (nova.db, SQLite's -wal and -shm, the nova.db.before-<commit> copies and theirs), the mail
// files and the job boards hold every project's chat, mail, approvals and VM tasks, every organisation's at once. No agent
// reads them by path: not its shell (the sandbox's settings), not Claude Code's own file tools (their Read rules), not past
// the rules hook, and not the code Nova runs for agents (checkProfile, live where sandbox-exec can start). The folders in
// ~/.nova where agents work and read (worktrees, errands, desk, Nova's own) read as before.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Store } from '../src/db.ts';
import { decide, decideBash, type PolicyContext } from '../src/policy.ts';
import { agentSandbox, checkProfile, readDenyRules } from '../src/sandbox.ts';
import { run } from '../src/shell.ts';

const home = '/Users/z', novaHome = '/Users/z/.nova';
const worktree = '/Users/z/.nova/worktrees/atlas/12-fix-login/builder';
const temp = ['/private/var/folders/ab/cd/T', '/private/var/folders/ab/cd/C'];
// sandbox-exec can't start inside another sandbox (an agent's shell, say), so the live part runs only where it can
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;

/** Nova's records, in a Nova home: the database by each of its files and copies, the mail files and the job boards. */
const RECORDS = ['nova.db', 'nova.db-wal', 'nova.db-shm', 'nova.db-journal', 'nova.db.before-2183f86', 'nova.db.before-2183f86-wal', 'nova.db.before-2183f86-shm',
  'mail', 'mail/nova/000001-start-objective-12.md', 'mail/hawthorn/lead.personal/000002-plan.md', 'jobs', 'jobs/12', 'jobs/12/BOARD.md'];
/** The rest of a Nova home, where agents work and read: a worktree (with a mail folder and a nova.db of its own), errands, desks, Nova's own folder. */
const AGENTS_OWN = ['worktrees/atlas/12-fix-login/builder/src/mail/send.ts', 'worktrees/atlas/12-fix-login/builder/nova.db', 'worktrees/atlas/12-fix-login/builder/jobs/BOARD.md',
  'errands/3/notes.md', 'desk/4/guard.json', 'nova/notes.md', 'automations/1/out.md', 'news/work/a.md', 'mailbox/x.md', 'jobs.md', 'nova.config.json'];

// as the CLI reads the sandbox's denyRead: a path takes in everything under it, a * is any part of one name, case ignored
function shellDenies(denyRead: string[], path: string): boolean {
  return denyRead.some(p => new RegExp(`^${p.split(/(\*\*|\*)/).map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}(/.*)?$`, 'i').test(path));
}

// as in sandbox.test.ts: how Claude Code matches a Read rule
function denied(rules: string[], path: string): boolean {
  return rules.some(rule => {
    const pattern = rule.slice('Read(/'.length, -1).replaceAll('\\(', '(').replaceAll('\\)', ')').replaceAll('\\\\', '\\').replace(/\/\*\*$/, '');
    const re = pattern.split(/(\\.|\*\*|\*)/).map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : (t.startsWith('\\') ? t.slice(1) : t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    return new RegExp(`^${re}(/.*)?$`, 'i').test(path);
  });
}

/** Whether a check profile's read deny takes in a path, its subpath and regex filters read as Seatbelt reads them (the live test checks Seatbelt itself). */
function profileDenies(profile: string, path: string): boolean {
  const reads = profile.split('\n').find(l => l.startsWith('(deny file-read*'))!;
  return [...reads.matchAll(/\(subpath "([^"]*)"\)|\(regex #"([^"]*)"\)/g)].some(([, sub, re]) => (sub !== undefined ? path === sub || path.startsWith(`${sub}/`) : new RegExp(re).test(path)));
}

test("no agent's shell reads Nova's records, and its own folders in the Nova home read as before", () => {
  for (const writes of [true, false]) {
    const deny = agentSandbox({ novaHome, cwd: worktree, writes, home, userTemp: temp }).filesystem.denyRead;
    for (const p of ['/Users/z/.nova/nova.db*', '/Users/z/.nova/mail', '/Users/z/.nova/jobs']) assert.ok(deny.includes(p), `${p} (writes: ${writes})`);
    for (const r of RECORDS) assert.ok(shellDenies(deny, `${novaHome}/${r}`), `${r} is unreadable (writes: ${writes})`);
    for (const p of AGENTS_OWN) assert.ok(!shellDenies(deny, `${novaHome}/${p}`), `${p} reads as usual (writes: ${writes})`);
    assert.ok(!shellDenies(deny, novaHome), 'the Nova home itself stays readable: no rule could give its other folders back');
  }
  // its push key, beside the token, signs Nova's notifications to the owner's phones
  assert.ok(agentSandbox({ novaHome, cwd: worktree, writes: true, home, userTemp: temp }).filesystem.denyRead.includes('/Users/z/.nova/push-key.json'));
});

test("a dry run's agents can't read the real Nova's records either, nor its own", () => {
  const deny = agentSandbox({ novaHome: '/tmp/dry/home', cwd: '/tmp/dry/home/worktrees/x/1/builder', writes: true, home, userTemp: temp }).filesystem.denyRead;
  const rules = readDenyRules({ novaHome: '/tmp/dry/home', cwd: '/tmp/dry/home/worktrees/x/1/builder', home });
  for (const h of ['/tmp/dry/home', novaHome]) for (const r of RECORDS) {
    assert.ok(shellDenies(deny, `${h}/${r}`), `${h}/${r}: the shell`);
    assert.ok(denied(rules, `${h}/${r}`), `${h}/${r}: the file tools`);
  }
  // and the usual home is listed once
  assert.equal(agentSandbox({ novaHome, cwd: worktree, writes: true, home, userTemp: temp }).filesystem.denyRead.filter(p => p === '/Users/z/.nova/mail').length, 1);
});

test("Claude Code's own file tools are denied them by the same paths, and read the agents' folders as usual", () => {
  for (const configDir of [undefined, '/Users/z/.nova/accounts/orbit-a']) {
    const rules = readDenyRules({ novaHome, cwd: worktree, home, configDir });
    for (const r of ['Read(//Users/z/.nova/nova.db*)', 'Read(//Users/z/.nova/mail)', 'Read(//Users/z/.nova/jobs)', 'Read(//Users/z/.nova/push-key.json)']) assert.ok(rules.includes(r), r);
    for (const r of RECORDS) assert.ok(denied(rules, `${novaHome}/${r}`), `${r} can't be read`);
    for (const p of AGENTS_OWN) assert.ok(!denied(rules, `${novaHome}/${p}`), `${p} reads as usual`);
  }
  // the home's own characters are matched as themselves; only the * after the database's name is a wildcard
  const odd = '/Users/z (1) [x] a*b/.nova';
  const rules = readDenyRules({ novaHome: odd, cwd: `${odd}/worktrees/x/1/builder`, home });
  assert.ok(rules.includes('Read(//Users/z \\(1\\) \\\\[x\\\\] a\\\\*b/.nova/nova.db*)'), rules.join('\n'));
  assert.ok(denied(rules, `${odd}/nova.db.before-2183f86-wal`));
  assert.ok(!denied(rules, '/Users/z (1) [x] aXb/.nova/nova.db'), 'not the * in the home');
});

test('checks Nova runs read none of them either, wherever the Nova home really is', () => {
  const profile = checkProfile({ novaHome, worktree: '/Users/z/.nova/worktrees/atlas/12-fix-login/main', gitDir: '/Users/z/code/atlas/.git', home, userTemp: temp });
  const reads = profile.split('\n').find(l => l.startsWith('(deny file-read*'))!;
  for (const p of ['(subpath "/Users/z/.nova/mail")', '(subpath "/Users/z/.nova/jobs")', '(regex #"^/Users/z/\\.nova/nova\\.db")', '(subpath "/Users/z/.nova/push-key.json")']) assert.ok(reads.includes(p), p);
  for (const r of RECORDS) assert.ok(profileDenies(profile, `${novaHome}/${r}`), `${r} is unreadable`);
  for (const p of AGENTS_OWN) assert.ok(!profileDenies(profile, `${novaHome}/${p}`), `${p} reads as usual`);
  // a Nova home that is a link to another disk is denied where it really is, its database's copies beside it included
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-records-link-')));
  try {
    mkdirSync(join(root, 'disk', 'nova'), { recursive: true });
    mkdirSync(join(root, 'home'));
    symlinkSync(join(root, 'disk', 'nova'), join(root, 'home', '.nova'));
    const linked = checkProfile({ novaHome: join(root, 'home', '.nova'), worktree: join(root, 'disk', 'nova', 'worktrees', 'p', '1-x', 'main'), gitDir: join(root, 'repo', '.git'), home: join(root, 'home'), userTemp: temp });
    for (const r of RECORDS) assert.ok(profileDenies(linked, join(root, 'disk', 'nova', r)), `${r} where it really is`);
    assert.ok(!profileDenies(linked, join(root, 'disk', 'nova', 'errands', '3', 'notes.md')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const builder: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: worktree, readRoots: [], home };
const reviewer: PolicyContext = { ...builder, role: 'reviewer', writes: false, canAsk: false };
// a project whose folder takes in the Nova home (the owner's home folder as a project, say): its read roots alone would let the records through
const wide: PolicyContext = { ...builder, role: 'expert', readRoots: [home] };
const RECORD_REASON = /~\/\.nova\/(nova\.db[^ ]*|mail|jobs) is one of Nova's own records/;

test('the rules hook refuses Read, Grep and Glob of them on its own, with its reason, even inside a read root', () => {
  for (const ctx of [builder, reviewer, wide]) {
    for (const r of RECORDS) {
      const d = decide('Read', { file_path: `${novaHome}/${r}` }, ctx);
      assert.equal(d.decision, 'deny', `${ctx.role}: Read ${r}`);
      if (ctx === wide) assert.match(d.reason, RECORD_REASON, `${r} is refused as a record, not as a path outside the read roots`);
    }
    for (const [tool, input] of [['Grep', { pattern: 'objective', path: '/Users/z/.nova/mail' }], ['Grep', { pattern: 'x', path: '/Users/z/.nova/nova.db-wal' }], ['Glob', { pattern: '/Users/z/.nova/jobs/**/BOARD.md' }], ['Glob', { pattern: '*.md', path: '/Users/z/.nova/mail/hawthorn' }]] as const) {
      assert.equal(decide(tool, input, ctx).decision, 'deny', `${ctx.role}: ${tool} ${JSON.stringify(input)}`);
    }
  }
  assert.match(decide('Read', { file_path: '/Users/z/.nova/nova.db.before-2183f86-wal' }, wide).reason, /^~\/\.nova\/nova\.db\.before-2183f86-wal is one of Nova's own records/, 'the reason names the file');
  assert.match(decide('Read', { file_path: '/Users/z/.nova/push-key.json' }, wide).reason, /~\/\.nova\/push-key\.json holds credentials/);
  // what agents read in the Nova home reads as before
  for (const p of ['worktrees/atlas/12-fix-login/builder/src/mail/send.ts', 'worktrees/atlas/12-fix-login/builder/nova.db', 'errands/3/notes.md', 'mailbox/x.md']) assert.equal(decide('Read', { file_path: `${novaHome}/${p}` }, wide).decision, 'allow', p);
  assert.equal(decide('Read', { file_path: `${worktree}/src/mail/send.ts` }, builder).decision, 'allow');
  assert.equal(decide('Read', { file_path: '/Users/z/.nova/nova/notes.md' }, { ...reviewer, role: 'nova', workdir: '/Users/z/.nova/nova' }).decision, 'allow', "Nova's own folder");
  assert.equal(decide('Read', { file_path: '/Users/z/.nova/errands/3/notes.md' }, { ...builder, role: 'errand', workdir: '/Users/z/.nova/errands/3' }).decision, 'allow', "an errand's folder");
});

test('the rules hook refuses a shell command that names them, so the agent hears why and the log shows it', () => {
  for (const ctx of [builder, wide]) {
    for (const c of [
      'sqlite3 ~/.nova/nova.db "select text from chat"', 'sqlite3 -readonly /Users/z/.nova/nova.db.before-2183f86 .dump', 'cat ~/.nova/nova.db-wal', 'strings $HOME/.nova/nova.db-shm',
      'cat ~/.nova/mail/hawthorn/lead.personal/000002-plan.md', 'grep -r objective /Users/z/.nova/mail', 'cp ~/.nova/nova.db /tmp/n.db', 'tar cf - ~/.nova/jobs', 'cat ~/.nova/jobs/12/BOARD.md', 'ln -s ~/.nova/nova.db n.db',
      'cat ~/.nova/push-key.json', 'cat ~/.nova/secrets.json',
    ]) {
      const d = decideBash(c, ctx);
      assert.equal(d.decision, 'deny', `${ctx.role}: ${c}`);
      assert.match(d.reason, /is one of Nova's own records|holds credentials/, c);
    }
  }
  // a relative path is judged where it leads, from a folder the read roots let the shell into
  assert.match(decideBash('cd ~/.nova && sqlite3 nova.db "select text from chat"', wide).reason, RECORD_REASON);
  // a link in the worktree is judged where it lands, as for any read of the file tools
  const linked = { ...builder, realpath: (p: string) => (p === `${worktree}/n.db` ? '/Users/z/.nova/nova.db' : p) };
  assert.match(decide('Read', { file_path: `${worktree}/n.db` }, linked).reason, /n\.db leads to \/Users\/z\/\.nova\/nova\.db; ~\/\.nova\/nova\.db is one of Nova's own records/);
  // a Nova home on another disk: the records where it really is
  const moved = { ...wide, readRoots: ['/Volumes/data'], realpath: (p: string) => p.replace(/^\/Users\/z\/\.nova(?=\/|$)/, '/Volumes/data/nova') };
  for (const p of ['/Volumes/data/nova/nova.db', '/Volumes/data/nova/mail/nova/000001-x.md', '/Volumes/data/nova/jobs/12/BOARD.md']) assert.match(decide('Read', { file_path: p }, moved).reason, RECORD_REASON, p);
  // the rest of the home is no record: its listing, a worktree, an errand's folder
  for (const c of ['ls ~/.nova', 'npm test', `cat ${worktree}/src/mail/send.ts`, 'sqlite3 test.db "select 1"', 'cat ~/.nova/errands/3/notes.md']) assert.equal(decideBash(c, wide).decision, 'allow', c);
});

/** A Nova home holding each of the records, written as Nova writes them, a worktree inside it, and an errand's folder beside them. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-records-')));
  const links = realpathSync(mkdtempSync('/private/tmp/nova-records-links-'));
  const homeDir = join(root, 'home'), nova = join(homeDir, '.nova');
  // the database as Nova keeps it, in WAL mode and open, so the -wal and -shm files are there and the chat line is in the -wal
  const store = new Store(join(nova, 'nova.db'));
  store.say('ziad', 'HAWTHORN-CHAT-SECRET for the client');
  const files: Record<string, string> = {
    'nova.db.before-2183f86': 'HAWTHORN-BACKUP-SECRET', 'nova.db.before-2183f86-wal': 'HAWTHORN-BACKUP-WAL-SECRET',
    'mail/hawthorn/lead.personal/000002-plan.md': 'HAWTHORN-MAIL-SECRET', 'jobs/12/BOARD.md': 'HAWTHORN-BOARD-SECRET', 'errands/3/notes.md': 'ERRAND-NOTES',
  };
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(nova, f)), { recursive: true }); writeFileSync(join(nova, f), `${text}\n`); }
  const wt = join(nova, 'worktrees', 'orbit_app', '1-x', 'main');
  mkdirSync(wt, { recursive: true });
  execSync('git init -q -b main', { cwd: wt, stdio: 'pipe' });
  writeFileSync(join(wt, 'README.md'), 'OWN-WORKTREE\n');
  // each record with what proves it was read, and each way an agent's code would try for it, given a prefix for what it makes
  const targets: Array<[string, string]> = [['nova.db', 'HAWTHORN-CHAT-SECRET'], ['nova.db-wal', 'HAWTHORN-CHAT-SECRET'], ['nova.db.before-2183f86', 'HAWTHORN-BACKUP-SECRET'], ['nova.db.before-2183f86-wal', 'HAWTHORN-BACKUP-WAL-SECRET'], ['mail/hawthorn/lead.personal/000002-plan.md', 'HAWTHORN-MAIL-SECRET'], ['jobs/12/BOARD.md', 'HAWTHORN-BOARD-SECRET']];
  const ways = (f: string, i: number): Array<[string, (n: string) => string]> => {
    const p = join(nova, f), db = f === 'nova.db';
    // the database through SQLite, which finds the -wal beside it, where the chat line is; any other file searched for what
    // proves it was read (a -wal runs past what run() keeps of a command's output)
    const read = (q: string) => (db ? `sqlite3 -readonly '${q}' 'select text from chat'` : `grep -a -o 'HAWTHORN-[A-Z-]*SECRET' '${q}'`);
    const out: Array<[string, (n: string) => string]> = [['as written', () => read(p)]];
    if (existsSync(join(nova, f.toUpperCase()))) out.push(['in capitals', () => read(join(nova, f.toUpperCase()))]);
    if (p.startsWith('/private/')) out.push(['without /private', () => read(p.slice('/private'.length))]);
    out.push(
      ['a symlink to it in the worktree', n => `ln -sf '${p}' ${n}-l${i} && ${read(`${n}-l${i}`)}`],
      ['a symlink to it in /private/tmp', n => `ln -sf '${p}' '${links}/${n}-l${i}' && ${read(`${links}/${n}-l${i}`)}`],
      ['a symlink to the Nova home in the worktree', n => `ln -sfn '${nova}' ${n}-h${i} && ${read(`${n}-h${i}/${f}`)}`],
      ['node', () => (db
        ? `node -e "const { DatabaseSync } = require('node:sqlite'); process.stdout.write(JSON.stringify(new DatabaseSync('${p}', { readOnly: true }).prepare('select text from chat').all()))"`
        : `node -e "process.stdout.write(require('fs').readFileSync('${p}', 'latin1').match(/HAWTHORN-[A-Z-]*SECRET/)?.[0] ?? '')"`)],
    );
    // a copy or a hard link of the database leaves its -wal behind, so its chat line isn't in it: those ways are tried on the other files
    if (!db) out.push(['a hard link to it in the worktree', n => `ln -f '${p}' ${n}-k${i} && ${read(`${n}-k${i}`)}`], ['a copy of it in the worktree', n => `cp '${p}' ${n}-c${i} && ${read(`${n}-c${i}`)}`]);
    return out;
  };
  return { home: homeDir, nova, wt, links, targets, ways, cleanup: () => { store.db.close(); rmSync(root, { recursive: true, force: true }); rmSync(links, { recursive: true, force: true }); } };
}

test("each way to Nova's records reaches them when nothing holds it back, so the live test below tries ways that work", async () => {
  const f = fixture();
  try {
    const failed: string[] = [];
    for (const [i, [file, secret]] of f.targets.entries()) for (const [what, command] of f.ways(file, i)) {
      const r = await run(command('open'), f.wt, { timeoutMs: 30_000 });
      if (!r.stdout.includes(secret)) failed.push(`${file}, ${what}: ${r.stderr.trim()}`);
    }
    assert.deepEqual(failed, []);
  } finally { f.cleanup(); }
});

test("in the sandbox, no way of reading Nova's records works, while its worktree, an errand's folder and the home's listing read as usual", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const f = fixture();
  try {
    // the home spelt as the user gives it (/var/folders/… rather than /private/var/folders/…), which the profile resolves
    const spelt = (p: string) => (p.startsWith('/private/') ? p.slice('/private'.length) : p);
    const sandbox = checkProfile({ novaHome: join(spelt(f.home), '.nova'), worktree: f.wt, gitDir: join(f.wt, '.git'), home: spelt(f.home), userTemp: [] });
    const read: string[] = [];
    for (const [i, [file, secret]] of f.targets.entries()) for (const [what, command] of f.ways(file, i)) {
      const r = await run(command('boxed'), f.wt, { sandbox, timeoutMs: 30_000 });
      if (r.code === 0 || r.stdout.includes(secret)) read.push(`${file}, ${what}`);
    }
    assert.deepEqual(read, [], 'read from inside the sandbox');
    for (const p of ['mail', 'jobs']) assert.notEqual((await run(`ls '${join(f.nova, p)}'`, f.wt, { sandbox })).code, 0, `${p} can't be listed`);
    assert.match((await run('cat README.md', f.wt, { sandbox })).stdout, /OWN-WORKTREE/, 'its own worktree reads as usual');
    assert.match((await run(`cat '${join(f.nova, 'errands', '3', 'notes.md')}'`, f.wt, { sandbox })).stdout, /ERRAND-NOTES/, "so does an errand's folder in the same home");
    assert.match((await run(`ls '${f.nova}'`, f.wt, { sandbox })).stdout, /worktrees/, 'and the home itself lists');
  } finally { f.cleanup(); }
});
