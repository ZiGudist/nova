// What keeps CI safe on a public repository, where anyone can propose a change to it: .github/workflows/ci.yml runs only
// here, holds no power it doesn't need, names no secret and runs no code that isn't pinned. Reads the file as text, since
// the repository has no YAML package and needs none for this.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { DEFAULT_REPO } = await import('../src/releases.ts');
const { isProtected } = await import('../src/improve.ts');
const { readChecks } = await import('../src/pulls.ts');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CI = () => readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

/** What ci.yml must never become: run somewhere else, hold more power, name a secret, or run code that isn't pinned. */
function ciFaults(yml: string): string[] {
  const faults: string[] = [];
  const fault = (ok: boolean, what: string) => { if (!ok) faults.push(what); };
  fault(/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n(?! )/m.test(yml), 'runs on a push to main and on pull requests');
  fault(!/pull_request_target|workflow_run/i.test(yml), 'no pull_request_target');
  fault(!/\bsecrets?\b|GITHUB_TOKEN|github\.token/i.test(yml), 'names no secret');
  fault(/^permissions:\n {2}contents: read\n(?! )/m.test(yml), 'permissions are contents: read');
  fault((yml.match(/permissions:/g) ?? []).length === 1 && !/\bwrite\b|write-all/.test(yml), 'and nothing widens them');
  const after = yml.slice(yml.search(/^jobs:$/m) + 'jobs:'.length).split('\n');
  const jobs = new Map<string, string[]>();
  let job = '';
  for (const line of after) {
    const m = /^ {2}([\w-]+):\s*$/.exec(line);
    if (m) { job = m[1]; jobs.set(job, []); } else if (job) jobs.get(job)!.push(line);
  }
  fault(jobs.size > 0, 'has jobs');
  for (const [name, lines] of jobs) fault(lines.includes(`    if: github.repository == '${DEFAULT_REPO}'`), `${name} runs only on the public repository`);
  const uses = yml.split('\n').filter(l => /\buses:/.test(l));
  fault(uses.length > 0, 'uses actions');
  for (const u of uses) fault(/^\s*(- )?uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40}( +# .*)?$/.test(u), `${u.trim()} is pinned to a full commit`);
  fault(/^ +runs-on: macos-latest$/m.test(yml), 'on macos-latest');
  fault(/^ +node-version: 24$/m.test(yml), 'on Node 24');
  fault(/^ +persist-credentials: false$/m.test(yml), "with no token left in the checkout for a pull request's code to read");
  fault(JSON.stringify([...yml.matchAll(/^\s*- run: (.+)$/gm)].map(m => m[1])) === JSON.stringify(['npm ci', 'npm run typecheck', 'npm test', 'node tools/leak-scan.mjs']), 'its 4 commands, in order');
  return faults;
}

test('ci.yml runs only on the public repo, has contents: read, names no secret, has no pull_request_target, and pins each uses: to a 40-character commit', () => {
  const yml = CI();
  assert.deepEqual(ciFaults(yml), []);
  // the reading above catches each way ci.yml could go wrong
  for (const [what, change] of [
    ['no job-level if', y => y.replace(/^ +if: .*\n/m, '')],
    ['another repository', y => y.replace(DEFAULT_REPO, 'someone/else')],
    ['a test that always passes', y => y.replace(/^( +if: ).*$/m, '$1true')],
    ['a second job with no if', y => `${y}  other:\n    runs-on: macos-latest\n    steps:\n      - run: echo hi\n`],
    ['write permission', y => y.replace('contents: read', 'contents: write')],
    ['no permissions', y => y.replace(/^permissions:\n.*\n/m, '')],
    ['a wider job', y => y.replace(/^( +runs-on: .*)$/m, '$1\n    permissions: write-all')],
    ['a secret', y => `${y}      - run: echo \${{ secrets.TOKEN }}\n`],
    ['the token', y => `${y}      - run: echo \${{ github.token }}\n`],
    ['pull_request_target', y => y.replace('  pull_request:', '  pull_request_target:')],
    ['a run on every branch', y => y.replace('    branches: [main]\n', '')],
    ['a tag for a pin', y => y.replace(/@[0-9a-f]{40}/, '@v7')],
    ['a short commit', y => y.replace(/@([0-9a-f]{7})[0-9a-f]{33}/, '@$1')],
    ['an extra step with no pin', y => `${y}      - uses: someone/thing@main\n`],
    ['a token left in the checkout', y => y.replace('persist-credentials: false', 'persist-credentials: true')],
    ['another command', y => y.replace('npm test', 'npm test || true')],
  ] as [string, (y: string) => string][]) {
    const changed = change(yml);
    assert.notEqual(changed, yml, what);
    assert.ok(ciFaults(changed).length > 0, what);
  }
});

test("package.json and CI name the repository Nova updates from, and npm still can't publish it", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true);
  assert.equal(pkg.repository.url, `git+https://github.com/${DEFAULT_REPO}.git`);
  assert.ok(CI().includes(`'${DEFAULT_REPO}'`));
});

test('CI and the tools are safety code: no check on itself merges a change to them alone', () => {
  for (const f of ['.github/workflows/ci.yml', 'tools/leak-scan.mjs']) assert.ok(isProtected(f), f);
});

test("checks that were all skipped are no CI: a job-level if that doesn't match reads as nothing tested, never as green", () => {
  const skipped = { state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SKIPPED' }] } };
  const read = readChecks(skipped);
  assert.deepEqual([read.checks, read.count, read.failing], ['none', 0, []], "GitHub's rollup says success, and nothing ran");
  assert.deepEqual(read.items.map((i: { name: string; state: string }) => `${i.name}:${i.state}`), ['test:skipped'], 'the check stays listed, as skipped');
  // a skipped check beside one that ran changes nothing
  const both = readChecks({ state: 'SUCCESS', contexts: { nodes: [...skipped.contexts.nodes, { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }] } });
  assert.deepEqual([both.checks, both.count], ['success', 2]);
  // while GitHub still decides, it waits like any check
  assert.equal(readChecks({ state: 'PENDING', contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'QUEUED' }] } }).checks, 'pending');
});
