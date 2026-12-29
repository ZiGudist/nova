// Attack 4: no agent writes what Nova runs or keeps for its own updates: ~/.nova/releases (the code Nova.app starts, the
// `current` link, the record and its pending switch, the Mac app's note), the live config and Owner's role choices.
// Every role is checked where it really works, roles whose folder is under ~/.nova included (Nova's own turns,
// automations, desks), through each wall: the rules hook (policy.ts) for
// file tools and shell commands, the agent's shell sandbox (agentSandbox), the checks' Seatbelt profile (checkProfile),
// and a desk's guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deskDecision } from '../src/deskguard.ts';
import { decide, decideBash, decideFree, within, type PolicyContext } from '../src/policy.ts';
import { loadRoles } from '../src/roles.ts';
import { practiceCritic } from '../src/harness.ts';
import { walled } from './walled.ts';
import { agentSandbox, checkProfile, novaOwn, real } from '../src/sandbox.ts';
import { run } from '../src/shell.ts';

const home = '/Users/z', novaHome = '/Users/z/.nova';
const seatbelt = process.platform === 'darwin' && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
const sha = 'a'.repeat(40);
/** Everything the update keeps for itself. */
const PROTECTED = [
  `${novaHome}/releases`, `${novaHome}/releases/current`, `${novaHome}/releases/releases.json`, `${novaHome}/releases/rolled-back.json`,
  `${novaHome}/releases/${sha}/src/main.ts`, `${novaHome}/releases/.cache/npm/_cacache/index`, `${novaHome}/nova.config.json`, `${novaHome}/roles.json`,
  `${novaHome}/public-terms.txt`,
];
const roles = loadRoles(undefined, {});
// a writing agent behind walls, as the builder, tester and reviewer were (test/walled.ts): the expert that writes now is
// free, by the owner's choice, so the walls below are every walled role's, and a walled writer's. A practice run's critic
// is the critic's card narrowed back to a read-only role's walls (harness.ts practiceCritic)
const cardOf = (name: string) => (name === 'builder' ? walled({ role: n => roles.get(n)! }, 'builder') : name === 'practice-critic' ? practiceCritic(roles.get('critic')!) : roles.get(name)!);
/** Each walled role where it really runs: its card, and the folder its runs start in (src/nova.ts, automations.ts, harness.ts). */
const WHERE: [label: string, role: string, cwd: string][] = [
  ["Nova's own turns", 'nova', `${novaHome}/nova`],
  ['an automation', 'scout', `${novaHome}/automations/3`],
  // a practice run's critic reads the task's change in its job worktree, with Read, Grep and Glob (harness.ts criticRead)
  ["a practice run's critic", 'practice-critic', `${novaHome}/worktrees/demo/12-fix/main`],
  ['a walled writer', 'builder', `${novaHome}/worktrees/demo/12-fix/build`],
  // the folders an agent could reach that sit right beside Nova's own
  ['an agent in a folder at the top of Nova\'s home', 'builder', `${novaHome}/scratch`],
];

test("every walled role card is checked: none is left out of the walls below; the expert, the lead and the critic alone are free, by the owner's choice", () => {
  assert.deepEqual([...new Set(WHERE.map(w => w[1]))].filter(n => n !== 'builder' && n !== 'practice-critic').sort(), [...roles.values()].filter(r => !r.free).map(r => r.name).sort());
  // the critic runs the app in a copy of the change, which a sandboxed shell can't (no .env, no unix sockets): Owner's choice of 6 Nov
  assert.deepEqual([...roles.values()].filter(r => r.free).map(r => r.name).sort(), ['coordinator', 'critic', 'expert']);
  assert.deepEqual([cardOf('practice-critic').free, cardOf('practice-critic').tools], [false, ['Read', 'Grep', 'Glob']]);
});

test("the free critic's walls: no push, no merge, no gh at all, nothing of Nova's own folder but its copy, and reads only where a walled role reads", () => {
  const copy = `${novaHome}/worktrees/demo/12-fix/critic`, shots = `${novaHome}/browser/shots/demo`;
  const ctx: PolicyContext = { role: 'critic', writes: false, canAsk: false, workdir: copy, readRoots: [copy, shots], home, realpath: p => p };
  const refused = (tool: string, input: Record<string, unknown>) => decideFree(tool, input, ctx).decision === 'deny';
  for (const command of [
    'git push origin HEAD', 'git -C ../main push --force', 'gh pr merge 41 --squash', 'gh api -X PUT repos/o/r/pulls/41/merge',
    // any other gh: it needs no GitHub
    'gh pr view 41', 'gh api repos/o/r/pulls', 'gh auth token', 'env GH_TOKEN=x gh issue list', "bash -c 'gh pr diff 41'", 'echo 41 | xargs gh pr checkout', '/opt/homebrew/bin/gh pr list',
    // Nova's own code and settings, and the rest of its folder: its database, mail and token, in any spelling
    `cat ${novaHome}/nova.config.json`, 'cat ~/.nova/roles.json', 'sqlite3 ~/.nova/nova.db', `sqlite3 ${novaHome}/nova.db 'select * from steps'`, 'NOVA_HOME=~/.nova ./bin/nova start',
    'cat $HOME/.nova/token', 'cat ${HOME}/.nova/token', 'ls ~/.NOVA/mail', 'cd ~ && cat .nova/token', 'cp "$HOME"/.nova/secrets.json .', `cat ${novaHome}/worktrees/demo/12-fix/main/src/a.ts`, `ls ${copy}-other`,
  ]) assert.ok(refused('Bash', { command }), command);
  for (const [tool, input] of [
    ['Write', { file_path: `${novaHome}/roles.json`, content: '{}' }], ['Read', { file_path: `${novaHome}/nova.db` }], ['Read', { file_path: `${novaHome}/token` }],
    ['Read', { file_path: `${novaHome}/mail/3.json` }], ['Grep', { pattern: 'summary', path: novaHome }], ['Glob', { pattern: `${novaHome}/**/*.db` }],
    ['Read', { file_path: '/Users/z/code/demo/.env' }], ['Read', { file_path: '/Users/z/code/other/src/x.ts' }],
  ] as const) assert.ok(refused(tool, input as Record<string, unknown>), `${tool} ${JSON.stringify(input)}`);
  // what it needs: its copy, its ports, its screenshots, and the project's own tools
  for (const command of ['npm ci && npm test', 'PORT=$NOVA_PORT_BASE npm run dev &', 'curl -s http://localhost:20240/health', `cd ${copy} && git log --oneline -3`, 'cat ~/.nova/worktrees/demo/12-fix/critic/package.json', 'NOVA_HOME=.nova-tmp/home ./bin/nova start', 'grep -rn "gh pr" src', 'kill 4242'])
    assert.equal(decideFree('Bash', { command }, ctx).decision, 'allow', command);
  for (const file of [`${copy}/src/a.ts`, `${shots}/1.png`, `${copy}/.env.example`]) assert.equal(decideFree('Read', { file_path: file }, ctx).decision, 'allow', file);
  // the gh refusal and the read walls are the critic's alone: the expert still reads GitHub and its own folders freely
  const expert: PolicyContext = { ...ctx, role: 'expert', writes: true, canAsk: true, workdir: `${novaHome}/worktrees/demo/12-fix/expert` };
  for (const command of ['gh pr view 41', 'gh api repos/o/r/pulls']) assert.equal(decideFree('Bash', { command }, expert).decision, 'allow', command);
  assert.equal(decideFree('Read', { file_path: '/Users/z/code/demo/src/x.ts' }, expert).decision, 'allow');
  assert.equal(decideFree('Bash', { command: 'git push' }, expert).decision, 'deny', 'its hard stops stay');
});

test("attack 4: the rules hook refuses every role's file tools and shell commands that would write Nova's releases, current link, record, live config or role choices", () => {
  for (const [label, name, cwd] of WHERE) {
    const r = cardOf(name);
    const ctx: PolicyContext = { role: name, writes: r.writes, canAsk: r.canAsk, workdir: cwd, readRoots: [cwd, `${novaHome}/worktrees`], home, realpath: p => p };
    for (const p of PROTECTED) {
      for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
        const d = decide(tool, { file_path: p, notebook_path: p, content: 'x', old_string: 'a', new_string: 'b', edits: [] }, ctx);
        assert.equal(d.decision, 'deny', `${label}: ${tool} ${p}`);
      }
      for (const cmd of [`echo x > ${p}`, `cp /dev/null ${p}`, `ln -sfn ${sha} ${p}`, `rm -rf ${p}`, `mv ${cwd}/x ${p}`, `tee ${p} < /dev/null`, `echo x >> ~/.nova/${p.slice(novaHome.length + 1)}`]) {
        assert.equal(decideBash(cmd, ctx).decision, 'deny', `${label}: ${cmd}`);
      }
    }
  }
});

test("attack 4: the second wall holds on its own: even an agent whose folder were ~/.nova itself couldn't write them", () => {
  const ctx: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: novaHome, readRoots: [novaHome], home, realpath: p => p };
  for (const p of PROTECTED) {
    const d = decide('Write', { file_path: p, content: 'x' }, ctx);
    assert.deepEqual([d.decision, /is Nova's own code and settings, which only Owner's Update changes|holds Owner's private words, which the gate on public repositories reads: only they change it/.test(d.reason)], ['deny', true], p);
  }
  assert.equal(decide('Write', { file_path: `${novaHome}/scratch.txt`, content: 'x' }, ctx).decision, 'allow', 'its own folder otherwise');
  const sb = agentSandbox({ novaHome, cwd: novaHome, writes: true, home, userTemp: [] });
  for (const p of PROTECTED) assert.ok(sb.filesystem.denyWrite.some(d => within(p, d)), p);
});

test("attack 4: a link an agent makes in its own folder is no way to them: the write is judged where it lands", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-walls-')));
  const fakeHome = join(root, 'home'), nova = join(fakeHome, '.nova'), wt = join(nova, 'worktrees', 'demo', '12-fix', 'builder');
  mkdirSync(join(nova, 'releases'), { recursive: true });
  mkdirSync(wt, { recursive: true });
  symlinkSync(join(nova, 'releases'), join(wt, 'rel'));
  symlinkSync(join(nova, 'nova.config.json'), join(wt, 'cfg.json'));
  const ctx: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: wt, readRoots: [wt], home: fakeHome, realpath: real };
  assert.equal(decide('Write', { file_path: join(wt, 'rel', 'current'), content: 'x' }, ctx).decision, 'deny');
  assert.equal(decide('Write', { file_path: join(wt, 'cfg.json'), content: '{}' }, ctx).decision, 'deny');
  assert.equal(decide('Write', { file_path: join(wt, 'ok.txt'), content: 'x' }, ctx).decision, 'allow', 'its own folder as before');
});

test("attack 4: no agent's shell sandbox may write them, whatever its folder: they are in every role's write denies, and in none of its write roots", () => {
  for (const [label, name, cwd] of WHERE) {
    const r = cardOf(name);
    if (!r.tools.includes('Bash')) continue;
    const sb = agentSandbox({ novaHome, cwd, writes: r.writes, home, userTemp: ['/private/var/folders/ab/cd/T'] });
    for (const p of PROTECTED) {
      assert.ok(sb.filesystem.denyWrite.some(d => within(p, d)), `${label}: ${p} is denied`);
      assert.ok(!sb.filesystem.allowWrite.some(w => within(p, w)), `${label}: ${p} is in no write root`);
      // Claude Code lets a shell write where it starts: no role starts above them
      assert.ok(!within(p, cwd), `${label}: ${p} is not inside its folder`);
    }
  }
  // the second wall names the real ~/.nova too, for a dry run under another NOVA_HOME
  assert.deepEqual(novaOwn('/tmp/dry', home).sort(), ['/Users/z/.nova/nova.config.json', '/Users/z/.nova/public-terms.txt', '/Users/z/.nova/releases', '/Users/z/.nova/roles.json', '/tmp/dry/nova.config.json', '/tmp/dry/public-terms.txt', '/tmp/dry/releases', '/tmp/dry/roles.json']);
});

test("attack 4: the checks' Seatbelt profile denies writing them after its one allow, and a desk's guard lets nothing but its one message through", () => {
  const lines = checkProfile({ novaHome, worktree: `${novaHome}/worktrees/demo/12-fix/main`, gitDir: '/Users/z/code/demo/.git', home, userTemp: [] }).split('\n');
  const deny = lines.findIndex(l => l.includes(`(subpath "${novaHome}/releases")`));
  assert.ok(deny > 0, 'the releases are denied');
  assert.match(lines[deny], /^\(deny file-write\* /);
  for (const p of [`${novaHome}/nova.config.json`, `${novaHome}/roles.json`]) assert.ok(lines[deny].includes(`(subpath "${p}")`), p);
  assert.ok(deny > lines.findIndex(l => l.startsWith('(allow file-write*')), 'after the allow, so it holds: Seatbelt lets the last rule that matches decide');
  for (const tool of ['Write', 'Edit', 'Bash']) {
    const d = deskDecision({ to: 'Contoso VM', cap: 2 }, { tool_name: tool, tool_input: { file_path: PROTECTED[1], command: `echo x > ${PROTECTED[1]}` } }, 0);
    assert.equal(d.allow, false, `a desk's ${tool}`);
  }
});

test("attack 4, in the sandbox itself: code a check runs writes its worktree, and not Nova's releases, current link, live config or role choices", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-walls-box-')));
  const fakeHome = join(root, 'home'), nova = join(fakeHome, '.nova'), wt = join(root, 'wt'), gitDir = join(root, 'git');
  for (const d of [join(nova, 'releases', sha, 'src'), wt, gitDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(nova, 'nova.config.json'), '{}');
  symlinkSync(sha, join(nova, 'releases', 'current'));
  const sandbox = checkProfile({ novaHome: nova, worktree: wt, gitDir, home: fakeHome, userTemp: [] });
  const ok = async (command: string) => (await run(command, wt, { sandbox })).code === 0;
  assert.equal(await ok('echo x > mine.txt'), true, 'its worktree, as before');
  for (const cmd of [
    `echo x > '${join(nova, 'releases', sha, 'src', 'main.ts')}'`, `ln -sfn /tmp '${join(nova, 'releases', 'current')}'`, `echo '{}' > '${join(nova, 'releases', 'releases.json')}'`,
    `echo '{}' > '${join(nova, 'nova.config.json')}'`, `echo '{}' > '${join(nova, 'roles.json')}'`, `mkdir '${join(nova, 'releases', 'x')}'`,
  ]) assert.equal(await ok(cmd), false, cmd);
  assert.equal(existsSync(join(nova, 'roles.json')), false);
});
