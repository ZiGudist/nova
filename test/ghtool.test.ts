import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-ghtool-test-'));
process.env.NOVA_HOME = home;
// what Nova's own environment may hold: none of it reaches gh but its login
process.env.GH_HOST = 'evil.example';
process.env.GH_CONFIG_DIR = '/tmp/evil-gh-config';
process.env.GH_REPO = 'evil/repo';
process.env.ANTHROPIC_API_KEY = 'sk-ant-not-for-gh';

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { ghDecision } = await import('../src/policy.ts');
const { GITHUB_TOOL, OUTPUT_CAP, execGh, ghCommandLine, githubTools } = await import('../src/github.ts');
const { novaTools, workerTools } = await import('../src/tools.ts');

type Call = { argv: string[]; cwd: string; env: Record<string, string> };

/** A harness whose gh is a fake that records each call and answers with `answer`. Nothing reaches GitHub. */
function harness() {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: home, repo: 'owner/name', accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {}; // no real agents in tests
  const woke: string[] = [];
  const calls: Call[] = [];
  let answer = { code: 0, stdout: 'ok\n', stderr: '', timedOut: false };
  h.publicGate.refuseWrite = async () => null; // what these judge is the rules: the gate's own tests judge its words (test/public-gate.test.ts)
  h.github.runner = async (argv, o) => { calls.push({ argv, cwd: o.cwd, env: o.env }); return answer; };
  return { h, calls, woke, answer: (a: Partial<typeof answer>) => { answer = { ...answer, ...a }; } };
}

const run = async (list: any[], args: Record<string, unknown>) => {
  const r = await list.find(t => t.name === 'github')!.handler(args, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(ok(), 'timed out waiting'); };

/** An expert's task with one step (its expert, or an attack), and the step's own github tool. */
function step(h: InstanceType<typeof Harness>, role = 'expert') {
  const jobId = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 't', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', repo: 'owner/name' });
  const key = role === 'expert' ? 'expert' : 'attack';
  h.store.addStep(jobId, { key, title: 'b', role, brief: 'x' });
  const s = h.store.steps(jobId)[0];
  h.store.updateStep(s.id, { status: 'running', session_id: 'sess' });
  const tools = workerTools(h, { address: `demo/job${jobId}/${key}`, jobId, stepId: s.id, role, canAsk: h.role(role).canAsk });
  return { jobId, stepId: s.id, tools };
}

const builder = { role: 'expert', canAsk: true };
const researcher = { role: 'researcher', canAsk: false };
const verdict = (args: string[], who = builder) => ghDecision(args, who).decision;

test('reads run, writes ask Owner, and roles that can\'t ask are refused their writes', () => {
  for (const a of [
    ['pr', 'view', '12'], ['pr', 'list', '--json', 'number,title'], ['pr', 'checks', '12'], ['pr', 'diff', '12'], ['issue', 'ls'], ['run', 'view', '1', '--log'], ['run', 'view', '1', '--log-failed'],
    ['run', 'list', '-L', '5'], ['workflow', 'list'], ['repo', 'view'], ['release', 'list'], ['label', 'list'], ['search', 'repos', 'mcp server'], ['cache', 'list'], ['gist', 'view', 'abc'],
    // fix-tool-2: was repos/{owner}/{repo}/actions/runs; the tool fills placeholders before ghDecision, which refuses any left
    ['api', 'repos/o/n/pulls'], ['api', 'repos/o/n/actions/runs', '--jq', '.workflow_runs[].id'], ['api', '-X', 'GET', 'search/issues', '-f', 'q=repo:o/n is:open'], ['api', '--method=GET', 'repos/o/n'],
    ['api', 'graphql', '-f', 'query={ viewer { login } }'], ['api', 'repos/o/n/actions/secrets'],
    ['auth', 'status'], ['status'], ['--version'], ['version'], ['help', 'environment'], ['issue', 'create', '--help'], ['pr', 'view', 'https://github.com/o/n/pull/3'], ['api', '--hostname', 'github.com', 'user'],
  ]) {
    assert.equal(verdict(a), 'allow', a.join(' '));
    assert.equal(verdict(a, researcher), 'allow', `${a.join(' ')} reads for a role that can't ask too`);
  }
  for (const a of [
    ['pr', 'comment', '12', '--body', 'see https://example.com/x'], ['pr', 'review', '12', '--approve'], ['pr', 'close', '12'], ['issue', 'create', '-t', 'x', '-b', 'y'], ['issue', 'new', '-t', 'x'],
    ['api', '-X', 'POST', 'repos/o/n/issues', '-f', 'title=x'], ['api', 'repos/o/n/labels', '-f', 'name=x'], ['api', '--method', 'patch', 'repos/o/n/issues/1'],
    ['api', '-H', 'X-HTTP-Method-Override: DELETE', 'repos/o/n/issues/1'], ['api', 'graphql', '-f', 'query=mutation { addComment(input: {}) { clientMutationId } }'],
    ['workflow', 'run', 'ops.yml', '-F', 'target=dev'], ['run', 'rerun', '1'], ['run', 'cancel', '1'], ['release', 'create', 'v1', '--notes', 'x'], ['label', 'create', 'bug'], ['repo', 'edit', 'o/n', '--description', 'x'],
  ]) {
    assert.equal(verdict(a), 'ask', a.join(' '));
    const d = ghDecision(a, researcher);
    assert.equal(d.decision, 'deny', `${a.join(' ')} is refused for a role that can't ask`);
    assert.match(d.reason, /can't request approvals/);
  }
});

test('merging, sign-in, secrets, extensions, aliases, config, clones, downloads and local files stay refused for everyone', () => {
  const refused: [string[], RegExp][] = [
    [['pr', 'merge', '1'], /merging/], [['pr', 'merge', '1', '--auto', '--squash'], /merging/], [['pr', '-R', 'o/n', 'merge', '1'], /subcommand right after/],
    [['api', '-X', 'PUT', 'repos/o/n/pulls/1/merge'], /merging/], [['api', '--method=put', '/repos/o/n/pulls/1/%6Derge/'], /merging/], [['api', '-X', 'PUT', 'repos//o/n/pulls/1/MERGE'], /merging/], [['api', '-XPUT', 'repos/o/n/pulls/1/merge'], /one at a time/],
    [['api', 'repos/o/n/issues', '-Fbody=@notes.md'], /reads a file/],[['api', '-X', 'POST', 'repos/o/n/merges', '-f', 'base=main'], /merging/], [['api', 'graphql', '-f', 'query=mutation { mergePullRequest(input: {}) { clientMutationId } }'], /merging/],
    [['auth', 'token'], /sign-in/], [['auth', 'login'], /sign-in/], [['auth', 'setup-git'], /sign-in/], [['auth', 'status', '--show-token'], /no tokens/], [['auth', 'status', '-t'], /no tokens/],
    [['secret', 'list'], /secrets/], [['variable', 'set', 'X'], /secrets/], [['ssh-key', 'add', 'k.pub'], /secrets/], [['gpg-key', 'list'], /secrets/], [['repo', 'deploy-key', 'list'], /secrets/],
    [['api', '-X', 'PUT', 'repos/o/n/actions/secrets/TOKEN', '-f', 'encrypted_value=x'], /secrets/], [['api', '-X', 'POST', 'user/keys', '-f', 'key=x'], /secrets/],
    [['extension', 'install', 'x/gh-y'], /extensions/], [['ext', 'list'], /extensions/], [['alias', 'set', 'x', '!sh'], /aliases/], [['my-alias'], /not one of gh's own/], [['copilot', 'suggest', 'x'], /not one of gh's own/],
    [['config', 'set', 'editor', 'vim'], /settings/], [['browse'], /browser/], [['codespace', 'ssh'], /codespaces/], [['cs', 'list'], /codespaces/], [['attestation', 'verify', 'f'], /files/],
    [['repo', 'clone', 'o/n'], /writes files/], [['repo', 'sync'], /local branches/], [['repo', 'delete', 'o/n', '--yes'], /deleting/], [['api', '-X', 'DELETE', 'repos/o/n'], /deleting/], [['repo', 'fork', 'o/n'], /fork/], [['repo', 'set-default', 'o/n'], /git config/],
    [['pr', 'checkout', '1'], /job branch/], [['pr', 'co', '1'], /job branch/], [['pr', 'create', '--fill'], /Nova opens the PR/],
    [['run', 'download', '1'], /writes files/], [['release', 'download', 'v1'], /writes files/], [['release', 'upload', 'v1', 'a.zip'], /sends files/], [['gist', 'clone', 'x'], /writes files/],
    [['api', '--input', 'body.json', 'repos/o/n/issues'], /reads a file/], [['api', 'repos/o/n/issues', '-F', 'body=@notes.md'], /reads a file/], [['api', 'repos/o/n/issues', '--field=body=@notes.md'], /reads a file/],
    [['workflow', 'run', 'ci.yml', '-F', 'cfg=@/Users/z/.ssh/id_ed25519'], /reads a file/], [['pr', 'comment', '1', '--body-file', 'x.md'], /reads a file/], [['pr', 'comment', '1', '-F', 'x.md'], /reads a file/],
    [['issue', 'create', '--body-file=x.md'], /reads a file/], [['release', 'create', 'v1', '--notes-file', 'n.md'], /reads a file/], [['issue', 'create', '--template-file', 't.md'], /reads a file/],
    [['release', 'create', 'v1', 'dist/app.zip'], /files on this Mac/], [['release', 'create', 'v1', '--notes', 'x', 'dist/app.zip'], /files on this Mac/], [['gist', 'create', 'secret.txt'], /sends files/], [['gist', 'new', 'a.txt'], /sends files/], [['gist', 'edit', 'x', '--add', 'f'], /gist edit/],
    [['repo', 'create', 'o/x', '--source=.', '--push'], /works on a git checkout/], [['repo', 'create', 'o/x', '--clone'], /writes files/], [['repo', 'create', 'o/x', '-c'], /writes files/], [['issue', 'develop', '1', '--checkout'], /writes files/],
    [['pr', 'view', '1', '--web'], /browser/], [['repo', 'view', '-w'], /browser/], [['pr', 'view', '1', '-cw'], /one at a time/],
    [['api', 'user', '--jq', 'env'], /environment/], [['api', 'user', '-q', '$ENV.ANTHROPIC_API_KEY'], /environment/], [['pr', 'list', '--json', 'title', '--jq', 'env.HOME'], /environment/], [['api', 'user', '--verbose'], /headers/],
    [['pr', 'checks', '1', '--watch'], /CI/], [['pr', 'checks', '1', '--watch=true'], /CI/], [['run', 'watch', '1'], /CI/],
    [['gh', 'pr', 'view', '1'], /leave out 'gh'/], [['-R', 'o/n', 'pr', 'view'], /command first/], [['pr', 'view', 'a\0b'], /NUL/],
  ];
  for (const [a, why] of refused) {
    for (const who of [builder, researcher, { role: 'operator', canAsk: true }]) {
      const d = ghDecision(a, who);
      assert.equal(d.decision, 'deny', `${a.join(' ')} for ${who.role}`);
      assert.match(d.reason, why, a.join(' '));
    }
  }
});

test('github.com only: --hostname, -R, URLs and gh api endpoints never name another host', () => {
  for (const a of [
    ['api', '--hostname', 'evil.example', 'user'], ['api', '--hostname=evil.example', 'user'], ['auth', 'status', '-h', 'evil.example'], ['auth', 'status', '--hostname', 'ghe.corp'],
    ['pr', 'view', '1', '-R', 'evil.example/o/n'], ['pr', 'view', '1', '--repo=evil.example/o/n'], ['pr', 'view', '1', '-Revil.example/o/n'], ['issue', 'list', '-R', 'not-a-repo'],
    ['pr', 'view', 'https://evil.example/o/n/pull/1'], ['repo', 'view', 'https://ghe.corp/o/n'],
    ['api', 'https://api.github.com/user'], ['api', 'https://evil.example/collect'],
    // fix-tool-2: owner/name only, so github.com/o/n moved here from the list below
    ['pr', 'view', '1', '-R', 'github.com/o/n'],
  ]) assert.equal(verdict(a), 'deny', a.join(' '));
  for (const a of [['api', '--hostname', 'github.com', 'user'], ['pr', 'view', '1', '-R', 'o/n'], ['pr', 'view', 'https://github.com/o/n/pull/1'], ['pr', 'comment', '1', '-b', 'https://evil.example is down']]) {
    assert.notEqual(verdict(a), 'deny', a.join(' '));
  }
});

test("the scout's tool keeps its old limits: gh search and one-endpoint gh api GET reads, nothing else", () => {
  const scout = { role: 'scout', canAsk: false };
  for (const a of [
    ['search', 'repos', 'claude code skill', '--sort', 'stars', '--limit', '10'], ['search', 'code', 'mcp server', '--json', 'repository', '--jq', '.[].repository.nameWithOwner'],
    ['api', 'repos/anthropics/claude-code/releases?per_page=5', '--jq', '.[].tag_name'], ['api', 'repos/owner/name/readme', '-H', 'Accept: application/vnd.github.raw'],
    ['api', '-X', 'GET', 'search/repositories', '--paginate', '--jq', '.items[].full_name'], ['api', '--method=GET', 'repos/owner/name'],
  ]) assert.equal(ghDecision(a, scout).decision, 'allow', a.join(' '));
  for (const a of [
    ['api', 'repos/owner/name/issues', '-f', 'title=hi'], ['api', '-X', 'POST', 'repos/owner/name/forks'], ['api', '--method=DELETE', 'repos/owner/name'], ['api', '--input', 'body.json', 'repos/owner/name/pulls'],
    ['api', 'graphql', '-f', 'query={viewer{login}}'], ['api', 'https://evil.example/collect'], ['api', '--hostname', 'evil.example', 'repos/x/y'], ['api', 'repos/a/b', 'repos/c/d'],
    ['pr', 'view', '1'], ['repo', 'clone', 'owner/name'], ['auth', 'status'], ['run', 'list'], ['search', 'repos', 'x', '--web'], ['issue', 'comment', '1', '-b', 'hi'],
  ]) assert.equal(ghDecision(a, scout).decision, 'deny', a.join(' '));
});

test('a read runs gh without a shell, outside any worktree, with a clean environment, and hands back its output', async () => {
  const { h, calls } = harness();
  const { tools, jobId } = step(h);
  const r = await run(tools, { args: ['pr', 'view', '12', '--json', 'title'] });
  assert.equal(r.error, false);
  assert.match(r.text, /^\$ gh pr view -R owner\/name 12 --json title\nok$/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv, ['pr', 'view', '-R', 'owner/name', '12', '--json', 'title'], "the job's repository is the default, as -R");
  assert.equal(calls[0].cwd, join(h.home, 'github'), 'an empty folder of Nova\'s own');
  assert.ok(!calls[0].cwd.includes('worktrees'));
  const env = calls[0].env;
  // the pager is named whole, so gh never looks one up on PATH (was 'cat' before fix-tool)
  for (const [k, v] of Object.entries({ GH_PROMPT_DISABLED: '1', GH_PAGER: '/bin/cat', NO_COLOR: '1', GIT_CEILING_DIRECTORIES: h.home })) assert.equal(env[k], v, k);
  assert.ok(env.PATH.includes('/usr/bin'));
  // gh's cache, state and data live in its own folder, not ~/.cache
  for (const k of ['XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME']) assert.ok(env[k].startsWith(join(h.home, 'github') + '/'), `${k}: ${env[k]}`);
  for (const k of ['GH_HOST', 'GH_CONFIG_DIR', 'GH_REPO', 'ANTHROPIC_API_KEY', 'NOVA_HOME', 'NOVA_NO_AGENTS']) assert.ok(!(k in env), `${k} never reaches gh`);
  assert.equal(h.store.get<any>("SELECT * FROM events WHERE kind = 'github'")?.job_id, jobId);

  // gh api names its repository through GH_REPO, which only Nova sets; an explicit repo wins over the default.
  // fix-tool-2: Nova fills {owner} and {repo} itself, so gh gets repos/other/repo/pulls (was repos/{owner}/{repo}/pulls)
  await run(tools, { args: ['api', 'repos/{owner}/{repo}/pulls'], repo: 'other/repo' });
  assert.deepEqual([calls[1].argv, calls[1].env.GH_REPO], [['api', 'repos/other/repo/pulls'], 'other/repo']);
  // a search is not narrowed to the default repository; the agent's own -R wins
  await run(tools, { args: ['search', 'issues', 'flaky'] });
  await run(tools, { args: ['issue', 'list', '-R', 'third/repo'] });
  assert.deepEqual([calls[2].argv, calls[3].argv], [['search', 'issues', 'flaky'], ['issue', 'list', '-R', 'third/repo']]);
  // a bad repo, or a refused call, never runs
  assert.equal((await run(tools, { args: ['pr', 'list'], repo: 'evil.example/o/n' })).error, true);
  const merge = await run(tools, { args: ['pr', 'merge', '12'] });
  assert.deepEqual([merge.error, /merging is blocked/.test(merge.text), /nothing ran/.test(merge.text)], [true, true, true]);
  assert.equal(calls.length, 4);
  assert.equal(h.approvals.pending().length, 0, 'a refusal is no approval');
});

test('gh itself: no shell between Nova and gh, its input closed, stopped at the time limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-fake-gh-'));
  const gh = join(dir, 'gh');
  writeFileSync(gh, '#!/bin/sh\nif [ "$1" = slow ]; then sleep 5; fi\ncat\nfor a in "$@"; do echo "[$a]"; done\npwd\necho "$GH_PROMPT_DISABLED"\n');
  chmodSync(gh, 0o755);
  const marker = join(dir, 'ran');
  const r = await execGh(['pr', 'view', `$(touch ${marker})`, 'a;b'], { cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin`, GH_PROMPT_DISABLED: '1' }, timeoutMs: 10_000 });
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes(`[$(touch ${marker})]\n[a;b]\n`), 'arguments reach gh word for word');
  assert.ok(r.stdout.includes('\n1\n'));
  assert.equal(existsSync(marker), false, 'nothing in an argument ran');
  const slow = await execGh(['slow'], { cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin` }, timeoutMs: 200 });
  assert.equal(slow.timedOut, true);
  const missing = await execGh(['pr', 'list'], { cwd: dir, env: { PATH: '/nonexistent' }, timeoutMs: 1000 });
  assert.match(missing.stderr, /not installed/);
});

test('output past 30 KB goes to a file the agent can read, and the result says where', async () => {
  const { h, answer } = harness();
  const { tools } = step(h);
  const log = Array.from({ length: 4000 }, (_, i) => `line ${i} of the run log`).join('\n') + '\nTHE FAILURE IS HERE';
  answer({ stdout: log, stderr: 'warning: big\n', code: 1 });
  const r = await run(tools, { args: ['run', 'view', '123', '--log'] });
  assert.ok(r.text.length < OUTPUT_CAP + 1_000, `a capped result (${r.text.length})`);
  assert.ok(r.text.includes('line 0 of the run log') && r.text.includes('THE FAILURE IS HERE'), 'the start and the end are shown');
  assert.match(r.text, /\[gh exited with 1\]/);
  const file = /is in (\S+): Read it/.exec(r.text)?.[1];
  assert.ok(file && file.startsWith(tmpdir()), `saved under the temp folder: ${file}`);
  const saved = readFileSync(file!, 'utf8');
  assert.ok(saved.startsWith(log) && saved.includes('[stderr]\nwarning: big'), 'the whole output, stderr included');
  // a short answer is handed back whole, with no file; a token in it is hidden
  answer({ stdout: 'token: gho_abcdefghijklmnopqrstuvwxyz0123\n', stderr: '', code: 0 });
  const short = await run(tools, { args: ['run', 'view', '123'] });
  assert.ok(!short.text.includes('gho_') && short.text.includes('[a GitHub token, hidden]') && !/is in \S+: Read it/.test(short.text));
  // the scout reads only its own folder, so its long output is saved there
  const folder = mkdtempSync(join(home, 'scout-'));
  answer({ stdout: log, code: 0 });
  const scout = await run(githubTools(h, { address: 'automation/1', role: 'scout', canAsk: false, filesIn: folder }), { args: ['api', 'search/repositories?q=mcp'] });
  assert.ok(/is in (\S+): Read it/.exec(scout.text)![1].startsWith(folder));
});

test("a write asks Owner; once he approves Nova runs exactly that command once and the step resumes with its output", async () => {
  const { h, calls, answer } = harness();
  const { tools, stepId } = step(h);
  const asked = await run(tools, { args: ['issue', 'comment', '7', '--body', "it's fixed in #8"] });
  assert.equal(calls.length, 0, 'nothing ran yet');
  const [a] = h.approvals.pending();
  const line = "gh issue comment -R owner/name 7 --body 'it'\\''s fixed in #8'";
  assert.deepEqual([a.tool, a.step_id, a.summary, JSON.parse(a.input)], [GITHUB_TOOL, stepId, line, { args: ['issue', 'comment', '7', '--body', "it's fixed in #8"], repo: 'owner/name' }], 'the card shows the exact command line');
  assert.equal(ghCommandLine(JSON.parse(a.input)), line);
  assert.match(asked.text, new RegExp(`approval \\(#${a.id}\\).*NOT run.*waiting_approval.*approval_id ${a.id}`));
  // the step stops to wait, as told
  h.store.updateStep(stepId, { status: 'waiting_approval' });
  answer({ stdout: 'https://github.com/owner/name/issues/7#issuecomment-1\n' });
  h.approvals.decide(a.id, true);
  await until(() => h.store.step(stepId)!.status === 'pending');
  assert.equal(calls.length, 1, 'Nova ran it, once');
  assert.deepEqual(calls[0].argv, ['issue', 'comment', '-R', 'owner/name', '7', '--body', "it's fixed in #8"], 'exactly the approved command');
  const msg = h.store.step(stepId)!.next_message!;
  assert.ok(msg.startsWith(`Owner approved #${a.id} and Nova ran it: \`${line}\``), msg);
  assert.ok(msg.includes('issuecomment-1'), 'with its output');
  assert.equal(h.approvals.get(a.id)!.used, 1);

  // an approval is used once: deciding again does nothing, Nova's handler won't run it twice, and asking again is a new approval
  assert.equal(h.approvals.decide(a.id, true), null);
  await h.github.decided(h.approvals.get(a.id)!);
  assert.equal(calls.length, 1, 'a second use of the approval is refused');
  const again = await run(tools, { args: ['issue', 'comment', '7', '--body', "it's fixed in #8"] });
  const [b] = h.approvals.pending();
  assert.ok(b && b.id !== a.id && again.text.includes(`#${b.id}`), 'the same write needs a new approval');
  assert.equal(calls.length, 1);

  // a rejection: nothing runs, and the step hears so
  h.store.updateStep(stepId, { status: 'waiting_approval' });
  h.approvals.decide(b.id, false);
  await until(() => h.store.step(stepId)!.status === 'pending');
  assert.equal(calls.length, 1, 'a rejected write never runs');
  assert.match(h.store.step(stepId)!.next_message!, new RegExp(`^Owner rejected #${b.id}: .*It did not run\\.`));
});

test('an approval decided while the step is still at work reaches it as soon as it stops to wait', async () => {
  const { h, calls } = harness();
  const { tools, jobId, stepId } = step(h);
  await run(tools, { args: ['run', 'rerun', '55', '--failed'] });
  const [a] = h.approvals.pending();
  h.approvals.decide(a.id, true);
  await until(() => calls.length === 1);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(h.store.step(stepId)!.status, 'running', 'it keeps working');
  await (h as any).handleReport(jobId, stepId, { sessionId: 'sess', text: '', structured: { status: 'waiting_approval', summary: 'waiting', checks: [], approval_id: a.id }, isError: false, usageLimited: false, costUsd: 0 });
  const s = h.store.step(stepId)!;
  assert.equal(s.status, 'pending');
  assert.ok(s.next_message!.startsWith(`Owner approved #${a.id} and Nova ran it`));
});

test("Nova's approved write comes back to Nova as mail, a rejected one says it did not run, and an old lead's or git watcher's tells no one", async () => {
  const { h, calls } = harness();
  const nova = githubTools(h, { address: 'nova', role: 'nova', canAsk: true });
  assert.match((await run(nova, { args: ['pr', 'checks', '3'], repo: 'owner/name' })).text, /^\$ gh pr checks -R owner\/name 3\nok/, 'reads run at once');
  const before = calls.length;
  const r = await run(nova, { args: ['pr', 'edit', '3', '--add-label', 'bug'], repo: 'owner/name' });
  assert.match(r.text, /approval/);
  const [a] = h.approvals.pending();
  h.approvals.decide(a.id, true);
  const answer = () => h.mail.unread('nova').filter(m => m.kind === 'approval');
  await until(() => answer().length > 0);
  const [m] = answer();
  assert.equal(calls.length, before + 1);
  assert.ok(m.body.startsWith(`Owner approved #${a.id} and Nova ran it: \`gh pr edit -R owner/name 3 --add-label bug\``), m.body);
  h.mail.markRead([m.id]);
  const r2 = await run(nova, { args: ['issue', 'close', '9'], repo: 'owner/name' });
  assert.match(r2.text, /approval/);
  const [c] = h.approvals.pending();
  const ran = calls.length;
  h.approvals.decide(c.id, false);
  await until(() => answer().length > 0);
  assert.match(answer()[0].body, /rejected .*It did not run/);
  assert.equal(calls.length, ran);

  // a lead's or a git watcher's approval, asked before they went and decided after: Nova runs it as asked, and tells no one
  for (const agent of ['demo/lead.personal', 'demo/watcher']) {
    const old = h.approvals.request({ agent, tool: GITHUB_TOOL, input: { args: ['pr', 'edit', '3', '--add-label', 'old'], repo: 'owner/name' }, reason: 'a write', jobId: null, stepId: null });
    h.approvals.decide(old.id, true);
    await new Promise(res => setTimeout(res, 50));
    assert.equal(h.mail.unread(agent).length, 0, agent);
  }
});
test("every agent that used gh in its shell has the tool, and Nova too: a task's expert, Nova, the scout", async () => {
  const { h } = harness();
  const names = (list: { name: string }[]) => list.map(t => t.name);
  assert.ok(names(step(h, 'expert').tools).includes('github'), 'expert');
  // Nova's own, whose writes wait for Owner as an expert's do
  const nova = novaTools(h, {} as any);
  assert.ok(names(nova).includes('github'), 'Nova');
  assert.match((await run(nova, { args: ['run', 'rerun', '1', '-R', 'owner/name'] })).text, /approval/);
  // the expert may ask; a role that can't may not
  const ask = async (role: string) => (await run(step(h, role).tools, { args: ['run', 'rerun', '1'] })).text;
  assert.match(await ask('expert'), /approval/);
  assert.match((await run(githubTools(h, { address: 'demo/scout', role: 'errand', canAsk: false, repo: 'owner/name', jobId: 1 }), { args: ['run', 'rerun', '1'] })).text, /can't request approvals/);

  // the scout, whose tool keeps its old limits
  const runs: any[] = [];
  h.automations.runAgent = async spec => { runs.push(spec); return { sessionId: 's', text: '', structured: { cards: [] }, isError: false, usageLimited: false, costUsd: 0 }; };
  const digest = h.automations.list().find(a => a.kind === 'digest')!;
  await h.automations.run(digest.id, 'manual' as any);
  assert.ok(names(runs[0].tools).includes('github'), 'the scout');
  assert.match((await run(runs[0].tools, { args: ['pr', 'view', '1'] })).text, /the scout only runs gh search and gh api reads/);
  assert.match((await run(runs[0].tools, { args: ['search', 'repos', 'mcp'] })).text, /^\$ gh search repos mcp/);
});
