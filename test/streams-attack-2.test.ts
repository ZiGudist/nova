// Second attack on the streams (job 40), on what the fix of the first attack changed: a thread's quick commands now
// act on that thread's own objective alone, and Owner's orders' results are headlines in the main chat. Tests named
// "BREAK: …" show a hole the change still has; the others pin what already holds.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-streams-attack2-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova, threadAddress } = await import('../src/nova.ts');
const { NOVA } = await import('../src/mailbox.ts');
const { novaTools } = await import('../src/tools.ts');
const { threadItems } = await import('../src/thread.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type RunOutcome = import('../src/runtime.ts').RunOutcome;
type Harness = InstanceType<typeof Harness>;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
/** A project with a GitHub-like origin, so Nova's proposals can check their branch. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-streams-attack2-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}
/**
 * A Nova whose model is a stand-in (`answer` says what each run does), on a project whose new work starts by itself
 * after a countdown unless Owner says "cancel", as `objectiveStart: 'countdown'` sets it.
 */
function setup(f: { countdown?: boolean } = {}) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-streams-attack2-'));
  const h = new Harness(parseConfig({
    novaAccount: 'personal', accounts: { personal: { label: 'Personal' } },
    ...(f.countdown ? { objectiveStart: 'countdown', readBackSeconds: 15 } : {}),
    projects: { demo: { label: 'Demo', path: repo(), accounts: ['personal'] } },
  }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  const runs: RunSpec[] = [];
  let answer: (spec: RunSpec) => Promise<Partial<RunOutcome>> | Partial<RunOutcome> = spec => ({ text: spec.effort === 'low' ? 'Sure.' : 'Decided.' });
  nova.runAgent = async spec => {
    runs.push(spec);
    const o = await answer(spec);
    return { sessionId: spec.fork ? `copy-${spec.address}` : `sess-${spec.address}`, text: '', structured: null, isError: false, usageLimited: false, costUsd: 0, lastUuid: `u${runs.length}`, contextTokens: 9000, ...o };
  };
  return { h, nova, runs, answer: (fn: typeof answer) => { answer = fn; } };
}
/** An objective under way, as Nova's proposal and Owner's Start would leave it, written straight to the table. */
function objective(h: Harness, title: string): number {
  const r = h.store.run('INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, why, done_when, status, design, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    Date.now(), 'demo', 'sam/demo', 'main', 'personal', 'demo/lead.personal', title, `The objective of ${title}.`, null, JSON.stringify([`${title} works`]), 'started', null, Date.now());
  return Number(r.lastInsertRowid);
}
const settle = async (nova: { idle: boolean }) => { for (let i = 0; i < 4000 && !nova.idle; i++) await sleep(5); };
const tool = (spec: RunSpec, name: string, a: object) => spec.tools!.find(t => t.name === name)!.handler(a as any, {}) as Promise<{ content: { text: string }[]; isError?: boolean }>;
/** The main chat as the pages get it. */
const mainView = (h: Harness) => h.store.chatLines(200, 20, true).map(c => c.text);

/**
 * Owner, in objective A's thread, asks for more work; Nova proposes it with give_objective, and on a countdown project
 * the card starts by itself unless he says "cancel". Returns the new objective's id.
 */
async function proposeFromThread(h: Harness, nova: InstanceType<typeof Nova>, answer: ReturnType<typeof setup>['answer'], a: number): Promise<number> {
  let proposed = '';
  answer(async spec => {
    if (spec.effort === 'low') { await tool(spec, 'hand_over', { note: 'new work' }); return { text: 'On it.' }; }
    const r = await tool(spec, 'give_objective', { project: 'demo', title: 'CSV importer', objective: 'Add a CSV importer next to the export.', done_when: ['a CSV file imports'] });
    proposed = r.content[0].text;
    return { text: 'Proposed objective "CSV importer" from main: it starts by itself in 15 seconds unless you say cancel.' };
  });
  await nova.hear('also add a CSV importer to demo, next to this export', { stream: a });
  await settle(nova);
  const c = h.store.get<{ id: number; status: string; starts_at: number | null }>("SELECT id, status, starts_at FROM objectives WHERE title = 'CSV importer'");
  assert.ok(c, `Nova proposed the new work: ${proposed}`);
  assert.equal(c.status, 'waiting');
  assert.ok(c.starts_at, 'it starts by itself after the countdown');
  assert.match(proposed, /unless Owner says "cancel"/, 'the tool tells Nova to tell him "cancel" stops it');
  return c.id;
}

// ---------- a thread's "cancel" and the countdown it started ----------

test('BREAK: "cancel" typed in the thread where Nova just proposed new work on a countdown doesn\'t stop it, though Nova told him there to say cancel', async () => {
  const { h, nova, answer } = setup({ countdown: true });
  try {
    const a = objective(h, 'Alpha export');
    const c = await proposeFromThread(h, nova, answer, a);
    assert.ok(threadItems(h, h.objectives.get(a)!).some(i => /say cancel/.test(i.text)), `Nova told him in #${a}'s thread to say cancel`);
    const reply = await nova.hear('cancel', { stream: a });
    await settle(nova);
    assert.equal(h.objectives.get(c)!.status, 'cancelled', `his "cancel" in #${a}'s thread, right under the proposal it made, stops #${c} before it starts by itself (plain code said: ${reply})`);
    assert.equal(h.objectives.get(a)!.status, 'started', `and leaves #${a} alone`);
  } finally { h.objectives.stop(); }
});

test('"cancel" in the main chat still stops a countdown card proposed from a thread (its headline is there)', async () => {
  const { h, nova, answer } = setup({ countdown: true });
  try {
    const a = objective(h, 'Alpha export');
    const c = await proposeFromThread(h, nova, answer, a);
    assert.ok(mainView(h).some(t => new RegExp(`Starting in 15 seconds: objective #${c}`).test(t)), 'the countdown is a headline in the main chat');
    await nova.hear('cancel');
    assert.equal(h.objectives.get(c)!.status, 'cancelled');
    assert.equal(h.objectives.get(a)!.status, 'started');
  } finally { h.objectives.stop(); }
});

test('a bare "cancel" in a thread with no card of its own neither drops another card nor stops its own objective', async () => {
  const { h, nova } = setup();
  const a = objective(h, 'Alpha export');
  const b = objective(h, 'Beta billing');
  h.store.run("UPDATE objectives SET status = 'waiting' WHERE id = ?", b);
  await nova.hear('cancel', { stream: a });
  await settle(nova);
  assert.equal(h.objectives.get(b)!.status, 'waiting');
  assert.equal(h.objectives.get(a)!.status, 'started');
});

// ---------- the watcher's answer to his request lands where he asked ----------

/** Pull request #12, the one objective A's job opened, as GitHub and Nova's last read show it: ours, open, not a draft. */
function prTwelve(h: Harness, a: number) {
  const ja = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Job of A', brief: { goal: 'g', done_when: ['d'] }, kind: 'team', objectiveId: a });
  h.store.updateJob(ja, { pr_url: 'https://github.com/sam/demo/pull/12' });
  const pr = { number: 12, title: 'Alpha export', ours: true, fork: false, nova: true, jobId: ja, author: 'ziad', draft: false, state: 'OPEN', base: 'main', head: 'nova/alpha', headOid: 'abcdef1234567', checkList: [] };
  (h.pulls as any).cache.set('demo', { project: 'demo', repo: 'sam/demo', at: Date.now(), viewer: 'ziad', open: [pr], recent: [] });
  (h.pulls as any).repoOf = async () => 'sam/demo';
  (h.pulls as any).fetchOne = async () => ({ ...pr });
  (h.pulls as any).refresh = async () => [];
  h.pulls.ghRun = (async () => ({ code: 0, stdout: '', stderr: '' })) as any;
}

test("Nova's merge_when_green on his request is a headline in the main chat (the fix's FOR_OWNER)", async () => {
  const { h } = setup();
  const a = objective(h, 'Alpha export');
  prTwelve(h, a);
  const words = 'merge 12 when it is green';
  h.store.say('ziad', words, { project: 'demo', pr: 12 });
  const order = novaTools(h, { said: () => [{ text: words }] } as any).find(t => t.name === 'merge_when_green')!;
  const r = await order.handler({ project: 'demo', pr_number: 12, allowed_to_fail: [], owner_said: words } as any, {}) as { content: { text: string }[]; isError?: boolean };
  assert.ok(!r.isError, r.content[0].text);
  assert.ok(mainView(h).some(t => /I'll merge #12/.test(t)), 'his standing order is confirmed in the main chat');
});

// ---------- (d) the thread sessions stay apart under the fix ----------

test("(d) a thread's quick command reply and Nova's thread turn stay in that thread; the main chat and the other thread get nothing", async () => {
  const { h, nova, runs } = setup();
  const a = objective(h, 'Alpha export'), b = objective(h, 'Beta billing');
  await Promise.all([nova.hear('approve', { stream: a }), nova.hear('how is it going?', { stream: b }), nova.hear('hello')]);
  await settle(nova);
  const rows = h.store.all<{ who: string; text: string; stream: string | null; headline: number | null }>('SELECT who, text, stream, headline FROM chat ORDER BY id');
  assert.ok(rows.some(r => r.stream === `o${a}` && /Nothing of objective #\d+ waits for your OK/.test(r.text)), "A's refusal is in A's thread");
  assert.ok(!rows.some(r => r.stream !== `o${a}` && /Nothing of objective/.test(r.text)));
  assert.ok(runs.some(r => r.address === threadAddress(b)) && runs.some(r => r.address === NOVA), 'B and the main chat each had their own turn');
  assert.ok(!runs.some(r => r.address === threadAddress(a)), "A's quick command needed no model");
  assert.ok(!mainView(h).some(t => /how is it going|Nothing of objective/.test(t)), 'neither thread shows in the main chat');
});
