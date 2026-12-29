// Every agent's live steps, labelled, in agent_state: Nova, a lead and a builder run through the runtime's own message
// loop (runtime.ts) with a scripted stand-in for Claude Code. Secrets go in through a shell command, a file path, a URL,
// the agents' text and a report, and none of them reaches agent_state, /api/state, /api/agents/<address>/steps or the
// phone's state. Nova's live steps are its agent_state row; the state stays small with ten agents at MAX_STEPS each.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { walled } from './walled.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-agent-steps-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { LATEST_STEPS, Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova, NOVA_THINKING } = await import('../src/nova.ts');
const { liveState, runAgent } = await import('../src/runtime.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { HIDDEN, MAX_STEPS, THOUGHT_MAX } = await import('../src/steps.ts');
type Step = import('../src/steps.ts').Step;

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-agent-steps-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } }, phone: { port: phonePort, hosts: ['Mac.Tail1234.ts.net'] } }), new Store(join(home, 'nova.db')));
(h as any).tick = async () => {};
const nova = new Nova(h);
const phones = new Phones(h.store);
const main = startServer(h, nova, {} as any, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort);
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const mainToken = loadToken(home);

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asMac = (path: string, token = mainToken) => fetch(M + path, { headers: { 'x-nova-token': token, ...json } });
const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: { 'x-nova-token': mainToken, ...json } })).json() as { code: string };
const phoneToken = (await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Agent steps' }) })).json() as { token: string }).token;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ---- the stand-in for Claude Code: it plays the next script, and can hold at a point until the test lets it go ----
type Hold = { hold: Promise<void>; reached: () => void };
const runs: { options: any }[] = [];
let script: unknown[] = [];
h.query = ((args: { options: any }) => {
  runs.push(args);
  const messages = script;
  script = [];
  return (async function* () {
    for (const m of messages) {
      if (m && typeof m === 'object' && 'hold' in m) { (m as Hold).reached(); await (m as Hold).hold; } else yield m;
    }
  })();
}) as any;
/** A point in a script where the run waits, while the test looks at it working. */
function holdPoint() {
  let go!: () => void, reached!: () => void;
  const at: Hold = { hold: new Promise<void>(r => (go = r)), reached: () => reached() };
  const there = new Promise<void>(r => (reached = r));
  return { at, there, go };
}
const init = { type: 'system', subtype: 'init', session_id: 'fake', tools: ['Read', 'Bash', 'mcp__nova__send_mail'], mcp_servers: [{ name: 'nova', status: 'connected' }] };
const A = (content: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'assistant', parent_tool_use_id: null, session_id: 'fake', message: { id: `m${Math.random()}`, role: 'assistant', content }, ...extra });
const use = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
const said = (text: string) => ({ type: 'text', text });
const thought = (thinking: string) => ({ type: 'thinking', thinking, signature: 'SIGNATURE-MARKER' });
const toolResult = (id: string, content: string) => ({ type: 'user', parent_tool_use_id: null, session_id: 'fake', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const done = (result: string, structured?: unknown) => ({ type: 'result', subtype: 'success', is_error: false, result, session_id: 'fake', total_cost_usd: 0, ...(structured ? { structured_output: structured } : {}) });
const failed = (error: string) => ({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [error], session_id: 'fake', total_cost_usd: 0 });

// ---- the secrets, and words that may never show: each sits where only a raw input, text or report would carry it ----
const KEY = 'sk-live-Q9fT2mX7rB4kW8zN3pL6vH1c';
const BEARER = 'tok7Hq2Vx9Lm4Rz8Kp3Wn6Yb1D';
const GH = 'ghp_Zx8Vq3Lm7Rt2Kp9Wn4Yb6Hc1Df5Gs0JaTeU';
const URL_TOKEN = 'Ur1T0kenQx7Wv3Zp9Lm';
const PASSWORD = 'hunter2isMyPass';
const SECRETS = [KEY, BEARER, GH, URL_TOKEN, PASSWORD];
/** Raw inputs and texts that only a leak would carry: a command, a URL's path, the tails after a secret, tool output. */
const NEVER = [
  'export API_KEY', 'curl -H', 'Authorization', 'api.example.com/v1', '?token=', 'deploy:', 'PROMPT-MARKER', 'BODY-MARKER', 'TOOL-RESULT-MARKER',
  'THINK-TAIL-MARKER', 'TEXT-TAIL-MARKER', 'SECOND-PARAGRAPH-MARKER', 'SUMMARY-TAIL-MARKER', 'ERROR-TAIL-MARKER', 'SIGNATURE-MARKER', 'creds.json',
];
const BASH = `export API_KEY=${KEY} && curl -H 'Authorization: Bearer ${BEARER}' 'https://deploy:${PASSWORD}@api.example.com/v1/export?token=${URL_TOKEN}'`;
const SECRET_PATH = join(project, 'deploy', GH, 'creds.json');
const URL = `https://api.example.com/v1/export?token=${URL_TOKEN}&format=csv`;

/** Every place a leak could show: agent_state's every column, /api/state, each agent's steps route (raw and encoded), and the phone's state. */
async function views(addresses: string[]) {
  const out: Record<string, string> = {
    agent_state: JSON.stringify(h.store.all('SELECT * FROM agent_state')),
    '/api/state': await (await asMac('/api/state')).text(),
    phone: await (await fetch(P + '/api/state', { headers: { authorization: `Bearer ${phoneToken}`, ...json } })).text(),
  };
  for (const a of addresses) {
    for (const path of [`/api/agents/${a}/steps`, `/api/agents/${encodeURIComponent(a)}/steps`]) {
      const r = await asMac(path);
      assert.equal(r.status, 200, path);
      out[path] = await r.text();
    }
  }
  return out;
}
function noLeaks(seen: Record<string, string>, when: string) {
  for (const [where, text] of Object.entries(seen)) {
    for (const s of [...SECRETS, ...NEVER]) assert.ok(!text.includes(s), `${s} reached ${where} ${when}`);
  }
}
const row = (address: string) => h.store.get<any>('SELECT * FROM agent_state WHERE address = ?', address);
const card = async (objectiveId: number) => ((await (await asMac('/api/state')).json() as any).board as any[]).find(c => c.objectiveId === objectiveId);

test('Nova, a git watcher and an expert: each run keeps its labelled steps in agent_state, and no secret reaches a column, a state, a route or the phone', { timeout: 60_000 }, async () => {
  const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'Add a CSV export', done_when: ['d'] });
  h.objectives.start(o.id, 'Owner', false);
  const nova0 = h.store.get<any>("SELECT max(id) id FROM chat").id;

  // ---- Nova: a turn Owner started, held mid-way while the states are read ----
  assert.equal(nova.live, null, 'no turn yet: live is null');
  const nh = holdPoint();
  script = [
    init,
    A([thought(`**Checking the deploy settings**\n\nThe key is ${KEY}, THINK-TAIL-MARKER.`), use('n1', 'Read', { file_path: SECRET_PATH })]),
    toolResult('n1', `TOOL-RESULT-MARKER API_KEY=${KEY}`),
    A([said(`Found it: API_KEY=${KEY} in the config, TEXT-TAIL-MARKER.`), use('n2', 'WebFetch', { url: URL, prompt: `PROMPT-MARKER ${KEY}` })]),
    A([use('n3', 'mcp__nova__send_mail', { to: 'demo/lead.personal', subject: `use token ${GH}`, body: `BODY-MARKER ${KEY}` })]),
    nh.at,
    A([said(`The export can go ahead.\n\nSECOND-PARAGRAPH-MARKER ${KEY}`)]),
    done('The export can go ahead.'),
  ];
  await nova.hear('can the export go ahead?');
  await nh.there;
  try {
    assert.ok(nova.thinking);
    const held = h.store.agentSteps('nova')!;
    assert.deepEqual(nova.live, held, "while Nova works, live is agent_state's nova row: its run's start and its steps");
    assert.deepEqual(held.steps.map(s => [s.kind, s.label]), [
      ['thought', 'Checking the deploy settings'],
      ['step', `Reading deploy/${HIDDEN}… in demo`],
      ['step', 'Reading api.example.com'],
      ['step', `Mailing the demo lead: "use token ${HIDDEN}"`],
    ]);
    const state = await (await asMac('/api/state')).json() as any;
    assert.deepEqual(state.nova.live, held, '/api/state carries nova.live as { since, steps }');
    const phone = await (await fetch(P + '/api/state', { headers: { authorization: `Bearer ${phoneToken}`, ...json } })).json() as any;
    assert.deepEqual(phone.nova, { thinking: true, live: held }, "the phone's state keeps nova.live as PR #4 had it");
    // mid-run, the tool column is the last call's label
    assert.equal(row('nova').tool, `Mailing the demo lead: "use token ${HIDDEN}"`);
    assert.equal(row('nova').line, `Found it: API_KEY=${HIDDEN}…`);
    noLeaks(await views(['nova']), 'while Nova worked');
  } finally { nh.go(); }
  for (let i = 0; i < 300 && nova.thinking; i++) await sleep(10);
  assert.equal(nova.thinking, false);
  assert.equal(nova.live, null, 'between turns live is null');
  assert.deepEqual((await (await asMac('/api/state')).json() as any).nova, { thinking: false, live: null });
  const reply = h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' AND id > ? ORDER BY id DESC LIMIT 1", nova0);
  assert.equal(reply.text, 'The export can go ahead.');
  assert.deepEqual(JSON.parse(reply.steps), h.store.agentSteps('nova')!.steps, "the reply's steps are the ones agent_state held");
  assert.equal(JSON.parse(reply.steps).length, 4);
  assert.ok(reply.worked_ms >= 0 && reply.worked_ms <= Date.now() - h.store.agentSteps('nova')!.since!);
  assert.deepEqual([row('nova').state, row('nova').tool, row('nova').line], ['done', null, 'The export can go ahead.']);
  assert.deepEqual(runs.at(-1)!.options.thinking, NOVA_THINKING, 'Nova keeps its summarized thinking');

  // ---- the git watcher: at work, held while the states are read, then it fails with an error that carries a token ----
  const lead = 'demo/watcher';
  const lh = holdPoint();
  script = [
    init,
    A([said(`Planning the export.\n\nThe deploy password is ${PASSWORD}, SECOND-PARAGRAPH-MARKER.`), use('l1', 'Bash', { command: BASH, description: 'check the deploy API' })]),
    lh.at,
    A([use('l2', 'Grep', { pattern: `password=${PASSWORD}`, path: project })]),
    failed(`Request failed with Bearer ${BEARER}; ERROR-TAIL-MARKER`),
  ];
  const leadRun = runAgent(h, { address: lead, role: walled(h, 'watcher'), account: 'personal', cwd: project, prompt: 'look at it', readRoots: [] });
  await lh.there;
  try {
    assert.deepEqual([row(lead).state, row(lead).line, row(lead).tool], ['working', 'Planning the export.', 'Running a command'], 'the command shows as its label, never its text');
    assert.deepEqual(h.store.agentSteps(lead)!.steps.map(s => s.label), ['Running a command']);
    noLeaks(await views([lead]), 'while the watcher worked');
  } finally { lh.go(); }
  const lo = await leadRun;
  assert.equal(lo.isError, true);
  assert.deepEqual([row(lead).state, row(lead).tool, row(lead).line], ['failed', null, `Request failed with Bearer ${HIDDEN}…`]);
  assert.deepEqual(h.store.agentSteps(lead)!.steps.map(s => s.label), ['Running a command', `Searching demo for "password=${HIDDEN}"`]);
  assert.equal(runs.at(-1)!.options.thinking, undefined, "a watcher's thinking stays as its role has it");

  // ---- the objective's expert: at work (the board shows its line), then it stops blocked with a summary that holds a key ----
  for (let i = 0; i < 400 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await sleep(25);
  const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
  const [step] = h.store.steps(job.id);
  h.store.updateStep(step.id, { status: 'running' });
  const builder = `demo/job${job.id}/expert`;
  const bh = holdPoint();
  script = [
    init,
    A([thought(`**Writing the route**\n\nTHINK-TAIL-MARKER ${KEY}`), said(`Writing the export route now.\n\nexport API_KEY=${KEY} SECOND-PARAGRAPH-MARKER`), use('b1', 'Write', { file_path: join(project, '.env.production'), content: `API_KEY=${KEY}` })]),
    A([use('b2', 'Bash', { command: BASH })]),
    A([use('b3', 'Edit', { file_path: join(project, 'src/export.ts'), old_string: 'x', new_string: `const key = "${KEY}"` })]),
    bh.at,
    A([use('b4', 'StructuredOutput', { status: 'blocked', summary: `Deploy needs the token ${GH}, SUMMARY-TAIL-MARKER` })]),
    done('', { status: 'blocked', summary: `Deploy needs the token ${GH}, SUMMARY-TAIL-MARKER`, checks: [] }),
  ];
  const buildRun = runAgent(h, { address: builder, role: h.role('expert'), account: 'personal', cwd: project, prompt: 'build it', readRoots: [], jobId: job.id, stepId: step.id });
  await bh.there;
  try {
    assert.deepEqual([row(builder).state, row(builder).project, row(builder).job_id, row(builder).step_id, row(builder).role], ['working', 'demo', job.id, step.id, 'expert']);
    assert.deepEqual([row(builder).line, row(builder).tool], ['Writing the export route now.', 'Editing src/export.ts in demo']);
    const c = await card(o.id);
    assert.equal(c.statusLine, `job ${job.id}: the expert is at work`);
    assert.deepEqual(c.jobs[0].steps.map((s: any) => [s.key, s.state, s.line]), [['expert', 'working', 'Writing the export route now.']], "the board's step line is the agent's labelled line");
    noLeaks(await views([builder]), 'while the expert worked');
  } finally { bh.go(); }
  await buildRun;
  assert.deepEqual(h.store.agentSteps(builder)!.steps.map(s => [s.kind, s.label]), [
    ['thought', 'Writing the route'],
    ['step', 'Writing the .env.production in demo'],
    ['step', 'Running a command'],
    ['step', 'Editing src/export.ts in demo'],
    ['step', 'Handing in its report'],
  ]);
  assert.deepEqual([row(builder).state, row(builder).tool, row(builder).line], ['needs-you', null, `Deploy needs the token ${HIDDEN}…`], "the report's line is redacted and ends at its first blank");
  const c = await card(o.id);
  assert.deepEqual(c.jobs[0].steps.map((s: any) => [s.state, s.line]), [['needs-you', `Deploy needs the token ${HIDDEN}…`]]);
  assert.equal(runs.at(-1)!.options.thinking, undefined, "an expert's thinking stays as its role has it");

  // ---- after all three: the state's rows carry their latest steps and a count, and nothing leaked anywhere ----
  const state = await (await asMac('/api/state')).json() as any;
  for (const a of ['nova', lead, builder]) {
    const r = state.agentStates.find((x: any) => x.address === a);
    const all = h.store.agentSteps(a)!.steps;
    assert.deepEqual([r.step_count, r.steps], [all.length, all.slice(-LATEST_STEPS)], `${a}: the latest ${LATEST_STEPS} steps and the count`);
    assert.equal(r.since, h.store.agentSteps(a)!.since);
    assert.deepEqual((await (await asMac(`/api/agents/${a}/steps`)).json() as any), { address: a, since: r.since, steps: all }, `${a}: the route's whole list`);
  }
  noLeaks(await views(['nova', lead, builder]), 'after the runs ended');
});

test("a new run starts a fresh list, a run keeps at most MAX_STEPS, and a restart leaves the last list readable", async () => {
  const spec = { address: 'demo/job99/fresh', role: walled(h, 'builder'), jobId: null, stepId: null };
  const live = liveState(h.store, spec);
  live.start();
  const first = h.store.agentSteps(spec.address)!.since!;
  for (let i = 0; i < MAX_STEPS + 50; i++) live.step({ at: i, kind: 'step', label: `Reading file ${i}` });
  const kept = h.store.agentSteps(spec.address)!.steps;
  assert.equal(kept.length, MAX_STEPS);
  assert.deepEqual([kept[0].label, kept.at(-1)!.label], ['Reading file 0', `Reading file ${MAX_STEPS - 1}`], 'the first MAX_STEPS are kept, as on a reply');

  await sleep(2);
  live.start();
  assert.ok(h.store.agentSteps(spec.address)!.since! > first);
  assert.deepEqual(h.store.agentSteps(spec.address)!.steps, [], 'a new run starts with no steps');
  live.step({ at: 1, kind: 'thought', label: 'Looking again' });
  live.step({ at: 2, kind: 'step', label: 'Running a command' });

  // a label longer than any the labeller makes, or with half a character pair, is kept short and well-formed
  live.step({ at: 3, kind: 'step', label: `${'x'.repeat(500)}` });
  live.step({ at: 4, kind: 'other' as any, label: 'Reading \ud83d half' });
  const [, , long, odd] = h.store.agentSteps(spec.address)!.steps;
  assert.equal(long.label.length, THOUGHT_MAX);
  assert.deepEqual([odd.kind, odd.label], ['step', 'Reading � half']);

  // the harness's start-up reset marks it stale and drops its tool; its line, its run's start and its steps stay
  h.store.agentState(spec.address, { state: 'working', tool: 'Running a command', line: 'Looking again.' });
  const before = h.store.agentSteps(spec.address)!;
  h.recover();
  assert.deepEqual([row(spec.address).state, row(spec.address).tool, row(spec.address).line], ['stale', null, 'Looking again.']);
  assert.deepEqual(h.store.agentSteps(spec.address), before, 'the last list is still there to read');
  const r = await (await asMac(`/api/agents/${spec.address}/steps`)).json() as any;
  assert.deepEqual(r.steps.map((s: Step) => s.label).slice(0, 2), ['Looking again', 'Running a command']);
  const s = (await (await asMac('/api/state')).json() as any).agentStates.find((x: any) => x.address === spec.address);
  assert.deepEqual([s.state, s.step_count, s.steps.length], ['stale', 4, 4]);

  // a run of the same agent that was started again takes no step from the one before it
  const older = liveState(h.store, spec);
  older.start();
  await sleep(2);
  live.start();
  older.step({ at: 5, kind: 'step', label: 'LATE STEP' });
  assert.deepEqual(h.store.agentSteps(spec.address)!.steps, []);
});

test('each run owns its row: once a newer run of the agent starts, even in the same millisecond, the older one writes nothing to it, and no run id comes twice', () => {
  const spec = { address: 'demo/job98/twice', role: walled(h, 'builder'), jobId: null, stepId: null };
  const places = { projects: [{ name: 'demo', path: project }] };
  const older = liveState(h.store, spec, places), newer = liveState(h.store, spec, places);
  const clock = Date.now, t = clock();
  Date.now = () => t;
  try {
    older.start();
    older.text('Reading the old code.');
    older.tool('Read', { file_path: join(project, 'a.txt') });
    older.step({ at: t, kind: 'step', label: 'Reading a.txt in demo' });
    newer.start();
  } finally { Date.now = clock; }
  const taken = row(spec.address);
  assert.deepEqual([taken.state, taken.line, taken.tool, taken.since, h.store.agentSteps(spec.address)!.steps], ['working', null, null, t, []], "the newer run takes the row over, with none of the older one's line, tool or steps");

  // the older run goes on and ends: none of it lands, not even its sign of life
  h.store.run('UPDATE agent_state SET updated_at = 1 WHERE address = ?', spec.address);
  const before = row(spec.address);
  older.text('Still reading the old code.');
  older.tool('Bash', { command: 'npm test' });
  older.step({ at: t + 1, kind: 'step', label: 'Running a command' });
  older.alive();
  older.end({ isError: true, text: 'Agent crashed', structured: null }, false);
  assert.deepEqual(row(spec.address), before, "the older run's line, tool, step, sign of life and end are all dropped");

  // the newer run's own writes all land
  newer.alive();
  assert.ok(row(spec.address).updated_at > 1, "the newer run's sign of life lands");
  newer.text('Writing the new code.');
  newer.tool('Bash', { command: 'npm test' });
  newer.step({ at: t + 2, kind: 'step', label: 'Running a command' });
  assert.deepEqual([row(spec.address).line, row(spec.address).tool, h.store.agentSteps(spec.address)!.steps.map(s => s.label)], ['Writing the new code.', 'Running a command', ['Running a command']]);
  // the harness's own word (a step left waiting on someone) lands on whichever run has the row, and the run keeps it
  assert.equal(h.store.agentState(spec.address, { state: 'needs-you', line: 'Waiting on its lead.', tool: null }), true);
  newer.end({ isError: false, text: '', structured: { status: 'done', summary: 'Wrote it', checks: [] } }, false);
  assert.equal(row(spec.address).state, 'done');
  older.end({ isError: false, text: '', structured: { status: 'question', question: 'Which file?', checks: [] } }, true);
  assert.deepEqual([row(spec.address).state, row(spec.address).line], ['done', 'Waiting on its lead.'], "an older run's end never lands after the newer one's either");

  // a run id is never given twice: not by another start, not once the row is gone, not after a restart
  const last = row(spec.address).run;
  h.store.run('DELETE FROM agent_state WHERE address = ?', spec.address);
  const again = new Store(join(home, 'nova.db'));
  try {
    const ids = [h.store.agentStart(spec.address, { project: 'demo', job_id: null, step_id: null, role: 'builder', since: t }), again.agentStart('demo/job98/other', { project: 'demo', job_id: null, step_id: null, role: 'builder', since: t })];
    assert.ok(ids[0] > last && ids[1] > ids[0], `${last} then ${ids.join(', ')}`);
  } finally { again.db.close(); }
});

test('one agent\'s whole list is a route of its own, behind the same token as /api/state', async () => {
  const address = 'demo/job7/route';
  const live = liveState(h.store, { address, role: walled(h, 'builder'), jobId: null, stepId: null });
  live.start();
  for (let i = 0; i < 12; i++) live.step({ at: i, kind: 'step', label: `Step ${i}` });
  for (const path of [`/api/agents/${address}/steps`, `/api/agents/${encodeURIComponent(address)}/steps`]) {
    assert.equal((await fetch(M + path)).status, 401, 'no token, no steps');
    assert.equal((await asMac(path, 'x'.repeat(mainToken.length))).status, 401, 'a wrong token gets none');
    const r = await (await asMac(path)).json() as any;
    assert.deepEqual([r.address, r.steps.length, r.steps[0].label, r.steps[11].label], [address, 12, 'Step 0', 'Step 11']);
  }
  // the phone's listener has it too, as the Mac's page on the phone opens an agent's steps: with the phone's own token only
  const fromPhone = await (await fetch(`${P}/api/agents/${encodeURIComponent(address)}/steps`, { headers: { authorization: `Bearer ${phoneToken}` } })).json() as any;
  assert.deepEqual([fromPhone.address, fromPhone.steps.length], [address, 12]);
  assert.equal((await fetch(`${P}/api/agents/${encodeURIComponent(address)}/steps`, { headers: { 'x-nova-token': mainToken } })).status, 401, "the Mac's token works on no phone route");
  assert.equal((await asMac('/api/agents/demo/job7/nobody/steps')).status, 404);
  assert.equal((await asMac('/api/agents/%E0%A4%A/steps')).status, 400);
  const row = ((await (await asMac('/api/state')).json() as any).agentStates as any[]).find(a => a.address === address);
  assert.deepEqual([row.step_count, row.steps.map((s: Step) => s.label)], [12, ['Step 7', 'Step 8', 'Step 9', 'Step 10', 'Step 11']], 'the state carries only the latest few');
});

test('an older database gets agent_state\'s since, steps and run columns, and its rows read as before', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(mkdtempSync(join(tmpdir(), 'nova-agent-steps-db-')), 'nova.db');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE agent_state (address TEXT PRIMARY KEY, project TEXT, job_id INTEGER, step_id INTEGER, role TEXT NOT NULL, state TEXT NOT NULL, line TEXT, tool TEXT, updated_at INTEGER NOT NULL)');
  old.exec("INSERT INTO agent_state (address, role, state, line, updated_at) VALUES ('demo/lead.personal', 'lead', 'done', 'Planned it.', 1)");
  old.close();
  const store = new Store(file);
  const cols = store.all<{ name: string }>('PRAGMA table_info(agent_state)').map(c => c.name);
  assert.ok(cols.includes('since') && cols.includes('steps') && cols.includes('run'));
  assert.deepEqual(store.agentStates().map(r => [r.address, r.line, r.since, r.step_count, r.steps]), [['demo/lead.personal', 'Planned it.', null, 0, []]]);
  assert.deepEqual(store.agentSteps('demo/lead.personal'), { since: null, steps: [] });
  assert.equal(store.agentStep('demo/lead.personal', 1, { at: 1, kind: 'step', label: 'x' }, MAX_STEPS), false, 'no step without a run that started');
  assert.equal(store.agentState('demo/lead.personal', { state: 'failed', line: 'x' }, 1), false, "no run's write on a row no run started");
  assert.equal(store.agentStates()[0].state, 'done');
  store.db.close();
});

test('with ten agents at MAX_STEPS steps each, Nova among them mid-turn, /api/state stays under 150 KB', { timeout: 60_000 }, async ctx => {
  h.store.run('DELETE FROM agent_state');
  // the longest labels there are: every thought at THOUGHT_MAX, every step at its longest
  const long = (n: number) => `${'Looking through the export code for the place the header row is written'.padEnd(THOUGHT_MAX + 40, ` and more ${n}`)}`;
  for (let a = 0; a < 9; a++) {
    const live = liveState(h.store, { address: `demo/job${a}/build`, role: walled(h, 'builder'), jobId: null, stepId: null });
    live.start();
    for (let i = 0; i < MAX_STEPS; i++) live.step({ at: Date.now(), kind: 'thought', label: long(i) });
  }
  // Nova, through the runtime, held with MAX_STEPS steps so nova.live carries them all
  const nh = holdPoint();
  script = [init, ...Array.from({ length: MAX_STEPS + 20 }, (_, i) => A([thought(long(i))])), nh.at, done('Done.')];
  await nova.hear('look through everything');
  await nh.there;
  try {
    const body = await (await asMac('/api/state')).text();
    const state = JSON.parse(body);
    assert.equal(state.nova.live.steps.length, MAX_STEPS);
    assert.ok(state.nova.live.steps.every((s: Step) => [...s.label].length === THOUGHT_MAX), 'every label at its longest');
    assert.equal(state.agentStates.length, 10);
    for (const r of state.agentStates) assert.deepEqual([r.step_count, r.steps.length], [MAX_STEPS, LATEST_STEPS], r.address);
    const bytes = Buffer.byteLength(JSON.stringify(state));
    ctx.diagnostic(`/api/state with ten agents at ${MAX_STEPS} steps each: ${(bytes / 1024).toFixed(1)} KB (the body sent: ${(Buffer.byteLength(body) / 1024).toFixed(1)} KB)`);
    assert.ok(bytes < 150 * 1024, `${bytes} bytes`);
    assert.ok(Buffer.byteLength(body) < 150 * 1024);
  } finally { nh.go(); }
  for (let i = 0; i < 300 && nova.thinking; i++) await sleep(10);
  assert.equal(nova.live, null);
});
