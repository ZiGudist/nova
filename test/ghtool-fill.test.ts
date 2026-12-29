// fix-tool-2: Nova fills gh api's placeholders itself before judging (gh 2.102 fills {owner}, {repo}, {branch} and :owner,
// :repo, :branch in the endpoint and in every -F value, never -f), every repository is a plain owner/name, and gh's own
// X-GH- headers are refused. Nothing here reaches GitHub: gh is a fake that records each call.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-ghtool-fill-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { GH_REPO, GITHUB_ONLY, ghDecision, ghFill } = await import('../src/policy.ts');
const { GITHUB_TOOL, ghCommandLine } = await import('../src/github.ts');
const { workerTools } = await import('../src/tools.ts');

const builder = { role: 'expert', canAsk: true }, researcher = { role: 'researcher', canAsk: false }, scout = { role: 'scout', canAsk: false };
/** Each call whose verdict for this caller isn't the one wanted, so one run lists them all. */
const off = (want: 'allow' | 'ask' | 'deny', list: string[][], who = builder) =>
  list.flatMap(a => { const d = ghDecision(a, who); return d.decision === want ? [] : [`${a.join(' ')} (${who.role}) → ${d.decision}: ${d.reason}`]; });
const filled = (args: string[], repo: string | null = 'o/n') => { const f = ghFill(args, repo); return 'args' in f ? f.args : `refused: ${f.refused}`; };

/** A team step with its own github tool on a job for owner/name, and a fake gh that records what Nova runs. */
function step(role = 'expert') {
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: home, repo: 'owner/name', accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {}; // no real agents in tests
  const ran: { argv: string[]; GH_REPO?: string }[] = [];
  h.publicGate.refuseWrite = async () => null; // what these judge is the rules: the gate's own tests judge its words (test/public-gate.test.ts)
  h.github.runner = async (argv, o) => { ran.push({ argv, GH_REPO: o.env.GH_REPO }); return { code: 0, stdout: 'ok\n', stderr: '', timedOut: false }; };
  const jobId = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 't', brief: { goal: 'g', done_when: ['d'] }, kind: 'team', repo: 'owner/name' });
  h.store.addStep(jobId, { key: 'build', title: 'b', role, brief: 'x' });
  const s = h.store.steps(jobId)[0];
  h.store.updateStep(s.id, { status: 'running', session_id: 'sess' });
  const tools = workerTools(h, { address: `demo/job${jobId}/build`, jobId, stepId: s.id, role, canAsk: h.role(role).canAsk });
  const github: any = tools.find((t: any) => t.name === 'github')!;
  const call = async (args: string[], repo?: string) => { const r = await github.handler(repo ? { args, repo } : { args }, {}); return { text: r.content[0].text as string, error: !!r.isError }; };
  return { h, ran, call, jobId, stepId: s.id };
}

test('Nova fills gh api placeholders where gh 2.102 does: the endpoint and every -F value, in each way -F is written', () => {
  assert.deepEqual(filled(['api', 'repos/{owner}/{repo}/pulls']), ['api', 'repos/o/n/pulls']);
  assert.deepEqual(filled(['api', 'repos/:owner/:repo/pulls?state=all']), ['api', 'repos/o/n/pulls?state=all']);
  assert.deepEqual(filled(['api', '--', ':owner/x']), ['api', '--', 'o/x'], "the endpoint after '--'");
  // -F as its own word, --field, --field=, -Fk=v and -F=k=v: only the value, after the first '=', is filled
  assert.deepEqual(filled(['api', 'graphql', '-F', 'q={owner}', '--field', 'r=:repo', '--field=s={repo}', '-Ft={owner}', '-F=u=:owner']),
    ['api', 'graphql', '-F', 'q=o', '--field', 'r=n', '--field=s=n', '-Ft=o', '-F=u=o']);
  assert.deepEqual(filled(['api', 'graphql', '-F', '{owner}={repo}', '-F', 'a=b={owner}']), ['api', 'graphql', '-F', '{owner}=n', '-F', 'a=b=o'], "never the key, which gh doesn't fill");
  // gh sends -f values, --jq, headers and other words as they are written, and so does Nova
  const asWritten = ['api', 'repos/o/n/issues', '-f', 'title={owner}', '--raw-field', 'body=:repo', '--jq', '.[] | {owner: .user}', '-H', 'X-Note: {repo}'];
  assert.deepEqual(filled(asWritten), asWritten);
  // other names, other cases and longer words are no placeholders
  assert.deepEqual(filled(['api', 'repos/{Owner}/{foo}/:owners/:repo_x']), ['api', 'repos/{Owner}/{foo}/:owners/:repo_x']);
  // nothing but gh api fills anything
  assert.deepEqual(filled(['pr', 'comment', '1', '--body', '{owner}/{repo}']), ['pr', 'comment', '1', '--body', '{owner}/{repo}']);
  // {branch} needs a checkout; {owner} and {repo} need a repository
  assert.match(String(filled(['api', 'repos/o/n/branches/{branch}'])), /^refused: \{branch\}/);
  assert.match(String(filled(['api', 'graphql', '-F', 'b=:branch'])), /^refused: \{branch\}/);
  assert.match(String(filled(['api', 'repos/{owner}/x'], null)), /^refused: .*name it with repo/);
});

test('ghDecision judges the words gh sends: any placeholder gh would still fill is refused, for every role', () => {
  const left = [
    ['api', 'repos/{owner}/{repo}/pulls'], ['api', ':owner'], ['api', 'repos/o/n/branches/{branch}'], ['api', 'graphql', '-F', 'query={owner} { viewer { login } }'],
    ['api', 'graphql', '--field=query=:repo { viewer { login } }'], ['api', 'repos/o/n', '-X', 'GET', '-Fx=:branch'],
  ];
  for (const who of [builder, researcher, scout]) assert.deepEqual(off('deny', left, who), []);
  assert.match(ghDecision(left[0], builder).reason, /gh api would fill \{owner\} itself/);
  // a fill that makes another placeholder (:{owner} with owner 'repo') leaves one for gh: refused, never filled twice
  const twice = ghFill(['api', 'repos/x/:{owner}'], 'repo/y');
  assert.ok('args' in twice);
  assert.deepEqual(twice.args, ['api', 'repos/x/:repo']);
  assert.equal(ghDecision(twice.args, builder).decision, 'deny');
  // where gh fills nothing, braces are text: -f values, jq, headers, another name
  assert.deepEqual(off('allow', [['api', 'graphql', '-f', 'query={ viewer { login } }'], ['api', 'repos/o/n', '--jq', '{owner: .owner.login}'], ['api', 'repos/o/n/issues', '-X', 'GET', '-f', 'q={repo}'], ['api', 'repos/o/n/{foo}']]), []);
});

test("through the tool: Nova fills from the call's repository, Owner's card and gh get the filled words, and a decided approval runs exactly them", async () => {
  const { h, ran, call, stepId } = step();
  // a write: the approval holds the filled words, and the card shows them
  const asked = await call(['api', '-X', 'POST', 'repos/{owner}/{repo}/issues', '-f', 'title=x'], 'mine/tool');
  assert.equal(ran.length, 0);
  const [a] = h.approvals.pending();
  assert.ok(a, asked.text);
  assert.deepEqual(JSON.parse(a.input), { args: ['api', '-X', 'POST', 'repos/mine/tool/issues', '-f', 'title=x'], repo: 'mine/tool' });
  assert.equal(a.summary, 'GH_REPO=mine/tool gh api -X POST repos/mine/tool/issues -f title=x');
  h.store.updateStep(stepId, { status: 'waiting_approval' });
  h.approvals.decide(a.id, true);
  for (let i = 0; i < 200 && !ran.length; i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(ran, [{ argv: ['api', '-X', 'POST', 'repos/mine/tool/issues', '-f', 'title=x'], GH_REPO: 'mine/tool' }]);

  // an approval asked before Nova filled (an older one) is filled from its own repository when it runs
  const old = h.approvals.request({ agent: 'demo/lead.personal', tool: GITHUB_TOOL, input: { args: ['api', '-X', 'POST', 'repos/{owner}/{repo}/labels', '-f', 'name=x'], repo: 'mine/tool' }, reason: 'r', summary: 's' });
  h.approvals.decide(old.id, true);
  for (let i = 0; i < 200 && ran.length < 2; i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(ran[1], { argv: ['api', '-X', 'POST', 'repos/mine/tool/labels', '-f', 'name=x'], GH_REPO: 'mine/tool' });

  // refused before anything runs or asks: {branch}, and a repository that isn't owner/name
  for (const [args, repo, why] of [[['api', 'repos/{owner}/{repo}/branches/{branch}'], undefined, /\{branch\}/], [['api', 'repos/{owner}/{repo}'], 'github.com/o/n', /github\.com only: write the repository as owner\/name/]] as const) {
    const r = await call([...args], repo);
    assert.equal(r.error, true);
    assert.match(r.text, why);
  }
  assert.equal(ran.length, 2);
  assert.equal(h.approvals.pending().length, 0);
});

test('a repository is a plain owner/name in GitHub\'s grammar, wherever it is named', () => {
  for (const r of ['o/n', 'owner/nova', 'a-b/c_d.e', 'o/.github', 'o1/-x']) assert.ok(GH_REPO.test(r), r);
  for (const r of ['github.com/o/n', 'evil.example/o/n', 'https://github.com/o/n', 'git@github.com:o/n', 'ssh://git@github.com/o/n', 'o', 'o/n/x', '-o/n', 'o_x/n', 'o.x/n', 'o/.', 'o/..', 'o/n ', 'o/n\n', 'o:1/n', 'o/n@x']) assert.ok(!GH_REPO.test(r), r);
  assert.equal(GITHUB_ONLY, 'github.com only: write the repository as owner/name');
  // -R and --repo, a template, a branch's repository, and the operands that are repositories
  const elsewhere = [
    ['pr', 'list', '-R', 'github.com/o/n'], ['issue', 'list', '--repo=https://github.com/o/n'], ['search', 'code', 'x', '-R', 'git@evil.example:o/n'],
    ['repo', 'create', 'o/x', '--template', 'evil.example/o/t'], ['repo', 'create', 'o/x', '-p', 'evil.example/o/t'], ['repo', 'create', 'o/x', '--template=evil.example/o/t'],
    ['issue', 'develop', '1', '--branch-repo', 'evil.example/o/n'], ['issue', 'develop', '1', '--branch-repo=git@evil.example:o/n'],
    ['repo', 'view', '--', 'evil.example/o/n'], ['repo', 'view', '--json', 'name', 'evil.example/o/n'], ['repo', 'new', 'evil.example/o/x'],
    ['repo', 'edit', '--visibility', 'public', 'evil.example/o/n'], ['label', 'clone', '-R', 'o/n', 'evil.example/o/n'], ['issue', 'transfer', '1', 'https://github.com/o/n'],
  ];
  assert.deepEqual(off('deny', elsewhere), []);
  for (const a of elsewhere) assert.match(ghDecision(a, builder).reason, /^github\.com only: write the repository as owner\/name/, a.join(' '));
  // an option's value is never read as the repository, and an issue's URL is no repository
  assert.deepEqual(off('allow', [['repo', 'view', 'o/n', '--json', 'name', '-q', '.name'], ['repo', 'view', '-b', 'dev', 'o/n'], ['repo', 'view', 'o/n', '-t', '{{.name}}']]), []);
  assert.deepEqual(off('ask', [
    ['repo', 'edit', 'o/n', '--visibility', 'public', '--accept-visibility-change-consequences'], ['repo', 'edit', 'o/n', '--add-topic', 'a', '-d', 'a/b c'],
    ['repo', 'create', 'o/x', '--private', '-d', 'evil.example/x', '--template', 'o/t'], ['issue', 'transfer', '12', 'o/n'], ['issue', 'transfer', 'https://github.com/o/n/issues/1', 'p/q'],
    ['label', 'clone', 'o/n', '-R', 'p/q', '--force'], ['issue', 'develop', '1', '--branch-repo', 'o/n'], ['repo', 'archive', 'o/n', '--yes'],
  ]), []);
});

test("gh's own X-GH- headers are refused however they are written; GitHub's headers still read", () => {
  const own = [
    ['api', '-H', ' X-GH-CACHE-DIR: /tmp/x', 'user'], ['api', '-H', 'x-gh-cache-ttl:1h', 'user'], ['api', 'user', '--header=X-Gh-Anything: y'], ['api', 'user', '--header', 'X-GH-CACHE-DIR'],
    ['api', '-X', 'GET', 'repos/o/n', '-H', 'Accept: x', '-H', 'X-GH-CACHE-TTL: 0'],
  ];
  for (const who of [builder, researcher, scout]) assert.deepEqual(off('deny', own, who), []);
  assert.match(ghDecision(own[0], builder).reason, /X-GH- headers are gh's own/);
  assert.deepEqual(off('allow', [['api', 'repos/o/n', '-H', 'Accept: application/vnd.github.raw'], ['api', 'repos/o/n', '-H', 'X-GitHub-Api-Version: 2022-11-28']], scout), []);
});

test("the job's repository fills a read that runs, and the result shows the words gh got", async () => {
  const { ran, call } = step('expert');
  const r = await call(['api', 'repos/:owner/:repo/actions/runs', '--jq', '.workflow_runs[].id']);
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /^\$ GH_REPO=owner\/name gh api repos\/owner\/name\/actions\/runs /);
  assert.deepEqual(ran[0].argv, ['api', 'repos/owner/name/actions/runs', '--jq', '.workflow_runs[].id']);
});
