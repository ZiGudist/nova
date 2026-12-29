// What a failed check tells its expert. Every gate quotes the end of a check's output, 1,200 to 2,500 characters of it,
// and node's test runner ends with its list of what failed, where the todo tests that failed (⚠) sit among the real ones
// though they fail no run. Nova's own suite has two, 2,488 characters long: three experts in one night heard "✗ npm test"
// with only those quoted under it, and ran the whole suite again to learn which test had failed. Another heard the middle
// of a long traceback, with no test's name. These run the real runner through the real gates' code.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-check-output-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness, checkOutput } = await import('../src/harness.ts');
const { run, tail } = await import('../src/shell.ts');
const { loadRoles } = await import('../src/roles.ts');

/** What each gate quotes of a kept output: the report gate, verify and the together check. */
const QUOTES = [1500, 2500, 1200];
const COMMAND = 'node --test';

/** The real check, through the real runChecks, on a project with these files. */
async function checked(files: Record<string, string>, command = COMMAND) {
  // the check is a project's own `node --test`: inside this test run, node would take it for a nested call and skip every
  // file, which the daemon never sees
  delete process.env.NODE_TEST_CONTEXT;
  const project = mkdtempSync(join(tmpdir(), 'nova-check-output-repo-'));
  execSync('git init -q -b main', { cwd: project });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(project, file, '..'), { recursive: true });
    writeFileSync(join(project, file), text);
  }
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], mode: 'experts' } } }), new Store(':memory:'));
  // checks run under sandbox-exec with Nova's check profile, which can't start inside another sandbox (when Nova re-runs
  // this test as a check, say): there they run bare
  const profile = await h.checkSandbox(h.project('demo'), project);
  if (spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true']).status !== 0) h.checkSandbox = async () => undefined as unknown as string;
  const job = h.store.job(h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' }))!;
  const [r] = await (h as any).runChecks(job, project, [{ command, cwd: '.', source: 'required' }]);
  assert.equal(r.passed, false, 'the check fails');
  return r.output as string;
}

const SUITE = (...tests: string[]) => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n${tests.join('\n')}\n`;
/** A todo test that fails with a long message, as Nova's own two do: the list names it, and the run still passes it. */
const TODO = (name: string) => `test(${JSON.stringify(name)}, { todo: 'backlog: not yet' }, () => { assert.deepEqual(${JSON.stringify(Array.from({ length: 60 }, (_, i) => `cat ~/.SSH/config/${i}`))}, []); });`;

test('every quote of a failed check names the test that failed, not the known todo tests listed after it', async () => {
  const output = await checked({ 'test/suite.test.js': SUITE(
    "test('the real failure', () => { assert.equal(1, 2, 'the number that broke it'); });",
    TODO('known todo one'), TODO('known todo two'),
  ) });
  for (const n of QUOTES) {
    const quote = tail(output, n);
    assert.match(quote, /test at test\/suite\.test\.js:3:1\n✖ the real failure/, `the last ${n} characters say which test`);
    assert.match(quote, /the number that broke it/, `and why, in the last ${n} characters`);
    assert.doesNotMatch(quote, /test at test\/suite\.test\.js:[45]:1|\.SSH\/config/, 'a todo test fails no run, so its long message takes none of the quote');
  }
});

test("a failure's long message never pushes out the name of the test it belongs to", async () => {
  const output = await checked({ 'test/suite.test.js': SUITE(`test('the test with the long traceback', () => { throw new Error('Traceback: ' + 'x'.repeat(4000)); });`) });
  for (const n of QUOTES) assert.match(tail(output, n), /test at test\/suite\.test\.js:3:1\n✖ the test with the long traceback[^\n]*\n\s+Error: Traceback: x+…/);
});

test('with many failures, the quote names the first ones and says how many more', async () => {
  const output = await checked({ 'test/suite.test.js': SUITE(...Array.from({ length: 12 }, (_, i) => `test('failure number ${i + 1}', () => { assert.equal(${i}, 'nope', 'its message ${i + 1}'); });`)) });
  for (const n of QUOTES) {
    const quote = tail(output, n);
    for (let i = 1; i <= 5; i++) assert.match(quote, new RegExp(`✖ failure number ${i} `), `failure ${i}, in the last ${n} characters`);
    assert.match(quote, /…and 7 more$/);
  }
});

for (const [how, words] of [['in a sentence', 'expected "✖ failing tests:" in the output'], ['on a line of its own', 'its output said:\\n✖ failing tests:\\n\\ntest at elsewhere.js:1:1\\n✖ another run (1ms)\\nand no more']] as const) {
  test(`a failure whose message quotes the list's heading ${how}, with todo tests after it, is still the test named`, async () => {
    const output = await checked({ 'test/suite.test.js': SUITE(`test('the failure that quotes the list', () => { throw new Error('${words}'); });`, TODO('known todo one'), TODO('known todo two')) });
    for (const n of QUOTES) {
      const quote = tail(output, n);
      assert.match(quote, /test at test\/suite\.test\.js:3:1\n✖ the failure that quotes the list/, `the last ${n} characters say which test`);
      assert.doesNotMatch(quote, /test at test\/suite\.test\.js:[45]:1|\.SSH\/config/, 'the todo tests after it take none of the quote');
    }
  });
}

test('only a whole line starts the list: a test or a message that prints the heading inside a line does not', () => {
  const list = '✖ failing tests:\n\ntest at a.test.js:1:1\n✖ the failure (1ms)\n  Error: no\n';
  assert.match(checkOutput(`noise ✖ failing tests: noise\n\n${list}`, ''), /✖ the failure \(1ms\)\n {2}Error: no$/);
  const quotes = '✖ failing tests:\n\ntest at a.test.js:1:1\n✖ the failure (1ms)\n  Error: saw ✖ failing tests: here\n\ntest at b.test.js:1:1\n⚠ a todo (1ms) # later\n  Error: no\n';
  assert.match(checkOutput(quotes, ''), /\n✖ failing tests:\n\ntest at a\.test\.js:1:1\n✖ the failure \(1ms\)\n {2}Error: saw ✖ failing tests: here$/);
  // of two lists, the last is what the check ended on: its todo test goes, and the first list is only what came before
  assert.match(checkOutput(`${list}\n$ the next suite\n\n✖ failing tests:\n\ntest at b.test.js:1:1\n✖ the later failure (1ms)\n  Error: no\n\ntest at c.test.js:1:1\n⚠ a later todo (1ms) # later\n  Error: no\n`, ''), /\n✖ failing tests:\n\ntest at b\.test\.js:1:1\n✖ the later failure \(1ms\)\n {2}Error: no$/);
});

/** A check that runs a suite, then something else that says its piece, and fails as the suite did. */
const THEN = (words: string) => `node --test; s=$?; echo ${JSON.stringify(words)}; exit $s`;

test("what a check says after the list stays, after the tests it names: it was the last test's message, or went with a todo test", async () => {
  for (const [what, tests] of [
    ['a failed test', [TODO('known todo one'), "test('the real failure', () => { throw new Error('the reason'); });"]],
    ['a todo test', ["test('the real failure', () => { throw new Error('the reason'); });", TODO('known todo one')]],
  ] as const) {
    const output = await checked({ 'test/suite.test.js': SUITE(...tests) }, THEN('lint says: src/a.ts:1 unused'));
    for (const n of QUOTES) {
      const quote = tail(output, n);
      assert.match(quote, /✖ the real failure[^\n]*\n\s+Error: the reason[\s\S]*\n\nlint says: src\/a\.ts:1 unused$/, `after ${what}, in the last ${n} characters`);
      assert.doesNotMatch(quote, /\.SSH\/config/, 'the todo test takes none of it');
    }
  }
});

test("a failure's long message is cut at its own end, so what follows the list isn't lost with it", async () => {
  const output = await checked({ 'test/suite.test.js': SUITE(`test('the long one', () => { throw new Error('x'.repeat(4000)); });`) }, THEN('lint says: unused'));
  for (const n of QUOTES) assert.match(tail(output, n), /✖ the long one[^\n]*\n\s+Error: x+…\n\nlint says: unused$/);
});

test('a lot after the list keeps its end and leaves room for every test named', () => {
  const list = Array.from({ length: 7 }, (_, i) => `test at a.test.js:${i + 1}:1\n✖ failure number ${i + 1} (1ms)\n  Error: ${'y'.repeat(500)}\n`).join('\n');
  const kept = checkOutput(`✖ failing tests:\n\n${list}\n${'z'.repeat(5000)} the last words\n`, 'e'.repeat(9000));
  assert.ok(kept.length <= 6000, `${kept.length} characters`);
  for (const n of QUOTES) {
    const quote = tail(kept, n);
    for (let i = 1; i <= 5; i++) assert.match(quote, new RegExp(`✖ failure number ${i} `), `failure ${i}, in the last ${n} characters`);
    assert.match(quote, /…and 2 more\n\n…z+ the last words$/);
  }
});

test("what follows the list is what the list isn't: another tool's own ✖ line doesn't read as a failed test", () => {
  const lint = '$ eslint .\n\nsrc/a.js\n  1:1 error no\n\n✖ 1 problem (1 error, 0 warnings)';
  const kept = checkOutput(`✖ failing tests:\n\ntest at a.test.js:1:1\n✖ the failure (1ms)\n  Error: no\n\n${lint}\n`, '');
  assert.ok(kept.endsWith(`✖ failing tests:\n\ntest at a.test.js:1:1\n✖ the failure (1ms)\n  Error: no\n\n${lint}`), kept);
});

test("a suite that prints past what a command keeps still says what failed: a check keeps its output's end, where the list is", async () => {
  const output = await checked({ 'test/suite.test.js': SUITE(
    "test('a loud test', () => { for (let i = 0; i < 300; i++) console.log('x'.repeat(1000)); });",
    "test('the failure after the noise', () => { assert.equal(1, 2, 'seen past the noise'); });",
  ) });
  assert.match(tail(output, 1200), /✖ the failure after the noise[\s\S]*seen past the noise/);
});

test("run keeps a command's start by default, and its end when asked", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-check-output-run-'));
  const loud = `node -e "for (const s of [process.stdout, process.stderr]) { s.write('START'); s.write('x'.repeat(300000)); s.write('END'); }"`;
  const kept = await run(loud, dir);
  assert.ok(kept.stdout.startsWith('START') && !kept.stdout.includes('END'), 'everything else reads a command from its start, as before');
  assert.ok(kept.stderr.startsWith('START') && !kept.stderr.includes('END'));
  const end = await run(loud, dir, { keepEnd: true });
  assert.ok(end.stdout.endsWith('END') && !end.stdout.includes('START'), 'a check reads its end');
  assert.ok(end.stderr.endsWith('END') && !end.stderr.includes('START'));
  assert.ok(end.stdout.length <= 200_000 && end.stderr.length <= 200_000, 'and it holds no more than before');
});

test('output with no list of real failures is kept as it was: its end, the same size', () => {
  const noise = 'x'.repeat(10_000);
  assert.equal(checkOutput(noise, 'npm error code 1'), tail(`${noise}\nnpm error code 1`, 6000), 'another runner, or a failed install');
  const onlyTodo = `ok\n\n✖ failing tests:\n\ntest at a.test.js:1:1\n⚠ known todo (1ms) # later\n  AssertionError: no\n\n$ lint\nsrc/a.ts:1 unused\n`;
  assert.equal(checkOutput(onlyTodo, ''), tail(`${onlyTodo}\n`, 6000), "a run whose todo tests are all it lists: what failed is something else, so nothing goes");
  assert.equal(checkOutput('', ''), '\n');
});

test('what a failed check keeps stays within its size, whatever came before the list', () => {
  const list = `✖ failing tests:\n\ntest at a.test.js:1:1\n✖ the failure (1ms)\n  Error: ${'y'.repeat(9000)}\n`;
  const kept = checkOutput(`${'x'.repeat(9000)}\n\n${list}`, 'e'.repeat(9000));
  assert.ok(kept.length <= 6000, `${kept.length} characters`);
  assert.match(kept, /^…/, 'its start is cut, as it always was');
  assert.match(kept, /e\n✖ failing tests:\n\ntest at a\.test\.js:1:1\n✖ the failure \(1ms\)\n {2}Error: y+…$/, 'stderr stays, right before the list');
  // a test without a place on disk is still named
  assert.match(checkOutput('✖ failing tests:\n\n✖ no file (1ms)\n  Error: no\n', ''), /✖ no file \(1ms\)\n {2}Error: no$/);
});

test("the expert's card says its checks re-run in Nova's check sandbox, and what its own shell has that the sandbox hasn't", () => {
  const lines = loadRoles(undefined, {}).get('expert')!.instructions.split('\n');
  const line = lines.find(l => l.startsWith('- Run the checks that prove the change'));
  assert.ok(line);
  assert.match(line, /Plain code re-runs them in Nova's check sandbox, not in your shell/);
  assert.match(line, /no logins/);
  assert.match(line, /no \.env files/);
  assert.match(line, /writes only in the worktree, the temp folders and package caches/);
  assert.match(line, /sandbox-exec can't start inside it/);
});
