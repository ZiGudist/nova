// Talking with Nova: every line of Owner's gets a quick turn on Nova's one conversation (low effort, its reply streaming,
// no tool that acts), which hands real thought and actions to a full turn with the same message. A line that comes while
// a full turn works gets a quick reply at once, from a copy of the conversation as it stood before that turn. The
// conversation starts afresh after quiet hours, once it grows long, or when what it was set up with changed, opening with
// the last day's chat; recall finds anything older; what changes while it goes on reaches it in [now]. Nova can search
// the web, and Linear's whoami is a read.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-talk-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova, QUIET_MS, FRESH_TOKENS, TEXT_MS, WORK_TOOLS } = await import('../src/nova.ts');
const { runAgent } = await import('../src/runtime.ts');
const { listedTools } = await import('../src/connectors.ts');
const { loadToken, startServer } = await import('../src/server.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type RunOutcome = import('../src/runtime.ts').RunOutcome;

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'nova-talk-repo-'));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh('git config user.email t@example.com && git config user.name Test', project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } } }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  // the stand-in for Nova's model: each run is kept, and answers as the test says, in conversation s1 by default
  const runs: RunSpec[] = [];
  let answer: (spec: RunSpec) => Promise<Partial<RunOutcome>> | Partial<RunOutcome> = () => ({ text: 'Fine.' });
  nova.runAgent = async spec => {
    runs.push(spec);
    const o = await answer(spec);
    return { sessionId: spec.fork ? 'copy' : 's1', text: '', structured: null, isError: false, usageLimited: false, costUsd: 0, lastUuid: `u${runs.length}`, contextTokens: 9000, ...o };
  };
  const last = (who: string) => h.store.get<any>('SELECT * FROM chat WHERE who = ? ORDER BY id DESC LIMIT 1', who);
  const lines = (who: string) => h.store.all<any>('SELECT * FROM chat WHERE who = ? ORDER BY id', who).map(c => c.text);
  return { h, nova, runs, last, lines, answer: (f: typeof answer) => { answer = f; } };
}
const settle = async (nova: { thinking: boolean }) => { for (let i = 0; i < 3000 && nova.thinking; i++) await sleep(10); };
const tool = (spec: RunSpec, name: string, a: object) => spec.tools!.find(t => t.name === name)!.handler(a as any, {}) as Promise<{ content: { text: string }[]; isError?: boolean }>;

test("a line of Owner's gets a quick turn on Nova's one conversation: low effort, a few minutes, its reply streaming, and the same tools a full turn has", async () => {
  const { h, nova, runs, last, answer } = setup();
  answer(spec => (spec.effort === 'low' ? { text: 'Doing well, thanks. Nothing needs you.' } : { text: 'SILENT' }));
  await nova.hear('Hi Nova, how are you?');
  await settle(nova);
  assert.equal(runs.length, 1, 'one turn: a quick one');
  const [q] = runs;
  assert.deepEqual([q.address, q.effort, q.maxMinutes, q.maxTurns, q.mailNotes, q.fork], ['nova', 'low', 3, 20, false, undefined]);
  assert.equal(typeof q.onText, 'function', 'its reply streams');
  assert.match(q.prompt, /^\[quick turn\]\n\n/);
  assert.match(q.prompt, /Owner: Hi Nova, how are you\?$/);
  assert.equal(last('nova').text, 'Doing well, thanks. Nothing needs you.');
  // a question mail needs thought: a full turn, at the role's effort, with every tool, and the mail in it
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'question', project: 'demo', subject: 'Which format?', body: 'CSV or Excel?' });
  await sleep(20);
  await settle(nova);
  assert.equal(runs.length, 2);
  const f = runs[1];
  assert.deepEqual([f.address, f.effort, f.maxMinutes, f.maxTurns, f.mailNotes], ['nova', undefined, undefined, undefined, undefined], "a full turn is the role's own");
  assert.match(f.prompt, /^\[full turn\]\n\n[\s\S]*\[mail\][\s\S]*Which format\?/);
  assert.deepEqual(q.tools!.map(t => t.name), f.tools!.map(t => t.name), 'the same tools in both, so the prompt cache holds');
  assert.equal(f.resume, 's1', 'one conversation: the full turn goes on with the quick one');
  assert.deepEqual(q.thinking, f.thinking, 'the same thinking too');
});

test('a quick turn takes the mail that is only news and names the mail that needs thought, which a full turn takes right after', async () => {
  const { h, nova, runs, answer } = setup();
  answer(() => ({ text: 'Noted.' }));
  // mail that came in before his line, unheard: as when Nova was away
  const heard = h.store.listeners('mail');
  h.store.removeAllListeners('mail');
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'summary', project: 'demo', subject: 'Planning objective 1', body: 'two jobs' });
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'question', project: 'demo', subject: 'Which format?', body: 'CSV or Excel for the export?' });
  for (const l of heard) h.store.on('mail', l as any);
  await nova.hear('anything new?');
  await settle(nova);
  assert.equal(runs.length, 2, 'a quick turn, then a full one');
  const [q, f] = runs;
  assert.match(q.prompt, /\[mail\][\s\S]*Planning objective 1[\s\S]*two jobs/, 'the news goes with the quick turn');
  assert.match(q.prompt, /\[mail for your full turn\] demo\/lead\.personal: Which format\?\n/);
  assert.doesNotMatch(q.prompt, /CSV or Excel/, 'what needs thought is only named');
  assert.match(f.prompt, /^\[full turn\]\n\n[\s\S]*\[mail\][\s\S]*Which format\?[\s\S]*CSV or Excel for the export\?/);
  assert.doesNotMatch(f.prompt, /two jobs/, 'the news was taken already');
  assert.equal(h.mail.unread('nova').length, 0);
  // news alone waits for his next line, as before: none comes after his quick turn read its mail, and no full turn runs for it
  answer(spec => { if (spec.effort === 'low') h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'summary', project: 'demo', subject: 'Job 2 done', body: 'b' }); return { text: 'Noted.' }; });
  await nova.hear('ok');
  await settle(nova);
  assert.equal(runs.length, 3, 'his quick turn, and no full turn after it');
  assert.equal(h.mail.unread('nova').length, 1, 'the news waits for his next line');
});

test('a quick turn may read and talk, never act: each tool that acts is refused with the way to hand over, and reads still work', async () => {
  const { nova, answer } = setup();
  const got: Record<string, { text: string; error: boolean }> = {};
  answer(async spec => {
    if (spec.effort !== 'low') return { text: 'SILENT' };
    for (const name of WORK_TOOLS) {
      const r = await tool(spec, name, { project: 'demo', title: 't', objective: 'o', done_when: ['d'], start_now: true, owner_said: 'go ahead', to: 'demo/lead.personal', subject: 's', body: 'b', answer: 'a', question: 'q', task: 't', services: ['linear'], session: 'x', kind: 'rule', text: 't', id: 1, objective_id: 1, job_id: 1, step_id: 1, words: 'w', reason: 'r' });
      got[name] = { text: r.content[0].text, error: !!r.isError };
    }
    const r = await tool(spec, 'list_jobs', {});
    got.list_jobs = { text: r.content[0].text, error: !!r.isError };
    return { text: 'Let me take that properly.' };
  });
  await nova.hear('go ahead');
  await settle(nova);
  assert.equal(Object.keys(got).length, WORK_TOOLS.size + 1);
  for (const name of WORK_TOOLS) {
    assert.ok(got[name].error, `${name} is refused in a quick turn`);
    assert.match(got[name].text, new RegExp(`^${name} waits for a full turn: call hand_over`));
  }
  assert.deepEqual(got.list_jobs, { text: 'No jobs.', error: false }, 'a read works');
});

test("hand_over takes the same message on to a full turn: the quick turn's line, then the full turn with his words and the note, his go-ahead still his", async () => {
  const { h, nova, runs, lines, answer } = setup();
  let started: { text: string; error: boolean } | null = null;
  answer(async spec => {
    if (spec.effort === 'low') {
      const r = await tool(spec, 'hand_over', { note: 'he wants the CSV export started, as designed' });
      assert.match(r.content[0].text, /^Handed over: a full turn takes Owner's message right after this one/);
      return { text: 'On it: starting the export now.' };
    }
    const r = await tool(spec, 'give_objective', { project: 'demo', title: 'CSV export', objective: 'Export orders as CSV.', done_when: ['a CSV downloads'], start_now: true, owner_said: 'Go ahead with the CSV export.' });
    started = { text: r.content[0].text, error: !!r.isError };
    assert.match((await tool(spec, 'hand_over', { note: 'again' })).content[0].text, /full turn already/, 'a full turn has no one to hand it to');
    return { text: 'Started objective 1.' };
  });
  await nova.hear('Go ahead with the CSV export.');
  await settle(nova);
  assert.equal(runs.length, 2);
  assert.match(runs[1].prompt, /^\[full turn\] Your quick turn handed Owner's message to you: he wants the CSV export started, as designed\n\n/);
  assert.match(runs[1].prompt, /Owner: Go ahead with the CSV export\.$/, 'the same message, his words');
  assert.equal(started!.error, false, started!.text);
  assert.equal(h.store.get<any>('SELECT status FROM objectives').status, 'started', 'his go-ahead counted in the full turn');
  assert.deepEqual(lines('ziad'), ['Go ahead with the CSV export.'], 'his line once');
  assert.deepEqual(lines('nova'), ['On it: starting the export now.', 'Started objective 1.']);
});

test("his answer to Nova's buttons goes straight to a full turn, and so does a call's line once handed over, still never his go-ahead", async () => {
  const { nova, runs, answer } = setup();
  answer(() => ({ text: 'Noted.' }));
  await nova.hear('CSV', { answering: 'Which format?' });
  await settle(nova);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].effort, undefined, 'a full turn');
  assert.match(runs[0].prompt, /^\[full turn\]\n\n[\s\S]*Owner: \(answering your question "Which format\?"\) CSV$/);
  let refused = '';
  answer(async spec => {
    if (spec.effort === 'low') { await tool(spec, 'hand_over', { note: 'start it' }); return { text: 'One moment.' }; }
    refused = (await tool(spec, 'give_objective', { project: 'demo', title: 't', objective: 'o', done_when: ['d'], start_now: true, owner_said: 'go ahead with it' })).content[0].text;
    return { text: 'It waits for you to type it.' };
  });
  await nova.hear('go ahead with it', { via: 'call' });
  await settle(nova);
  assert.match(refused, /words said on a live call may be misheard/);
});

test('a line that comes while a full turn works gets a quick reply at once, from a copy of the conversation as it stood before that turn; the full turn reads the exchange next', async () => {
  const { h, nova, runs, last, answer } = setup();
  answer(() => ({ text: 'Hello.' }));
  await nova.hear('hi');
  await settle(nova);
  // a failure mail starts a full turn, which works on while Owner writes
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  const texts: { since: number; text: string; aside?: boolean }[] = [];
  h.store.on('nova-text', (t: (typeof texts)[number]) => texts.push(t));
  answer(async spec => {
    if (spec.fork) { spec.onText!('Still on'); await sleep(TEXT_MS * 2); return { text: 'Still on the failed job; the rest is quiet.' }; }
    if (spec.effort !== 'low') { await held; return { text: 'Job 4 failed on a missing fixture; its lead is fixing it.' }; }
    return { text: 'Good.' };
  });
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'failure', project: 'demo', subject: 'Job 4 failed', body: 'fixture missing' });
  for (let i = 0; i < 100 && runs.length < 2; i++) await sleep(10);
  assert.equal(runs[1].effort, undefined, 'the full turn is under way');
  await nova.hear('anything else going on?');
  for (let i = 0; i < 100 && runs.length < 3; i++) await sleep(10);
  const aside = runs[2];
  assert.deepEqual([aside.address, aside.fork, aside.resume, aside.resumeAt, aside.effort, aside.mailNotes], ['nova/quick', true, 's1', 'u1', 'low', false], 'a copy of the conversation as it stood after the turn before');
  assert.match(aside.prompt, /^\[quick turn, while your full turn on mail from demo\/lead\.personal is still working: it sees this exchange when it ends\]/);
  assert.doesNotMatch(aside.prompt, /\[mail\]/, 'the copy takes no mail');
  for (let i = 0; i < 100 && last('nova')?.text !== 'Still on the failed job; the rest is quiet.'; i++) await sleep(10);
  assert.equal(last('nova').text, 'Still on the failed job; the rest is quiet.', 'he has his answer while the full turn works');
  assert.deepEqual(texts.map(t => [t.text, t.aside]), [['Still on', true]], 'its text streams, marked as the quick reply beside the full turn');
  assert.ok(nova.thinking, 'the full turn still works');
  release();
  await settle(nova);
  assert.equal(last('nova').text, 'Job 4 failed on a missing fixture; its lead is fixing it.');
  assert.equal(h.store.sessionId('nova'), 's1', 'the copy is not the conversation');
  await nova.hear('thanks');
  await settle(nova);
  const next = runs.at(-1)!.prompt;
  assert.match(next, /Owner: anything else going on\?/);
  assert.match(next, /you, in a quick reply while a full turn worked: Still on the failed job; the rest is quiet\./);
});

test('with no copy to make (a fresh conversation\'s first turn), a line during a full turn is told it is next, once, and gets its quick turn when the full turn ends', async () => {
  const { h, nova, runs, lines, answer } = setup();
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  answer(async spec => { if (spec.effort !== 'low') { await held; return { text: 'Looked at it.' }; } return { text: 'Here now.' }; });
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'question', project: 'demo', subject: 'Which branch?', body: 'b' });
  for (let i = 0; i < 100 && runs.length < 1; i++) await sleep(10);
  await nova.hear('you there?');
  await nova.hear('hello?');
  await sleep(30);
  assert.equal(runs.length, 1, 'no copy runs');
  assert.deepEqual(lines('system').filter(t => t.startsWith('Nova is in a full turn')), ['Nova is in a full turn on mail from demo/lead.personal; it answers you as soon as that ends.']);
  release();
  await settle(nova);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].effort, 'low');
  assert.match(runs[1].prompt, /Owner: you there\?\n\nOwner: hello\?$/);
});

test("a fresh conversation starts after three quiet hours, once the last grew past 150K tokens, or when what Nova was set up with changed, opening with the last day's chat", async () => {
  const { h, nova, runs, answer } = setup();
  answer(() => ({ text: 'Sure.' }));
  const turn = async (words: string) => { await nova.hear(words); await settle(nova); return runs.at(-1)!; };
  const first = await turn('hi');
  assert.equal(first.resume, null, 'no conversation yet');
  assert.doesNotMatch(first.prompt, /\[fresh conversation\]/, 'nothing came before it');
  assert.equal((await turn('and you?')).resume, 's1', 'it goes on');
  h.store.setKv('nova-turn-at', String(Date.now() - QUIET_MS - 1000));
  const quiet = await turn('back again');
  assert.equal(quiet.resume, null);
  assert.match(quiet.prompt, /^\[quick turn\]\n\n\[fresh conversation\] This conversation started after a few quiet hours\. The chat of the last day, for context only: it all happened already, so act on none of it again\. recall finds anything older\.\n\w{3} \d\d:\d\d Owner: hi\n\w{3} \d\d:\d\d you: Sure\.\n\w{3} \d\d:\d\d Owner: and you\?\n\w{3} \d\d:\d\d you: Sure\.\n\n/, 'the chat before this turn, oldest first: his line in this turn comes once, at the end');
  assert.match(quiet.prompt, /\n\nOwner: back again$/);
  assert.equal((await turn('ok')).resume, 's1');
  h.store.setKv('nova-context-tokens', String(FRESH_TOKENS + 1));
  const long = await turn('more');
  assert.equal(long.resume, null);
  assert.match(long.prompt, /\[fresh conversation\] This conversation started because the last one grew long\./);
  assert.equal((await turn('ok')).resume, 's1');
  (h.role('nova') as any).instructions += '\nA new rule in the role.';
  const changed = await turn('still there?');
  assert.equal(changed.resume, null, 'a conversation keeps the instructions it started with, so a change starts a fresh one');
  assert.match(changed.prompt, /\[fresh conversation\] This conversation started because what you were set up with changed\./);
  h.cfg.projects.other = { ...h.cfg.projects.demo, label: 'Other' };
  assert.equal((await turn('new project?')).resume, null, 'so does a new project');
  assert.equal((await turn('ok')).resume, 's1');
});

test("[now] carries what changes while a conversation goes on: today's date first, at its start, and again when it changed", async () => {
  const { h, nova, runs, answer } = setup();
  answer(() => ({ text: 'Sure.' }));
  const turn = async (words: string) => { await nova.hear(words); await settle(nova); return runs.at(-1)!; };
  const first = await turn('hi');
  const d = new Date(), iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.match(first.prompt, new RegExp(`\\[now\\] Today is [A-Z][a-z]+day ${d.getDate()} [A-Z][a-z]+ ${d.getFullYear()} \\(${iso}\\)\\.\nNo connectors are switched on`));
  assert.doesNotMatch(first.context!, /connectors/i, 'not in what the conversation is set up with, which it keeps');
  assert.doesNotMatch((await turn('ok')).prompt, /\[now\]/, 'unchanged, so not again');
  h.store.addWay({ kind: 'rule', text: 'Ask before adding a dependency.', project: null, words: 'always ask before a dependency', chat_id: null });
  assert.match((await turn('noted?')).prompt, /\[now\][\s\S]*How Owner works[\s\S]*Ask before adding a dependency\./);
  assert.doesNotMatch((await turn('ok')).prompt, /\[now\]/);
});

test("a task added in a quick turn is Nubla's, and one added in a full turn Nova's", async () => {
  const { h, nova, answer } = setup();
  (h.cfg as any).contexts = { hawthorn: { label: 'Hawthorn' } };
  answer(async spec => {
    const quick = spec.prompt.startsWith('[quick turn]');
    if (quick || spec.prompt.startsWith('[full turn]')) await tool(spec, 'add_task', { context: 'Hawthorn', title: quick ? 'from Nubla' : 'from Nova' });
    return { text: 'Added.' };
  });
  await nova.hear('add a Hawthorn task: from Nubla'); await settle(nova);
  await nova.hear('get Nova'); await settle(nova);
  await nova.hear('add a Hawthorn task: from Nova'); await settle(nova);
  assert.deepEqual(h.tracker.list().map(t => [t.key, t.title, (t as { addedBy?: string }).addedBy]), [['HAW-1', 'from Nubla', 'nubla'], ['HAW-2', 'from Nova', 'nova']]);
});

test('recall finds older chat by its words or its days, newest first, and reads back no secret', async () => {
  const { h, nova, answer } = setup();
  const day = (d: string) => Date.parse(`${d}T12:00:00`);
  h.store.run("INSERT INTO chat (at, who, text) VALUES (?, 'ziad', ?), (?, 'nova', ?), (?, 'ziad', ?), (?, 'system', ?)",
    day('2026-10-20'), 'Plan the CSV export for demo, with the key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', day('2026-10-21'), 'The CSV export plan: one route, no new dependency.',
    day('2026-10-25'), 'What about the 50%_off banner?', day('2026-10-25'), 'Started objective #3 on Demo.');
  const got: Record<string, string> = {};
  answer(async spec => {
    for (const [k, a] of Object.entries({ words: { words: 'csv export' }, day: { from: '2026-10-25', to: '2026-10-25' }, one: { words: 'csv', limit: 1 }, odd: { words: '50%_off' }, plain: { words: '50%' }, notAny: { words: '5%off' }, notOne: { words: 'o_f' }, none: { words: 'nothing like this' }, bad: { from: 'yesterday' }, empty: {} })) {
      const r = await tool(spec, 'recall', a);
      got[k] = `${r.isError ? 'ERROR ' : ''}${r.content[0].text}`;
    }
    return { text: 'ok' };
  });
  await nova.hear('what did we say about it last week?');
  await settle(nova);
  assert.match(got.words, /^#\d+ 2026-10-21 12:00 you: The CSV export plan: one route, no new dependency\.\n#\d+ 2026-10-20 12:00 Owner: Plan the CSV export for demo, with the key /);
  assert.doesNotMatch(got.words, /abcdefghijklmnop/, 'the key is redacted');
  assert.match(got.day, /^#\d+ 2026-10-25 12:00 Nova \(plain code\): Started objective #3 on Demo\.\n#\d+ 2026-10-25 12:00 Owner: What about the 50%_off banner\?$/);
  assert.equal(got.one.split('\n').length, 1);
  assert.match(got.odd, /50%_off banner/);
  assert.match(got.plain, /50%_off banner/, 'a % in the words is a plain character');
  assert.equal(got.notAny, 'Nothing in the chat matches.', 'not "any characters": 5%off is not in "50%_off"');
  assert.equal(got.notOne, 'Nothing in the chat matches.', 'and _ is not "any one character": o_f is not "off"');
  assert.equal(got.none, 'Nothing in the chat matches.');
  assert.match(got.bad, /^ERROR "yesterday" isn't a day like 2026-11-02\./);
  assert.match(got.empty, /^ERROR Give words to look for, or the days to list\./);
});

test("a reply streams to the pages as it is written, at most every TEXT_MS: in Nova's live turn and on /api/events, never a SILENT on its way", async () => {
  const { h, nova, answer } = setup();
  const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  h.cfg.port = port;
  const srv = startServer(h, nova as any, {} as any, port);
  await new Promise(resolve => srv.once('listening', resolve));
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const events = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { 'x-nova-token': loadToken(home) } });
    reader = events.body!.getReader();
    const dec = new TextDecoder();
    let got = '';
    void (async () => { for (;;) { const { value, done } = await reader!.read().catch(() => ({ value: undefined, done: true })); if (done) return; got += dec.decode(value); } })();
    const seenLive: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    answer(async spec => {
      spec.onText!('Hel');
      spec.onText!('Hello th');
      await sleep(TEXT_MS * 2);
      seenLive.push(nova.live?.text ?? '');
      spec.onText!('Hello there, all quiet.');
      await held;
      return { text: 'Hello there, all quiet.' };
    });
    await nova.hear('hi');
    for (let i = 0; i < 100 && !seenLive.length; i++) await sleep(10);
    await sleep(TEXT_MS * 2);
    assert.deepEqual(seenLive, ['Hello th'], 'the live turn carries the text so far');
    const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-nova-token': loadToken(home) } })).json() as any;
    assert.equal(state.nova.live.text, 'Hello there, all quiet.', "the state carries it for a page that just opened");
    release();
    await settle(nova);
    await sleep(400);
    const texts = [...got.matchAll(/event: nova-text\ndata: (.*)\n\n/g)].map(m => JSON.parse(m[1]));
    assert.deepEqual(texts.map(t => t.text), ['Hello th', 'Hello there, all quiet.'], 'at most every TEXT_MS: the newest text each time');
    assert.ok(texts.every(t => typeof t.since === 'number'));
    assert.equal(nova.live, null, 'gone once the reply is a chat line');
    // a mail turn that ends SILENT never shows it on its way
    got = '';
    answer(async spec => { spec.onText!('S'); spec.onText!('SILE'); spec.onText!('SILENT'); await sleep(TEXT_MS * 2); return { text: 'SILENT' }; });
    h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'question', project: 'demo', subject: 'q', body: 'b' });
    await sleep(30);
    await settle(nova);
    await sleep(300);
    assert.doesNotMatch(got, /nova-text/);
  } finally {
    // the event stream stays open until it is closed: a failed assertion must not leave it holding the test
    await reader?.cancel().catch(() => {});
    srv.closeAllConnections();
    srv.close();
  }
});

test("the streamed text names the turn the state shows, though the turn's run starts its own row a moment later", async () => {
  const { h, nova } = setup();
  const got: { since: number; text: string }[] = [];
  h.store.on('nova-text', (t: { since: number; text: string }) => got.push(t));
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  h.query = (() => (async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'c1', tools: [], mcp_servers: [] };
    yield { type: 'stream_event', event: { type: 'message_start', message: {} } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi there.' } } };
    await held;
    yield { type: 'assistant', uuid: 'a-1', session_id: 'c1', parent_tool_use_id: null, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Hi there.' }] } };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Hi there.', session_id: 'c1', total_cost_usd: 0 };
  })()) as any;
  // the run, as Nova's real one: through the runtime, which starts the agent's row when it begins
  nova.runAgent = async spec => { await sleep(15); return runAgent(h, spec); };
  await nova.hear('hi');
  for (let i = 0; i < 100 && !got.length; i++) await sleep(10);
  assert.equal(got[0]?.text, 'Hi there.');
  assert.equal(got[0].since, nova.live!.since, "the page finds the text's turn by it");
  assert.equal(nova.live!.text, 'Hi there.');
  release();
  await settle(nova);
  assert.equal(nova.live, null);
});

test('a run streams its text and says where it ended: effort and a copy point go to Claude Code, mail notes can stay out, and the run is measured', async () => {
  const { h } = setup();
  const runs: any[] = [];
  h.query = ((args: { options: any }) => {
    runs.push(args.options);
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'c1', tools: [], mcp_servers: [] };
      yield { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 3 } } } };
      yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'All ' } } };
      yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'quiet.' } } };
      yield { type: 'assistant', uuid: 'a-1', session_id: 'c1', parent_tool_use_id: null, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'All quiet.' }], usage: { input_tokens: 4, cache_read_input_tokens: 12000, cache_creation_input_tokens: 300, output_tokens: 5 } } };
      yield { type: 'result', subtype: 'success', is_error: false, result: 'All quiet.', session_id: 'c1', total_cost_usd: 0.01, num_turns: 1, usage: { input_tokens: 4, cache_read_input_tokens: 12000, cache_creation_input_tokens: 300, output_tokens: 5 } };
    })();
  }) as any;
  const texts: string[] = [];
  const spec = { address: 'nova', role: h.role('nova'), account: 'personal', cwd: home, prompt: 'hi', readRoots: [], effort: 'low' as const, maxMinutes: 3, onText: (t: string) => texts.push(t) };
  const o = await runAgent(h, spec);
  assert.deepEqual(texts, ['All ', 'All quiet.']);
  assert.deepEqual([o.lastUuid, o.contextTokens, o.text], ['a-1', 12304, 'All quiet.']);
  assert.deepEqual([runs[0].effort, runs[0].includePartialMessages, runs[0].resumeSessionAt], ['low', true, undefined]);
  const row = h.store.get<any>('SELECT effort, cache_write_tokens, first_text_ms FROM runs ORDER BY id DESC LIMIT 1');
  assert.deepEqual([row.effort, row.cache_write_tokens], ['low', 300]);
  assert.ok(row.first_text_ms >= 0);
  // a copy starts where it is told; the conversation itself is never cut short
  await runAgent(h, { ...spec, resume: 'c1', fork: true, resumeAt: 'a-1' });
  assert.deepEqual([runs[1].resume, runs[1].forkSession, runs[1].resumeSessionAt], ['c1', true, 'a-1']);
  await runAgent(h, { ...spec, resume: 'c1', resumeAt: 'a-1' });
  assert.deepEqual([runs[2].resume, runs[2].forkSession, runs[2].resumeSessionAt], ['c1', undefined, undefined]);
  // a run with no effort of its own thinks at its role's, and sends no partial messages unless it streams
  await runAgent(h, { address: 'nova', role: h.role('nova'), account: 'personal', cwd: home, prompt: 'hi', readRoots: [] });
  assert.deepEqual([runs[3].effort, runs[3].includePartialMessages], [h.role('nova').effort, undefined]);
  // mail that comes while it works is announced between its steps, unless the run says not to
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'summary', subject: 'Planning', body: 'b' });
  const post = (o: any) => o.hooks.PostToolUse[0].hooks[0]({});
  await runAgent(h, { ...spec, mailNotes: false });
  assert.deepEqual(await post(runs[4]), {}, 'a quick turn hears of no mail');
  await runAgent(h, { ...spec, mailNotes: undefined });
  assert.match((await post(runs[5])).hookSpecificOutput.additionalContext, /New mail for you[\s\S]*Planning/);
});

test("Linear's whoami counts as a read, as the tools a server marks so do; one it leaves unmarked still asks", () => {
  const listed = listedTools([{ name: 'whoami' }, { name: 'list_issues', annotations: { readOnly: true } }, { name: 'save_issue' }, { name: 'delete_comment', annotations: { destructive: true } }]);
  assert.deepEqual(listed.map(t => [t.name, t.readOnly]), [['whoami', true], ['list_issues', true], ['save_issue', false], ['delete_comment', false]]);
  assert.deepEqual(listedTools(undefined), []);
});

test('Nova can search the web, and every step it takes in a turn has its own words', async () => {
  const { h } = setup();
  assert.ok(h.role('nova').tools.includes('WebSearch'));
  const { stepLabel } = await import('../src/steps.ts');
  assert.equal(stepLabel('mcp__nova__recall', { words: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' }), 'Searching the older chat', 'the words it looks for stay out');
  assert.equal(stepLabel('mcp__nova__recall', { from: '2026-10-25' }), 'Reading the chat of past days');
  assert.equal(stepLabel('mcp__nova__hand_over', { note: 'x' }), 'Taking your message to a full turn');
});
