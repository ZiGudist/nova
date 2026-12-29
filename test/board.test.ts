import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'nova-board-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { attention, board, stepState, FINISHED_MS } = await import('../src/board.ts');
const { threadItems } = await import('../src/thread.ts');
const { STALE_MS, IDLE_MS } = await import('../src/runtime.ts');
const { loadToken, startServer } = await import('../src/server.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'nova-board-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  return { h, nova };
}
const until = async (ok: () => unknown, what: string, ms = 20_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};
/** The task code started for an objective Owner started: its job, once its worktree is ready. */
async function taskOf(h: InstanceType<typeof Harness>, objective: number) {
  await until(() => h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", objective), "the objective's task");
  return h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', objective)!;
}
const brief = { goal: 'g', done_when: ['d'] };
const card = (h: InstanceType<typeof Harness>, key: string) => board(h).find(c => c.key === key);
const pulls = (h: InstanceType<typeof Harness>, open: unknown[], recent: unknown[] = []) => (h.pulls as any).cache.set('demo', { project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open, recent, at: Date.now() });
const fakePr = (over: Record<string, unknown> = {}) => ({ number: 7, title: 'CSV export', url: 'https://github.com/owner/name/pull/7', author: 'me', draft: false, createdAt: '', updatedAt: '', base: 'main', head: 'nova/1-x', headOid: 'h1', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1, checkList: [], files: [], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: true, jobId: null, behindBy: 0, ...over });

test('one function decides where a card goes: waiting on Owner wins, then stopped, failed, working, in review, done', () => {
  const failure = { kind: 'failure' as const, text: 'f' }, approval = { kind: 'approval' as const, text: 'a', approvalId: 3 };
  assert.deepEqual(attention({ needs: [failure, approval], failed: true, working: true }), { bucket: 'needs-you', needsYou: approval }, 'an agent stopped on him comes before a failure he has not seen');
  assert.equal(attention({ needs: [{ kind: 'merge', text: 'm', pr: 7 }, { kind: 'start', text: 's' }] }).needsYou!.kind, 'start');
  assert.equal(attention({ needs: [], stopped: true, failed: true }).bucket, 'stopped');
  assert.equal(attention({ needs: [], failed: true, working: true }).bucket, 'failed');
  assert.equal(attention({ needs: [], working: true, prOpen: true }).bucket, 'working');
  assert.equal(attention({ needs: [], prOpen: true }).bucket, 'in-review');
  assert.equal(attention({ needs: [] }).bucket, 'done');
});

test("a step's state is its status plus what its runs show, aged, and never a guess", () => {
  const now = Date.now();
  const at = (ago: number) => now - ago;
  assert.equal(stepState({ status: 'pending', updated_at: now }, undefined, now), 'pending');
  assert.equal(stepState({ status: 'waiting_approval', updated_at: now }, { state: 'done', updated_at: now }, now), 'needs-you');
  assert.equal(stepState({ status: 'done', updated_at: at(60_000) }, undefined, now), 'done');
  assert.equal(stepState({ status: 'done', updated_at: at(IDLE_MS + 1) }, undefined, now), 'idle');
  assert.equal(stepState({ status: 'cancelled', updated_at: now }, undefined, now), 'idle');
  assert.equal(stepState({ status: 'running', updated_at: at(60_000) }, { state: 'working', updated_at: at(60_000) }, now), 'working');
  assert.equal(stepState({ status: 'running', updated_at: at(60_000) }, { state: 'working', updated_at: at(STALE_MS + 1) }, now), 'stale', 'no sign of life for 15 minutes');
  assert.equal(stepState({ status: 'running', updated_at: at(STALE_MS + 1) }, undefined, now), 'stale');
  assert.equal(stepState({ status: 'running', updated_at: now }, { state: 'done', updated_at: now }, now), 'working', 'its run ended and the harness is merging its branch');
});

test("an objective's card follows its life: start, its expert at work, an approval, review, ready to merge, merged", async () => {
  const { h } = setup();
  const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'x', done_when: ['d'] });
  h.store.addTask({ kind: 'work', project: 'demo', title: o.title, objective_id: o.id, words: 'add a CSV export to demo' });
  let c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.needsYou?.kind, c.statusLine, c.words, c.label, c.unread], ['needs-you', 'start', 'waits for your Start', 'add a CSV export to demo', 'Demo', true]);
  assert.match(c.lastLine!, /^Waiting for your OK: objective #\d+ on Demo/);
  assert.match(c.lastLine!, /for an expert on Personal/);

  h.objectives.start(o.id, 'Owner', false);
  c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.statusLine], ['working', 'starting its expert'], 'its task is being made');

  const job = await taskOf(h, o.id);
  const [step] = h.store.steps(job.id);
  h.store.updateStep(step.id, { status: 'running' });
  h.store.agentState(`demo/job${job.id}/expert`, { role: 'expert', job_id: job.id, step_id: step.id, state: 'working', line: 'Writing the route.' });
  c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.statusLine, c.jobs[0].statusLine], ['working', `job ${job.id}: the expert is at work`, 'the expert is at work']);
  assert.deepEqual(c.jobs[0].steps.map(s => [s.key, s.state, s.line]), [['expert', 'working', 'Writing the route.']]);

  const a = h.approvals.request({ agent: `demo/job${job.id}/expert`, tool: 'Bash', input: { command: 'aws s3 ls' }, reason: 'cloud', jobId: job.id, stepId: step.id });
  c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.needsYou], ['needs-you', { kind: 'approval', text: `demo/job${job.id}/expert: aws s3 ls`, approvalId: a.id }]);
  h.approvals.decide(a.id, true);

  h.store.updateStep(step.id, { status: 'done' });
  h.store.updateJob(job.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/7' });
  c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.statusLine, c.pr], ['in-review', `job ${job.id}: pull request open, waiting for your merge`, { number: 7, url: 'https://github.com/owner/name/pull/7', state: 'open', checks: null, draft: false }]);
  pulls(h, [fakePr()]);
  c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.needsYou, c.pr!.checks], ['needs-you', { kind: 'merge', text: '#7 "CSV export" is ready to merge into main.', pr: 7 }, 'success']);
  pulls(h, [], [{ number: 7, title: 'CSV export', url: 'https://github.com/owner/name/pull/7', state: 'MERGED', at: '', author: 'me', base: 'main', head: 'nova/1-x', ours: true, failing: [] }]);
  c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.pr!.state], ['done', 'merged']);
});

test('a failure needs Owner until he opens its thread; stopped and long-finished work leave the board; questions and requests under way show', async () => {
  const { h, nova } = setup();
  const o = await h.objectives.propose({ project: 'demo', title: 'Flaky test', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  const job = (await taskOf(h, o.id)).id;
  h.store.updateJob(job, { phase: 'prepare' });
  h.store.updateJob(job, { status: 'failed', result: 'Could not prepare the job worktree: fetch failed' });
  let c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.needsYou], ['needs-you', { kind: 'failure', text: `Job ${job} failed while preparing: Could not prepare the job worktree: fetch failed` }]);
  h.store.setKv(`thread-seen:${o.id}`, String(Date.now() + 1));
  c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.unread], ['failed', false], 'seen: it waits among the failed');
  h.store.say('nova', 'I am looking at the fetch.', { project: 'demo', objectiveId: o.id });
  h.store.run('UPDATE chat SET at = at + 10 WHERE id = (SELECT max(id) FROM chat)');
  assert.equal(card(h, `objective:${o.id}`)!.unread, true, 'something new in its thread');
  assert.equal(card(h, `objective:${o.id}`)!.lastLine, 'I am looking at the fetch.');

  // a question Nova put to him about it needs him, until he says anything at all
  const q = h.store.say('nova', 'Retry, or drop it?', { project: 'demo', objectiveId: o.id });
  h.store.setChoices(q, { question: 'Retry the fix, or drop it?', options: [{ label: 'Retry' }, { label: 'Drop' }], recommended: true });
  assert.deepEqual(card(h, `objective:${o.id}`)!.needsYou, { kind: 'question', text: 'Retry the fix, or drop it?' });
  h.store.say('ziad', 'something else first');
  assert.equal(card(h, `objective:${o.id}`)!.bucket, 'failed');

  // stopped work is stopped; three days on, finished work leaves the board
  const s = await h.objectives.propose({ project: 'demo', title: 'Old idea', objective: 'x', done_when: ['d'] });
  h.objectives.cancel(s.id, 'Owner', false);
  assert.deepEqual([card(h, `objective:${s.id}`)!.bucket, card(h, `objective:${s.id}`)!.statusLine], ['stopped', 'dropped before it started']);
  h.store.run('UPDATE objectives SET at = ?, decided_at = ?, finished_at = ? WHERE id = ?', Date.now() - FINISHED_MS - 9e6, Date.now() - FINISHED_MS - 9e6, Date.now() - FINISHED_MS - 9e6, s.id);
  h.store.run('UPDATE chat SET at = ? WHERE objective_id = ?', Date.now() - FINISHED_MS - 9e6, s.id);
  assert.equal(card(h, `objective:${s.id}`), undefined);

  // a look-up under way is a card of its own, gone once it is answered; newest first
  const t = h.store.addTask({ kind: 'lookup', project: 'demo', title: 'When did hooks arrive?', words: 'when did hooks arrive?' });
  const cards = board(h);
  assert.equal(cards[0].key, `task:${t}`);
  assert.deepEqual([cards[0].bucket, cards[0].statusLine, cards[0].objectiveId, cards[0].taskId], ['working', 'being looked up', null, t]);
  h.store.finishTask(t, 'answered');
  assert.equal(card(h, `task:${t}`), undefined);
  void nova;
});

test("an objective's thread merges its chat, mail, step reports, status lines and the gates' board posts, in time order", async () => {
  const { h } = setup();
  const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner');
  const job = await taskOf(h, o.id);
  const [step] = h.store.steps(job.id);
  h.mail.send({ from: 'harness', to: 'nova', kind: 'question', project: 'demo', jobId: job.id, subject: 'expert asks: which columns?', body: 'All of them?', handedBy: `demo/job${job.id}/expert` });
  h.mail.send({ from: 'nova/research', to: 'nova', kind: 'research', project: 'demo', objectiveId: o.id, subject: 'Research: CSV quoting', body: 'RFC 4180.' });
  h.mail.send({ from: 'demo/watcher', to: 'nova', kind: 'question', project: 'demo', subject: 'Something else', body: 'not about it' });
  h.store.updateStep(step.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: 'Added /export.', checks: [] }) });
  h.store.post(job.id, 'harness', 'note', 'Verify: ✓ npm test (.)');
  h.store.post(job.id, `demo/job${job.id}/expert`, 'finding', 'a worker finding');
  const items = threadItems(h, h.objectives.get(o.id)!);
  const text = items.map(i => `${i.who}|${i.kind}|${i.text.split('\n')[0]}`);
  assert.ok(items.every((x, i) => i === 0 || items[i - 1].at <= x.at), 'oldest first');
  for (const want of [/^system\|null\|Started objective #\d+ on Demo/, /^nova\|objective\|Objective #\d+: CSV export$/, /^system\|status\|Job \d+: getting ready$/, /^nova\|plan\|CSV export$/, /^nova\|research\|Research: CSV quoting$/, /^step\|done\|expert \(expert\), done: Added \/export\.$/, /^system\|note\|Verify: ✓ npm test/]) {
    assert.ok(text.some(t => want.test(t)), `${want} in\n${text.join('\n')}`);
  }
  assert.ok(!text.some(t => t.includes('Something else')), 'mail about other work is not in it');
  assert.ok(!text.some(t => t.includes('a worker finding')), "a worker's findings are in its report and on the job board");
  assert.ok(!text.some(t => t.includes('which columns')), "the harness's question repeats what its step reported");
});

// the state route, through the real server
const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); }); });
const served = setup();
const server = startServer(served.h, served.nova, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const token = loadToken(home);

test('/api/state carries the board and every agent state, read side applied', async () => {
  const { h } = served;
  const o = await h.objectives.propose({ project: 'demo', title: 'From the state route', objective: 'x', done_when: ['d'] });
  h.store.agentState('demo/lead.personal', { role: 'lead', state: 'done' });
  h.store.run("UPDATE agent_state SET updated_at = ? WHERE address = 'demo/lead.personal'", Date.now() - IDLE_MS - 1000);
  const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-nova-token': token } })).json() as any;
  assert.equal(state.board.find((c: any) => c.key === `objective:${o.id}`)?.bucket, 'needs-you');
  assert.deepEqual(state.agentStates.map((a: any) => [a.address, a.state]), [['demo/lead.personal', 'idle']]);
});

const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { 'x-nova-token': token, 'content-type': 'application/json', ...(init.headers as any) } });

test("Owner talks into an objective's thread: his line is in its thread, goes to its expert as his own word, and the thread's Nova sees it next turn, the main one never", async () => {
  const { h, nova } = served;
  const o = await h.objectives.propose({ project: 'demo', title: 'Thread me', objective: 'x', done_when: ['d'], design: 'A /export route.' });
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/objectives/${o.id}/thread`)).status, 401, 'the same token rules as every route');
  assert.equal((await api('/api/objectives/9999/thread')).status, 404);
  const early = await api(`/api/objectives/${o.id}/say`, { method: 'POST', body: JSON.stringify({ text: 'make it streaming' }) });
  assert.equal(early.status, 409, 'no expert listens before he starts it');
  assert.match((await early.json() as any).error, /hasn't started/);

  h.objectives.start(o.id, 'Owner', false);
  const job = await taskOf(h, o.id);
  assert.equal((await api(`/api/objectives/${o.id}/say`, { method: 'POST', body: JSON.stringify({ text: '  ' }) })).status, 400);
  const said = await (await api(`/api/objectives/${o.id}/say`, { method: 'POST', body: JSON.stringify({ text: 'Make it stream; no temp files.' }) })).json() as any;
  const line = h.store.get<any>('SELECT * FROM chat WHERE id = ?', said.chatId)!;
  assert.deepEqual([line.who, line.text, line.objective_id, line.project, line.kind], ['ziad', 'Make it stream; no temp files.', o.id, 'demo', 'thread']);
  assert.match(said.told, new RegExp(`^Job ${job.id} went back to its expert with it\\.$`));
  const mail = h.store.get<any>("SELECT * FROM mail WHERE kind = 'ziad' ORDER BY id DESC LIMIT 1")!;
  assert.deepEqual([mail.from_addr, mail.to_addr, mail.body, mail.objective_id], ['ziad', `demo/job${job.id}/expert`, 'Make it stream; no temp files.', o.id]);
  assert.match(h.store.steps(job.id)[0].next_message ?? '', /Owner says, on this task:\nMake it stream; no temp files\./, 'its expert hears it as his own word');

  const thread = await (await api(`/api/objectives/${o.id}/thread`)).json() as any;
  assert.equal(thread.objective.id, o.id);
  assert.deepEqual(thread.objective.done_when, ['d']);
  assert.equal(thread.design, 'A /export route.');
  const mine = thread.items.filter((i: any) => i.who === 'ziad');
  assert.deepEqual(mine.map((i: any) => [i.text, i.kind]), [['Make it stream; no temp files.', 'thread']], 'his line once, not again as the mail to the expert');
  assert.equal(board(h).find(c => c.key === `objective:${o.id}`)!.unread, false, 'he was in the thread when he wrote it');

  const prompts: { address: string; prompt: string }[] = [];
  nova.runAgent = async spec => { prompts.push({ address: spec.address, prompt: spec.prompt }); return { sessionId: 's', text: 'SILENT', structured: null, isError: false, usageLimited: false, costUsd: 0 }; };
  await nova.hear('anything new?');
  await nova.hear('anything new here?', { stream: o.id });
  for (let i = 0; i < 100 && !nova.idle; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(prompts.map(p => p.address), ['nova', `nova#o${o.id}`]);
  assert.doesNotMatch(prompts[0].prompt, /Make it stream/, "the main chat's Nova never sees a thread's line");
  assert.match(prompts[1].prompt, /Owner \(thread\): Make it stream; no temp files\./, "the thread's Nova does");
  assert.deepEqual((h.store.chatLines(200, 20, true)).filter(c => c.text.includes('Make it stream')), [], 'not in the main chat');

  h.store.say('system', 'Something new about it.', { project: 'demo', objectiveId: o.id });
  h.store.run('UPDATE chat SET at = ? WHERE id = (SELECT max(id) FROM chat)', Number(h.store.getKv(`thread-seen:${o.id}`)) + 1);
  assert.equal(board(h).find(c => c.key === `objective:${o.id}`)!.unread, true);
  await new Promise(r => setTimeout(r, 5));
  assert.equal((await api(`/api/objectives/${o.id}/seen`, { method: 'POST' })).status, 200);
  assert.equal(board(h).find(c => c.key === `objective:${o.id}`)!.unread, false, 'opening the thread clears it');

  h.objectives.drop(o.id, 'Owner', 'enough');
  const late = await api(`/api/objectives/${o.id}/say`, { method: 'POST', body: JSON.stringify({ text: 'one more thing' }) });
  assert.equal(late.status, 409);
  assert.match((await late.json() as any).error, /is stopped, so no expert is working on it\. New work on it goes through Nova/);
});

test('his notes on how he works are his to read, edit, switch off and delete, and /api/state carries them', async () => {
  const { h } = served;
  const id = h.store.addWay({ kind: 'rule', text: 'Ask before adding a dependency.', project: null, words: 'always ask me before adding a dependency', chat_id: null });
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/ways`)).status, 401);
  const all = await (await api('/api/ways')).json() as any[];
  assert.deepEqual(all.map(w => [w.id, w.text, w.active]), [[id, 'Ask before adding a dependency.', 1]]);
  assert.equal((await api(`/api/ways/${id}`, { method: 'PUT', body: JSON.stringify({ text: '' }) })).status, 400);
  assert.equal((await api(`/api/ways/${id}`, { method: 'PUT', body: JSON.stringify({ active: 'no' }) })).status, 400);
  const edited = await (await api(`/api/ways/${id}`, { method: 'PUT', body: JSON.stringify({ text: 'Ask before adding any dependency.', active: false }) })).json() as any;
  assert.deepEqual([edited.text, edited.active], ['Ask before adding any dependency.', 0]);
  assert.equal(h.store.ways(true).length, 0, 'switched off: no longer followed');
  const state = await (await api('/api/state')).json() as any;
  assert.deepEqual(state.ways.map((w: any) => [w.id, w.active]), [[id, 0]]);
  assert.equal((await api(`/api/ways/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await api(`/api/ways/${id}`, { method: 'DELETE' })).status, 404);
  assert.equal(h.store.ways().length, 0);
});

test('in the thread of a project called "nova", an old lead and its team, from before team mode was cut, are the lead and steps, not Nova', async () => {
  const project = setup().h.cfg.projects.demo.path;
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { nova: { label: 'Nova', path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  h.publicGate.applies = async () => false; // these tests reach no GitHub: the gate has its own (test/public-gate.test.ts)
  (h as any).tick = async () => {};
  // an objective handed to the nova project's lead, and the team job it planned, as their rows were left
  const o = await h.objectives.propose({ project: 'nova', title: 'Map teams', objective: 'x', done_when: ['d'] });
  h.store.run("UPDATE objectives SET status = 'started', lead = 'nova/lead.personal', decided_at = ? WHERE id = ?", Date.now(), o.id);
  const job = h.store.createJob({ project: 'nova', account: 'personal', lead: 'nova/lead.personal', title: 'Teams layer', brief, kind: 'team', objectiveId: o.id });
  h.store.addStep(job, { key: 'build', title: 'b', role: 'builder', brief: 'x' });
  h.store.post(job, 'nova/lead.personal', 'plan', 'Teams layer\n\nSteps: build');
  h.mail.send({ from: 'nova/lead.personal', to: 'nova', kind: 'summary', project: 'nova', jobId: job, subject: 'Job started', body: 'Building it.' });
  h.mail.send({ from: `nova/job${job}/build`, to: 'nova/lead.personal', kind: 'question', project: 'nova', jobId: job, subject: 'Which lane order?', body: 'b' });
  h.mail.send({ from: 'nova/research', to: 'nova', kind: 'research', project: 'nova', objectiveId: o.id, subject: 'Research: lanes', body: 'b' });
  const items = threadItems(h, h.objectives.get(o.id)!);
  const who = (subject: string) => items.find(i => i.text.includes(subject))?.who;
  assert.equal(who('Job started'), 'lead');
  assert.equal(who('Which lane order?'), 'step');
  assert.equal(who('Steps: build'), 'lead', "its plan, on the job's board");
  assert.equal(who('Research: lanes'), 'nova', "Nova's own helpers are still Nova");
});

test("work still under way shows the pull request still open, and a job's own line says its pull request merged as soon as a read shows it", async () => {
  const { h } = setup();
  const o = await h.objectives.propose({ project: 'demo', title: 'Hardening', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  const reworked = await taskOf(h, o.id);
  // two follow-up tasks on the same objective
  const merged = await h.startTask(h.objectives.get(o.id)!, 'personal', 'Palette'), going = await h.startTask(h.objectives.get(o.id)!, 'personal', 'Logins');
  // #7 is open and being reworked, #12 merged, and a third task is still at work: the objective goes on
  h.store.updateJob(reworked.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/7' });
  h.store.updateJob(merged.id, { status: 'done', phase: 'done', pr_url: 'https://github.com/owner/name/pull/12' });
  h.status(merged.id, 'pull request open, waiting for your merge');
  pulls(h, [fakePr({ mergeable: 'CONFLICTING', mergeState: 'DIRTY' })], [{ number: 12, title: 'Palette', url: 'https://github.com/owner/name/pull/12', state: 'MERGED', at: '', author: 'me', base: 'main', head: 'nova/2-x', ours: true, failing: [] }]);
  const c = card(h, `objective:${o.id}`)!;
  assert.deepEqual([c.bucket, c.pr!.number, c.pr!.state], ['working', 7, 'open'], 'the card shows #7, still open, not #12 beside work under way');
  assert.equal(c.statusLine, `job ${going.id}: the expert is at work`);

  h.store.emit('pulls', h.pulls.get('demo'));
  assert.equal(h.store.job(merged.id)!.status_line, 'pull request #12 merged into main', 'its own line, at once');
  assert.equal(h.store.job(reworked.id)!.status_line, 'pull request open, waiting for your merge', 'an open one is left as it is');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.objectives.get(o.id)!.status, 'started', 'and the objective goes on');
});
