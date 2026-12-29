// fix-tool: the github tool reads gh's arguments the way gh (pflag, gh 2.102) reads them, refuses what makes gh touch
// this Mac's files or start a program, refuses merges by every route, and runs gh where no agent can steer it.
// Nothing here reaches GitHub.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-ghtool-reading-'));

const { ghDecision, scoutGh } = await import('../src/policy.ts');
const { GH_PATH, ghEnv } = await import('../src/github.ts');

const builder = { role: 'builder', canAsk: true };
const scout = { role: 'scout', canAsk: false };
const judge = (args: string[], who = builder) => ghDecision(args, who);
/** Each call whose verdict isn't the one expected, so one run lists them all. */
const off = (want: string, list: string[][], who = builder) => list.flatMap(a => { const d = judge(a, who); return d.decision === want ? [] : [`${a.join(' ')} → ${d.decision}: ${d.reason}`]; });

test('a short option with its value in the same word is read as gh reads it: -X=PUT is a PUT, and only R, L, X and F take one', () => {
  // the method -X carries is the one judged
  assert.match(judge(['api', '-X=PUT', 'repos/o/n/pulls/1/merge']).reason, /merging/);
  assert.equal(judge(['api', '-X=PUT', 'repos/o/n/pulls/1/merge']).decision, 'deny');
  assert.equal(judge(['api', '-X=PUT', 'repos/o/n/issues/1/lock']).decision, 'ask');
  assert.match(judge(['api', '-X=PUT', 'repos/o/n/issues/1/lock']).reason, /PUT repos\/o\/n\/issues\/1\/lock/);
  assert.equal(judge(['api', '-X=DELETE', 'repos/o/n']).decision, 'deny');
  assert.deepEqual(off('allow', [['api', '-X=GET', 'repos/o/n'], ['pr', 'list', '-L5'], ['pr', 'list', '-L=5'], ['pr', 'view', '1', '-R=o/n'], ['pr', 'view', '1', '-Ro/n']]), []);
  // every other bundle is refused, with the way to write it
  const bundles = [['api', '-XPUT', 'repos/o/n/issues/1'], ['pr', 'view', '1', '-w=true'], ['api', 'repos/o/n', '-i=false'], ['api', '-iX=PUT', 'x'], ['pr', 'view', '1', '-ab'], ['api', '-q.x', 'user'], ['pr', 'view', '1', '-Rabc']];
  assert.deepEqual(off('deny', bundles), []);
  for (const a of bundles) assert.match(judge(a).reason, /write each option on its own, like -X PUT/, a.join(' '));
  // the scout's reader is the same one
  for (const a of [['api', '-iX=PUT', 'repos/o/n'], ['api', '-XGET', 'repos/o/n']]) assert.equal(scoutGh(a).decision, 'deny', a.join(' '));
  assert.equal(scoutGh(['api', '-X=GET', 'repos/o/n']).decision, 'allow');
});

test("an option's value is its value: a body starting with '-' is text, and --help there is no help", () => {
  // gh takes the next word as --body's value whatever it is: the comment is posted, so it asks
  assert.deepEqual(off('ask', [
    ['pr', 'comment', '1', '--body', '--help'], ['pr', 'review', '1', '--approve', '--body', '--help'], ['pr', 'close', '1', '-c', '--help'],
    ['issue', 'comment', '1', '--body', '- item one\n- item two'], ['issue', 'create', '--title', '- x', '--body', '-y'],
    // -h is --homepage in gh repo create and edit
    ['repo', 'edit', 'o/n', '-h', 'x.example'], ['repo', 'create', 'o/x', '--public', '-h', 'x.example'],
    // after --, --help is an argument, not help
    ['pr', 'comment', '1', '-b', 'x', '--', 'y', '--help'],
  ]), []);
  // a real --help prints help and runs nothing
  assert.deepEqual(off('allow', [['issue', 'create', '--help'], ['pr', 'close', '1', '-c', 'x', '--help'], ['pr', '--help'], ['issue', 'create', '-h']]), []);
  // `--` ends gh's options only when no option before it takes it as its value
  assert.match(judge(['pr', 'comment', '1', '--body', '--', '--web']).reason, /browser/);
  assert.match(judge(['pr', 'comment', '1', '-b', '--', '--web']).reason, /browser/);
  assert.equal(judge(['search', 'issues', '--', '-label:bug']).decision, 'allow');
  assert.equal(judge(['pr', 'list', '--search', '-label:wip']).decision, 'allow');
  assert.match(judge(['api', '--jq', '--', '-X', 'PUT', 'repos/o/n/pulls/1/merge']).reason, /merging/);
  assert.equal(judge(['api', '--', 'repos/o/n/pulls']).decision, 'allow');
  // gh api has a fixed set of options; one it doesn't have runs nothing
  assert.match(judge(['api', '--foo', 'repos/o/n']).reason, /no option --foo/);
});

test('options that read or write files here or start a program are refused in every command, from one list; their letters keep other meanings elsewhere', () => {
  assert.deepEqual(off('deny', [
    ['issue', 'comment', '1', '-e'], ['pr', 'comment', '1', '--editor'], ['repo', 'read-file', 'x', '-o', 'y'], ['repo', 'read-file', 'x', '--output=y'],
    ['issue', 'create', '--recover', 'x'], ['pr', 'edit', '1', '--attach=x.png'], ['issue', 'develop', '1', '--worktree', '/tmp/w'], ['issue', 'develop', '1', '-c'],
    ['pr', 'review', '1', '-F', 'x'], ['release', 'edit', 'v1', '-F', 'n.md'], ['pr', 'view', '1', '-w'], ['issue', 'list', '--web'], ['repo', 'create', 'o/x', '--source', '.'],
    ['api', 'graphql', '-F', 'query=@q.graphql'], ['workflow', 'run', 'ci.yml', '--field=x=@/etc/hosts'],
  ]), []);
  // -e is --exclude or --event, -o --org, -O --order, -w --workflow, --source a filter: reads
  assert.deepEqual(off('allow', [
    ['pr', 'diff', '1', '-e', '*.lock'], ['status', '-e', 'o/n'], ['run', 'list', '-e', 'push'], ['run', 'list', '-w', 'ci.yml'], ['ruleset', 'list', '-o', 'org'],
    ['release', 'list', '-O', 'asc'], ['cache', 'list', '-O', 'desc'], ['repo', 'list', '--source'], ['pr', 'view', '1', '-c'],
  ]), []);
});

test('merging is refused by every route, a repository is never deleted through the API, and GraphQL hides neither', () => {
  const merges = [
    // REST, after the path is read as GitHub routes it, with any method and any prefix
    ['api', 'repos/o/n/pulls/1/merge'], ['api', '-X', 'GET', 'repositories/1/pulls/1/merge'], ['api', '-X', 'PUT', 'repos/o/n/pulls/1/merge%2F'], ['api', '-X', 'PUT', 'repos/o/n/pulls/1/x/../merge'],
    ['api', '-X', 'PUT', 'repos/o/n/pulls/1/merge?x=1'], ['api', '-X', 'PUT', 'repos/o/n/pulls/1/merge.json'], ['api', '-X', 'PUT', 'repos/o/n/pulls%2F1%2Fmerge'], ['api', '-X', 'PUT', 'repos%252Fo/n/pulls/1/merge'],
    ['api', '-X', 'PUT', 'repos/o/n/pulls/1/merge\\'], ['api', '-X', 'PUT', '/repos//o/n/pulls/1//merge/'], ['api', '-X', 'POST', 'repos/o/n/merge-upstream', '-f', 'branch=main'], ['api', 'repos/o/n/merges', '-f', 'base=main'],
    // GraphQL, wherever GitHub serves it, by any mutation that names a merge
    ['api', '/graphql', '-f', 'query=mutation{mergePullRequest(input:{}){clientMutationId}}'], ['api', 'GraphQL/', '-f', 'query=mutation { x: MergeBranch(input:{}) { y } }'],
    ['api', 'graphql', '-F', 'query=mutation { enablePullRequestAutoMerge(input:{}) { clientMutationId } }'], ['api', 'graphql', '--raw-field=query=mutation { enqueuePullRequest(input:{}) { clientMutationId } }'],
    ['api', '-X', 'POST', 'graphql', '-f', 'query=mutation { dequeuePullRequest(input:{}) { a } enqueuePullRequest(input:{}) { b } }'],
  ];
  assert.deepEqual(off('deny', merges), []);
  for (const a of merges) assert.match(judge(a).reason, /merging is blocked/, a.join(' '));
  // the scout too
  assert.match(scoutGh(['api', 'repos/o/n/pulls/1/merge']).reason, /merging/);
  // a document in the endpoint isn't read: refused
  assert.equal(judge(['api', 'graphql?query=mutation{x}']).decision, 'deny');
  // deleting the repository, by -X or a method-override header, by name or id
  const deletes = [['api', '-X', 'DELETE', 'repositories/123'], ['api', '-X', 'delete', '/repos/o/n/'], ['api', '-H', 'X-HTTP-Method-Override: DELETE', 'repos/o/n'], ['api', '--method=DELETE', 'repos/o/n%2F']];
  assert.deepEqual(off('deny', deletes), []);
  for (const a of deletes) assert.match(judge(a).reason, /deleting repositories/, a.join(' '));
  // text passed as a variable is no part of the document; reading a pull request's mergeable state is a read
  assert.equal(judge(['api', 'graphql', '-f', 'query=mutation($b: String!) { addComment(input:{subjectId:"x", body:$b}) { clientMutationId } }', '-f', 'b=will merge']).decision, 'ask');
  assert.equal(judge(['api', 'graphql', '-f', 'query={ repository(owner:"o",name:"n") { pullRequest(number:1) { mergeable merged } } }']).decision, 'allow');
  // the scout never reaches GraphQL, a method-override header or HEAD
  for (const a of [['api', '/graphql'], ['api', 'GRAPHQL'], ['api', '-H', 'X-HTTP-Method-Override: DELETE', 'repos/o/n'], ['api', 'repos/o/n', '-X', 'HEAD']]) assert.equal(judge(a, scout).decision, 'deny', a.join(' '));
});

test("gh runs with a fixed PATH, editors and browser that do nothing, and its cache and state in Nova's own folder", () => {
  const home = '/Users/z';
  const env = ghEnv('/Users/z/.nova', { HOME: home, PATH: `${home}/Library/pnpm:${home}/.local/bin:/usr/local/bin:/usr/bin`, XDG_CONFIG_HOME: '/tmp/x', XDG_CACHE_HOME: `${home}/.cache` });
  assert.equal(env.PATH, '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(env.PATH, GH_PATH);
  for (const k of ['GH_BROWSER', 'BROWSER', 'GH_EDITOR', 'EDITOR', 'VISUAL']) assert.equal(env[k], '/usr/bin/false', k);
  for (const k of ['GH_PAGER', 'PAGER']) assert.equal(env[k], '/bin/cat', k);
  // the cache, state and data are Nova's, whatever Nova's environment said; gh's config, and its login, stay at ~/.config/gh
  assert.deepEqual([env.XDG_CACHE_HOME, env.XDG_STATE_HOME, env.XDG_DATA_HOME], ['/Users/z/.nova/github/cache', '/Users/z/.nova/github/state', '/Users/z/.nova/github/data']);
  assert.equal(env.XDG_CONFIG_HOME, undefined);
  assert.equal(env.GH_CONFIG_DIR, undefined);
  // Nova's own run names its folder
  assert.equal(ghEnv('/n', { HOME: home }, '/n/github').XDG_CACHE_HOME, '/n/github/cache');
});
