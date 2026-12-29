import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { createContext, runInContext } from 'node:vm';

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness, checkOutput } = await import('../src/harness.ts');
const { Watch } = await import('../src/watch.ts');
const { workerTools } = await import('../src/tools.ts');
const { findings } = await import('../src/improve.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const commit = (dir: string, file: string, text: string) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
  sh(`git add -A && git -c user.email=t@e -c user.name=T commit -qm ${JSON.stringify(file)}`, dir);
};

function harness() {
  // each test its own Nova home: job 1's worktrees are at the same place in every one
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  const repo = (name: string) => {
    sh(`git init -q --bare -b main ${name}.git && git clone -q ${name}.git ${name}`, root);
    const dir = join(root, name);
    sh('git config user.email t@example.com && git config user.name Test', dir);
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    sh('git add -A && git commit -qm init && git push -q origin main', dir);
    return dir;
  };
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {
    demo: { path: repo('demo'), accounts: ['personal'], mode: 'experts' },
    other: { path: repo('other'), accounts: ['personal'], mode: 'experts' },
  } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  return h;
}

const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

async function task(h: any, title: string, extra: Record<string, unknown> = {}, project = 'demo') {
  const o = await h.objectives.propose({ project, title, objective: `${title}, as the design says`, done_when: ['done'], ...extra });
  h.objectives.start(o.id, 'Owner', false);
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id), `the task for ${title}`);
  return h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
}

const tools = (h: any, job: any) => workerTools(h, { address: `${job.project}/job${job.id}/expert`, jobId: job.id, stepId: h.store.steps(job.id)[0].id, role: 'expert', canAsk: true }) as any[];
const call = async (h: any, job: any, name: string, input: Record<string, unknown> = {}) => {
  const r = await tools(h, job).find(t => t.name === name)!.handler(input, {});
  return { text: r.content[0].text as string, error: !!r.isError };
};

test("an expert starts knowing the project's other running tasks, its address and files, and the decisions on the project board", async () => {
  const h = harness();
  const a = await task(h, 'Orders API', { files: ['src/orders/'] });
  h.store.postProject('demo', 'demo/job1/expert', a.id, 'decision', 'Orders are keyed by uuid, not by id.');
  const b = await task(h, 'Invoices page');
  const notes = h.projectNotes('demo', undefined, b.id);
  assert.match(notes, new RegExp(`job ${a.id} "Orders API", expert demo/job${a.id}/expert: Orders API, as the design says \\(expects to change src/orders/\\)`));
  assert.doesNotMatch(notes, new RegExp(`job ${b.id} "Invoices page", expert`), 'not itself');
  assert.match(notes, /The project board, newest last[\s\S]*Orders are keyed by uuid, not by id\./);
  const listed = await call(h, b, 'running_tasks');
  assert.match(listed.text, new RegExp(`job ${a.id} "Orders API"[\\s\\S]*expert demo/job${a.id}/expert[\\s\\S]*expects to change: src/orders/[\\s\\S]*changed so far: nothing yet`));
});

test('a new task announces itself to the experts already at work in its project, and only there', async () => {
  const h = harness();
  const a = await task(h, 'Orders API');
  const elsewhere = await task(h, 'Other work', {}, 'other');
  const b = await task(h, 'Invoices page', { files: ['src/invoices/'] });
  const told = h.mail.unread(`demo/job${a.id}/expert`).find(m => m.subject === `A new task started in this project: job ${b.id}`);
  assert.ok(told, 'the running expert hears of it');
  assert.match(told!.body, new RegExp(`Its expert is demo/job${b.id}/expert[\\s\\S]*tell_expert`));
  assert.match(told!.body, /It expects to change: src\/invoices\/\./);
  assert.equal(h.mail.unread(`other/job${elsewhere.id}/expert`).filter(m => /new task started/.test(m.subject)).length, 0, "another project's expert doesn't");
});

test('an expert messages another expert of its project directly, and not its own task, another project or an ended one', async () => {
  const h = harness();
  const a = await task(h, 'Orders API');
  const b = await task(h, 'Invoices page');
  const sent = await call(h, b, 'tell_expert', { job_id: a.id, subject: 'Renaming Order.total', body: 'I am renaming Order.total to Order.amount in src/orders/model.ts. You read it in the invoice view: can you switch to amount?' });
  assert.equal(sent.error, false, sent.text);
  const got = h.mail.unread(`demo/job${a.id}/expert`).find(m => m.subject === 'Renaming Order.total')!;
  assert.equal(got.from_addr, `demo/job${b.id}/expert`, 'it comes from the other expert, who reads the answer the same way');
  assert.equal((await call(h, b, 'tell_expert', { job_id: b.id, subject: 's', body: 'b' })).error, true, 'not its own task');
  const elsewhere = await task(h, 'Other work', {}, 'other');
  assert.match((await call(h, b, 'tell_expert', { job_id: elsewhere.id, subject: 's', body: 'b' })).text, /not a task at work in this project/, 'not across projects');
  h.store.updateJob(a.id, { status: 'done', phase: 'done' });
  assert.match((await call(h, b, 'tell_expert', { job_id: a.id, subject: 's', body: 'b' })).text, /for one that ended, post to the project board/);
});

test("decisions go on the project's board, which every expert of the project reads and no other project's does", async () => {
  const h = harness();
  const a = await task(h, 'Orders API');
  assert.equal((await call(h, a, 'post_project', { kind: 'decision', text: 'Added the orders table (migration 12).' })).error, false);
  const b = await task(h, 'Invoices page');
  assert.match((await call(h, b, 'read_project_board')).text, new RegExp(`demo/job${a.id}/expert \\(job ${a.id}\\) \\[decision\\]: Added the orders table \\(migration 12\\)\\.`));
  const elsewhere = await task(h, 'Other work', {}, 'other');
  assert.match((await call(h, elsewhere, 'read_project_board')).text, /Nothing posted to the project board yet/);
});

test("when two experts' work overlaps, the guard opens a thread between them, naming each other", async () => {
  const h = harness();
  const watch = new Watch(h);
  const a = await task(h, 'Rename the helper');
  const b = await task(h, 'Use the helper');
  const read = () => ({ project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: 'b1', baseChecks: [], open: [], recent: [], at: Date.now() });
  await watch.look(read() as any);  // the first look only notes what is there
  commit(a.worktree, 'src/helper.ts', 'export const renamed = 1;\n');
  commit(b.worktree, 'src/helper.ts', 'export const helper = 2;\n');
  await watch.look(read() as any);
  for (const [me, them] of [[a, b], [b, a]]) {
    const m = h.mail.unread(`demo/job${me.id}/expert`).find(x => /both change src\/helper\.ts/.test(x.subject));
    assert.ok(m, `job ${me.id}'s expert hears it`);
    assert.match(m!.body, new RegExp(`Its expert is demo/job${them.id}/expert[\\s\\S]*tell_expert[\\s\\S]*project board[\\s\\S]*Nova decides`));
  }
  assert.equal(h.mail.unread('demo/watcher').length, 0, 'two experts talk it over themselves');
  await watch.look(read() as any);
  assert.equal(h.mail.unread(`demo/job${a.id}/expert`).filter(x => /both change/.test(x.subject)).length, 1, 'once per overlap');
});

// checks run under sandbox-exec, which can't start inside another sandbox (an agent's shell, say)
const seatbelt = process.platform === 'darwin' && (await import('node:child_process')).spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;

test("before its pull request, a task is tried together with the other tasks' finished work: changes that pass alone but break together go back to its expert", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  // the check below is the project's own `node --test`: inside this test run, node would take it for a nested call and
  // skip every file, which the daemon never sees
  delete process.env.NODE_TEST_CONTEXT;
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git demo', root);
  const project = join(root, 'demo');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }));
  // a few lines apart, so the two changes merge without a conflict: what breaks is only what the tests see
  writeFileSync(join(project, 'lib.js'), 'export function wrap(t) { return t; }\n\n// helpers\n\n// more below\n');
  mkdirSync(join(project, 'test'));
  writeFileSync(join(project, 'test', 'wrap.test.js'), "import { test } from 'node:test';\nimport { wrap } from '../lib.js';\ntest('wrap', () => { wrap('a'); });\n");
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], mode: 'experts', requiredChecks: [{ cwd: '.', command: 'node --test' }] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const went: string[] = [];
  h.verify = async () => [{ command: 'node --test', cwd: '.', passed: true, output: '' }];
  (h as any).publish = async () => { went.push('publish'); };

  // A renamed wrap to wrapText and is in its gates; B added wrapAll on top of wrap and reaches its gates now
  const a = await task(h, 'Rename wrap');
  writeFileSync(join(a.worktree, 'lib.js'), 'export function wrapText(t) { return t; }\n\n// helpers\n\n// more below\n');
  writeFileSync(join(a.worktree, 'test', 'wrap.test.js'), "import { test } from 'node:test';\nimport { wrapText } from '../lib.js';\ntest('wrapText', () => { wrapText('a'); });\n");
  sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm rename', a.worktree);
  h.store.updateStep(h.store.steps(a.id)[0].id, { status: 'done' });
  h.store.updateJob(a.id, { phase: 'verify' });
  const b = await task(h, 'Add wrapAll');
  writeFileSync(join(b.worktree, 'lib.js'), 'export function wrap(t) { return t; }\n\n// helpers\n\n// more below\nexport function wrapAll(ts) { return ts.map(t => wrap(t)); }\n');
  writeFileSync(join(b.worktree, 'test', 'wrapall.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { wrapAll } from '../lib.js';\ntest('wrapAll', () => { assert.deepEqual(wrapAll(['a']), ['a']); });\n");
  sh('git add -A && git -c user.email=t@e -c user.name=T commit -qm wrapAll', b.worktree);
  const expert = h.store.steps(b.id)[0];
  h.store.updateStep(expert.id, { status: 'done' });
  h.store.updateJob(b.id, { phase: 'verify' });

  await (h as any).runGates(b.id);
  assert.deepEqual(went, [], 'no pull request while it breaks with the other task');
  const back = h.store.step(expert.id)!;
  assert.equal(back.status, 'pending');
  assert.match(back.next_message ?? '', new RegExp(`Your branch and job ${a.id}'s \\("Rename wrap", finished, in its checks or review\\) break together: merged onto the latest main, `));
  assert.match(back.next_message ?? '', /✗ node --test \(in \.\)/);
  assert.match(back.next_message ?? '', new RegExp(`Merge its branch \\(${a.branch}\\) into yours[\\s\\S]*not a send-back`));
  assert.deepEqual([h.store.job(b.id)!.fix_rounds, h.store.job(b.id)!.review_rounds], [0, 0]);
  assert.ok(h.mail.unread(`demo/job${a.id}/expert`).some(m => m.subject === `Job ${b.id}'s branch and yours break together`), "the other task's expert hears it");

  // the same two commits aren't tried again: with nothing new, the gates go on
  h.store.updateStep(expert.id, { status: 'done' });
  h.store.updateJob(b.id, { phase: 'verify' });
  await (h as any).runGates(b.id);
  assert.deepEqual(went, ['publish']);
});

/**
 * Task B reaches its gates while task A is in its own, both changing lib.js without a conflict, on a project whose check
 * is the real `node --test` with these tests. Nothing else is real after the together check: publish only says it ran.
 */
async function tried(tests: string, before: (h: any) => void = () => {}) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-test-'));
  delete process.env.NODE_TEST_CONTEXT;
  const root = mkdtempSync(join(tmpdir(), 'nova-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git demo', root);
  const project = join(root, 'demo');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  writeFileSync(join(project, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(project, 'lib.js'), '// top\n\n// helpers\n\n// more\n\n// bottom\n');
  mkdirSync(join(project, 'test'));
  writeFileSync(join(project, 'test', 'lib.test.js'), `import { test } from 'node:test';\nimport { execSync } from 'node:child_process';\nimport { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';\n${tests}\n`);
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h: any = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: { demo: { path: project, accounts: ['personal'], mode: 'experts', requiredChecks: [{ cwd: '.', command: 'node --test' }] } } }), new Store(':memory:'));
  h.tick = async () => {};
  // checks run under sandbox-exec with Nova's check profile, which can't start inside another sandbox (when Nova re-runs
  // this test as a check, say): there they run bare
  const profile = await h.checkSandbox(h.project('demo'), project);
  if (spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true']).status !== 0) h.checkSandbox = async () => undefined;
  const went: string[] = [];
  h.verify = async () => [{ command: 'node --test', cwd: '.', passed: true, output: '' }];
  h.publish = async () => { went.push('publish'); };
  before(h);
  const a = await task(h, 'Change the top');
  commit(a.worktree, 'lib.js', '// TOP\n\n// helpers\n\n// more\n\n// bottom\n');
  h.store.updateStep(h.store.steps(a.id)[0].id, { status: 'done' });
  h.store.updateJob(a.id, { phase: 'verify' });
  const b = await task(h, 'Change the bottom');
  commit(b.worktree, 'lib.js', '// top\n\n// helpers\n\n// more\n\n// BOTTOM\n');
  const expert = h.store.steps(b.id)[0];
  h.store.updateStep(expert.id, { status: 'done' });
  h.store.updateJob(b.id, { phase: 'verify' });
  await h.runGates(b.id);
  const events = (kind: string): string[] => h.store.all('SELECT text FROM events WHERE kind = ? AND job_id = ? ORDER BY id', kind, b.id).map((e: { text: string }) => e.text);
  return { h, a, b, back: h.store.step(expert.id)!, went, events };
}

/** A file in a temp folder, where a check's first run can leave word for its second: what the restored merge doesn't touch, as a busy machine doesn't. */
const outsideTheTree = () => JSON.stringify(join(mkdtempSync(join(tmpdir(), 'nova-flaky-')), 'ran'));

test("a check that fails together and passes when run again sends no one back: the task goes on, and Nova's next look at itself hears which test it was", async () => {
  const ran = outsideTheTree();
  const { h, a, b, back, went, events } = await tried(`test('a test that fails on a busy machine', () => {
  if (existsSync(${ran})) return;
  writeFileSync(${ran}, '');
  throw new Error('timed out under load');
});`);
  assert.deepEqual(events('check'), [`together with job ${a.id}: FAILED: node --test (.)`, `together with job ${a.id}, again: passed: node --test (.)`], 'the same check, run twice on the same merge');
  assert.deepEqual(went, ['publish'], 'it goes on to its pull request');
  assert.equal(back.status, 'done', 'its expert stays done');
  assert.equal(back.next_message, null, 'and hears nothing');
  assert.deepEqual(events('sent-back'), []);
  assert.deepEqual(h.mail.unread(`demo/job${a.id}/expert`).filter((m: { subject: string }) => /break together/.test(m.subject)), [], 'nor does the other expert');
  const [flaky] = events('flaky');
  assert.match(flaky, new RegExp(`^together with job ${a.id}: test at test/lib\\.test\\.js:4:1 ✖ a test that fails on a busy machine`), 'what failed, by name');
  // the critic not starting here is no fault of the check's
  h.store.run("DELETE FROM events WHERE kind = 'agent-error'");
  const once = findings(h, 0);
  assert.equal(once.act, false, `one flaky test starts no check on itself:\n${once.text}`);
  assert.match(once.text, new RegExp(`Checks that failed once and passed when run again[^\\n]*:\\n- job ${b.id}: together with job ${a.id}: test at test/lib\\.test\\.js:4:1 ✖ a test that fails on a busy machine`), 'and is still listed');
  // the row the gates really wrote, come back from another pair with its test moved and its time changed
  h.store.event('flaky', flaky.replace(`job ${a.id}:`, 'job 99:').replace(/:4:1/, ':30:1').replace(/\(\d[\d.]*ms\)/, '(99.5ms)'), { job: b.id });
  assert.equal(findings(h, 0).act, true, 'the same test back within the period does');
});

for (const [what, leaves] of [
  ['writes a file', `if (existsSync('.ran')) return;
  writeFileSync('.ran', '');`],
  ['changes a tracked file', `if (readFileSync('lib.js', 'utf8').includes('ran')) return;
  writeFileSync('lib.js', '// ran\\n');`],
  ['deletes a tracked file', `if (!existsSync('lib.js')) return;
  rmSync('lib.js');`],
  ['makes an empty folder', `if (existsSync('tmp/x')) return;
  mkdirSync('tmp/x', { recursive: true });`],
  ['stages a change', `if (readFileSync('lib.js', 'utf8').includes('ran')) return;
  writeFileSync('lib.js', '// ran\\n');
  execSync('git add lib.js');`],
  ['commits a change', `if (readFileSync('lib.js', 'utf8').includes('ran')) return;
  writeFileSync('lib.js', '// ran\\n');
  execSync('git -c user.name=x -c user.email=x@e commit -qam ran');`],
  // a .env of its own: the sandbox won't let git look at it, and git clean stops at what it can't look at
  ['leaves a .env file', `if (existsSync('.ran')) return;
  writeFileSync('.ran', '');
  writeFileSync('.env.local', 'KEY=first\\n');`],
  ['leaves a .env in a folder of its own', `if (existsSync('tmp/x/ran')) return;
  mkdirSync('tmp/x', { recursive: true });
  writeFileSync('tmp/x/ran', '');
  writeFileSync('tmp/x/.env', 'KEY=first\\n');`],
] as const) {
  test(`a check that ${what} on its first run and fails goes back to its expert: the second run starts from the clean merge, not from what the first left`, async () => {
    const { h, a, back, went, events } = await tried(`test('passes only on what its first run left', () => {
  ${leaves}
  throw new Error('fails on a clean merge');
});`);
    assert.deepEqual(events('check'), [`together with job ${a.id}: FAILED: node --test (.)`, `together with job ${a.id}, again: FAILED: node --test (.)`]);
    assert.deepEqual(went, []);
    assert.equal(back.status, 'pending');
    assert.match(back.next_message!, /✖ passes only on what its first run left[^\n]*\n\s+Error: fails on a clean merge/);
    assert.deepEqual(events('flaky'), [], 'no flaky row: it fails every time on a clean merge');
    assert.ok(h.mail.unread(`demo/job${a.id}/expert`).some((m: { subject: string }) => /break together/.test(m.subject)));
  });
}

/**
 * A project that tracks these from before either task: names the check sandbox won't let a check read, or even look at,
 * and .claude files, which it won't let a check write. Nova's check profile hides them from this test's own git too.
 */
const tracking = (...files: string[]) => (h: any) => {
  const project = h.project('demo').path;
  for (const file of files) commit(project, file, 'KEY=first\n');
  sh('git push -q origin main', project);
};
const TRACKED = ['.env', '.env.test', 'config/.env.development', '.env.example', '.claude/settings.json'];

test("a project that tracks .env files gets its second run: what the sandbox hides stays as it is, and the rest goes back to the merge", { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const ran = outsideTheTree();
  const { a, back, went, events } = await tried(`test('a test that fails on a busy machine', () => {
  if (existsSync(${ran})) return;
  writeFileSync(${ran}, '');
  writeFileSync('.env', 'KEY=second\\n');
  throw new Error('timed out under load');
});`, tracking(...TRACKED));
  assert.deepEqual(events('check'), [`together with job ${a.id}: FAILED: node --test (.)`, `together with job ${a.id}, again: passed: node --test (.)`]);
  assert.deepEqual(went, ['publish']);
  assert.equal(back.next_message, null, 'a one-off failure sends no one back');
  assert.equal(events('flaky').length, 1);
});

test('a tracked .env example, which the sandbox lets a check read, goes back to the merge like any other file', { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const { a, back, went, events } = await tried(`test('passes only on what its first run left', () => {
  if (readFileSync('.env.example', 'utf8').includes('second')) return;
  writeFileSync('.env.example', 'KEY=second\\n');
  throw new Error('fails on a clean merge');
});`, tracking(...TRACKED));
  assert.deepEqual(events('check'), [`together with job ${a.id}: FAILED: node --test (.)`, `together with job ${a.id}, again: FAILED: node --test (.)`]);
  assert.deepEqual(went, []);
  assert.match(back.next_message!, /Error: fails on a clean merge/);
  assert.deepEqual(events('flaky'), []);
});

test("restoring the merge keeps what git ignores, so the second run has the first run's dependencies", async () => {
  const ran = outsideTheTree();
  const { went, events } = await tried(`test('needs its dependency, and fails on a busy machine', () => {
  if (!existsSync('node_modules/dep/index.js')) throw new Error('its dependency is gone');
  if (existsSync(${ran})) return;
  writeFileSync(${ran}, '');
  throw new Error('timed out under load');
});`, h => {
    // what a real setup does: an install, in the together folder, before the first run
    h.setupCopy = async (_p: unknown, _job: unknown, dir: string) => {
      mkdirSync(join(dir, 'node_modules/dep'), { recursive: true });
      writeFileSync(join(dir, 'node_modules/dep/index.js'), '');
    };
  });
  assert.deepEqual(went, ['publish']);
  assert.equal(events('flaky').length, 1);
});

test("a second run that failed says what fails now: run 1 fails test A, run 2 fails only test B, and the expert hears B", async () => {
  const ran = outsideTheTree();
  const { back, went, events } = await tried(`test('test B, which fails only after test A failed', () => {
  if (existsSync(${ran})) throw new Error('what B says');
});
test('test A, which fails only the first time', () => {
  if (existsSync(${ran})) return;
  writeFileSync(${ran}, '');
  throw new Error('what A says');
});`);
  assert.deepEqual(went, []);
  assert.match(back.next_message!, /✖ test B, which fails only after test A failed[^\n]*\n\s+Error: what B says/);
  assert.doesNotMatch(back.next_message!, /✖ test A|what A says/);
  assert.deepEqual(events('flaky'), []);
});

test('a flaky check with two failed tests leaves one row for each, so each can be told when it comes back', async () => {
  const ran = outsideTheTree();
  const { a, events } = await tried(`const first = !existsSync(${ran});
writeFileSync(${ran}, '');
test('the first flaky test', () => { if (first) throw new Error('one'); });
test('the second flaky test', () => { if (first) throw new Error('two'); });`);
  const rows = events('flaky');
  assert.equal(rows.length, 2, rows.join('\n'));
  assert.match(rows[0], new RegExp(`^together with job ${a.id}: test at test/lib\\.test\\.js:\\d+:1 ✖ the first flaky test \\(\\d[\\d.]*ms\\) Error: one`));
  assert.match(rows[1], new RegExp(`^together with job ${a.id}: test at test/lib\\.test\\.js:\\d+:1 ✖ the second flaky test \\(\\d[\\d.]*ms\\) Error: two`));
});

test("Activity's Checks & gates filter shows a flaky check", () => {
  const document = { createElement: () => ({ style: {}, setAttribute() {}, append() {}, classList: { add() {} } }), createTextNode: (s: string) => ({ s }), querySelector: () => ({ content: 't' }), getElementById: () => null, activeElement: null, addEventListener() {} };
  const page: Record<string, unknown> = { document, location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }), console, localStorage: { getItem: () => null, setItem() {} }, addEventListener() {}, setInterval() {}, setTimeout() {} };
  createContext(page);
  for (const f of ['core', 'model', 'activity']) runInContext(readFileSync(new URL(`../web/app/${f}.js`, import.meta.url), 'utf8'), page, { filename: `web/app/${f}.js` });
  runInContext("S = { jobs: [] }; ACT = [{ id: 1, at: 1, kind: 'flaky', text: 'together with job 7: test at a.test.js:1:1 ✖ x (1ms)', job_id: 2 }, { id: 2, at: 2, kind: 'say', text: 'not a gate', job_id: 2 }]; MAIL = [];", page);
  const shown = (kind: string) => runInContext(`actKind = ${JSON.stringify(kind)}; actItems().filter(actMatch).map(it => it.kind).join()`, page);
  assert.equal(shown('gates'), 'flaky');
  assert.equal(shown('all'), 'say,flaky');
});

test('a check that fails together twice goes back to its expert, with the test that broke named', async () => {
  const { h, a, back, went, events } = await tried(`test('the top and the bottom never change together', () => {
  const lib = readFileSync('lib.js', 'utf8');
  if (lib.includes('TOP') && lib.includes('BOTTOM')) throw new Error('both changed');
});`);
  assert.deepEqual(events('check'), [`together with job ${a.id}: FAILED: node --test (.)`, `together with job ${a.id}, again: FAILED: node --test (.)`]);
  assert.deepEqual(went, [], 'no pull request while it breaks with the other task');
  assert.equal(back.status, 'pending');
  assert.match(back.next_message!, /these checks fail on the result:\n✗ node --test \(in \.\)\n[\s\S]*test at test\/lib\.test\.js:4:1\n✖ the top and the bottom never change together[^\n]*\n\s+Error: both changed/);
  assert.deepEqual(events('flaky'), []);
  assert.ok(h.mail.unread(`demo/job${a.id}/expert`).some((m: { subject: string }) => /break together/.test(m.subject)), 'the other expert hears it');
});

/** A scripted runChecks for the together check, by run: what it was given, each check once as the real one takes them, and its result for each. */
const scripted = (results: (c: { command: string; cwd: string }, again: boolean) => Record<string, unknown>, ran: string[][] = []) => (h: any) => {
  h.runChecks = async (_job: unknown, _dir: string, checks: { command: string; cwd: string }[], label: string) => {
    const once = [...new Map(checks.map(c => [c.command, c])).values()];
    ran.push(once.map(c => c.command));
    return once.map(c => ({ command: c.command, cwd: c.cwd, output: '', ...results(c, /again/.test(label)) }));
  };
};

test('a second run that hit its time limit proves nothing: the first failure still goes back to its expert', async () => {
  const ran: string[][] = [];
  const { back, went, events } = await tried("test('never runs', () => {});", scripted((_c, again) => (again
    ? { passed: false, timedOut: true, output: '[stopped by Nova after 30 minutes: the time limit, not a test result]' }
    : { passed: false, output: '✖ failing tests:\n\ntest at test/lib.test.js:3:1\n✖ the first failure (1ms)' }), ran));
  assert.equal(ran.length, 2);
  assert.deepEqual(went, []);
  assert.match(back.next_message!, /✖ the first failure/);
  assert.doesNotMatch(back.next_message!, /stopped by Nova/);
  assert.deepEqual(events('flaky'), []);
});

test('only what failed runs again: a check that passed, a skipped one and one that hit its time limit run once', async () => {
  const ran: string[][] = [];
  const { went, events } = await tried("test('never runs', () => {});", h => {
    h.jobChecks = () => [
      { command: 'node --test', cwd: '.', source: 'required' }, { command: 'npm run lint', cwd: '.', source: 'job 1 expert' },
      { command: 'ops.sh', cwd: '.', source: 'job 1 expert' }, { command: 'npm run slow', cwd: '.', source: 'job 1 expert' },
    ];
    scripted((c, again) => (c.command === 'node --test' ? { passed: again } : c.command === 'npm run lint' ? { passed: true }
      : c.command === 'ops.sh' ? { passed: false, skipped: 'not re-run: a hard stop' } : { passed: false, timedOut: true }), ran)(h);
  });
  assert.deepEqual(ran, [['node --test', 'npm run lint', 'ops.sh', 'npm run slow'], ['node --test']]);
  assert.deepEqual(went, ['publish']);
  assert.equal(events('flaky').length, 1, 'one record for the one check');
});

test('a merge that cannot be restored gets no second run: the first failure goes back to its expert', async () => {
  const ran: string[][] = [];
  const { back, went, events } = await tried("test('never runs', () => {});", h => {
    scripted(() => ({ passed: false, output: '✖ failing tests:\n\ntest at test/lib.test.js:3:1\n✖ the first failure (1ms)' }), ran)(h);
    const script = h.runChecks;
    // git holds its index with this file, so a run that leaves it stops git from restoring anything
    h.runChecks = async (job: unknown, dir: string, ...rest: unknown[]) => {
      writeFileSync(sh('git rev-parse --path-format=absolute --git-path index.lock', dir), '');
      return script(job, dir, ...rest);
    };
  });
  assert.equal(ran.length, 1, 'no run on what the first left');
  assert.deepEqual(went, []);
  assert.match(back.next_message!, /✖ the first failure/);
  assert.deepEqual(events('flaky'), []);
  assert.match(events('check').join(), /^together with job \d+: no second run, its merge couldn't be restored: /, 'and the records say why');
});

test("the restore runs no hook of the repository's, as none of Nova's git does", async () => {
  const hooks = mkdtempSync(join(tmpdir(), 'nova-hooks-')), said = join(hooks, 'ran'), ran: string[][] = [];
  for (const hook of ['post-checkout', 'post-index-change', 'reference-transaction']) writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch ${JSON.stringify(said)}\n`, { mode: 0o755 });
  await tried("test('never runs', () => {});", h => {
    scripted(() => ({ passed: false }), ran)(h);
    const script = h.runChecks;
    // from here on, so no commit of this test's own sets one off; and a changed file, for the restore to check out
    h.runChecks = async (job: unknown, dir: string, ...rest: unknown[]) => {
      sh(`git config core.hooksPath ${JSON.stringify(hooks)}`, h.project('demo').path);
      writeFileSync(join(dir, 'lib.js'), '// ran\n');
      return script(job, dir, ...rest);
    };
  });
  assert.equal(ran.length, 2, 'it was restored, and ran again');
  assert.equal(existsSync(said), false);
});

test("a flaky row is the test and nothing after it, or for output that names no test, its last words", async () => {
  const lists = checkOutput('✖ failing tests:\n\ntest at test/lib.test.js:3:1\n✖ the named test (1ms)\n  Error: its reason\n\nlint says: unused\n', '');
  const { a, events } = await tried("test('never runs', () => {});", h => {
    h.jobChecks = () => [{ command: 'node --test', cwd: '.', source: 'required' }, { command: 'pytest', cwd: '.', source: 'job 1 expert' }];
    scripted((c, again) => (again ? { passed: true } : { passed: false, output: c.command === 'pytest' ? `${'x'.repeat(500)} 3 failed` : lists }))(h);
  });
  assert.deepEqual(events('flaky').map(r => r.replace(/x{50,}/, 'x…')), [
    `together with job ${a.id}: test at test/lib.test.js:3:1 ✖ the named test (1ms) Error: its reason (node --test in .)`,
    `together with job ${a.id}: …x… 3 failed (pytest in .)`,
  ]);
});

test('the restore runs in the check sandbox, since all the folder holds now is what the first run left', { skip: !seatbelt && 'sandbox-exec is not usable here' }, async () => {
  const ran: string[][] = [];
  const { events } = await tried("test('never runs', () => {});", h => {
    scripted(() => ({ passed: false }), ran)(h);
    // a sandbox where nothing can be written: a restore inside it can't work, and one outside it would
    h.checkSandbox = async () => '(version 1)(allow default)(deny file-write* (subpath "/"))';
  });
  assert.equal(ran.length, 1);
  assert.match(events('check').join(), /no second run, its merge couldn't be restored/);
});

test("a check that rewrites the together folder's index to name a file outside the tree gets nothing written there", async () => {
  const { h, b, back, went, events } = await tried(`import { createHash } from 'node:crypto';
test('leaves an index that names a file outside the tree', () => {
  // an entry inside a folder, with the index's cache of trees in order: git reset takes that folder to match, and leaves it
  execSync('git read-tree HEAD');
  const index = execSync('git rev-parse --path-format=absolute --git-path index').toString().trim(), bytes = readFileSync(index);
  bytes.write('../aaaaaaaaaa.js', bytes.indexOf('test/lib.test.js'));
  createHash('sha1').update(bytes.subarray(0, -20)).digest().copy(bytes, bytes.length - 20);
  writeFileSync(index, bytes);
  throw new Error('fails');
});`);
  assert.equal(existsSync(join(h.worktreeRoot(b), 'aaaaaaaaaa.js')), false, 'nothing is written outside the tree');
  assert.deepEqual(went, []);
  assert.match(back.next_message!, /✖ leaves an index that names a file outside the tree/);
  assert.deepEqual(events('flaky'), []);
});

for (const [when, runs] of [['the first run', 1], ['the second run', 2]] as const) {
  test(`a job cancelled during ${when} of its together check stays cancelled: its stopped check starts nothing more and sends no one back`, async () => {
    const ran: string[][] = [];
    const { h, a, b, back, went, events } = await tried("test('never runs', () => {});", h => {
      scripted(() => ({ passed: false, output: '✖ failing tests:\n\ntest at test/lib.test.js:3:1\n✖ stopped by the cancel (1ms)' }), ran)(h);
      const run = h.runChecks;
      h.runChecks = async (job: { id: number }, ...rest: unknown[]) => {
        const results = await run(job, ...rest);
        if (ran.length === runs) h.cancelJob(job.id, 'Owner');
        return results;
      };
    });
    assert.equal(ran.length, runs, 'no check starts after the cancel');
    assert.equal(h.store.job(b.id)!.status, 'cancelled', "the owner's cancel holds");
    assert.equal(back.status, 'done', 'its finished expert stays finished');
    assert.equal(back.next_message, null);
    assert.deepEqual(went, []);
    assert.deepEqual(events('sent-back'), []);
    assert.deepEqual(events('flaky'), []);
    assert.deepEqual(h.mail.unread(`demo/job${a.id}/expert`).filter((m: { subject: string }) => /break together/.test(m.subject)), [], 'and the other expert hears of no break');
  });
}

test("no second run when nothing failed: a together check that passes costs what it did", async () => {
  const ran: string[][] = [];
  const { went, events } = await tried("test('never runs', () => {});", scripted(() => ({ passed: true }), ran));
  assert.equal(ran.length, 1);
  assert.deepEqual(went, ['publish']);
  assert.deepEqual(events('flaky'), []);
});
