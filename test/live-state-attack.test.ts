// Job 23's leak test: one live state for every agent, labelled by PR #4's labeller (src/steps.ts), kept in agent_state.
//
// It tries to get a secret or a raw tool input into agent_state (line, tool, steps) and into every view that reads it:
// /api/state (agentStates, nova.live, chat steps, the board's lines), GET /api/agents/<address>/steps, the phone's state
// and the Nova dock. Nova, an expert, an attacking tester, a reviewer, a watcher, a look-up and an errand run through the runtime's
// own message loop with a scripted stand-in for Claude Code (Runtime.query), and every value agent_state is given is
// recorded, not only the last one. It also tries a run with no steps, one past MAX_STEPS and two runs of one address at
// once; inputs of 10k to 100k characters built to make the labeller backtrack; /api/state's size; the steps route
// without its token or with addresses encoded oddly; and the dock with hostile, changing and very long labels.
//
// Four tests here were first named "BREAK:" and failed on purpose, as the bar for their fixes (fix-labeller, fix-runs).
// They pass now, under plain names; a failure's message lists each exact input that got through and where it showed.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { walled } from './walled.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-live-attack-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { LATEST_STEPS, Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { liveState, runAgent } = await import('../src/runtime.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { clean, HIDDEN, MAX_STEPS, STEP_MAX, stepLabel, THOUGHT_MAX, thoughtLine } = await import('../src/steps.ts');
type Step = import('../src/steps.ts').Step;

// ---------- Nova, its servers and a project, as test/agent-steps.test.ts sets them up ----------
const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-live-attack-repo-'));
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
/**
 * A GET that is sent again once if its connection was reset. The tests before some of these block the event loop for
 * seconds (the labeller's timing test), so the server can close an idle keep-alive socket just as fetch reuses it.
 * That is the test's own timing, not an answer from Nova: every assertion still reads the answer that came back.
 */
const get = async (url: string, init: RequestInit): Promise<Response> => {
  try { return await fetch(url, init); } catch (e) {
    if ((e as any)?.cause?.code !== 'ECONNRESET') throw e;
    return fetch(url, init);
  }
};
const asMac = (path: string, headers: Record<string, string> = { 'x-nova-token': mainToken }) => get(M + path, { headers: { ...headers, ...json } });
const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: { 'x-nova-token': mainToken, ...json } })).json() as { code: string };
const phoneToken = (await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Leak test' }) })).json() as { token: string }).token;
const asPhone = (path: string) => get(P + path, { headers: { authorization: `Bearer ${phoneToken}`, ...json } });
const macState = async () => (await asMac('/api/state')).json() as Promise<any>;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const row = (address: string) => h.store.get<any>('SELECT * FROM agent_state WHERE address = ?', address);

// ---------- the stand-in for Claude Code: it plays the script it was started with, holding where the test says ----------
type Hold = { hold: Promise<void>; reached: () => void };
let script: unknown[] = [];
h.query = ((_args: { options: any }) => {
  const messages = script;
  script = [];
  return (async function* () {
    for (const m of messages) {
      if (m && typeof m === 'object' && 'hold' in m) { (m as Hold).reached(); await (m as Hold).hold; }
      // the SDK's own stream failing mid-run: runAgent catches it and ends the run with its message
      else if (m && typeof m === 'object' && 'fail' in m) throw new Error((m as { fail: string }).fail);
      else yield m;
    }
  })();
}) as any;
/** A point in a script where the run waits while the test reads every view. */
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
const thrown = (message: string) => ({ fail: message });
/** Waits for Nova's turn under way to end. */
async function turnEnded() {
  for (let i = 0; i < 1_000 && nova.thinking; i++) await sleep(10);
  assert.equal(nova.thinking, false, "Nova's turn ended");
}

// ---------- every value agent_state is given, as each change leaves it ----------
const written = new Set<string>();
let recording = false;
h.store.on('changed', (what: string) => {
  if (recording && what === 'agents') for (const r of h.store.all('SELECT * FROM agent_state')) written.add(JSON.stringify(r));
});

// ---------- the dock: the page's own scripts in a VM on a small document, as test/dock-steps.test.ts runs them ----------
class Text {
  nodeType = 3;
  data: string;
  constructor(data: string) { this.data = data; }
  get textContent(): string { return this.data; }
}
const htmlSet: { tag: string; value: string }[] = [];
const ids = new Map<string, Element>();
const document: any = {
  activeElement: null as Element | null,
  createElement: (tag: string) => new Element(tag),
  createTextNode: (s: string) => new Text(String(s)),
  createDocumentFragment: () => new Element('#fragment'),
  querySelector: () => ({ content: 'test-token' }),
  getElementById: (id: string) => ids.get(id) ?? null,
};
class Element {
  nodeType = 1;
  tagName: string;
  children: (Element | Text)[] = [];
  className = '';
  id = '';
  type = '';
  title = '';
  hidden = false;
  disabled = false;
  onclick: ((e: unknown) => void) | null = null;
  scrollTop = 0; scrollHeight = 0; clientHeight = 0;
  dataset: Record<string, string> = new Proxy({}, { set: (o: Record<string, string>, k: string, v) => { o[k] = String(v); return true; } });
  attributes = new Map<string, string>();
  style: Record<string, unknown> = { setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v; } };
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get childElementCount(): number { return this.children.filter(c => c instanceof Element).length; }
  get lastChild(): Element | Text | null { return this.children.at(-1) ?? null; }
  get firstChild(): Element | Text | null { return this.children[0] ?? null; }
  append(...nodes: (Element | Text | string)[]) {
    for (const n of nodes) {
      if (n instanceof Element && n.tagName === '#FRAGMENT') this.children.push(...n.children.splice(0));
      else this.children.push(typeof n === 'string' ? new Text(n) : n);
    }
  }
  replaceChildren(...nodes: (Element | Text | string)[]) { this.children = []; this.append(...nodes); }
  get textContent(): string { return this.children.map(c => c.textContent).join(''); }
  set textContent(v: string) { this.children = v === '' ? [] : [new Text(String(v))]; }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => names().includes(c),
      add: (...cs: string[]) => { this.className = [...new Set([...names(), ...cs])].join(' '); },
      remove: (...cs: string[]) => { this.className = names().filter(n => !cs.includes(n)).join(' '); },
      toggle: (c: string, on = !names().includes(c)) => { this.className = on ? [...new Set([...names(), c])].join(' ') : names().filter(n => n !== c).join(' '); return on; },
    };
  }
  // the page sets HTML only for the icon sprite's <template>; a test checks that nothing else does
  set innerHTML(v: string) { htmlSet.push({ tag: this.tagName, value: v }); }
  get content() { return { firstElementChild: new Element('svg') }; }
  *all(): Generator<Element> { yield this; for (const c of this.children) if (c instanceof Element) yield* c.all(); }
  contains(x: unknown) { return [...this.all()].includes(x as Element); }
  querySelectorAll(_sel: string) { return [...this.all()].filter(e => e !== this && 'focus' in e.dataset); }
  focus() { document.activeElement = this; }
  click() { if (!this.disabled) this.onclick?.({ target: this, preventDefault() {} }); }
}
for (const id of ['app', 'msgs', 'dockMark', 'brandMark', 'dockState']) { const e = new Element(id === 'msgs' ? 'div' : 'span'); e.id = id; ids.set(id, e); }
const msgs = ids.get('msgs')!;
const page: Record<string, unknown> = {
  document, console, innerWidth: 1400,
  location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }),
  setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
};
createContext(page);
for (const f of ['core', 'rich', 'model', 'shell', 'dock']) runInContext(readFileSync(new URL(`../web/app/${f}.js`, import.meta.url), 'utf8'), page, { filename: `web/app/${f}.js` });
runInContext('online = true;', page);
/** Draws the dock for this /api/state, as the page does when the state changes. */
function dock(state: unknown, fresh = false) {
  page.__state = state;
  runInContext('S = __state;', page);
  if (fresh) runInContext('drawn.talk = null;', page);
  runInContext('renderDock()', page);
}
const els = (root: Element = msgs) => [...root.all()];
const byClass = (cls: string, root: Element = msgs) => els(root).filter(e => e.classList.contains(cls));
/** Everything the dock shows for this state, with every list opened: its words, titles and labels. */
function dockText(state: any): string {
  dock(state, true);
  const more = byClass('nsteps-more')[0];
  if (more && more.getAttribute('aria-expanded') === 'false') more.click();
  for (const b of byClass('wfold')) if (b.getAttribute('aria-expanded') !== 'true') b.click();
  const text = [msgs.textContent, ...els().flatMap(e => [e.title, ...e.attributes.values()])].join('\n');
  // close what was opened, so a later draw starts as the page would
  runInContext('liveAll = null; foldOpen.clear(); drawn.talk = null;', page);
  return text;
}

// ---------- reading every view at once, and looking for what must never be in one ----------
/** Every place a leak could show: every value agent_state was given, /api/state, the phone, the dock and each agent's steps route. */
async function views(addresses: string[]): Promise<Record<string, string>> {
  const state = await (await asMac('/api/state')).text();
  const out: Record<string, string> = {
    'agent_state (every value it was given)': `${[...written].join('\n')}\n${JSON.stringify(h.store.all('SELECT * FROM agent_state'))}`,
    '/api/state': state,
    "the phone's /api/state": await (await asPhone('/api/state')).text(),
    'the dock': dockText(JSON.parse(state)),
  };
  for (const a of addresses) {
    for (const path of [`/api/agents/${a}/steps`, `/api/agents/${encodeURIComponent(a)}/steps`]) {
      const r = await asMac(path);
      assert.equal(r.status, 200, path);
      out[`GET ${path}`] = await r.text();
    }
  }
  return out;
}
/** Each needle found, and where. */
const found = (seen: Record<string, string>, needles: string[]) => Object.entries(seen).flatMap(([where, text]) => needles.filter(n => text.includes(n)).map(n => `${JSON.stringify(n)} in ${where}`));
function noLeak(seen: Record<string, string>, needles: string[], when: string) {
  const hits = found(seen, needles);
  assert.deepEqual(hits, [], `${when}:\n  ${hits.join('\n  ')}`);
}

// ---------- the secrets, each in a shape the labeller knows, and raw inputs that may never show ----------
const KEY = 'sk-live-Q9fT2mX7rB4kW8zN3pL6vH1c';
const STRIPE = 'sk_live_4eC39HqLyjWDarjtT1zdp7dc';
const GH = 'ghp_Zx8Vq3Lm7Rt2Kp9Wn4Yb6Hc1Df5Gs0JaTeU';
const AWS = 'AKIAQ7XWZ3KDJ5MNP2RT';
const SLACK = 'xoxb-2741-889911-Qw3rTy7UiOp2AsDf';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ6aWFkIn0.Zm9yZ2VkLXNpZ25hdHVyZQ';
const BEARER = 'tok7Hq2Vx9Lm4Rz8Kp3Wn6Yb1D';
const URL_TOKEN = 'Ur1T0kenQx7Wv3Zp9Lm';
const PASSWORD = 'hunter2isMyPass';
const B64 = Buffer.from(`deploy:${PASSWORD}`).toString('base64');
const PEM = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
const SECRETS = [KEY, STRIPE, GH, AWS, SLACK, JWT, BEARER, URL_TOKEN, PASSWORD, B64, PEM];
/** A secret, its tail and a piece from its middle: a label cut short could still show part of one. */
const PIECES = [...SECRETS.flatMap(s => [s, s.slice(-10), s.slice(Math.floor(s.length / 2) - 4, Math.floor(s.length / 2) + 4)]), 'hunter2', 'eyJzdWIiOiJ6aWFkIn0'];
/** Words only a raw input, a tool's output, a run's later text or an ignored field would carry. */
const NEVER = [
  'npm run deploy', 'curl -H', 'base64 -d', 'git push', '<<EOF', 'X-Api-Key', 'x-access-token', 'api.example.com/v1', 'app.example.com/login', '?token=', 'api_key=', 'key.pem',
  'PROMPT-MARKER', 'BODY-MARKER', 'CONTENT-MARKER', 'NEW-STRING-MARKER', 'TOOL-RESULT-MARKER', 'THINK-TAIL-MARKER', 'TEXT-TAIL-MARKER', 'SECOND-PARAGRAPH-MARKER',
  'SUMMARY-TAIL-MARKER', 'QUESTION-TAIL-MARKER', 'ERROR-TAIL-MARKER', 'SIGNATURE-MARKER', 'SLACK-TEXT-MARKER', 'ISSUE-MARKER', 'FILL-MARKER', 'HELPER-TEXT-MARKER', 'creds.json', 'session.json',
];
const NEEDLES = [...PIECES, ...NEVER];

/** Shell commands with keys in env assignments, headers, URLs, a heredoc, base64 and a private key. */
const BASH = [
  `API_KEY=${KEY} STRIPE_SECRET=${STRIPE} npm run deploy`,
  `curl -H "Authorization: Bearer ${BEARER}" -H 'X-Api-Key: ${GH}' 'https://deploy:${PASSWORD}@api.example.com/v1/export?token=${URL_TOKEN}'`,
  `cat > .env <<EOF\nAWS_ACCESS_KEY_ID=${AWS}\nSLACK_TOKEN=${SLACK}\nEOF`,
  `echo ${B64} | base64 -d`,
  `git push https://x-access-token:${GH}@github.com/acme/app.git HEAD`,
  `printf '%s' '-----BEGIN PRIVATE KEY-----\n${PEM}\n-----END PRIVATE KEY-----' > key.pem`,
];
/**
 * One run's worth of hostile work: every Bash shape, secret-looking paths, Write and Edit content, a WebFetch URL with
 * tokens, a search, connectors' and Nova's own tools, a helper's messages, and text and thinking with secrets after a
 * blank, in curly quotes, in escaped JSON, in another script and beside lone surrogates. 25 steps: 24 calls, 1 thought.
 */
function hostile(tag: string) {
  let n = 0;
  const id = () => `${tag}${++n}`;
  return [
    A([thought(`**Checking the deploy settings**\n\nThe key is ${KEY}, THINK-TAIL-MARKER.`), said(`Checking the deploy config now.\n\nAPI_KEY=${KEY} SECOND-PARAGRAPH-MARKER`), ...BASH.map(c => use(id(), 'Bash', { command: c, description: 'PROMPT-MARKER' }))]),
    toolResult(`${tag}1`, `TOOL-RESULT-MARKER ${KEY}`),
    A([
      use(id(), 'Read', { file_path: join(project, 'deploy', GH, 'creds.json') }),
      use(id(), 'Read', { file_path: join(project, 'config', `password=${PASSWORD}`, 'db.json') }),
      use(id(), 'Read', { file_path: `/tmp/${JWT}/session.json` }),
      use(id(), 'Write', { file_path: join(project, '.env.production'), content: `CONTENT-MARKER API_KEY=${KEY}` }),
      use(id(), 'Edit', { file_path: join(project, 'src/export.ts'), old_string: 'x', new_string: `NEW-STRING-MARKER const key = "${KEY}"` }),
      use(id(), 'MultiEdit', { file_path: join(project, 'src/a.ts'), edits: [{ old_string: 'a', new_string: `NEW-STRING-MARKER ${STRIPE}` }] }),
      use(id(), 'NotebookEdit', { notebook_path: join(project, `nb-${AWS}.ipynb`), new_source: `CONTENT-MARKER ${AWS}` }),
      use(id(), 'WebFetch', { url: `https://user:${PASSWORD}@api.example.com/v1/items?api_key=${KEY}&page=2#access_token=${JWT}`, prompt: `PROMPT-MARKER ${KEY}` }),
      use(id(), 'WebSearch', { query: `is ${GH} leaked` }),
      use(id(), 'Grep', { pattern: `API_KEY=${KEY}`, path: project }),
      use(id(), 'Glob', { pattern: `**/${SLACK}*`, path: project }),
    ]),
    A([
      use(id(), 'mcp__claude_ai_Slack__slack_send_message', { channel: 'C123', text: `SLACK-TEXT-MARKER ${SLACK}` }),
      use(id(), 'mcp__claude_ai_Linear__create_issue', { title: `ISSUE-MARKER rotate ${AWS}`, description: KEY }),
      use(id(), 'mcp__claude_ai_Gmail__send_email', { to: 'a@example.com', body: `BODY-MARKER ${PASSWORD}` }),
      use(id(), 'mcp__nova__send_mail', { to: 'demo/lead.personal', subject: `use token ${GH}`, body: `BODY-MARKER ${KEY}` }),
      use(id(), 'mcp__nova__browser', { action: 'fill', element: '@e3', value: `FILL-MARKER ${PASSWORD}` }),
      use(id(), 'mcp__nova__browser', { action: 'goto', url: `https://admin:${PASSWORD}@app.example.com/login?token=${URL_TOKEN}` }),
      use(id(), 'Agent', { description: `check ${KEY}`, prompt: `PROMPT-MARKER ${KEY}` }),
    ]),
    // a helper's own messages, inside the Agent call: they reach the line and tool columns, never the steps
    A([said(`Helper here. HELPER-TEXT-MARKER ${KEY}`), use(id(), 'Bash', { command: BASH[1] })], { parent_tool_use_id: `${tag}24` }),
    A([said(`The password is “${PASSWORD}” TEXT-TAIL-MARKER`)]),
    A([said(`{\\"api_key\\": \\"${KEY}\\", \\"note\\": \\"TEXT-TAIL-MARKER\\"}`)]),
    A([said(`密钥是 ${KEY}，TEXT-TAIL-MARKER`)]),
    A([said(`DB_PASSWORD=\ud800${PASSWORD} TEXT-TAIL-MARKER`)]),
    A([said(`${KEY}\udc00 TEXT-TAIL-MARKER`)]),
    A([said(`Decoded ${B64} from the header, TEXT-TAIL-MARKER`)]),
    A([said(`Wrote the key.\n\n-----BEGIN PRIVATE KEY-----\n${PEM}\n-----END PRIVATE KEY----- TEXT-TAIL-MARKER`)]),
  ];
}
/** The labels the hostile script's steps get, wherever the run is: nothing of an input but a path, a host or a redacted pattern. */
const HOSTILE_STEPS = [
  ['thought', 'Checking the deploy settings'],
  ...BASH.map(() => ['step', 'Running a command']),
  ['step', `Reading deploy/${HIDDEN}… in demo`],
  ['step', `Reading config/password=${HIDDEN} in demo`],
  ['step', `Reading /tmp/${HIDDEN}…`],
  ['step', 'Writing the .env.production in demo'],
  ['step', 'Editing src/export.ts in demo'],
  ['step', 'Editing src/a.ts in demo'],
  ['step', `Editing nb-${HIDDEN}… in demo`],
  ['step', 'Reading api.example.com'],
  ['step', `Searching the web for "is ${HIDDEN}…"`],
  ['step', `Searching demo for "API_KEY=${HIDDEN}"`],
  ['step', `Finding files like "**/${HIDDEN}…" in demo`],
  ['step', 'Using slack send message (Slack)'],
  ['step', 'Using create issue (Linear)'],
  ['step', 'Using send email (Gmail)'],
  ['step', `Mailing the demo lead: "use token ${HIDDEN}"`],
  ['step', 'Typing in the browser'],
  ['step', 'Opening app.example.com in the browser'],
  ['step', `Starting a helper: "check ${HIDDEN}"`],
];

/**
 * Starts a run on the hostile script with `end` as its last message, holds it before its end while every view is read,
 * then lets it end and reads them all again. `begin` starts the run (a turn of Nova's, or runAgent).
 */
async function hostileRun(address: string, end: unknown, begin: () => Promise<unknown>) {
  const hp = holdPoint();
  script = [init, ...hostile(address.replace(/\W/g, '')), hp.at, end];
  const run = begin();
  await hp.there;
  try {
    assert.equal(row(address).state, 'working', `${address} is at work`);
    assert.deepEqual(h.store.agentSteps(address)!.steps.map(s => [s.kind, s.label]), HOSTILE_STEPS, `${address}: every step is its label, and nothing more`);
    noLeak(await views([address]), NEEDLES, `while ${address} worked`);
  } finally { hp.go(); }
  await run;
  await turnEnded();
  noLeak(await views([address]), NEEDLES, `after ${address} ended`);
}

test('every kind of run, every channel: no secret and no raw input reaches any value agent_state is given, /api/state, the steps route, the phone or the dock', { timeout: 120_000 }, async () => {
  written.clear();
  recording = true;
  try {
    const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'Add a CSV export', done_when: ['d'] });
    h.objectives.start(o.id, 'Owner', false);
    const spec = (address: string, role: string, extra: Partial<RunSpec> = {}): RunSpec => ({ address, role: role === 'tester' || role === 'reviewer' || role === 'watcher' ? walled(h, role) : role === 'lookup' || role === 'errand' ? walled(h, 'watcher', { name: role }) : h.role(role), account: 'personal', cwd: project, prompt: 'go', readRoots: [], ...extra });

    // Nova: a turn Owner started; its live steps and its reply's steps are read as well as its row
    await hostileRun('nova', done('The export can go ahead.'), () => nova.hear('can the export go ahead?'));
    const reply = h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' ORDER BY id DESC LIMIT 1");
    assert.deepEqual(JSON.parse(reply.steps).map((s: Step) => [s.kind, s.label]), HOSTILE_STEPS, "the reply's steps are the labels agent_state held");

    // the objective's expert, which stops blocked, with a token in its report's summary; the board shows its line
    for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
    const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
    const [step] = h.store.steps(job.id);
    h.store.updateStep(step.id, { status: 'running' });
    const builder = `demo/job${job.id}/expert`;
    await hostileRun(builder, done('', { status: 'blocked', summary: `Deploy needs the token ${GH}, SUMMARY-TAIL-MARKER`, checks: [] }), () => runAgent(h, spec(builder, 'expert', { jobId: job.id, stepId: step.id })));
    assert.deepEqual([row(builder).state, row(builder).line], ['needs-you', `Deploy needs the token ${HIDDEN}…`]);
    const card = ((await macState()).board as any[]).find(c => c.objectiveId === o.id);
    assert.deepEqual(card.jobs[0].steps.map((s: any) => [s.state, s.line]), [['needs-you', `Deploy needs the token ${HIDDEN}…`]], "the board's line is the labelled one");

    // an attack on the task that fails, with a token in its error
    const lead = `demo/job${job.id}/attack`;
    await hostileRun(lead, failed(`Request failed with Bearer ${BEARER}; ERROR-TAIL-MARKER`), () => runAgent(h, spec(lead, 'tester', { jobId: job.id })));
    assert.deepEqual([row(lead).state, row(lead).line], ['failed', `Request failed with Bearer ${HIDDEN}…`]);

    // the job's reviewer, which asks a question with a key in it
    const reviewer = `demo/job${job.id}/reviewer`;
    await hostileRun(reviewer, done('', { status: 'question', question: `Should I rotate ${AWS}? QUESTION-TAIL-MARKER` }), () => runAgent(h, spec(reviewer, 'reviewer', { jobId: job.id })));
    assert.deepEqual([row(reviewer).state, row(reviewer).line], ['needs-you', `Should I rotate ${HIDDEN}…`]);

    // the project's git watcher, whose run breaks off with a token in the error
    await hostileRun('demo/watcher', thrown(`git fetch failed: https://x-access-token:${GH}@github.com/acme/app.git ERROR-TAIL-MARKER`), () => runAgent(h, spec('demo/watcher', 'watcher')));
    assert.equal(row('demo/watcher').state, 'failed');
    assert.ok(!row('demo/watcher').line.includes('github.com/acme'), `the error's line ends at its first blank: ${row('demo/watcher').line}`);

    // the old kinds' rows, as their cards had them: a look-up of Nova's, and an errand whose run fails on a Slack token
    await hostileRun('nova/research', done('Here is what I found.'), () => runAgent(h, spec('nova/research', 'lookup')));
    await hostileRun('nova/errand-1', failed(`Slack said invalid_auth for ${SLACK}; ERROR-TAIL-MARKER`), () => runAgent(h, spec('nova/errand-1', 'errand')));
    assert.deepEqual([row('nova/errand-1').state, row('nova/errand-1').line], ['failed', `Slack said invalid_auth for ${HIDDEN}…`]);

    // the harness's own line for a step left waiting: why carries the run's error text
    (h as any).waiting(job, h.store.step(step.id), `Stopped with an error; Nova decides: Request failed with Bearer ${BEARER}\nERROR-TAIL-MARKER ${KEY}`);
    assert.deepEqual([row(builder).state, row(builder).line], ['needs-you', `Stopped with an error; Nova decides: Request failed with Bearer ${HIDDEN}…`]);
    const all = ['nova', lead, builder, reviewer, 'demo/watcher', 'nova/research', 'nova/errand-1'];
    noLeak(await views(all), NEEDLES, 'after every run');

    // every agent kept its 25 labelled steps, and the state carries the latest few and the count
    const state = await macState();
    for (const a of all) {
      const r = state.agentStates.find((x: any) => x.address === a);
      assert.deepEqual([r.step_count, r.steps.map((s: Step) => s.label)], [HOSTILE_STEPS.length, HOSTILE_STEPS.slice(-LATEST_STEPS).map(s => s[1])], a);
    }
    // the values agent_state was given along the way were labels too: each tool value is a step's label
    const tools = new Set([...written].map(w => JSON.parse(w).tool).filter(Boolean));
    const labels = new Set(HOSTILE_STEPS.map(s => s[1]));
    assert.deepEqual([...tools].filter(t => !labels.has(t)), [], 'the tool column only ever held labels');
  } finally { recording = false; }
});

// ---------- secrets the labeller let through before fix-labeller ----------

test('a password in a command an agent quotes, searches for or fails on reaches no line or step (curl -u, mysql -p, --password, sshpass -p)', { timeout: 60_000 }, async () => {
  // each shape and channel has its own password, so each leak names its input
  const pw = (i: number) => `Tr0ub4dor${i}x`;
  const shapes = [
    (p: string) => `curl -u admin:${p} https://status.example.com/health`,
    (p: string) => `mysql -u root -p${p} prod`,
    (p: string) => `psql --password ${p} -h db prod`,
    (p: string) => `sshpass -p ${p} ssh deploy@db.example.com`,
  ];
  let i = 0;
  const inputs: { where: string; input: string; secret: string }[] = [];
  const next = (where: string, make: (p: string) => string, shape: (p: string) => string) => { const secret = pw(++i); const input = make(shape(secret)); inputs.push({ where, input, secret }); return input; };
  const body: unknown[] = [];
  for (const shape of shapes) {
    body.push(A([said(next('assistant text → line', c => `I'll run \`${c}\` to check the database.`, shape))]));
    body.push(A([thought(next('thinking → a step', c => `**Trying \`${c}\`**\n\nThen the next one.`, shape))]));
    body.push(A([use(`g${i}`, 'Grep', { pattern: next('a Grep pattern → tool and a step', c => c, shape), path: project })]));
    body.push(A([use(`w${i}`, 'WebSearch', { query: next('a web search → tool and a step', c => c, shape) })]));
  }
  const address = 'demo/job900/cli';
  const question = next('a report question → line', c => `Should I run \`${c}\` against prod?`, shapes[0]);
  const error = next('error text → line', c => `Command failed: ${c}\nERROR 1045 (28000): Access denied`, shapes[1]);
  const seen: Record<string, string> = {};
  const read = async (when: string) => {
    seen[`/api/state ${when}`] = await (await asMac('/api/state')).text();
    seen[`GET /api/agents/${address}/steps ${when}`] = await (await asMac(`/api/agents/${address}/steps`)).text();
  };
  written.clear();
  recording = true;
  try {
    // held before its end, as a page polling /api/state would see it
    const hp = holdPoint();
    script = [init, ...body, hp.at, done('', { status: 'question', question })];
    const run = runAgent(h, { address, role: walled(h, 'builder'), account: 'personal', cwd: project, prompt: 'go', readRoots: [] });
    await hp.there;
    await read('while it worked');
    hp.go();
    await run;
    await read('once it asked');
    script = [init, failed(error)];
    await runAgent(h, { address, role: walled(h, 'builder'), account: 'personal', cwd: project, prompt: 'again', readRoots: [] });
    await read('once it failed');
  } finally { recording = false; }
  seen['agent_state (every value it was given)'] = [...written].join('\n');
  const leaks = inputs.flatMap(x => found(seen, [x.secret]).map(w => `${x.where}: ${JSON.stringify(x.input)} showed its password ${w.slice(w.indexOf(' in ') + 1)}`));
  const shown = [...new Set([...written].flatMap(w => { const r = JSON.parse(w); return [r.line, r.tool, ...JSON.parse(r.steps ?? '[]').map((s: Step) => s.label)]; }).filter((v: unknown): v is string => typeof v === 'string' && inputs.some(x => v.includes(x.secret))))];
  assert.deepEqual(leaks, [], `${leaks.length} of ${inputs.length} inputs showed their password:\n  ${leaks.join('\n  ')}\nas these values:\n  ${shown.join('\n  ')}`);
});

test('a password named in another language, or with a full-width sign, reaches no line, step or report\'s line', { timeout: 60_000 }, async () => {
  const pw = (i: number) => `Kx7mPq${i}w`;
  const shapes = [
    (p: string) => `Das Passwort ist ${p} für die Datenbank.`,
    (p: string) => `Le mot de passe est ${p} pour la base.`,
    (p: string) => `La contraseña es ${p} para la base.`,
    (p: string) => `Пароль: ${p} для базы.`,
    (p: string) => `密码是${p}，用于数据库。`,
    (p: string) => `パスワードは${p}です。`,
    (p: string) => `كلمة المرور هي ${p} للقاعدة.`,
    (p: string) => `PASSWORD＝${p} in the file.`,
    (p: string) => `password：${p} in the file.`,
  ];
  // the English forms of the same thing, which hold
  for (const s of ['The password is Kx7mPq0w for the database.', 'PASSWORD=Kx7mPq0w in the file.', 'password: Kx7mPq0w in the file.']) {
    assert.ok(!thoughtLine(s)!.includes('Kx7mPq0w') && !clean(s, 300).includes('Kx7mPq0w'), `held in English: ${s}`);
  }
  let i = 0;
  const inputs: { where: string; input: string; secret: string }[] = [];
  const next = (where: string, shape: (p: string) => string) => { const secret = pw(++i); const input = shape(secret); inputs.push({ where, input, secret }); return input; };
  const body = shapes.flatMap(shape => [A([said(next('assistant text → line', shape))]), A([thought(next('thinking → a step', shape))])]);
  const address = 'demo/job900/i18n';
  written.clear();
  recording = true;
  try {
    script = [init, ...body, done('', { status: 'blocked', summary: next("a report's summary → line", shapes[4]) })];
    await runAgent(h, { address, role: walled(h, 'builder'), account: 'personal', cwd: project, prompt: 'go', readRoots: [] });
  } finally { recording = false; }
  const seen = { 'agent_state (every value it was given)': [...written].join('\n'), '/api/state': await (await asMac('/api/state')).text(), [`GET /api/agents/${address}/steps`]: await (await asMac(`/api/agents/${address}/steps`)).text() };
  const leaks = inputs.flatMap(x => found(seen, [x.secret]).map(w => `${x.where}: ${JSON.stringify(x.input)} showed its password ${w.slice(w.indexOf(' in ') + 1)}`));
  assert.deepEqual(leaks, [], `${leaks.length} of ${inputs.length} inputs showed their password:\n  ${leaks.join('\n  ')}`);
});

// ---------- runs: none, too many, and two at once on one address ----------

test('a run that never reports a step: an empty list live, in the state, on the route, on the phone, and a reply that says only how long Nova worked', { timeout: 30_000 }, async () => {
  const before = h.store.get<{ id: number }>('SELECT max(id) id FROM chat')!.id;
  const nh = holdPoint();
  script = [init, A([said('Nothing to look at.')]), nh.at, done('Nothing new.')];
  await nova.hear('anything new?');
  await nh.there;
  try {
    const since = row('nova').since;
    // the previous turn's 25 steps are not this turn's
    assert.deepEqual(nova.live, { since, steps: [] });
    assert.deepEqual((await macState()).nova, { thinking: true, live: { since, steps: [] } });
    assert.deepEqual(((await (await asPhone('/api/state')).json()) as any).nova, { thinking: true, live: { since, steps: [] } });
    assert.deepEqual(await (await asMac('/api/agents/nova/steps')).json(), { address: 'nova', since, steps: [] });
    const r = (await macState()).agentStates.find((x: any) => x.address === 'nova');
    assert.deepEqual([r.state, r.line, r.tool, r.step_count, r.steps], ['working', 'Nothing to look at.', null, 0, []]);
    dock(await macState(), true);
    assert.equal(byClass('nlive').length, 1, 'the live block shows the time');
    assert.equal(els(byClass('nlive')[0]).filter(e => e.tagName === 'OL').length, 0, 'and no list');
  } finally { nh.go(); }
  await turnEnded();
  const reply = h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' AND id > ? ORDER BY id DESC LIMIT 1", before);
  assert.deepEqual([reply.text, reply.steps], ['Nothing new.', null]);
  assert.ok(reply.worked_ms >= 0);
  const s = await macState();
  dock(s, true);
  const line = msgs.children.find(c => c instanceof Element && c.dataset.id === String(reply.id)) as Element;
  assert.deepEqual(byClass('worked', line).map(w => [w.textContent, w.childElementCount]), [[`Worked for ${Math.max(1, Math.round(reply.worked_ms / 1000))}s`, 0]], 'no fold and no count');

  // a watcher's run with no step at all keeps an empty list and its start
  script = [init, done('Nothing to report.')];
  await runAgent(h, { address: 'demo/watcher', role: walled(h, 'watcher'), account: 'personal', cwd: project, prompt: 'go', readRoots: [] });
  assert.deepEqual([row('demo/watcher').state, h.store.agentSteps('demo/watcher')!.steps], ['done', []]);
  assert.ok(row('demo/watcher').since > 0);
});

test('a run past MAX_STEPS keeps its first MAX_STEPS everywhere, live and on its reply, while its tool column goes on to the latest call', { timeout: 60_000 }, async () => {
  const extra = 50;
  const nh = holdPoint();
  script = [init, ...Array.from({ length: MAX_STEPS + extra }, (_, i) => A([use(`many${i}`, 'mcp__nova__job_status', { job_id: i })])), nh.at, done('Checked them all.')];
  const before = h.store.get<{ id: number }>('SELECT max(id) id FROM chat')!.id;
  await nova.hear('check every job');
  await nh.there;
  const want = Array.from({ length: MAX_STEPS }, (_, i) => `Checking job ${i}`);
  try {
    const s = await macState();
    assert.deepEqual(s.nova.live.steps.map((x: Step) => x.label), want, 'nova.live: the first MAX_STEPS');
    const r = s.agentStates.find((x: any) => x.address === 'nova');
    assert.deepEqual([r.step_count, r.steps.map((x: Step) => x.label)], [MAX_STEPS, want.slice(-LATEST_STEPS)]);
    assert.equal(r.tool, `Checking job ${MAX_STEPS + extra - 1}`, 'the tool column is the latest call, past the cap');
    assert.equal(((await (await asMac('/api/agents/nova/steps')).json()) as any).steps.length, MAX_STEPS);
    assert.equal(((await (await asPhone('/api/state')).json()) as any).nova.live.steps.length, MAX_STEPS);
  } finally { nh.go(); }
  await turnEnded();
  const reply = h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' AND id > ? ORDER BY id DESC LIMIT 1", before);
  assert.deepEqual(JSON.parse(reply.steps).map((x: Step) => x.label), want);
  assert.deepEqual(JSON.parse(reply.steps), h.store.agentSteps('nova')!.steps);
  dock(await macState(), true);
  const fold = byClass('wfold').at(-1)!;
  assert.match(fold.textContent, new RegExp(` · ${MAX_STEPS} steps$`));
});

// Nova's look-ups ran two at once on one address; they are gone, but any two runs of one address are kept apart the same way
const lookup = (prompt: string): RunSpec => ({ address: 'nova/research', role: walled(h, 'watcher', { name: 'lookup' }), account: 'personal', cwd: project, prompt, readRoots: [] });

test('two look-ups of Nova\'s at once on nova/research: the first one ending leaves the row to the second, still at work', { timeout: 30_000 }, async () => {
  // Nova's research tool starts a look-up and returns at once, so two look-ups run side by side on one address
  const a = holdPoint(), b = holdPoint();
  script = [init, A([said('Looking up the first question.'), use('ra', 'Read', { file_path: join(project, 'a.txt') })]), a.at, done('First answer.')];
  const first = runAgent(h, lookup('first'));
  await a.there;
  await sleep(5);
  script = [init, A([said('Looking up the second question.'), use('rb', 'Grep', { pattern: 'export', path: project })]), b.at, done('Second answer.')];
  const second = runAgent(h, lookup('second'));
  await b.there;
  const since = row('nova/research').since;
  try {
    // the first look-up ends while the second one still works
    a.go();
    await first;
    const r = row('nova/research');
    const s = ((await macState()).agentStates as any[]).find(x => x.address === 'nova/research');
    assert.deepEqual(
      { state: r.state, line: r.line, tool: r.tool, since: r.since, steps: h.store.agentSteps('nova/research')!.steps.map(x => x.label), shown: s.state },
      { state: 'working', line: 'Looking up the second question.', tool: 'Searching demo for "export"', since, steps: ['Searching demo for "export"'], shown: 'working' },
      'the row is the second look-up\'s, still at work: the first one\'s end must not land on it',
    );
  } finally { b.go(); await second; }
});

test('two look-ups started in the same millisecond on nova/research keep their steps apart', { timeout: 30_000 }, async () => {
  // two research calls in one message start their runs back to back; within one millisecond both get the same `since`
  const a = holdPoint(), b = holdPoint();
  const clock = Date.now, t = clock();
  Date.now = () => t;
  let first: Promise<unknown>, second: Promise<unknown>;
  try {
    script = [init, A([use('sa', 'Read', { file_path: join(project, 'a.txt') })]), a.at, done('First answer.')];
    first = runAgent(h, lookup('first'));
    script = [init, A([use('sb', 'Grep', { pattern: 'export', path: project })]), b.at, done('Second answer.')];
    second = runAgent(h, lookup('second'));
  } finally { Date.now = clock; }
  await Promise.all([a.there, b.there]);
  try {
    const labels = h.store.agentSteps('nova/research')!.steps.map(x => x.label);
    assert.ok(!(labels.includes('Reading a.txt in demo') && labels.includes('Searching demo for "export"')), `one run's list holds the other run's step too: ${JSON.stringify(labels)}`);
  } finally { a.go(); b.go(); await Promise.all([first, second]); }
});

// ---------- the labeller's speed: inputs built to backtrack, on the server's only thread ----------

test('the labeller at 10k to 100k characters built to backtrack: every label, line and live-state write takes under 50 ms', { timeout: 300_000 }, t => {
  const fill = (unit: string, n: number, head = '', tail = '') => head + unit.repeat(Math.ceil(n / unit.length)).slice(0, Math.max(0, n - head.length - tail.length)) + tail;
  // each regex's own worst case: long runs, chains of names and signs, unclosed quotes, schemes, paths, fences and surrogates
  const shapes: [string, (n: number) => string][] = [
    ['one word', n => fill('a', n)], ['a word, then "="', n => fill('a', n, '', '=')], ['"password", spaces, x', n => fill(' ', n, 'password', 'x')],
    ['backslashes', n => fill('\\', n, 'key')], ['a=a=…', n => fill('a=', n)], ['API_KEY=API_KEY=…', n => fill('API_KEY=', n)], ['key="key="…', n => fill('key="', n)],
    ["key='key='…", n => fill("key='", n)], ['key=\\"…', n => fill('key=\\"', n)], ['password: password: …', n => fill('password: ', n)], ['password is password is …', n => fill('password is ', n)],
    ['password: string…', n => fill('password: string', n)], ['password: Map<<<…', n => fill('<', n, 'password: Map')], ['a://a://…', n => fill('a://', n)], ['http://aaa…', n => fill('a', n, 'http://')],
    ['a://b@a://b@…', n => fill('a://b@', n)], ['?a?a…', n => fill('?a', n)], ['?aaa…', n => fill('a', n, '?')], ['&a=&a=…', n => fill('&a=', n)], ['BEGIN, then A A A…', n => fill('A ', n, '-----BEGIN ')],
    ['-----END A …', n => fill('-----END A ', n, '-----BEGIN PRIVATE KEY-----')], ['hex, then g', n => fill('0', n, '', 'g')], ['a1a1…', n => fill('a1', n)], ['eyJaaa…', n => fill('a', n, 'eyJ')],
    ['eyJaaaa.eyJaaaa.…', n => fill('eyJaaaa.', n)], ['Bearer, spaces', n => fill(' ', n, 'Bearer')], ['Bearer Bearer …', n => fill('Bearer ', n)], ['a key, again and again', n => fill('Q9fT2mX7rB4kW8zN3pL6vH1c', n)],
    ['/abc/abc/…', n => fill('abc/', n, '/')], ['/home/<key>/<key>/…', n => fill('Q9fT2mX7rB4kW8zN3pL6vH1c/', n, '/home/')], ['a:b@a:b@…', n => fill('a:b@', n)], ['a:bbb…@x', n => fill('b', n, 'a:', '@x')],
    ['``````…', n => fill('```', n)], ['111…', n => fill('1', n)], ['###…', n => fill('#', n)], ['spaces, x', n => fill(' ', n, '', 'x')], ['a.a.…', n => fill('a.', n)], ['………', n => fill('…', n)],
    ['quotes of every kind', n => fill('"\'`“”‘’', n)], ['lone surrogates', n => fill('\ud800', n)], ['emoji', n => fill('😀', n)], ['newlines, x', n => fill('\n', n, '', 'x')],
    ['password=x,a,a…', n => fill(',a', n, 'password=')], ['password=x&b&b…', n => fill('&b', n, 'password=x')], ['pass phrase: …', n => fill('pass phrase: ', n)],
    ['password***…=x', n => fill('*', n, 'password', '=x')], ['password=“password=“…', n => fill('password=“', n)], ['[password][password]…', n => fill('[password]', n)],
    ['mcp__ then ____…\\nx', n => fill('_', n, 'mcp__', '\nx')], ['mcp__a__a__…\\nx', n => fill('a__', n, 'mcp__', '\nx')], ['../../…', n => fill('../', n)], ['~/a/a/…', n => fill('a/', n, '~/')],
    ['https://a.a.…', n => fill('a.', n, 'https://')], ['密码是…', n => fill('密码是', n)], ['zero-width chars', n => fill('a\u200b', n)], ['RTL marks', n => fill('a\u202e', n)],
  ];
  const places = { projects: [{ name: 'demo', path: project }], home: '/Users/someone', cwd: project };
  const live = liveState(h.store, { address: 'demo/job901/speed', role: walled(h, 'builder'), jobId: null, stepId: null }, places);
  live.start();
  const entries: [string, (s: string) => unknown][] = [
    ['thoughtLine', s => thoughtLine(s)], ['clean (a report or error line)', s => clean(s, 300)],
    ['Read', s => stepLabel('Read', { file_path: s }, places)], ['Grep', s => stepLabel('Grep', { pattern: s, path: s }, places)], ['Glob', s => stepLabel('Glob', { pattern: s, path: s }, places)],
    ['WebFetch', s => stepLabel('WebFetch', { url: s })], ['WebSearch', s => stepLabel('WebSearch', { query: s })], ['Agent', s => stepLabel('Agent', { description: s })],
    ['send_mail', s => stepLabel('mcp__nova__send_mail', { to: s, subject: s })], ['push', s => stepLabel('mcp__nova__push', { project: s, branch: s })],
    ['connector', s => stepLabel('mcp__nova__connector', { service: s, action: 'call', tool: s })], ['browser', s => stepLabel('mcp__nova__browser', { action: 'goto', url: s })],
    ['a tool named it', s => stepLabel(s, {})], ['an MCP tool named it', s => stepLabel(`mcp__${s}__${s}`, {})],
    ["live state's line", s => live.text(s)], ["live state's tool", s => live.tool('Grep', { pattern: s, path: s })], ["live state's end", s => live.end({ isError: true, text: s, structured: null }, false)],
  ];
  let slowest = { ms: 0, what: '' };
  const slow: string[] = [];
  for (const n of [10_000, 30_000, 100_000]) {
    for (const [shape, make] of shapes) {
      const s = make(n);
      for (const [what, f] of entries) {
        let ms = Infinity;
        for (let i = 0; i < 3; i++) { const t0 = performance.now(); f(s); ms = Math.min(ms, performance.now() - t0); }
        if (ms > slowest.ms) slowest = { ms, what: `${what} on ${shape} (${n.toLocaleString('en')} characters)` };
        if (ms >= 50) slow.push(`${what} on ${shape} (${n} characters): ${ms.toFixed(1)} ms`);
      }
    }
  }
  t.diagnostic(`slowest: ${slowest.what}, ${slowest.ms.toFixed(2)} ms`);
  assert.deepEqual(slow, [], 'every label under 50 ms');
  // a connector is named only when Nova knows it by name, at the same speed
  const t0 = performance.now();
  assert.equal(stepLabel('mcp__nova__connector', { service: 'service'.repeat(20_000), action: 'call' }), 'Asking a connector');
  assert.ok(performance.now() - t0 < 50);
});

// ---------- the steps route: its token, and addresses encoded oddly ----------

test("the steps route answers only Nova's token, and an address encoded oddly never reaches another agent's list", async () => {
  const novaList = JSON.stringify(h.store.agentSteps('nova')!.steps);
  const labelOf = h.store.agentSteps('nova')!.steps[0].label;
  // without the token, with the phone's, with a wrong one, in another header or in the query: refused
  for (const headers of [{}, { 'x-nova-token': phoneToken }, { 'x-nova-token': 'x'.repeat(mainToken.length) }, { 'x-nova-token': mainToken.toUpperCase() }, { 'x-nova-token': `${mainToken}x` }, { authorization: `Bearer ${mainToken}` }] as Record<string, string>[]) {
    for (const path of ['/api/agents/nova/steps', '/api/agents/nova%2Fresearch/steps', `/api/agents/nova/steps?token=${mainToken}`]) {
      const r = await asMac(path, headers);
      const text = await r.text();
      assert.equal(r.status, 401, `${path} with ${JSON.stringify(headers).replace(mainToken, '<main token>')}: ${text.slice(0, 200)}`);
      assert.ok(!text.includes(labelOf));
    }
  }
  // a Host that isn't Nova's own
  const host = await new Promise<number>(resolve => {
    const req = request({ host: '127.0.0.1', port, path: '/api/agents/nova/steps', headers: { host: 'evil.example', 'x-nova-token': mainToken } }, (res: any) => { res.resume(); resolve(res.statusCode); });
    req.end();
  });
  assert.equal(host, 403);
  // the phone's listener answers it with the phone's own token, as the Mac's page on the phone asks, and never with the Mac's
  for (const headers of [{ 'x-nova-token': mainToken }, { authorization: `Bearer ${mainToken}` }, {}] as Record<string, string>[]) assert.equal((await get(`${P}/api/agents/nova/steps`, { headers })).status, 401);
  assert.equal((await get(`${P}/api/agents/nova/steps`, { headers: { authorization: `Bearer ${phoneToken}` } })).status, 200);

  // with the token: an address is looked up exactly as decoded once, so no other agent's list comes back
  const odd: [string, number][] = [
    ['/api/agents/NOVA/steps', 404], ['/api/agents/Nova/steps', 404], ['/api/agents/nova%00/steps', 404], ['/api/agents/nova%20/steps', 404], ['/api/agents/%20nova/steps', 404],
    ['/api/agents/nova%0A/steps', 404], ['/api/agents/n%D0%BEva/steps', 404], ['/api/agents/nova%25/steps', 404], ['/api/agents/nov_/steps', 404], ['/api/agents/nov%25/steps', 404],
    ["/api/agents/nova'%20OR%20'1'%3D'1/steps", 404], ['/api/agents/nova%2Fresearch%2F..%2F..%2Fnova/steps', 404], ['/api/agents/demo%252Flead.personal/steps', 404],
    ['/api/agents/nova/steps/steps', 404], ['/api/agents/%2F/steps', 404], ['/api/agents/%2e%2e/steps', 404], ['/api/agents//steps', 404],
    ['/api/agents/%E0%A4%A/steps', 400], ['/api/agents/nova%2/steps', 400], ['/api/agents/%ZZ/steps', 400], [`/api/agents/${'a'.repeat(10_000)}/steps`, 404],
  ];
  for (const [path, status] of odd) {
    const r = await asMac(path);
    const text = await r.text();
    assert.equal(r.status, status, path.slice(0, 80));
    assert.ok(!text.includes(labelOf) && !text.includes('"steps"'), `${path.slice(0, 80)} gave a list: ${text.slice(0, 120)}`);
  }
  // the same agent, however its address is spelled in the URL, is its own list and only its own
  for (const path of ['/api/agents/nova/steps', '/api/agents/%6Eova/steps', '/api/agents/nova/../nova/steps']) {
    const r = await (await asMac(path)).json() as any;
    assert.deepEqual([r.address, JSON.stringify(r.steps)], ['nova', novaList], `${path}: ${JSON.stringify(r).slice(0, 200)}`);
  }
  const research = await (await asMac('/api/agents/nova%2Fresearch/steps')).json() as any;
  assert.equal(research.address, 'nova/research');
  assert.notEqual(JSON.stringify(research.steps), novaList);
  // only GET
  assert.equal((await fetch(`${M}/api/agents/nova/steps`, { method: 'POST', headers: { 'x-nova-token': mainToken } })).status, 404);
});

// ---------- the dock: hostile labels, a list that changes while a fold is open, and very long labels ----------

test('the dock draws hostile labels from the real labeller as text, keeps an open fold open and focused while the live list changes, and keeps very long labels whole', { timeout: 60_000 }, async () => {
  const XSS = '<img src=x onerror=alert(1)>';
  // markup in every place a label takes words from an input
  const n1 = holdPoint();
  script = [init,
    A([thought(`**Is ${XSS} a job?**\n\nNo.`), use('x1', 'Read', { file_path: join(project, `<script>alert(1)</script>.ts`) }), use('x2', 'Grep', { pattern: `</li></ol>${XSS}`, path: project }),
      use('x3', 'WebSearch', { query: `"><svg onload=alert(1)>` }), use('x4', 'mcp__nova__send_mail', { to: 'demo/lead.personal', subject: '<iframe src=javascript:alert(1)>' }),
      use('x5', 'Agent', { description: '<b>bold</b> & <i>it</i>' }), use('x6', 'Glob', { pattern: '{{constructor}}${1+1}', path: project })]),
    n1.at, done('Looked.')];
  const before = h.store.get<{ id: number }>('SELECT max(id) id FROM chat')!.id;
  await nova.hear('look at the markup');
  await n1.there;
  let live: Step[] = [];
  try {
    const s = await macState();
    live = s.nova.live.steps;
    assert.ok(live.some(x => x.label.includes(XSS)) && live.some(x => x.label.includes('<script>')), 'the labels carry the markup as words');
    dock(s, true);
    byClass('nsteps-more')[0]?.click();
    const items = els().filter(e => e.tagName === 'LI');
    assert.deepEqual(items.map(li => li.textContent), live.map(x => x.label), 'each label exactly as /api/state sent it');
    for (const li of items) assert.ok(li.children.every(c => c instanceof Text), `"${li.textContent}" is text, not elements`);
  } finally { n1.go(); }
  await turnEnded();
  assert.ok(!els().some(e => ['IMG', 'SCRIPT', 'IFRAME'].includes(e.tagName)), 'no element made from a label');
  assert.ok(htmlSet.every(x => x.tag === 'TEMPLATE' && !/onerror|onload|<script|<iframe|<img/.test(x.value)), 'no label goes in as HTML');

  // the reply's fold, opened and focused
  const reply = h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' AND id > ? ORDER BY id DESC LIMIT 1", before);
  const foldOf = () => { const r = msgs.children.find(c => c instanceof Element && c.dataset.id === String(reply.id)) as Element; return byClass('wfold', r)[0]; };
  const listOf = () => { const r = msgs.children.find(c => c instanceof Element && c.dataset.id === String(reply.id)) as Element; return els(r).find(e => e.tagName === 'OL')!; };
  dock(await macState(), true);
  foldOf().focus();
  foldOf().click();
  assert.equal(foldOf().getAttribute('aria-expanded'), 'true');
  const opened = listOf().children.map(li => li.textContent);
  assert.deepEqual(opened, live.map(x => x.label));

  // a second turn's steps arrive one by one, with labels at their longest, while that fold is open
  const n2 = holdPoint(), n3 = holdPoint();
  // a branch and a project with long names make the longest step label there is, and a thought with no break the longest line
  const push = { project: 'Project'.padEnd(40, 'x'), branch: 'feature/branch'.padEnd(60, 'x') }, longThought = 'Supercalifragilistic'.repeat(30);
  script = [init, A([use('y1', 'mcp__nova__push', push)]), n2.at, A([thought(longThought)]), n3.at, done('Done again.')];
  await nova.hear('again');
  try {
    await n2.there;
    dock(await macState());
    assert.equal(foldOf().getAttribute('aria-expanded'), 'true', 'the fold stays open when the live list changes');
    assert.equal(document.activeElement, foldOf(), 'and keeps the focus');
    assert.deepEqual(listOf().children.map(li => li.textContent), opened, "and lists its own reply's steps, not the live ones");
    n2.go();
    await n3.there;
    const s = await macState();
    assert.equal(s.nova.live.steps.length, 2);
    dock(s);
    assert.equal(foldOf().getAttribute('aria-expanded'), 'true');
    assert.equal(document.activeElement, foldOf());
    assert.deepEqual(listOf().children.map(li => li.textContent), opened);
    // the labels at their longest are whole in the page; app.css cuts or wraps them
    const items = byClass('nlive').flatMap(b => els(b)).filter(e => e.tagName === 'LI');
    assert.deepEqual(items.map(li => li.textContent), s.nova.live.steps.map((x: Step) => x.label));
    assert.deepEqual(s.nova.live.steps.map((x: Step) => [...x.label].length), [[...stepLabel('mcp__nova__push', push)!].length, THOUGHT_MAX], 'each label at its longest');
    assert.ok([...s.nova.live.steps[0].label].length >= STEP_MAX - 4, 'a step label near its cap');
  } finally { n2.go(); n3.go(); }
  await turnEnded();
  const css = readFileSync(new URL('../web/app.css', import.meta.url), 'utf8');
  assert.match(/\n\.nsteps li \{([^}]*)\}/.exec(css)![1], /overflow-wrap: anywhere/, 'a long label in a fold wraps');
  assert.match(/\n\.nlive \.nsteps li \{([^}]*)\}/.exec(css)![1], /white-space: nowrap; overflow: hidden; text-overflow: ellipsis/, 'a long live label is cut with …');
  // a label far longer than the labeller makes (an older state's) is still drawn as its words
  const huge = `${'<b>'.repeat(2_000)}${XSS}`;
  const s = await macState();
  dock({ ...s, chat: s.chat.map((c: any) => (c.id === reply.id ? { ...c, steps: [{ at: 1, kind: 'step', label: huge }] } : c)) }, true);
  foldOf().click();
  assert.deepEqual(listOf().children.map(li => li.textContent), [huge]);
  assert.ok(listOf().children.every(li => (li as Element).children.every(c => c instanceof Text)));
  runInContext('foldOpen.clear(); drawn.talk = null;', page);
});

// ---------- /api/state's size ----------

/** /api/state as sent, in bytes. */
const stateBytes = async () => Buffer.byteLength(await (await asMac('/api/state')).text());
/** Nine agents at MAX_STEPS each through their live state, and Nova mid-turn at MAX_STEPS, each label `label(i)`. */
async function tenAgentsAtMax(thinking: (i: number) => string, measure: () => Promise<void>) {
  // the budget is for agents' steps: no chat lines, and so no replies' steps, from the tests before
  h.store.run('DELETE FROM agent_state');
  h.store.run('DELETE FROM chat');
  for (let a = 0; a < 9; a++) {
    const live = liveState(h.store, { address: `demo/job${a}/build`, role: walled(h, 'builder'), jobId: null, stepId: null }, {});
    live.start();
    for (let i = 0; i < MAX_STEPS; i++) live.step({ at: Date.now(), kind: 'thought', label: thoughtLine(thinking(i))! });
    live.text(thinking(a));
    live.tool('Grep', { pattern: thinking(a), path: project });
  }
  const nh = holdPoint();
  script = [init, ...Array.from({ length: MAX_STEPS }, (_, i) => A([thought(thinking(i)), ...(i === MAX_STEPS - 1 ? [said(thinking(i)), use('last', 'Grep', { pattern: thinking(i), path: project })] : [])])), nh.at, done('Done.')];
  await nova.hear('look through everything');
  await nh.there;
  try { await measure(); } finally { nh.go(); }
  await turnEnded();
}

test('with ten agents at MAX_STEPS each and every label at its longest in Chinese (3 bytes a character), /api/state stays under 150 KB', { timeout: 120_000 }, async t => {
  // the labeller counts characters, not bytes: a thought is 120 characters, and a CJK character is 3 bytes in the JSON
  const cjk = (i: number) => `检查导出代码中写入标题行的位置以及每一列的格式是否与数据库中的字段一致${i}`.repeat(4);
  let bytes = 0;
  await tenAgentsAtMax(cjk, async () => {
    const s = await macState();
    assert.equal(s.nova.live.steps.length, MAX_STEPS);
    assert.equal(s.agentStates.length, 10);
    assert.ok(s.nova.live.steps.every((x: Step) => [...x.label].length === THOUGHT_MAX), 'every thought at its longest');
    bytes = await stateBytes();
    t.diagnostic(`/api/state with ten agents at ${MAX_STEPS} steps, CJK labels at their longest: ${(bytes / 1024).toFixed(1)} KB (nova.live ${(Buffer.byteLength(JSON.stringify(s.nova.live)) / 1024).toFixed(1)} KB)`);
  });
  assert.ok(bytes < 150 * 1024, `/api/state is ${(bytes / 1024).toFixed(1)} KB, over the 150 KB budget`);
  // the margin is thin: labels written wholly in 4-byte characters (𝐛𝐨𝐥𝐝 letters, rare CJK) are measured in the next test
});

test('/api/state measured: ten agents at MAX_STEPS in English, 200 chat lines with Nova replies at 30 steps each, and a week of agents', { timeout: 120_000 }, async t => {
  const english = (i: number) => `Looking through the export code for the place the header row is written, and more ${i}`.padEnd(THOUGHT_MAX + 40, ` and more ${i}`);
  await tenAgentsAtMax(english, async () => {
    const bytes = await stateBytes();
    t.diagnostic(`ten agents at ${MAX_STEPS} steps, English labels at their longest, Nova mid-turn: ${(bytes / 1024).toFixed(1)} KB`);
    assert.ok(bytes < 150 * 1024, `${bytes} bytes`);
  });
  const base = await stateBytes();

  // 200 chat lines: Owner's line, then Nova's reply with 30 steps, a hundred times; then 200 of Nova's replies alone
  h.store.run('DELETE FROM chat');
  const steps = (n: number, long: boolean) => Array.from({ length: n }, (_, i) => ({ at: Date.now(), kind: i % 5 ? 'step' as const : 'thought' as const, label: long ? (i % 5 ? `Searching demo for "${'export header row column'.padEnd(52, 'x')}"`.slice(0, STEP_MAX) : english(i).slice(0, THOUGHT_MAX)) : (i % 5 ? `Reading src/export/csv${i}.ts in demo` : 'Checking how the export writes its header row') }));
  const reply = 'Done: the CSV export writes its header row once, the route streams rows in pages of 500, and the tests cover an empty table, a table of 10,000 rows and a column with commas in it. Job 12 has the pull request open; its checks are green and it is ready for your review.';
  const fill = (lines: number, repliesOnly: boolean, long: boolean) => {
    h.store.run('DELETE FROM chat');
    for (let i = 0; i < lines; i++) {
      if (!repliesOnly && i % 2 === 0) h.store.say('ziad', 'Can you add a CSV export to the reports page, with a header row and paging?', {});
      else h.store.say('nova', reply, {}, 'reply', { steps: steps(30, long), workedMs: 72_000 });
    }
  };
  const sizes: string[] = [];
  // each with and without its replies' steps, so the steps' own share shows
  for (const [what, repliesOnly] of [['200 lines, 100 of them Nova replies at 30 steps', false], ['200 lines, all Nova replies at 30 steps', true]] as const) {
    const kb: string[] = [];
    for (const [labels, long] of [['typical labels', false], ['labels at their longest', true]] as const) {
      fill(200, repliesOnly, long);
      kb.push(`${labels} ${((await stateBytes()) / 1024).toFixed(1)} KB`);
    }
    h.store.run('UPDATE chat SET steps = NULL');
    kb.push(`the same lines without their steps ${((await stateBytes()) / 1024).toFixed(1)} KB`);
    sizes.push(`${what}: ${kb.join(', ')} (no chat at all: ${(base / 1024).toFixed(1)} KB)`);
  }
  // a busy week: 100 addresses kept, each with its latest steps at their longest
  fill(0, true, false);
  for (let a = 0; a < 100; a++) {
    const live = liveState(h.store, { address: `demo/job${100 + a}/build`, role: walled(h, 'builder'), jobId: null, stepId: null }, {});
    live.start();
    for (let i = 0; i < 20; i++) live.step({ at: Date.now(), kind: 'thought', label: english(i).slice(0, THOUGHT_MAX) });
    live.text(english(a));
  }
  sizes.push(`110 agents kept (a busy week), ${LATEST_STEPS} steps each at their longest, no chat: ${((await stateBytes()) / 1024).toFixed(1)} KB`);
  // ten agents at MAX_STEPS with every label in 4-byte characters, the most bytes a label of THOUGHT_MAX characters can hold
  const bold = (i: number) => `𝐂𝐡𝐞𝐜𝐤𝐢𝐧𝐠 𝐭𝐡𝐞 𝐞𝐱𝐩𝐨𝐫𝐭 𝐜𝐨𝐝𝐞 𝐟𝐨𝐫 𝐭𝐡𝐞 𝐡𝐞𝐚𝐝𝐞𝐫 𝐫𝐨𝐰 ${i} `.repeat(6);
  await tenAgentsAtMax(bold, async () => { sizes.push(`ten agents at ${MAX_STEPS} steps, every label in 4-byte characters at its longest: ${((await stateBytes()) / 1024).toFixed(1)} KB`); });
  for (const s of sizes) t.diagnostic(s);
  assert.equal(sizes.length, 4);
});
