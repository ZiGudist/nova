// The roles that do the work (the expert, the builder and the tester) are free: they work as plain Claude Code does,
// with no OS sandbox, none of the rules hook's rules and no turn limit, so they do what the work needs instead of
// working around refusals. Only the hard stops hold, since nothing else would: a free role never pushes (so never
// force-pushes) and never merges. Nova's own tools and connectors are judged as for every role, a stuck run still ends
// at its role's minutes, and every other role keeps its sandbox and its rules.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-free-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadRoles } = await import('../src/roles.ts');
const { decideFree, hardStop } = await import('../src/policy.ts');
const { runAgent } = await import('../src/runtime.ts');

test("the expert, the lead and the critic are free, the expert with an 8-hour backstop for a stuck run, the lead with 2 hours a run and the critic with 40 minutes a read; no other role is", () => {
  const roles = loadRoles(undefined, {});
  // the critic runs the app in a copy of the change, which a sandboxed shell can't: Owner's choice of 6 Nov
  assert.deepEqual([...roles.values()].filter(r => r.free).map(r => r.name).sort(), ['coordinator', 'critic', 'expert']);
  assert.equal(roles.get('expert')!.maxMinutes, 480);
  assert.equal(roles.get('coordinator')!.maxMinutes, 120);
  assert.equal(roles.get('critic')!.maxMinutes, 40);
  for (const name of ['coordinator', 'critic', 'expert']) assert.match(roles.get(name)!.instructions, /Your shell is your own[\s\S]*never read them out, print them or send them anywhere/, name);
});

test('a free shell never pushes or merges, however the line is spelled', () => {
  for (const line of [
    'git push', 'git push origin HEAD --force', 'git -C ../x push', 'git -c http.extraHeader=x push -f', 'cd x && git push', 'npm test; git push',
    "bash -c 'git push --force-with-lease'", 'env GIT_TRACE=1 git push', 'X=1 /usr/bin/git push', 'xargs git push', 'echo ok && gh pr merge',
    'gh pr merge 12 --squash', 'gh api -X PUT repos/o/r/pulls/12/merge', 'gh api repos/o/r/merges -f base=main -f head=x',
  ]) assert.ok(hardStop(line), line);
  assert.match(hardStop('git push')!, /Nova pushes the reviewed commit after its checks/);
  assert.match(hardStop('gh pr merge 3')!, /merging is .*'s: Nova merges on their word/);
});

test("a free shell runs what the rules refused: variables, other folders, its own servers, Docker, git's options", () => {
  for (const line of [
    'cd "$WT" && npm test', 'pkill -f vite', 'kill $(lsof -ti :5173)', 'git -C ../other log --oneline', 'git -c core.pager=cat diff', 'docker compose up -d db',
    'psql -h localhost -p 5433 -c "select 1"', 'cat .env', 'curl -s http://localhost:$PORT/health', 'git stash push -m wip', 'grep -rn "git push" docs/',
    'echo "never git push"', 'git commit -m "push the fix"', 'gh pr view 12 --json state', 'gh api repos/o/r/pulls/12', 'npx tsx scripts/merge-pdfs.ts',
  ]) assert.equal(hardStop(line), null, line);
});

test("a free role never touches the private words the public gate reads, however it names them: one line taken out would pass that word with nothing said", () => {
  const h = homedir(), ctx = { role: 'expert', writes: true, canAsk: true, workdir: `${h}/.nova/worktrees/nova/12-x/expert`, readRoots: [] };
  for (const [tool, input] of [
    ['Write', { file_path: `${h}/.nova/public-terms.txt`, content: 'x' }], ['Edit', { file_path: `${h}/.nova/public-terms.txt` }], ['Write', { file_path: '~/.nova/public-terms.txt' }],
    ['Bash', { command: 'rm ~/.nova/public-terms.txt' }], ['Bash', { command: "sed -i '' /word/d $HOME/.nova/public-terms.txt" }], ['Bash', { command: 'echo > "${HOME}/.nova/public-terms.txt"' }],
    ['Bash', { command: `cat ${h}/.nova/public-terms.txt` }],
  ] as const) {
    const d = decideFree(tool, input, ctx);
    assert.equal(d.decision, 'deny', `${tool} ${JSON.stringify(input)}`);
    assert.match(d.reason, /public-terms\.txt holds .*'s private words, which the gate on public repositories reads: only they change it/);
  }
  // the scan reads it for itself, with nothing naming it, and a file of that name elsewhere is anyone's
  assert.equal(decideFree('Bash', { command: 'node tools/leak-scan.mjs --require-terms' }, ctx).decision, 'allow');
  assert.equal(decideFree('Write', { file_path: `${ctx.workdir}/public-terms.txt`, content: 'x' }, ctx).decision, 'allow');
});

test("a free role never touches Nova's own code and settings, however it names them, and its worktree under ~/.nova is its own", () => {
  const h = homedir(), ctx = { role: 'expert', writes: true, canAsk: true, workdir: `${h}/.nova/worktrees/nova/12-x/expert`, readRoots: [] };
  const no = (tool: string, input: Record<string, unknown>) => decideFree(tool, input, ctx);
  for (const [tool, input] of [
    ['Write', { file_path: `${h}/.nova/releases/current/src/policy.ts`, content: 'x' }], ['Edit', { file_path: `${h}/.nova/nova.config.json` }], ['Write', { file_path: '~/.nova/roles.json' }],
    ['Bash', { command: 'rm -rf ~/.nova/releases/abc123' }], ['Bash', { command: 'echo {} > $HOME/.nova/roles.json' }], ['Bash', { command: `sed -i '' s/a/b/ ${h}/.nova/nova.config.json` }],
    ['Bash', { command: 'cp x.ts "${HOME}/.nova/releases/current/src/x.ts"' }], ['Bash', { command: 'cat ~/.nova/nova.config.json' }],
  ] as const) {
    const d = no(tool, input);
    assert.equal(d.decision, 'deny', `${tool} ${JSON.stringify(input)}`);
    assert.match(d.reason, /is Nova's own code and settings, which only .*'s Update changes/);
  }
  for (const [tool, input] of [
    ['Write', { file_path: `${ctx.workdir}/src/policy.ts`, content: 'x' }], ['Bash', { command: 'cd ~/.nova/worktrees/nova/12-x/expert && npm test' }],
    ['Bash', { command: 'ls ~/.nova/releases-notes' }], ['Bash', { command: 'grep -rn nova.config.json src' }],
  ] as const) assert.equal(no(tool, input).decision, 'allow', `${tool} ${JSON.stringify(input)}`);
});

test("a free role's file tools go anywhere, and Nova's own tools and connectors are judged as for every role", () => {
  const ctx = { role: 'expert', writes: true, canAsk: true, workdir: '/tmp/wt', readRoots: ['/tmp/wt'] };
  for (const [tool, input] of [['Read', { file_path: '/Users/someone/.zshrc' }], ['Edit', { file_path: '/Users/someone/other/a.ts' }], ['Write', { file_path: '/tmp/out.txt' }],
    ['Glob', { pattern: '**/.env' }], ['Bash', { command: 'ls ~ && pkill -f vite' }], ['WebSearch', { query: 'heygen pricing' }]] as const)
    assert.equal(decideFree(tool, input, ctx).decision, 'allow', tool);
  assert.equal(decideFree('Bash', { command: 'git push' }, ctx).decision, 'deny');
  assert.equal(decideFree('mcp__nova__set_status', { line: 'x' }, ctx).decision, 'allow', "Nova's own tool");
  assert.equal(decideFree('mcp__linear__save_issue', {}, ctx).decision, 'deny', 'a connector this run was never granted');
});

test("a judge that breaks refuses the call, in the hook and in canUseTool, on a free role and a walled one, and the log and the refusal quote nothing of the call", async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nova-free-broken-'));
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const runs: any[] = [];
  (h as any).query = ((args: any) => { runs.push(args); return (async function* () {})(); }) as any;
  const planted = 'planted-words-of-the-call';
  // the program sends JSON, so this is what any failure in the judging looks like from the outside: reading the call throws
  const breaks = () => ({ get command(): string { throw new RangeError(planted); }, get file_path(): string { throw new RangeError(planted); } });
  for (const role of ['expert', 'scout']) {
    await runAgent(h, { address: `demo/job1/${role}`, role: h.role(role), account: 'personal', cwd, prompt: 'x', readRoots: [] });
    const { hooks, canUseTool } = runs.at(-1).options;
    const answer = await hooks.PreToolUse[0].hooks[0]({ tool_name: 'Bash', tool_input: breaks() });
    assert.equal(answer.hookSpecificOutput.permissionDecision, 'deny', role);
    assert.match(answer.hookSpecificOutput.permissionDecisionReason, /couldn't judge this call, so it didn't run/, role);
    assert.ok(!JSON.stringify(answer).includes(planted), role);
    const events = h.store.all<{ text: string }>('SELECT text FROM events');
    assert.ok(events.some(e => /couldn't be judged, so it was refused: RangeError/.test(e.text)), `${role}: it is on record`);
    assert.ok(!JSON.stringify(events).includes(planted), `${role}: without the call's words`);
    if (role !== 'expert') continue;

    // a hook that breaks anywhere else leaves the call to canUseTool, which judges it, where it used to say yes to anything
    assert.deepEqual(await canUseTool('Bash', { command: 'npm test' }), { behavior: 'allow', updatedInput: { command: 'npm test' } });
    const refused = await canUseTool('Bash', { command: 'git push' });
    assert.equal(refused.behavior, 'deny');
    assert.match(refused.message, /Nova pushes/);
    const broken = await canUseTool('Bash', breaks());
    assert.equal(broken.behavior, 'deny');
    assert.match(broken.message, /couldn't judge this call/);
    assert.ok(!broken.message.includes(planted));
    assert.equal((await canUseTool('Monitor', { command: 'git push', description: 'x', timeout_ms: 1000 })).behavior, 'deny');
    assert.equal((await canUseTool('Read', { file_path: '/Users/someone/.zshrc' })).behavior, 'allow');
  }
});

test("a free role's run has no sandbox, no read-deny rules and no turn limit, and its hook stops only a push or a merge; the scout keeps its walls", async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nova-free-wt-'));
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const runs: any[] = [];
  (h as any).query = ((args: any) => { runs.push(args); return (async function* () {})(); }) as any;
  const run = (role: string) => runAgent(h, { address: `demo/job1/${role}`, role: h.role(role), account: 'personal', cwd, prompt: 'x', readRoots: [] });
  await run('expert');
  const free = runs[0].options;
  assert.equal(free.sandbox, undefined, 'no OS sandbox');
  assert.deepEqual(free.settings.permissions.deny, [], 'no read-deny rules');
  assert.equal('maxTurns' in free, false, 'no turn limit');
  assert.doesNotMatch(free.systemPrompt.append, /never in \/tmp/, 'no scratch-folder rule');
  assert.deepEqual(await free.canUseTool('Bash', { command: 'docker ps' }), { behavior: 'allow', updatedInput: { command: 'docker ps' } });
  const hook = (opts: any, command: string) => opts.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Bash', tool_input: { command } }).then((r: any) => r.hookSpecificOutput.permissionDecision);
  assert.deepEqual(await Promise.all(['pkill -f vite', 'cd "$WT" && npm test', 'cat ~/.zshrc', 'git push -f', 'gh pr merge 1'].map(c => hook(free, c))), ['allow', 'allow', 'allow', 'deny', 'deny']);

  await run('scout');
  const walled = runs[1].options;
  assert.ok(walled.sandbox, 'the scout still has its sandbox');
  assert.ok(walled.settings.permissions.deny.length > 0, 'and its read-deny rules');
  assert.equal(walled.maxTurns, 250, 'and its turn limit');
  assert.equal(await hook(walled, 'pkill -f vite'), 'deny', 'and its rules');
});
