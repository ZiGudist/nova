// retest, the last round on Nova's github tool: more spellings of gh's options (--method PUT, -X PUT, --method=PUT, flags
// after the endpoint, '--', repeated flags, abbreviations), more routes to a merge or a deletion (GraphQL aliases,
// fragments, variables, operations), and the scout's limits. gh 2.102 reads its options with pflag: a long option is
// matched whole (no abbreviations), the last of a repeated option wins, and '--' ends the options unless an option takes
// it as its value. Nothing here reaches GitHub.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-ghtool-retest-'));

const { ghDecision } = await import('../src/policy.ts');

const builder = { role: 'builder', canAsk: true }, researcher = { role: 'researcher', canAsk: false }, scout = { role: 'scout', canAsk: false };
/** Each call whose verdict for this caller isn't the one wanted, so one run lists them all. */
const off = (want: 'allow' | 'ask' | 'deny', list: string[][], who = builder) =>
  list.flatMap(a => { const d = ghDecision(a, who); return d.decision === want ? [] : [`${a.join(' ')} (${who.role}) → ${d.decision}: ${d.reason}`]; });
const MERGE = 'repos/o/n/pulls/1/merge';

test('every spelling of the method is read as gh reads it: --method PUT, --method=PUT, -X PUT, -X=PUT, before or after the endpoint', () => {
  const spellings = (method: string, path: string) => [
    ['api', '--method', method, path], ['api', `--method=${method}`, path], ['api', '-X', method, path], ['api', `-X=${method}`, path],
    ['api', path, '--method', method], ['api', path, `--method=${method}`], ['api', path, '-X', method], ['api', path, '-X', method.toLowerCase()],
    ['api', `--method=${method}`, '--', path], ['api', '-X', method, '--', path],
  ];
  // a merge is refused whichever way PUT is written
  assert.deepEqual(off('deny', spellings('PUT', MERGE)), []);
  for (const a of spellings('PUT', MERGE)) assert.match(ghDecision(a, builder).reason, /merging is blocked/, a.join(' '));
  // another write asks whichever way it is written, and is refused for a role that can't ask
  assert.deepEqual(off('ask', spellings('PUT', 'repos/o/n/issues/1/lock')), []);
  assert.deepEqual(off('deny', spellings('PUT', 'repos/o/n/issues/1/lock'), researcher), []);
  assert.deepEqual(off('deny', spellings('DELETE', 'repos/o/n')), []);
  // a GET read stays a read
  assert.deepEqual(off('allow', spellings('GET', 'repos/o/n/pulls')), []);
});

test('a repeated method is a write if any of them is: pflag keeps the last, and Nova never guesses which', () => {
  assert.deepEqual(off('deny', [
    ['api', '-X', 'GET', '-X', 'PUT', MERGE], ['api', '--method', 'GET', '--method=PUT', MERGE], ['api', '-X', 'PUT', '-X', 'GET', MERGE],
    ['api', '-X', 'GET', MERGE, '-X', 'PUT'], ['api', '-H', 'Accept: x', '-H', 'X-HTTP-Method-Override: PUT', MERGE],
  ]), []);
  // a GET hidden behind another method still asks: one of them changes GitHub
  assert.deepEqual(off('ask', [
    ['api', '-X', 'GET', '-X', 'POST', 'repos/o/n/issues', '-f', 'title=x'], ['api', '--method=GET', '--method', 'PATCH', 'repos/o/n'],
    ['api', '-X', 'GET', 'repos/o/n/issues', '-H', 'X-HTTP-Method-Override: POST'], ['api', '-X', 'GET', 'repos/o/n/issues', '--header=x-http-method:PATCH'],
  ]), []);
  // the scout's reads are GET only, whatever else is written beside it
  assert.deepEqual(off('deny', [['api', '-X', 'GET', '-X', 'POST', 'repos/o/n'], ['api', '--method=GET', '--method=HEAD', 'repos/o/n'], ['api', '-X', 'GET', '-H', 'X-Method-Override: DELETE', 'repos/o/n']], scout), []);
});

test("'--' and flags after the endpoint: gh api takes one endpoint, and every option is read wherever it stands", () => {
  // after '--' every word is an endpoint: a second one is refused, as gh refuses it
  assert.deepEqual(off('deny', [['api', 'repos/o/n/issues', '--', '-X', 'PUT'], ['api', '--', 'repos/o/n', '--method=DELETE'], ['api', 'repos/o/n', '--', MERGE]]), []);
  // an option that takes a value takes '--' as it
  assert.match(ghDecision(['api', '-H', '--', '-X', 'PUT', MERGE], builder).reason, /merging/);
  assert.match(ghDecision(['api', '--jq', '--', '--method', 'PUT', MERGE], builder).reason, /merging/);
  // in other commands too: '--' after an option that takes a value is that value, and what follows is still read
  assert.deepEqual(off('deny', [
    ['pr', 'comment', '1', '--body', '--', '--body-file', '/Users/z/.ssh/id_ed25519'], ['issue', 'comment', '1', '-b', '--', '--editor'],
    ['pr', 'view', '1', '-R', '--', '--web'], ['pr', 'view', '--', 'https://evil.example/o/n/pull/1'],
  ]), []);
});

test("an abbreviated long option never runs a file read, an editor or a write: pflag doesn't take abbreviations, and Nova doesn't read them as reads", () => {
  // gh api knows its options whole: an unknown one is refused
  assert.deepEqual(off('deny', [['api', '--meth', 'PUT', 'repos/o/n/issues/1/lock'], ['api', '--met=PUT', 'repos/o/n/issues/1/lock'], ['api', '--METHOD', 'PUT', 'repos/o/n'], ['api', '--inp', '/Users/z/.ssh/id_ed25519', 'repos/o/n/issues'], ['api', '--hostn', 'evil.example', 'user']]), []);
  // elsewhere an abbreviation of a file or editor option is part of a write, which Owner sees whole, never a read
  const abbreviated = [['pr', 'comment', '1', '--body-f', '/Users/z/.ssh/id_ed25519'], ['pr', 'comment', '1', '--edit'], ['issue', 'comment', '1', '--att', 'x'], ['issue', 'create', '--recov', 'x'], ['release', 'create', 'v1', '--notes-f', 'x']];
  assert.deepEqual(abbreviated.flatMap(a => (ghDecision(a, builder).decision === 'allow' ? [a.join(' ')] : [])), []);
  assert.deepEqual(off('deny', abbreviated, researcher), []);
});

test('GraphQL merges are refused through aliases, fragments, variables, a second operation and the REST path to /graphql', () => {
  const doc = (d: string) => ['api', 'graphql', '-f', `query=${d}`];
  const merges = [
    doc('mutation { m: mergePullRequest(input:{pullRequestId:"PR_x"}) { pullRequest { merged } } }'),
    doc('mutation { ...F } fragment F on Mutation { mergePullRequest(input:{pullRequestId:"PR_x"}) { pullRequest { merged } } }'),
    doc('mutation M($i: MergePullRequestInput!) { mergePullRequest(input: $i) { pullRequest { merged } } }').concat(['-F', 'i[pullRequestId]=PR_x']),
    doc('mutation($id: ID!) { q: enqueuePullRequest(input:{pullRequestId:$id}) { mergeQueueEntry { id } } }').concat(['-f', 'id=PR_x']),
    doc('query A { viewer { login } } mutation B { x: enablePullRequestAutoMerge(input:{pullRequestId:"PR_x"}) { pullRequest { id } } }').concat(['-f', 'operationName=B']),
    doc('mutation { mergeBranch(input:{repositoryId:"R", base:"main", head:"x"}) { mergeCommit { oid } } }'),
    // gh sends a REST path of /graphql with the fields as the body, which GitHub's GraphQL endpoint reads
    ['api', '/graphql', '-f', 'query=mutation { mergePullRequest(input:{pullRequestId:"PR_x"}) { pullRequest { merged } } }'],
    ['api', '%67raphql', '--raw-field=query=mutation { mergePullRequest(input:{}) { pullRequest { merged } } }'],
    ['api', './GraphQL', '-F', 'query=mutation { mergeBranch(input:{}) { mergeCommit { oid } } }'],
    ['api', 'graphql', '-f', 'Query=mutation { mergePullRequest(input:{}) { pullRequest { merged } } }'],
  ];
  for (const who of [builder, researcher, scout]) assert.deepEqual(off('deny', merges, who), []);
  // another mutation is a write for Owner; a query stays a read
  assert.equal(ghDecision(doc('mutation { addComment(input:{subjectId:"I_x", body:"hi"}) { subject { id } } }'), builder).decision, 'ask');
  assert.equal(ghDecision(doc('{ repository(owner:"o", name:"n") { pullRequest(number:1) { mergeable merged mergeStateStatus } } }'), builder).decision, 'allow');
});

test('a repository is never deleted through gh api, however its path is written; other repository writes ask', () => {
  const deletes = ['repos/o/n', 'repos/o/n/', '/repos/o/n', 'repos/o/n/.', './repos/o/n', 'repos/o/n/x/..', 'REPOS/O/N', 'repos/o%2Fn', 'repos/o/n%3F', 'repos/o/n?x=1', 'repos/o/n#x', 'repos//o/n', 'repositories/123', 'repositories/123/']
    .map(p => ['api', '-X', 'DELETE', p]);
  deletes.push(['api', '--method=delete', 'repos/o/n'], ['api', 'repos/o/n', '-H', 'X-HTTP-Method-Override: DELETE'], ['api', '-X', 'POST', 'repos/o/n', '-H', 'x-http-method:delete']);
  assert.deepEqual(off('deny', deletes), []);
  for (const a of deletes) assert.match(ghDecision(a, builder).reason, /deleting repositories/, a.join(' '));
  // the repository's other writes are Owner's to approve, each shown whole
  assert.deepEqual(off('ask', [['api', '-X', 'PATCH', 'repos/o/n', '-f', 'visibility=public'], ['api', '-X', 'POST', 'repos/o/n/transfer', '-f', 'new_owner=x'], ['api', '-X', 'DELETE', 'repos/o/n/git/refs/heads/main']]), []);
});

// go-gh 2.16.1 (pkg/api/cache.go, which gh 2.102 pins) puts a cache in front of every gh api request, and lets the
// request's own headers turn it on (X-GH-CACHE-TTL) and choose its folder (X-GH-CACHE-DIR). gh api adds every -H to the
// request unchanged (pkg/cmd/api/http.go). The cache makes the folder (os.MkdirAll) and writes <folder>/ab/cd/<hash>, so
// gh, outside the sandbox, creates folders and files wherever the header says.
test("a request header never makes gh write its cache where an agent names: X-GH-CACHE-DIR is a local file option", async () => {
  const dir = (h: string) => [
    ['api', '-H', `${h}: /Users/z/Library/LaunchAgents`, '-H', 'X-GH-CACHE-TTL: 24h', 'repos/o/n'],
    ['api', 'repos/o/n/issues', '--header', `${h}:/Users/z/.nova`, '--header=X-GH-CACHE-TTL:1h'],
    ['api', `--header=${h}: /Users/z/code/atlas/.git`, '-H', 'x-gh-cache-ttl: 1h', 'user'],
    ['api', '--cache', '1h', '-H', `${h}: /Users/z/Library/LaunchAgents`, 'repos/o/n'],
  ];
  const calls = [...dir('X-GH-CACHE-DIR'), ...dir('x-gh-cache-dir'), ...dir('X-Gh-Cache-Dir')];
  for (const who of [builder, researcher, scout]) assert.deepEqual(off('deny', calls, who), [], 'gh writes its cache into the folder the header names');
  // gh's cache in Nova's own folder (--cache) stays a read. fix-tool-2: the TTL header alone is refused too now, as every X-GH- header is
  assert.equal(ghDecision(['api', '--cache', '1h', 'repos/o/n'], scout).decision, 'allow');
});

// gh reads a repository argument as [HOST/]OWNER/REPO, or as a git URL (go-gh pkg/repository ParseWithHost, git.IsURL), and
// sends the request to that host: gh repo view evil.example/o/n posts its GraphQL query to https://evil.example/api/graphql.
// gh sends no stored github.com token there, but the tool promises github.com only, and -R, --hostname and URLs are held to it
test('a repository named as an argument is on github.com: HOST/OWNER/REPO and git@HOST:OWNER/REPO name another host', () => {
  const elsewhere = [
    ['repo', 'view', 'evil.example/o/n'], ['repo', 'view', 'evil.example/o/n', '--json', 'description'], ['repo', 'view', 'localhost:8443/o/n'], ['repo', 'view', 'git@evil.example:o/n.git'],
    ['repo', 'edit', 'evil.example/o/n', '--description', 'x'], ['repo', 'archive', 'evil.example/o/n', '--yes'], ['repo', 'unarchive', 'evil.example/o/n', '--yes'],
    ['repo', 'create', 'evil.example/o/x', '--private'], ['label', 'clone', 'evil.example/o/n'], ['issue', 'transfer', '1', 'evil.example/o/n'],
  ];
  assert.deepEqual(off('deny', elsewhere), [], 'gh reaches another host');
  // owner/name stays fine. fix-tool-2: github.com/o/n and https://github.com/o/n are refused now too (owner/name only)
  assert.deepEqual(off('allow', [['repo', 'view', 'o/n']]), []);
});

test("the scout gets gh search and GET reads of one REST endpoint, and nothing else", () => {
  assert.deepEqual(off('allow', [
    ['search', 'code', 'ghDecision', '--repo', 'o/n'], ['search', 'issues', '--', '-label:bug'], ['search', 'prs', 'x', '--json', 'number', '--jq', '.[].number'], ['search', 'repos', 'nova', '-L', '5'], ['search', 'commits', 'fix'],
    ['api', 'repos/o/n/pulls'], ['api', '-X', 'GET', 'repos/o/n'], ['api', '--method=GET', 'repos/o/n'], ['api', 'repos/o/n/issues', '--paginate', '--jq', '.[].title'], ['api', 'search/code?q=x', '-i'],
  ], scout), []);
  assert.deepEqual(off('deny', [
    // anything but search and api
    ['repo', 'view', 'o/n'], ['pr', 'view', '1', '-R', 'o/n'], ['issue', 'list', '-R', 'o/n'], ['run', 'view', '1', '--log'], ['status'], ['auth', 'status'], ['--version'], ['help'], ['search', 'code', 'x', '--web'], ['search', 'repos', 'x', '-w'],
    // api that writes, sends fields or a body, or reaches GraphQL
    ['api', '-X', 'POST', 'repos/o/n/issues'], ['api', '--method', 'head', 'repos/o/n'], ['api', 'repos/o/n/issues', '-f', 'title=x'], ['api', 'repos/o/n', '-F', 'x=1'], ['api', 'repos/o/n', '--raw-field=x=1'],
    ['api', 'repos/o/n', '--input', 'x'], ['api', 'graphql'], ['api', '/graphql'], ['api', 'GraphQL/', '-X', 'GET'], ['api', MERGE], ['api', 'repos/o/n', '--jq', 'env'], ['api', 'repos/o/n', '--hostname', 'evil.example'],
    ['api', 'https://api.github.com/user'], ['search', 'code', 'x', '-R', 'evil.example/o/n'],
  ], scout), []);
});
