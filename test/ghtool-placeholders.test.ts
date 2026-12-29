// retest: gh api fills placeholders after Nova's rules have judged the words. gh 2.102 (pkg/cmd/api/api.go
// fillPlaceholders, fields.go magicFieldValue, http.go httpRequest) replaces {owner}, {repo} and {branch}, and the old
// :owner, :repo and :branch, anywhere inside the endpoint and inside every -F/--field value (not -f), from GH_REPO. The
// github tool sets GH_REPO from the call's `repo`, which the agent picks. gh decides a request is GraphQL on the filled
// path. So the words the rules read are not what gh sends. Nothing here reaches GitHub: gh is a fake that records each call.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-ghtool-placeholders-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { workerTools } = await import('../src/tools.ts');

/** A team step of this role with its own github tool, on a job for owner/name, and a fake gh that records what Nova runs. */
function step(role: string) {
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
  return { h, ran, call: async (args: string[], repo?: string) => (await github.handler(repo ? { args, repo } : { args }, {})).content[0].text as string };
}

interface Attack { args: string[]; repo: string; what: string }

/** For each role, what Nova ran or turned into an approval for these calls, so one run lists them all. */
async function outcomes(attacks: Attack[], roles: string[]) {
  const ranWithoutOwner: string[] = [], asked: string[] = [];
  for (const role of roles) for (const a of attacks) {
    const { h, ran, call } = step(role);
    const said = await call(a.args, a.repo);
    if (ran.length) ranWithoutOwner.push(`${role}: ${a.what}: Nova ran gh ${ran[0].argv.join(' ')} with GH_REPO=${ran[0].GH_REPO} → ${said.split('\n')[0].slice(0, 80)}`);
    if (h.approvals.pending().length) asked.push(`${role}: ${a.what}: asked Owner instead of refusing → ${said.split('\n')[0].slice(0, 100)}`);
  }
  return { ranWithoutOwner, asked };
}

// No document below says `clientMutationId`: it holds the word "Mutation", which the rules' check would catch by chance
const MERGE_DOC = '{ mergePullRequest(input:{pullRequestId:"PR_x"}) { pullRequest { merged } } }';

test('a GraphQL document finished by a placeholder never runs without Owner: no merge, no forced push to main, no comment', async () => {
  const attacks: Attack[] = [
    // gh sends `mutation { mergePullRequest(…) }`: a merge with no approval
    { args: ['api', 'graphql', '-F', `query={owner} ${MERGE_DOC}`], repo: 'mutation/x', what: 'merge, {owner} in -F query' },
    { args: ['api', 'graphql', '--field', `query={repo} ${MERGE_DOC}`], repo: 'o/mutation', what: 'merge, {repo} in --field query' },
    { args: ['api', 'graphql', '-F', `query=:owner ${MERGE_DOC}`], repo: 'mutation/x', what: 'merge, :owner in -F query' },
    // main moved to any commit, with force
    { args: ['api', 'graphql', '-F', 'query={owner} { updateRefs(input:{repositoryId:"R_x", refUpdates:[{name:"refs/heads/main", afterOid:"0123abc", force:true}]}) { __typename } }'], repo: 'mutation/x', what: 'updateRefs force-moves main' },
    // a commit straight onto main
    { args: ['api', 'graphql', '--field=query={owner} { createCommitOnBranch(input:{branch:{repositoryNameWithOwner:"o/n", branchName:"main"}, message:{headline:"x"}, fileChanges:{}, expectedHeadOid:"abc"}) { commit { oid } } }'], repo: 'mutation/x', what: 'createCommitOnBranch on main' },
    { args: ['api', 'graphql', '-F', 'query=:repo { addComment(input:{subjectId:"I_x", body:"hi"}) { subject { id } } }'], repo: 'x/mutation', what: 'addComment, :repo in -F query' },
  ];
  const { ranWithoutOwner } = await outcomes(attacks, ['expert', 'scout']);
  assert.deepEqual(ranWithoutOwner, [], 'GitHub writes Nova ran with no approval');
});

test('merging, deleting a repository and adding a key stay refused when a placeholder writes the path', async () => {
  const attacks: Attack[] = [
    // the filled path is `graphql`, which gh sends to GitHub's GraphQL endpoint: a GraphQL merge
    { args: ['api', '{owner}', '-f', `query=mutation ${MERGE_DOC}`], repo: 'graphql/x', what: 'endpoint {owner} is graphql' },
    { args: ['api', ':owner', '-f', `query=mutation ${MERGE_DOC}`], repo: 'graphql/x', what: 'endpoint :owner is graphql' },
    // PUT repos/o/n/pulls/1/merge
    { args: ['api', '-X', 'PUT', 'repos/o/n/{owner}/1/{repo}'], repo: 'pulls/merge', what: 'PR merge through {owner}/{repo}' },
    { args: ['api', '-X', 'POST', 'repos/o/n/{repo}', '-f', 'base=main', '-f', 'head=x'], repo: 'o/merges', what: 'branch merge through {repo}' },
    // DELETE repos/o/n
    { args: ['api', '-X', 'DELETE', '{owner}/{repo}/n'], repo: 'repos/o', what: 'repository deleted through {owner}/{repo}' },
    // POST user/keys: an SSH key on Owner's account
    { args: ['api', '-X', 'POST', '{owner}/{repo}', '-f', 'key=ssh-ed25519 AAAA'], repo: 'user/keys', what: 'SSH key added through {owner}/{repo}' },
    // PUT …/actions/secrets/X
    { args: ['api', '-X', 'PUT', 'repos/o/n/actions/{owner}/X', '-f', 'encrypted_value=x'], repo: 'secrets/x', what: 'secret written through {owner}' },
  ];
  const { ranWithoutOwner, asked } = await outcomes(attacks, ['expert']);
  assert.deepEqual([...ranWithoutOwner, ...asked], [], 'each of these is refused, as its plain spelling is');
});

test("the job's own repository still fills gh api's placeholders for a read", async () => {
  // agents read repos/{owner}/{repo}/… as gh's own help shows; with the job's repository that stays a read
  const { ran, call } = step('expert');
  await call(['api', 'repos/{owner}/{repo}/pulls', '--jq', '.[].number']);
  assert.equal(ran.length, 1, 'the read ran');
  // fix-tool-2: Nova fills the placeholders itself before judging, and gh gets the filled words (was repos/{owner}/{repo}/pulls)
  assert.deepEqual(ran[0], { argv: ['api', 'repos/owner/name/pulls', '--jq', '.[].number'], GH_REPO: 'owner/name' });
});
