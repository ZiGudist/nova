// Attacks on the streams (job 40): Owner's words in one objective's thread must never act on another objective's work,
// what fails on his order must reach the main chat where he gave it, and an objective's mail must never reach another
// objective's Nova conversation. Tests named "BREAK: …" show a hole the change still has.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-streams-attack-test-'));

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova, threadAddress } = await import('../src/nova.ts');
const { NOVA } = await import('../src/mailbox.ts');
const { threadItems } = await import('../src/thread.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type RunOutcome = import('../src/runtime.ts').RunOutcome;
type Harness = InstanceType<typeof Harness>;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** A Nova on two projects whose model is a stand-in; every run is kept, and each address has its own session. */
function setup() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-streams-attack-'));
  const demo = mkdtempSync(join(tmpdir(), 'nova-streams-attack-demo-')), other = mkdtempSync(join(tmpdir(), 'nova-streams-attack-other-'));
  const h = new Harness(parseConfig({
    novaAccount: 'personal', accounts: { personal: { label: 'Personal' } },
    projects: { demo: { label: 'Demo', path: demo, accounts: ['personal'] }, other: { label: 'Other', path: other, accounts: ['personal'] } },
  }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  const runs: RunSpec[] = [];
  nova.runAgent = async spec => {
    runs.push(spec);
    return { sessionId: spec.fork ? `copy-${spec.address}` : `sess-${spec.address}`, text: spec.effort === 'low' ? 'Sure.' : 'Decided.', structured: null, isError: false, usageLimited: false, costUsd: 0, lastUuid: `u${runs.length}`, contextTokens: 9000 };
  };
  return { h, nova, runs };
}
/** An objective, as Nova's proposal and Owner's Start would leave it, written straight to the table. */
function objective(h: Harness, title: string, f: { status?: string; project?: string } = {}): number {
  const project = f.project ?? 'demo';
  const r = h.store.run('INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, why, done_when, status, design, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    Date.now(), project, `sam/${project}`, 'main', 'personal', 'nova', title, `The objective of ${title}.`, null, JSON.stringify([`${title} works`]), f.status ?? 'started', null, Date.now());
  return Number(r.lastInsertRowid);
}
/** An objective's task: an expert's job with its one step. */
const job = (h: Harness, o: number, project = 'demo') => {
  const id = h.store.createJob({ project, account: 'personal', lead: 'nova', title: `Job of #${o}`, brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId: o });
  h.store.addStep(id, { key: 'expert', title: `Job of #${o}`, role: 'expert', brief: 'b' });
  return id;
};
const settle = async (nova: { idle: boolean }) => { for (let i = 0; i < 400 && !nova.idle; i++) await sleep(5); };
/** The main chat as the pages get it. */
const mainView = (h: Harness) => h.store.chatLines(200, 20, true).map(c => c.text);
/** Records what plain code starts and drops, instead of doing it. */
function watchCards(h: Harness) {
  const acted: string[] = [];
  const get = h.objectives.get.bind(h.objectives);
  h.objectives.start = ((id: number) => { acted.push(`start #${id}`); return get(id) ?? null; }) as typeof h.objectives.start;
  h.objectives.cancel = ((id: number) => { acted.push(`drop #${id}`); return get(id) ?? null; }) as typeof h.objectives.cancel;
  return acted;
}
/** Nova, in objective #o's thread, asks Owner a yes/no question with buttons: what a bare "yes" or "no" there answers. */
function askInThread(h: Harness, o: number) {
  const id = h.store.say('nova', 'Shall I tell the expert to update the README too?', h.objectives.about(h.objectives.get(o)!), 'reply', undefined, null, { stream: `o${o}`, headline: true });
  h.store.setChoices(id, { question: 'Update the README too?', options: [{ label: 'Yes' }, { label: 'No' }], recommended: false });
}

// ---------- (b) his words in thread A never act on objective B ----------

test('BREAK: a bare "yes" typed in objective A\'s thread starts objective B\'s waiting card', async () => {
  const { h, nova } = setup();
  const a = objective(h, 'Alpha export');
  const b = objective(h, 'Beta billing rewrite', { status: 'waiting' });
  askInThread(h, a);
  const acted = watchCards(h);
  await nova.hear('yes', { stream: a });
  await settle(nova);
  assert.deepEqual(acted, [], `his "yes" in #${a}'s thread answers that thread, and never starts #${b}`);
});

test('BREAK: a bare "no" typed in objective A\'s thread drops objective B\'s waiting card', async () => {
  const { h, nova } = setup();
  const a = objective(h, 'Alpha export');
  const b = objective(h, 'Beta billing rewrite', { status: 'waiting' });
  askInThread(h, a);
  const acted = watchCards(h);
  await nova.hear('no', { stream: a });
  await settle(nova);
  assert.deepEqual(acted, [], `his "no" in #${a}'s thread answers that thread, and never drops #${b}`);
});

test('BREAK: a bare "cancel" typed in objective A\'s thread drops objective B\'s waiting card', async () => {
  const { h, nova } = setup();
  const a = objective(h, 'Alpha export');
  const b = objective(h, 'Beta billing rewrite', { status: 'waiting' });
  const acted = watchCards(h);
  await nova.hear('cancel', { stream: a });
  await settle(nova);
  assert.deepEqual(acted, [], `"cancel" in #${a}'s thread never drops #${b}`);
});

test('BREAK: a bare "approve" typed in objective A\'s thread approves a step of objective B\'s work', async () => {
  const { h, nova } = setup();
  const a = objective(h, 'Alpha export');
  const b = objective(h, 'Beta billing rewrite');
  const jb = job(h, b);
  const asked = h.approvals.request({ agent: `demo/job${jb}/build`, tool: 'Bash', input: { command: 'npm publish' }, reason: 'it publishes', jobId: jb });
  await nova.hear('approve', { stream: a });
  await settle(nova);
  assert.equal(h.approvals.get(asked.id)!.status, 'pending', `"approve" in #${a}'s thread never decides #${b}'s approval`);
});

test('a bare "yes" in the main chat still starts the one waiting card, as before', async () => {
  const { h, nova } = setup();
  const b = objective(h, 'Beta billing rewrite', { status: 'waiting' });
  const acted = watchCards(h);
  await nova.hear('yes');
  assert.deepEqual(acted, [`start #${b}`]);
});

test('an explicit "go N" in a thread is his own word for N, and starts it', async () => {
  const { h, nova } = setup();
  const a = objective(h, 'Alpha export');
  const b = objective(h, 'Beta billing rewrite', { status: 'waiting' });
  const acted = watchCards(h);
  await nova.hear(`go ${b}`, { stream: a });
  assert.deepEqual(acted, [`start #${b}`]);
});

// ---------- failures on his order reach the main chat ----------

test('BREAK: a merge Owner orders in the main chat that GitHub refuses says so only in the objective\'s thread, never in the main chat', async () => {
  const { h, nova } = setup();
  const a = objective(h, 'Alpha export');
  const ja = job(h, a);
  h.store.updateJob(ja, { pr_url: 'https://github.com/sam/demo/pull/12' });
  (h.pulls as any).all = () => [{ project: 'demo', repo: 'sam/demo', at: Date.now(), open: [{ number: 12, ours: true, fork: false, title: 'Alpha export', base: 'main', head: 'nova/alpha', headOid: 'abcdef1234567', checkList: [], draft: false }], recent: [] }];
  (h.pulls as any).merge = async () => { throw new Error('Not merged: it conflicts with main.'); };
  const reply = await nova.hear('merge 12');
  assert.match(String(reply), /Merging pull request #12/, 'plain code takes his order in the main chat');
  await sleep(20);
  assert.ok(threadItems(h, h.objectives.get(a)!).some(i => /Not merged/.test(i.text)), 'its thread has the failure');
  assert.ok(mainView(h).some(t => /Not merged/.test(t)), 'the merge he ordered in the main chat failed: a failure is a headline there too');
});

// ---------- (e) an objective's mail never reaches another objective's session ----------

test("an expert's question about its own task reaches its own objective's thread session, and no other", async () => {
  const { h, nova, runs } = setup();
  const mine = objective(h, 'Alpha export');
  const other = objective(h, 'Beta billing rewrite');
  const theirs = objective(h, 'Gamma on other', { project: 'other' });
  const jm = job(h, mine);
  const [step] = h.store.steps(jm);
  h.store.updateStep(step.id, { status: 'running', attempts: 1 });
  await (h as any).handleReport(jm, step.id, { sessionId: 's1', text: '', structured: { status: 'question', summary: 'two ways', question: 'Should Alpha export CSV?', checks: [] }, isError: false, usageLimited: false, costUsd: 0 });
  await settle(nova);
  assert.ok(runs.some(r => r.address === threadAddress(mine) && r.prompt.includes('Should Alpha export CSV?')));
  assert.ok(!runs.some(r => r.address !== threadAddress(mine) && r.prompt.includes('Should Alpha export CSV?')), `neither the main session nor #${other}'s or #${theirs}'s sees it`);
  assert.ok(!runs.some(r => r.address === NOVA), 'the main chat is not woken');
  assert.ok(!threadItems(h, h.objectives.get(theirs)!).some(i => /export CSV/.test(i.text)), `nor is it shown in #${theirs}'s thread`);
});
