// The life of a turn's steps, end to end through the Mac's and the phone's servers: live from the turn's start, each
// step on both event streams within a second, folded into the reply with how long Nova worked, kept in the history,
// and never spoken or notified on their own. One test drives the real runtime with a fake Claude CLI.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-live-steps-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { liveState, runAgent } = await import('../src/runtime.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type RunOutcome = import('../src/runtime.ts').RunOutcome;
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { Push } = await import('../src/push.ts');
const { loadRoles } = await import('../src/roles.ts');
const { reportSteps } = await import('../src/steps.ts');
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
const root = mkdtempSync(join(tmpdir(), 'nova-live-steps-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

// a database on disk, so a restart can be checked
const dbFile = join(home, 'nova.db');
const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } }, phone: { port: phonePort, hosts: ['Mac.Tail1234.ts.net'] } }), new Store(dbFile));
(h as any).tick = async () => {};
const nova = new Nova(h);
const phones = new Phones(h.store);
const main = startServer(h, nova, {} as any, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort);
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const mainToken = loadToken(home);

// a phone's push keys, and a push service that opens what it is sent (RFC 8291), as phone.test.ts does
const ua = createECDH('prime256v1'); ua.generateKeys();
const uaAuth = randomBytes(16);
const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: uaAuth.toString('base64url') };
function open(body: Buffer): any {
  const salt = body.subarray(0, 16), idlen = body[20], theirs = body.subarray(21, 21 + idlen), sealed = body.subarray(21 + idlen);
  const ikm = Buffer.from(hkdfSync('sha256', ua.computeSecret(theirs), uaAuth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), theirs]), 32));
  const d = createDecipheriv('aes-128-gcm', Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)), Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)));
  d.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  return JSON.parse(plain.subarray(0, -1).toString());
}
const push = new Push(h);
push.gather = 20;
const outbox: { url: string; payload: any }[] = [];
push.post = async (url, init) => { outbox.push({ url, payload: open(Buffer.from(init.body as Uint8Array)) }); return new Response(null, { status: 201 }); };
phones.push = push;
push.watch();

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asMac = (path: string) => fetch(M + path, { headers: { 'x-nova-token': mainToken, ...json } });
const asPhone = (token: string, path: string, init: RequestInit = {}) => fetch(P + path, { ...init, headers: { authorization: `Bearer ${token}`, ...json } });
const paired = async (name: string) => {
  const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: { 'x-nova-token': mainToken, ...json } })).json() as { code: string };
  const r = await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name }) });
  assert.equal(r.status, 200);
  return (await r.json()).token as string;
};
const macState = async () => (await asMac('/api/state')).json() as Promise<any>;
const phoneState = async (t: string) => (await asPhone(t, '/api/state')).json() as Promise<any>;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const settle = async (ms = 5_000) => { for (let i = 0; i < ms / 10 && nova.thinking; i++) await sleep(10); assert.equal(nova.thinking, false, 'the turn ended'); };
const reply = (text: string): RunOutcome => ({ sessionId: 's', text, structured: null, isError: false, usageLimited: false, costUsd: 0 });
const lastNova = () => h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' ORDER BY id DESC LIMIT 1");
const tool = (id: string, name: string, input: unknown) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name, input }] } });
/**
 * What the runtime does with a run's steps (runtime.ts), for a test that stands in for the run: the agent's row in
 * agent_state starts afresh, then each step is kept there and announced.
 */
const runSteps = (spec: RunSpec) => { const live = liveState(h.store, spec); live.start(); return (s: Step) => { live.step(s); spec.onStep?.(s); }; };

/** An event stream, read in the background: `next()` waits for the next "data:" line and says how long it took. */
async function events(r: Response) {
  assert.equal(r.status, 200);
  const reader = r.body!.getReader(), dec = new TextDecoder();
  const seen: number[] = [];
  let wake = null as (() => void) | null, closed = false;
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) { closed = true; wake?.(); return; }
      for (const _ of dec.decode(value, { stream: true }).matchAll(/^data: /gm)) seen.push(performance.now());
      wake?.();
    }
  })();
  return {
    async next(since: number, within = 3_000): Promise<number> {
      const until = performance.now() + within;
      while (!seen.some(t => t >= since) && !closed && performance.now() < until) await Promise.race([new Promise<void>(r => (wake = r)), sleep(50)]);
      const t = seen.find(x => x >= since);
      if (t === undefined) throw new Error('no event came');
      return t - since;
    },
    close: () => reader.cancel().catch(() => {}),
  };
}

test('live is set as a turn starts, before its first step, and both states show it', async () => {
  const t = await paired('Live start');
  let go!: () => void;
  const gate = new Promise<void>(r => (go = r));
  nova.runAgent = async spec => { runSteps(spec); await gate; return reply('Nothing moving.'); };
  const t0 = Date.now();
  await nova.hear('anything moving?');
  try {
    assert.ok(nova.thinking);
    assert.ok(nova.live, 'live from the first moment of the turn');
    assert.ok(nova.live.since >= t0 && nova.live.since <= Date.now());
    assert.deepEqual(nova.live.steps, []);
    assert.deepEqual(nova.live, h.store.agentSteps('nova'), "live is agent_state's nova row");
    for (const s of [await macState(), await phoneState(t)]) assert.deepEqual(s.nova, { thinking: true, live: { since: nova.live.since, steps: [] } });
  } finally { go(); }
  await settle();
  assert.equal(nova.live, null);
  const row = lastNova();
  assert.equal(row.text, 'Nothing moving.');
  assert.equal(row.steps, null, 'a reply with no steps carries none');
  assert.equal(typeof row.worked_ms, 'number');
});

test("each step reaches the Mac's and the phone's event streams within a second of starting, and is in the state they then fetch", async ctx => {
  const t = await paired('Live steps');
  let step!: (s: Step) => void, go!: () => void, started!: () => void;
  const gate = new Promise<void>(r => (go = r)), running = new Promise<void>(r => (started = r));
  nova.runAgent = async s => { step = runSteps(s); started(); await gate; return reply('Jobs 1 to 3 are all in review.'); };
  const mac = await events(await asMac('/api/events')), phone = await events(await asPhone(t, '/api/events'));
  const t0 = Date.now();
  try {
    await nova.hear('how are jobs 1 to 3?');
    await running;
    // what the turn's start announced has gone out; from here on, only steps change anything
    await sleep(700);
    const delays: number[][] = [];
    for (const n of [1, 2, 3]) {
      const at = performance.now();
      reportSteps(tool(`j${n}`, 'mcp__nova__job_status', { job_id: n }), step);
      const d = await Promise.all([mac.next(at), phone.next(at)]);
      delays.push(d);
      for (const s of [await macState(), await phoneState(t)]) assert.equal(s.nova.live.steps.at(-1).label, `Checking job ${n}`, 'the page fetches the new step');
      // a thinking summary, a moment later
      if (n === 2) {
        const at2 = performance.now();
        reportSteps({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '**Comparing the three**\n\nJob 2 looks stuck.' }] } }, step);
        delays.push(await Promise.all([mac.next(at2), phone.next(at2)]));
        assert.deepEqual((await macState()).nova.live.steps.at(-1), { at: nova.live!.steps.at(-1)!.at, kind: 'thought', label: 'Comparing the three' });
      }
      await sleep(350);
    }
    ctx.diagnostic(`step to event, Mac / phone: ${delays.map(([m, p]) => `${Math.round(m)}/${Math.round(p)} ms`).join(', ')}`);
    for (const [m, p] of delays) assert.ok(m < 1_000 && p < 1_000, `a step reached the Mac in ${Math.round(m)} ms and the phone in ${Math.round(p)} ms`);
  } finally { go(); }
  await settle();
  const took = Date.now() - t0;
  for (const s of [await macState(), await phoneState(t)]) {
    assert.deepEqual(s.nova, { thinking: false, live: null }, 'live clears when the turn ends');
    const answer = s.chat.at(-1);
    assert.equal(answer.text, 'Jobs 1 to 3 are all in review.');
    assert.deepEqual(answer.steps.map((x: Step) => [x.kind, x.label]), [['step', 'Checking job 1'], ['step', 'Checking job 2'], ['thought', 'Comparing the three'], ['step', 'Checking job 3']]);
    assert.ok(answer.worked_ms >= 700 + 3 * 350 && answer.worked_ms <= took, `worked ${answer.worked_ms} ms of ${took}`);
    assert.deepEqual([s.chat.at(-2).who, s.chat.at(-2).steps, s.chat.at(-2).worked_ms], ['ziad', null, null]);
  }
  void mac.close(); void phone.close();
});

test("a step that comes after its turn ended changes nothing: not the stored reply, not the next turn's live steps", async () => {
  // the ended run's own step: kept in agent_state as the runtime keeps one, then announced
  let late!: (s: Step) => void;
  nova.runAgent = async s => { late = runSteps(s); late({ at: Date.now(), kind: 'step', label: 'Reading its mail' }); return reply('No new mail.'); };
  await nova.hear('any mail?');
  await settle();
  const row = lastNova();
  late({ at: Date.now(), kind: 'step', label: 'LATE STEP' });
  assert.equal(nova.live, null, 'a late step does not bring live back');
  let go!: () => void;
  const gate = new Promise<void>(r => (go = r));
  nova.runAgent = async s => { runSteps(s)({ at: Date.now(), kind: 'step', label: 'Listing the jobs' }); late({ at: Date.now(), kind: 'step', label: 'LATE STEP' }); await gate; return reply('Two jobs.'); };
  // the next run starts at a later millisecond than the ended one, as two turns of Nova's always do
  await sleep(2);
  await nova.hear('which jobs?');
  try {
    assert.deepEqual(nova.live!.steps.map(s => s.label), ['Listing the jobs'], 'the next turn starts afresh, without the late step');
    assert.deepEqual(h.store.agentSteps('nova')!.steps.map(s => s.label), ['Listing the jobs'], "the ended run's step never reaches the next run's list");
  } finally { go(); }
  await settle();
  assert.deepEqual(JSON.parse(h.store.get<any>('SELECT steps FROM chat WHERE id = ?', row.id).steps).map((s: Step) => s.label), ['Reading its mail']);
  assert.deepEqual(JSON.parse(lastNova().steps).map((s: Step) => s.label), ['Listing the jobs']);
  assert.ok(!JSON.stringify(await macState()).includes('LATE STEP'));
});

test('a turn whose run throws still clears live, and stores no steps', async () => {
  const before = h.store.get<any>('SELECT max(id) id FROM chat').id;
  nova.runAgent = async s => { runSteps(s)({ at: Date.now(), kind: 'step', label: 'Reading its mail' }); throw new Error('the SDK fell over'); };
  // the main chat's stream: its queue and its turns
  (nova as any).main.queue.push({ text: 'try again', fromOwner: true });
  await assert.rejects((nova as any).drain((nova as any).main), /fell over/);
  assert.equal(nova.live, null);
  assert.equal(nova.thinking, false);
  assert.deepEqual((await macState()).nova, { thinking: false, live: null });
  assert.equal(h.store.get<any>('SELECT count(*) n FROM chat WHERE id > ? AND (steps IS NOT NULL OR worked_ms IS NOT NULL)', before).n, 0);

  // an account at its usage limit is an error too: a system line, no steps
  nova.runAgent = async s => { runSteps(s)({ at: Date.now(), kind: 'step', label: 'Reading its mail' }); return { ...reply('limit'), isError: true, usageLimited: true }; };
  await nova.hear('and now?');
  await settle();
  assert.equal(nova.live, null);
  assert.equal(h.store.get<any>('SELECT count(*) n FROM chat WHERE id > ? AND (steps IS NOT NULL OR worked_ms IS NOT NULL)', before).n, 0);
  assert.equal(h.store.get<any>("SELECT count(*) n FROM chat WHERE id > ? AND who = 'nova'", before).n, 0);
});

test('the steps stay in the chat history: 150 lines later in both states, and after Nova restarts', async () => {
  const t = await paired('History');
  nova.runAgent = async s => {
    const step = runSteps(s);
    for (const n of [4, 5]) reportSteps(tool(`h${n}`, 'mcp__nova__job_status', { job_id: n }), step);
    await sleep(40);
    return reply('Jobs 4 and 5 are done.');
  };
  await nova.hear('and jobs 4 and 5?');
  await settle();
  const id = lastNova().id;
  for (let i = 0; i < 150; i++) h.store.say('system', `line ${i}`);
  for (const s of [await macState(), await phoneState(t)]) {
    const c = s.chat.find((x: any) => x.id === id);
    assert.ok(c, 'the reply is still in the history');
    assert.deepEqual(c.steps.map((x: Step) => x.label), ['Checking job 4', 'Checking job 5']);
    assert.ok(c.worked_ms >= 40);
  }
  // a restart reads the same database
  const again = new Store(dbFile);
  const row = again.get<any>('SELECT steps, worked_ms FROM chat WHERE id = ?', id);
  assert.deepEqual(JSON.parse(row.steps).map((x: Step) => x.label), ['Checking job 4', 'Checking job 5']);
  assert.ok(row.worked_ms >= 40);
  again.db.close();
});

test('nothing new is said or notified: a turn of 40 steps adds two chat lines, and one notification with the reply alone', async () => {
  const t = await paired('Quiet phone');
  const endpoint = 'https://web.push.apple.com/QG-quietphone';
  assert.equal((await asPhone(t, '/api/push', { method: 'POST', body: JSON.stringify({ subscription: { endpoint, keys } }) })).status, 200);
  await sleep(150);
  outbox.length = 0;
  const before = h.store.get<any>('SELECT max(id) id FROM chat').id;
  const labels: string[] = [];
  nova.runAgent = async s => {
    const step = runSteps(s);
    for (let i = 0; i < 40; i++) {
      reportSteps(tool(`q${i}`, 'Read', { file_path: join(project, `src/file${i}.ts`) }), st => { labels.push(st.label); step(st); });
      if (i % 10 === 0) await sleep(60);
    }
    await sleep(300);
    return reply('Read all forty files.');
  };
  await nova.hear('read the src folder');
  await settle();
  await sleep(200);
  const rows = h.store.all<any>('SELECT who, text FROM chat WHERE id > ?', before);
  assert.deepEqual(rows.map(r => [r.who, r.text]), [['ziad', 'read the src folder'], ['nova', 'Read all forty files.']]);
  const sent = outbox.filter(o => o.url === endpoint).map(o => o.payload);
  assert.deepEqual(sent.map(p => [p.title, p.body]), [['Nova', 'Read all forty files.']]);
  assert.equal(labels.length, 40);
  const said = JSON.stringify(sent) + JSON.stringify(rows);
  for (const l of labels) assert.ok(!said.includes(l), `the step "${l}" was said`);
  assert.equal(JSON.parse(lastNova().steps).length, 40);
});

test("a real run, through the runtime and a fake Claude CLI: summarized thinking with the role's model, at a quick turn's low effort, and no secret or file content in a step or either state", { timeout: 60_000 }, async () => {
  const t = await paired('Real run');
  const role = loadRoles().get('nova')!;
  const dir = mkdtempSync(join(tmpdir(), 'nova-fake-claude-'));
  const KEY = 'sk-proj-Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTeQm7Vt2Lx9', GH = 'ghp_Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTeU';
  // a 10 MB log in the project, full of a marker and a key
  const big = join(project, 'big.log');
  const content = `FILE-CONTENT-MARKER OPENAI_API_KEY=${KEY}\n`.repeat(Math.ceil((10 * 1024 * 1024) / 62));
  writeFileSync(big, content);
  assert.ok(content.length >= 10 * 1024 * 1024);
  const A = (content: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'assistant', parent_tool_use_id: null, session_id: 'fake', message: { id: `m${Math.random()}`, role: 'assistant', content }, ...extra });
  const script = [
    { type: 'system', subtype: 'init', session_id: 'fake', tools: ['Read', 'mcp__nova__read_mail'], mcp_servers: [{ name: 'nova', status: 'connected' }] },
    A([{ type: 'thinking', thinking: `**Reading the server log**\n\nThe .env has OPENAI_API_KEY=${KEY}, THOUGHT-REST-MARKER.`, signature: 'SIGNATURE-MARKER' }, { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: big } }]),
    { type: 'user', parent_tool_use_id: null, session_id: 'fake', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content }] } },
    // the same call again (the SDK can repeat a message): one step
    A([{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: big } }]),
    A([{ type: 'text', text: `TEXT-MARKER the key is ${KEY}` }, { type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: `OPENAI_API_KEY=${KEY}`, path: project } }]),
    A([{ type: 'tool_use', id: 'w1', name: 'WebFetch', input: { url: 'https://deploy:hunter2@ci.example.com/build?token=abc123', prompt: `PROMPT-MARKER ${KEY}` } }]),
    A([{ type: 'tool_use', id: 'm1', name: 'mcp__nova__send_mail', input: { to: 'demo/lead.personal', subject: `key ${GH} is out`, body: `BODY-MARKER ${content.slice(0, 10_000)}` } }]),
    A([{ type: 'tool_use', id: 'a1', name: 'Agent', input: { description: 'Summarize the log', prompt: `HELPER-PROMPT-MARKER ${KEY}` } }]),
    // a helper's own steps belong to the step that started it
    A([{ type: 'tool_use', id: 'x1', name: 'Read', input: { file_path: join(project, '.env') } }], { parent_tool_use_id: 'a1' }),
    { type: 'user', parent_tool_use_id: 'a1', session_id: 'fake', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x1', content: `OPENAI_API_KEY=${KEY}` }] } },
    { type: 'user', parent_tool_use_id: null, session_id: 'fake', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a1', content: content.slice(0, 1_000_000) }] } },
    A([{ type: 'redacted_thinking', data: 'REDACTED-MARKER' }, { type: 'tool_use', id: 'u1', name: 'mcp__acme__rotate_key', input: { key: KEY, note: 'UNKNOWN-MARKER' } }]),
    { type: 'result', subtype: 'success', is_error: false, result: 'The log is clean.', session_id: 'fake', total_cost_usd: 0 },
  ];
  const lines = join(dir, 'script.jsonl');
  writeFileSync(lines, script.map(m => JSON.stringify(m)).join('\n'));
  // the fake CLI: answers the SDK's handshake, writes down how it was started, then plays the script slowly
  const fake = join(dir, 'fake-claude.mjs');
  writeFileSync(fake, `
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2)));
const out = o => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', async line => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [], models: [], account: {} } } });
  if (m.type !== 'user') return;
  for (const l of readFileSync(${JSON.stringify(lines)}, 'utf8').split('\\n')) { out(l); await new Promise(r => setTimeout(r, 120)); }
});
rl.on('close', () => process.exit(0));
`);
  // no real model can start: the CLI is the fake, with an empty config folder and a dead API address
  const was = { claudePath: h.cfg.claudePath, configDir: h.cfg.accounts.personal.configDir, base: process.env.ANTHROPIC_BASE_URL };
  h.cfg.claudePath = fake;
  h.cfg.accounts.personal.configDir = mkdtempSync(join(tmpdir(), 'nova-fake-config-'));
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
  nova.runAgent = spec => runAgent(h, spec);
  const seenLive: string[] = [];
  delete process.env.NOVA_NO_AGENTS;
  try {
    await nova.hear('is the server log clean?');
    for (let i = 0; i < 3_000 && nova.thinking; i++) {
      for (const s of nova.live?.steps ?? []) if (!seenLive.includes(s.label)) seenLive.push(s.label);
      await sleep(10);
    }
  } finally {
    process.env.NOVA_NO_AGENTS = '1';
    h.cfg.claudePath = was.claudePath;
    h.cfg.accounts.personal.configDir = was.configDir;
    if (was.base === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = was.base;
  }
  assert.equal(nova.thinking, false, 'the run ended');
  assert.ok(existsSync(join(dir, 'args.json')), 'the fake CLI is what ran');
  const args: string[] = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'));
  // his line gets a quick turn: the role's model and thinking at low effort, a few turns at most, its reply streaming
  for (const a of ['--thinking=adaptive', '--thinking-display=summarized', `--model=${role.model}`, '--effort=low', '--max-turns=20', '--include-partial-messages']) assert.ok(args.includes(a), `${a} in ${args.join(' ')}`);
  const want = [
    ['thought', 'Reading the server log'],
    ['step', 'Reading big.log in demo'],
    ['step', 'Searching demo for "OPENAI_API_KEY=•••"'],
    ['step', 'Reading ci.example.com'],
    // nothing of a subject shows after its first blank
    ['step', 'Mailing the demo lead: "key •••…"'],
    ['step', 'Starting a helper: "Summarize the log"'],
    ['step', 'Using rotate key (acme)'],
  ];
  const row = lastNova();
  assert.equal(row.text, 'The log is clean.');
  assert.deepEqual(JSON.parse(row.steps).map((s: Step) => [s.kind, s.label]), want);
  assert.deepEqual(JSON.parse(row.steps), h.store.agentSteps('nova')!.steps, "the reply's steps are the ones agent_state's nova row held");
  assert.ok(seenLive.includes('Reading big.log in demo') && seenLive.length >= 4, `steps showed live while the run went on: ${seenLive.join(' | ')}`);
  const mac = await macState(), phone = await phoneState(t);
  const agentRow = h.store.get<any>("SELECT * FROM agent_state WHERE address = 'nova'");
  const stepsRoute = await (await asMac('/api/agents/nova/steps')).json() as any;
  assert.deepEqual(stepsRoute.steps, JSON.parse(row.steps), "the route's whole list is the reply's");
  // every step list: agent_state's, the live ones seen, the reply's, the route's, and each state's chat steps
  const stepLists = [agentRow.steps, row.steps, JSON.stringify(seenLive), JSON.stringify(stepsRoute), JSON.stringify(mac.agentStates.map((a: any) => a.steps)),
    JSON.stringify([mac, phone].map(s => s.chat.map((c: any) => c.steps)))].join('\n');
  // every field of every view: the stored row whole, both states whole, and the route
  const shown = [stepLists, JSON.stringify(agentRow), JSON.stringify(mac), JSON.stringify(phone)].join('\n');
  for (const leak of ['FILE-CONTENT-MARKER', 'THOUGHT-REST-MARKER', 'SIGNATURE-MARKER', 'PROMPT-MARKER', 'BODY-MARKER', 'HELPER-PROMPT-MARKER', 'REDACTED-MARKER', 'UNKNOWN-MARKER', KEY, GH, 'hunter2', 'abc123', 'Reading the .env']) {
    assert.ok(!shown.includes(leak), `${leak} reached a step or a state`);
  }
  // Steps are built from tool inputs and thinking summaries only, never from the agent's own text, so TEXT-MARKER is in
  // no step list. An agent's latest line (agent_state.line, PR #9's view of what it is saying) does show its text, but
  // only labelled: its first sentence, redacted and ended at its first blank (thoughtLine), so the key never shows.
  assert.ok(!stepLists.includes('TEXT-MARKER'), 'assistant text reached a step list');
  assert.equal(agentRow.line, 'TEXT-MARKER the key is •••');
  assert.equal(mac.agentStates.find((a: any) => a.address === 'nova').line, 'TEXT-MARKER the key is •••');
  assert.equal(shown.split('TEXT-MARKER').length - 1, shown.split('TEXT-MARKER the key is •••').length - 1, 'TEXT-MARKER shows only in its labelled line');
  assert.equal(agentRow.tool, null, 'a run that ended shows no tool');
});
