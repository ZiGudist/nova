import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { deepOnly } from './quick-turns.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'nova-chief-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
/** A checkout of Owner's with a local bare repository as its origin, so a push lands somewhere a test can read. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'nova-chief-repo-'));
  sh('git init -q --bare -b main origin.git', root);
  sh('git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return { project, bare: join(root, 'origin.git'), root };
}
function setup() {
  const r = repo();
  const h = new Harness(parseConfig({ timeZone: 'Europe/Athens', novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: r.project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  const last = (who: string) => h.store.get<any>('SELECT * FROM chat WHERE who = ? ORDER BY id DESC LIMIT 1', who)!;
  return { h, nova, last, ...r };
}
// a turn here runs real git (a push to a local remote): on a loaded machine it can take longer than 2 seconds, and the
// wait only lasts while Nova is thinking, so a long limit costs a passing run nothing
const settle = async (nova: { thinking: boolean }) => { for (let i = 0; i < 2000 && nova.thinking; i++) await new Promise(r => setTimeout(r, 10)); };
const reply = (text: string) => ({ sessionId: 's', text, structured: null, isError: false, usageLimited: false, costUsd: 0 });
type Spec = { prompt: string; tools?: { name: string; handler: (a: any, x: any) => Promise<any> }[] };
const caller = (spec: Spec) => async (name: string, a: object) => { const r = await spec.tools!.find(t => t.name === name)!.handler(a, {}); return { text: r.content[0].text as string, error: !!r.isError }; };

test("Nova sees what reached Owner's chat without it, and the state his panels show", async () => {
  const { h, nova } = setup();
  const prompts: string[] = [];
  nova.runAgent = async spec => { prompts.push(spec.prompt); return reply('Noted.'); };

  // Owner starts a card himself, the watcher answers him, a task's result arrives: none of it is a Nova turn
  const o = await h.objectives.propose({ project: 'demo', title: 'Read-only sql', objective: 'x', done_when: ['d'] });
  h.store.addTask({ kind: 'work', project: 'demo', title: o.title, objective_id: o.id });
  h.objectives.start(o.id, 'Owner');
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
  const task = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id)!;
  h.store.say('watcher', "Demo git watcher: I can't push; Nova can.", { project: 'demo' });
  h.store.say('nova', 'an older reply of Nova\'s own');
  h.mail.send({ from: 'harness', to: 'nova', kind: 'summary', project: 'demo', subject: "Job 99 published (an expert's task)", body: 'b' });
  const failed = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'Ops rules', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.updateJob(failed, { status: 'failed', result: 'pnpm install failed: EPERM on .claude' });

  await nova.hear('what is the expert doing now?');
  await settle(nova);
  const [first] = prompts;
  const since = first.slice(first.indexOf('[since your last reply]'), first.indexOf('[state]'));
  assert.match(since, /Nova \(plain code\): Started objective #\d+ on Demo/, 'his Start press reaches Nova');
  assert.match(since, /watcher: Demo git watcher: I can't push; Nova can\./, "the watcher's answer to him reaches Nova");
  assert.doesNotMatch(since, /an older reply of Nova's own/, "Nova's own lines aren't repeated to it");
  assert.doesNotMatch(since, /harness: Job 99 published/, 'a line that only echoes mail is left out: the mail itself is in [mail]');
  assert.doesNotMatch(since, /what is the expert doing now/, 'his message in this turn comes once, after the state');
  // his line gets a quick turn, which takes a task's result along: it is news, with nothing to think through
  assert.match(first, /^\[quick turn\]/);
  assert.match(first, /\[mail\][\s\S]*Job 99 published/);
  const state = first.slice(first.indexOf('[state]'));
  assert.match(state, new RegExp(`Demo job ${task.id}, Read-only sql: the expert is at work\\.`), "its task is work under way");
  assert.match(state, /Ended in the last two hours: Demo job \d+ failed: pnpm install failed: EPERM on \.claude/);
  assert.doesNotMatch(state, /In a turn right now/, 'no lead takes turns');

  // the next turn shows only what is new since
  h.store.say('watcher', 'Demo git watcher: #7 is green.', { project: 'demo' });
  await nova.hear('and now?');
  await settle(nova);
  const second = prompts[1];
  assert.equal(prompts.length, 2, 'no mail needed thought, so no full turn ran');
  assert.match(second, /#7 is green/);
  assert.doesNotMatch(second, /I can't push/, 'a line Nova has seen is not shown again');
  assert.doesNotMatch(second, /Owner: what is the expert doing now/, 'nor his message from the turn before');
});

test("work starts on Owner's go-ahead, his whole message, carrying the design to its expert; stop and its number stops it", async () => {
  const { h, nova, last } = setup();
  const results: Record<string, { text: string; error: boolean }> = {};
  nova.runAgent = deepOnly(async spec => {
    if (!spec.prompt.includes('Owner:')) return reply('SILENT');
    const call = caller(spec as Spec);
    const base = { project: 'demo', title: 'CSV export', objective: 'Export orders as CSV.', done_when: ['a CSV downloads'], design: 'A /export route streaming rows; no new dependency. Owner: "plain CSV, no Excel".', start_now: true };
    results.paraphrase = await call('give_objective', { ...base, owner_said: 'go ahead' });
    results.part = await call('give_objective', { ...base, owner_said: 'go ahead with the csv export' });
    results.whole = await call('give_objective', { ...base, owner_said: 'Go ahead with the CSV export, plain CSV.' });
    return reply('Started.');
  });
  await nova.hear('go ahead with the CSV export, plain CSV');
  await settle(nova);
  assert.ok(results.paraphrase.error && results.part.error, 'anything but his whole message is refused, before a card is made');
  assert.match(results.paraphrase.text, /only on Owner's own word in this turn/);
  assert.equal(results.whole.error, false, results.whole.text);
  assert.match(results.whole.text, /Its expert starts on Personal/);
  const [o] = h.store.all<any>('SELECT * FROM objectives');
  assert.equal(h.store.all('SELECT 1 FROM objectives').length, 1, 'the refused starts left nothing behind');
  assert.equal(o.status, 'started');
  assert.match(o.decided_by, /^Owner, on their go-ahead: "go ahead with the CSV export, plain CSV"$/);
  assert.equal(h.store.get('SELECT 1 FROM chat WHERE text LIKE ?', 'Waiting for your OK%'), undefined, 'no card asks him again');
  assert.match(h.store.get<any>("SELECT text FROM chat WHERE who = 'system' AND text LIKE 'Started objective%'")!.text, /^Started objective #\d+ on Demo/);
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM mail WHERE kind = 'objective'"); i++) await new Promise(r => setTimeout(r, 25));
  const brief = h.store.get<any>("SELECT * FROM mail WHERE kind = 'objective'")!;
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id)!;
  assert.equal(brief.to_addr, `demo/job${job.id}/expert`);
  assert.match(brief.body, /THE DESIGN, agreed by Nova and Owner\. Work within it;[\s\S]*A \/export route streaming rows/);
  assert.equal(h.store.all("SELECT 1 FROM mail WHERE to_addr LIKE '%/lead.%'").length, 0, 'no lead hears of it');

  // a mail-only turn has no word of his: nothing starts
  const go = await (async () => {
    let r: any;
    nova.runAgent = async spec => {
      assert.doesNotMatch(spec.prompt, /Started objective/, "the start Nova's own tool made is not news to it next turn");
      r = await caller(spec as Spec)('give_objective', { project: 'demo', title: 'More', objective: 'x', done_when: ['d'], start_now: true, owner_said: 'go ahead with the CSV export, plain CSV' });
      return reply('SILENT');
    };
    h.mail.send({ from: 'harness', to: 'nova', kind: 'question', project: 'demo', subject: "expert asks: Which format? (an expert's task)", body: 'b' });
    await new Promise(res => setTimeout(res, 20));
    await settle(nova);
    return r;
  })();
  assert.ok(go.error);
  assert.match(go.text, /Owner said nothing in this turn/);

  // "stop N" stops started work: its task is cancelled, which stops its expert, and no one else is told
  await nova.hear(`stop ${o.id}`);
  assert.match(last('nova').text, new RegExp(`^Stopped objective #${o.id} on Demo`));
  assert.equal(h.objectives.get(o.id)!.status, 'stopped');
  assert.equal(h.store.job(job.id)!.status, 'cancelled');
  assert.equal(h.store.get("SELECT 1 FROM mail WHERE subject LIKE 'Objective #% stopped%'"), undefined);
  const { taskList } = await import('../src/tasks.ts');
  h.store.addTask({ kind: 'work', project: 'demo', title: o.title, objective_id: o.id });
  assert.deepEqual([taskList(h)[0].state, taskList(h)[0].status], ['dropped', 'stopped: you said stop']);
});

test('Nova decides the questions Owner leaves to it, and each decision is a line in his chat', async () => {
  const { h, nova, last } = setup();
  const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'x', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ?', o.id)!;
  const [step] = h.store.steps(job.id);
  h.store.updateStep(step.id, { status: 'question' });
  nova.runAgent = async spec => {
    await caller(spec as Spec)('answer_task', { step_id: step.id, whose: 'nova', answer: 'Use the existing CSV writer; no new dependency, as the design says.' });
    return reply('SILENT');
  };
  h.mail.send({ from: 'harness', to: 'nova', kind: 'question', project: 'demo', jobId: job.id, subject: "expert asks: Which CSV library? (an expert's task)", body: 'b', handedBy: `demo/job${job.id}/expert` });
  await new Promise(res => setTimeout(res, 20));
  for (let i = 0; i < 200 && h.store.step(step.id)!.status === 'question'; i++) await new Promise(r => setTimeout(r, 10));
  await settle(nova);
  const answer = h.store.get<any>("SELECT * FROM mail WHERE kind = 'answer'")!;
  assert.deepEqual([answer.to_addr, answer.subject], [`demo/job${job.id}/expert`, `Nova's decision (job ${job.id})`]);
  assert.match(h.store.step(step.id)!.next_message ?? '', /Nova's decision:\nUse the existing CSV writer/);
  const decided = h.store.get<any>("SELECT * FROM chat WHERE who = 'system' AND text LIKE 'Nova decided for %' ORDER BY id DESC LIMIT 1")!;
  assert.deepEqual([decided.text, decided.project], [`Nova decided for job ${job.id}'s expert: Use the existing CSV writer; no new dependency, as the design says.`, 'demo']);
  void last;
});

test("Nova pushes Owner's branch only on his word, only what is new, and never over GitHub's commits", async () => {
  const { h, nova, last, project, bare, root } = setup();
  sh('echo two >> a.txt && git commit -qam two && echo three >> a.txt && git commit -qam three', project);
  const local = sh('git rev-parse main', project);
  let results: { text: string; error: boolean }[] = [];
  let calls: object[] = [];
  nova.runAgent = deepOnly(async spec => {
    results = [];
    for (const a of calls) results.push(await caller(spec as Spec)('push', a));
    return reply('SILENT');
  });
  // a turn's run has ended once it made each call it was given: on a loaded machine its pushes outlast settle's wait
  const made = async (n: number) => { for (let i = 0; i < 3000 && results.length < n; i++) await new Promise(r => setTimeout(r, 10)); };
  const turn = async (words: string, ...args: object[]) => { calls = args; results = []; await nova.hear(words); await settle(nova); await made(args.length); return results; };

  let [notHis, noPush] = await turn('ship it', { project: 'demo', owner_said: 'push demo main' }, { project: 'demo', owner_said: 'ship it' });
  assert.ok(notHis.error && noPush.error);
  assert.match(notHis.text, /only on Owner's own word in this turn/);
  assert.match(noPush.text, /doesn't ask for a push/);
  assert.notEqual(sh('git rev-parse main', bare), local, 'nothing went out');

  const [pushed, again] = await turn('push demo main please', { project: 'demo', owner_said: 'push demo main please' }, { project: 'demo', owner_said: 'push demo main please' });
  assert.equal(pushed.error, false, pushed.text);
  assert.match(pushed.text, /^Pushed main to the origin remote: [0-9a-f]{7}\.\.[0-9a-f]{7}, 2 commits, on your word\./);
  assert.match(pushed.text, /three\n[0-9a-f]+ two/);
  assert.equal(sh('git rev-parse main', bare), local, "GitHub's main is now his");
  assert.match(last('system').text, /^Pushed main to the origin remote/);
  assert.ok(again.error, 'one message of his is one push');

  // a button pressed under Nova's question about pushing is his word too
  sh('echo four >> a.txt && git commit -qam four', project);
  const [byButton] = await (async () => { calls = [{ project: 'demo', owner_said: 'Yes' }]; results = []; await nova.hear('Yes', { answering: 'Push demo main now?' }); await settle(nova); await made(1); return results; })();
  assert.equal(byButton.error, false, byButton.text);

  // GitHub moved on without him: refused, and his checkout is left as it was
  const other = join(root, 'other');
  sh(`git clone -q ${bare} other && cd other && git config user.email t@example.com && git config user.name Test && echo x > b.txt && git add -A && git commit -qm theirs && git push -q origin main`, root);
  sh('echo five >> a.txt && git commit -qam five', project);
  const before = sh('git rev-parse main', project);
  const [behind] = await turn('push it', { project: 'demo', branch: 'main', owner_said: 'push it' });
  assert.ok(behind.error);
  assert.match(behind.text, /has commits this checkout doesn't have .*Pull them first: git -C .* pull --ff-only origin main/);
  assert.equal(sh('git rev-parse main', project), before, 'nothing in his checkout moved');
  assert.equal(sh('git rev-parse main', other), sh('git rev-parse main', bare), "GitHub's commit is still there");

  // once he has their commit but went another way, still refused: Nova never overwrites
  sh('git fetch -q origin', project);
  const [diverged] = await turn('push it now', { project: 'demo', owner_said: 'push it now' });
  assert.match(diverged.text, /have gone different ways/);

  // Nova's own job branches are the harness's to push
  sh('git branch nova/9-thing', project);
  const [job] = await turn('push nova/9-thing', { project: 'demo', branch: 'nova/9-thing', owner_said: 'push nova/9-thing' });
  assert.match(job.text, /is a Nova job branch/);
  void h;
});

test("the brief is a Nova turn of its own: code gathers the facts since the last one, Nova writes it, and its plan waits for Owner's go", async () => {
  const { h, nova, last } = setup();
  const o = await h.objectives.propose({ project: 'demo', title: 'Ops rules', objective: 'x', done_when: ['d'] });
  // started, as start() leaves it, with its task's job made here
  h.store.run("UPDATE objectives SET status = 'started', decided_at = ?, decided_by = 'Owner' WHERE id = ?", Date.now(), o.id);
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'Ops rules', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId: o.id });
  h.store.updateJob(job, { phase: 'prepare' });
  h.store.updateJob(job, { status: 'failed', result: 'pnpm install failed: EPERM' });
  h.store.say('system', `Nova decided for job ${job}'s expert: use the existing CSV writer.`, { project: 'demo' });
  const a = h.approvals.request({ agent: `demo/job${job}/ops`, tool: 'Bash', input: { command: 'terraform apply' }, reason: 'cloud', jobId: job });
  h.accounts.save('personal', { fiveHour: 0.42, sevenDay: 0.3, fiveHourResets: null, sevenDayResets: null, status: 'allowed', at: Date.now() });
  // waiting on him but on no card: an approval outside any job, and one of his own pull requests ready to merge
  const loose = h.approvals.request({ agent: 'nova/errand-3', tool: 'Bash', input: { command: 'aws s3 ls' }, reason: 'cloud' });
  (h.pulls as any).cache.set('demo', { project: 'demo', repo: 'o/r', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], at: Date.now(), recent: [],
    open: [{ number: 41, title: 'His own fix', url: 'u', author: 'me', draft: false, createdAt: '', updatedAt: '', base: 'main', head: 'fix', headOid: 'h', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1, checkList: [], files: [], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: false, jobId: null, behindBy: 0 }] });
  const specs: Spec[] = [];
  const results: { text: string; error: boolean }[] = [];
  nova.runAgent = async spec => {
    specs.push(spec as Spec);
    const call = caller(spec as Spec);
    results.push(await call('give_objective', { project: 'demo', title: 'Retry the ops rules', objective: 'Retry with the cache fixed.', done_when: ['installs pass'] }));
    results.push(await call('give_objective', { project: 'demo', title: 'Starts by itself?', objective: 'x', done_when: ['d'], start_now: true, owner_said: 'go' }));
    return reply(`Morning. Job ${job} failed while preparing; approval #${a.id} waits. Plan: retry the ops rules, proposed.`);
  };
  const brief = h.automations.list().find(x => x.kind === 'brief')!;
  const run = await h.automations.run(brief.id, 'manual');
  assert.equal(run.status, 'done', run.error ?? '');
  const prompt = specs[0].prompt;
  assert.match(prompt, /\[brief\] It is .+ in Athens: time for Owner's (morning|evening) brief\. Write the owner's brief from the facts below/);
  assert.match(prompt, new RegExp(`Jobs failed: \\n- Demo job ${job} "Ops rules" \\(objective #${o.id}\\): failed while preparing: pnpm install failed: EPERM`));
  assert.match(prompt, new RegExp(`Nova's own decisions for the experts: \\n- Nova decided for job ${job}'s expert: use the existing CSV writer\\.`));
  const waiting = prompt.slice(prompt.indexOf('Waiting on Owner, most urgent first:'), prompt.indexOf('\nUsage:'));
  assert.equal(waiting, `Waiting on Owner, most urgent first: \n- approval: Demo, objective #${o.id} "Ops rules": demo/job${job}/ops: terraform apply\n- approval: #${loose.id} nova/errand-3: aws s3 ls\n- merge: Demo #41 "His own fix" is ready to merge into main`, 'what no card holds is there too, ranked');
  assert.match(prompt, /Usage: \n- Personal: 5 hours 42%, week 30%/);
  assert.equal(results[0].error, false, results[0].text);
  assert.equal(h.objectives.waiting().length, 1, "the plan's objective is a card he starts with go");
  assert.ok(results[1].error, 'nothing in a brief starts by itself');
  assert.match(results[1].text, /only on Owner's own word in this turn/);
  assert.deepEqual([last('nova').kind, last('nova').project], ['brief', null]);
  assert.match(last('nova').text, /^Morning\./);

  // the next brief covers only what happened since this one
  nova.runAgent = async spec => { specs.push(spec as Spec); return reply('Evening. Quiet.'); };
  await h.automations.run(brief.id, 'manual');
  assert.match(specs[1].prompt, /Jobs failed: none/);
  assert.match(specs[1].prompt, /Nova's own decisions for the experts: none/);

  // a reply in a turn Owner started is a reply; one to mail alone is neither
  nova.runAgent = async () => reply('On it.');
  await nova.hear('how are things?');
  await settle(nova);
  assert.deepEqual([last('nova').text, last('nova').kind], ['On it.', 'reply']);
  nova.runAgent = async () => reply('A task finished.');
  h.mail.send({ from: 'harness', to: 'nova', kind: 'question', project: 'demo', subject: "expert asks: Done? (an expert's task)", body: 'b' });
  await new Promise(res => setTimeout(res, 20));
  await settle(nova);
  assert.deepEqual([last('nova').text, last('nova').kind], ['A task finished.', null]);
});

test("Nova remembers how Owner works: his rules on his own word, habits on evidence, each a line in his chat, followed by Nova and the experts", async () => {
  const { h, nova, last } = setup();
  const results: Record<string, { text: string; error: boolean }> = {};
  const prompts: string[] = [];
  nova.runAgent = deepOnly(async spec => {
    prompts.push(spec.prompt);
    if (!spec.prompt.includes('Owner:')) return reply('SILENT');
    const call = caller(spec as Spec);
    results.paraphrase = await call('remember', { kind: 'rule', text: 'Run the e2e tests before a pull request.', owner_said: 'always run e2e' });
    results.rule = await call('remember', { kind: 'rule', text: 'Run the e2e tests before a pull request.', owner_said: 'From now on, always run the e2e tests before a PR.' });
    results.thin = await call('remember', { kind: 'habit', text: 'Prefers plain CSV.', evidence: 'once' });
    results.habit = await call('remember', { kind: 'habit', text: 'Prefers plain CSV over Excel exports.', project: 'demo', evidence: 'He chose plain CSV for the orders export and again for the invoices export.' });
    results.nowhere = await call('remember', { kind: 'habit', text: 'x', project: 'nope', evidence: 'He did it twice, on two different days.' });
    return reply('Noted both.');
  });
  await nova.hear('From now on, always run the e2e tests before a PR.');
  await settle(nova);
  assert.match(results.paraphrase.text, /only on Owner's own word in this turn/);
  assert.equal(results.rule.error, false, results.rule.text);
  assert.match(results.thin.text, /needs its evidence/);
  assert.equal(results.habit.error, false, results.habit.text);
  assert.match(results.nowhere.text, /no project called nope/);
  const [habit, rule] = h.store.ways();
  assert.deepEqual([rule.kind, rule.text, rule.project, rule.words, rule.active], ['rule', 'Run the e2e tests before a pull request.', null, 'From now on, always run the e2e tests before a PR.', 1]);
  assert.equal(rule.chat_id, h.store.get<any>("SELECT id FROM chat WHERE who = 'ziad' ORDER BY id DESC LIMIT 1").id);
  assert.deepEqual([habit.kind, habit.project, habit.words], ['habit', 'demo', 'He chose plain CSV for the orders export and again for the invoices export.']);
  const lines = h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'system' AND text LIKE 'Noted how you work:%' ORDER BY id").map(c => c.text);
  assert.deepEqual(lines, ['Noted how you work: Run the e2e tests before a pull request.', 'Noted how you work: Prefers plain CSV over Excel exports. (on Demo) (a habit Nova noticed)']);

  // the next turn's [now] carries them, as they changed, and an expert's notes carry the global ones, its project's and
  // its project's lessons
  const remember = nova.runAgent;
  nova.runAgent = async spec => { prompts.push(spec.prompt); return reply('You are welcome.'); };
  await nova.hear('thanks');
  await settle(nova);
  assert.match(prompts.at(-1)!, /\[now\][\s\S]*How Owner works, noted from their words and choices; follow it:\n- #\d+ Prefers plain CSV over Excel exports\. \(on Demo\) \(a habit noticed in their choices\)\n- #\d+ Run the e2e tests before a pull request\./);
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'nova', title: 'Export', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert' });
  h.store.post(job, `demo/job${job}/expert`, 'lesson', 'The export tests need the fixtures seeded first.');
  h.store.addWay({ kind: 'rule', text: 'Elsewhere only.', project: 'other', words: 'w', chat_id: null });
  // the same note again is not a second one
  nova.runAgent = remember;
  await nova.hear('From now on, always run the e2e tests before a PR.');
  await settle(nova);
  assert.match(results.habit.text, /^Already noted as habit #\d+\.$/);
  assert.deepEqual(h.store.ways().map(w => w.text).sort(), ['Elsewhere only.', 'Prefers plain CSV over Excel exports.', 'Run the e2e tests before a pull request.']);
  const lead = h.projectNotes('demo');
  assert.match(lead, /How Owner works, noted from their words and choices; follow it:\n- #\d+ Prefers plain CSV over Excel exports\. \(a habit noticed in their choices\)\n- #\d+ Run the e2e tests before a pull request\./);
  assert.doesNotMatch(lead, /Elsewhere only/, "another project's notes stay there");
  assert.match(lead, new RegExp(`Lessons from this project's recent jobs, newest first\\. Where one says the sandbox or the rules block something[^\\n]*your shell has none of those limits now\\.\\n- job ${job}: The export tests need the fixtures seeded first\\.`));

  // his rule goes only on his word; a habit of Nova's goes with a reason
  nova.runAgent = deepOnly(async spec => {
    if (!spec.prompt.includes('Owner:')) return reply('SILENT');
    const call = caller(spec as Spec);
    results.keep = await call('forget', { id: rule.id, owner_said: 'stop it' });
    results.drop = await call('forget', { id: rule.id, owner_said: 'Drop the e2e rule, it is too slow.' });
    results.why = await call('forget', { id: habit.id });
    results.habitGone = await call('forget', { id: habit.id, reason: 'He picked Excel for the reports.' });
    return reply('Dropped.');
  });
  await nova.hear('Drop the e2e rule, it is too slow.');
  await settle(nova);
  assert.ok(results.keep.error);
  assert.equal(results.drop.error, false, results.drop.text);
  assert.match(results.why.text, /Say why/);
  assert.equal(results.habitGone.error, false);
  assert.deepEqual(h.store.ways(true).map(w => w.text), ['Elsewhere only.']);
  assert.match(last('system').text, /^No longer noted: Prefers plain CSV/);
});
