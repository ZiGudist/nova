// agent_state rows written before the upgrade are relabelled once, at start-up. Main's PR #9 kept each agent's raw
// latest text in `line` (on one line, cut at 300 characters: a said line, a report's summary or an error) and a raw
// summary of its last call in `tool` ("Bash curl -u admin:…"). Those rows stay up to 7 days and show in agentStates,
// /api/state, the phone and the board's step line until their address runs again, which a finished step never does.
// The Store labels them once, as the runtime labels a report's or an error's line (clean, 300 characters), and drops
// every tool: a raw summary can't be turned back into a label.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-agent-state-relabel-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { EVENT_LINE_MAX } = await import('../src/eventlog.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { END_LINE_MAX } = await import('../src/runtime.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { HIDDEN } = await import('../src/steps.ts');

/** The kv key that says agent_state's old rows were labelled. */
const LABELLED = 'agent-states-labelled';

// ---- the secrets: an env assignment, a bearer header, a password URL and `curl -u user:pass`; each with words after it ----
const KEY = 'sk-live-Q9fT2mX7rB4kW8zN3pL6vH1c';
const BEARER = 'tok7Hq2Vx9Lm4Rz8Kp3Wn6Yb1D';
const PASSWORD = 'hunter2isMyPass';
const CURL_PASS = 'Hunter2pass';
const GH = 'ghp_Zx8Vq3Lm7Rt2Kp9Wn4Yb6Hc1Df5Gs0JaTeU';
const URL_TOKEN = 'Ur1T0kenQx7Wv3Zp9Lm';
const SECRETS = [KEY, BEARER, PASSWORD, CURL_PASS, GH, URL_TOKEN];
/** Words only a raw line or a raw tool summary would carry. */
const NEVER = ['LINE-TAIL-MARKER', 'TOOL-TAIL-MARKER', 'and ran curl', 'api.example.com', 'github.com/sam', 'creds.json', '?token=', 'deploy:', 'Bash ', 'Read /', 'WebFetch ', 'mcp__nova__send_mail'];

// ---- what main's runtime.ts (PR #9) stored: a line is the text on one line, cut at 300; a tool is its name and its input's start ----
const mainLine = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 300);
function mainTool(name: string, input: Record<string, unknown>) {
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.subject ?? input.element ?? input.key ?? '';
  return `${name} ${[input.action, v].filter(x => x !== undefined && x !== '').map(String).join(' ').replace(/\s+/g, ' ').slice(0, 200)}`.trim();
}

/** agent_state as main made it, from main's src/db.ts: PR #9's columns only, no since, steps or run. */
const MAIN_AGENT_STATE = `CREATE TABLE IF NOT EXISTS agent_state (
  address TEXT PRIMARY KEY, project TEXT, job_id INTEGER, step_id INTEGER, role TEXT NOT NULL, state TEXT NOT NULL, line TEXT, tool TEXT, updated_at INTEGER NOT NULL);`;
const MAIN_COLUMNS = ['address', 'project', 'job_id', 'step_id', 'role', 'state', 'line', 'tool', 'updated_at'];

type OldRow = { address: string; project: string | null; job_id: number | null; step_id: number | null; role: string; state: string; line: string | Uint8Array | null; tool: string | null };
/** A database main left: its agent_state and kv tables, the rows given, and no record that anything was labelled. */
function mainDatabase(file: string, rows: OldRow[]) {
  const db = new DatabaseSync(file);
  db.exec(`${MAIN_AGENT_STATE} CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  assert.deepEqual((db.prepare('PRAGMA table_info(agent_state)').all() as { name: string }[]).map(c => c.name), MAIN_COLUMNS, "main's agent_state: no since, steps or run");
  const insert = db.prepare('INSERT INTO agent_state (address, project, job_id, step_id, role, state, line, tool, updated_at) VALUES (?,?,?,?,?,?,?,?,?)');
  // written a minute ago: well within the 7 days the harness keeps rows at a restart
  for (const r of rows) insert.run(r.address, r.project, r.job_id, r.step_id, r.role, r.state, r.line, r.tool, Date.now() - 60_000);
  db.close();
}

const lead = 'demo/lead.personal';
const bytes = (s: string) => new Uint8Array(Buffer.from(s));
/** Main's rows, and the line each comes out with. Every tool comes out NULL. */
const ROWS: [OldRow, string | null][] = [
  // the review's own case: a builder at work that said it exported a key and ran curl with a password, and the command it ran
  [{ address: 'demo/job1/build', project: 'demo', job_id: 1, step_id: 1, role: 'builder', state: 'working',
    line: mainLine(`I exported API_KEY=${KEY} and ran curl -u admin:${CURL_PASS}\n\nLINE-TAIL-MARKER`),
    tool: mainTool('Bash', { command: `curl -u admin:${CURL_PASS} -H 'Authorization: Bearer ${BEARER}' 'https://deploy:${PASSWORD}@api.example.com/v1/export' TOOL-TAIL-MARKER` }) },
  `I exported API_KEY=${HIDDEN}…`],
  // a step that stopped to ask, its report's summary quoting a bearer header; it last read a file with a token in its path
  [{ address: 'demo/job1/test', project: 'demo', job_id: 1, step_id: 2, role: 'tester', state: 'needs-you',
    line: mainLine(`Retrying with -H 'Authorization: Bearer ${BEARER}' LINE-TAIL-MARKER`),
    tool: mainTool('Read', { file_path: `/Users/sam/demo/deploy/${GH}/creds.json` }) },
  `Retrying with -H 'Authorization: Bearer ${HIDDEN}…`],
  // a reviewer that failed on a password URL, its last call a URL with a token
  [{ address: 'demo/job1/reviewer', project: 'demo', job_id: 1, step_id: null, role: 'reviewer', state: 'failed',
    line: mainLine(`fatal: unable to access 'https://deploy:${PASSWORD}@github.com/sam/demo.git/': LINE-TAIL-MARKER`),
    tool: mainTool('WebFetch', { url: `https://api.example.com/v1/export?token=${URL_TOKEN}`, prompt: 'x' }) },
  `fatal: unable to access 'https://${HIDDEN}…`],
  // Nova, done: an env assignment it said
  [{ address: 'nova', project: null, job_id: null, step_id: null, role: 'nova', state: 'done', line: mainLine(`Deploying now: export API_KEY=${KEY} LINE-TAIL-MARKER`), tool: null },
  `Deploying now: export API_KEY=${HIDDEN}…`],
  // a watcher whose line is curl with a password, kept as a BLOB (another program's write, a restore)
  [{ address: 'demo/watcher', project: 'demo', job_id: null, step_id: null, role: 'watcher', state: 'stale',
    line: bytes(`Checked it with curl -u admin:${CURL_PASS} https://api.example.com/v1/health LINE-TAIL-MARKER`), tool: null },
  `Checked it with curl -u admin:${HIDDEN}…`],
  // the lead at work: a line of plain words comes out as it was; its last mail's subject held a token
  [{ address: lead, project: 'demo', job_id: null, step_id: null, role: 'lead', state: 'working', line: 'demo/lead.personal is planning it',
    tool: mainTool('mcp__nova__send_mail', { subject: `use token ${GH} TOOL-TAIL-MARKER` }) },
  'demo/lead.personal is planning it'],
  // a look-up with only a key for a line, and an errand with nothing on its line but spaces, and one with no line at all
  [{ address: 'nova/research', project: null, job_id: null, step_id: null, role: 'lookup', state: 'done', line: KEY, tool: null }, HIDDEN],
  [{ address: 'nova/errand/1', project: null, job_id: null, step_id: null, role: 'errand', state: 'done', line: ' \t ', tool: null }, null],
  [{ address: 'nova/errand/2', project: null, job_id: null, step_id: null, role: 'errand', state: 'failed', line: null, tool: null }, null],
];
const PLAIN = ROWS.findIndex(([r]) => r.address === lead);

// ---- Nova on a database main left: its server, its phone, and a job whose steps are the old rows' ----
const file = join(home, 'nova.db');
mainDatabase(file, ROWS.map(([r]) => r));

const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-agent-state-relabel-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } }, phone: { port: phonePort, hosts: ['Mac.Tail1234.ts.net'] } }), new Store(file));
(h as any).tick = async () => {};
const nova = new Nova(h);
// as Nova starts: the restart's reset of agents that were working
h.recover();
const phones = new Phones(h.store);
const main = startServer(h, nova, {} as any, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort);
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const mainToken = loadToken(home);

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asMac = (path: string) => fetch(M + path, { headers: { 'x-nova-token': mainToken, ...json } });
const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: { 'x-nova-token': mainToken, ...json } })).json() as { code: string };
const phoneToken = (await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Relabel' }) })).json() as { token: string }).token;
const asPhone = (path: string) => fetch(P + path, { headers: { authorization: `Bearer ${phoneToken}`, ...json } });

function noLeaks(where: string, text: string) {
  for (const s of [...SECRETS, ...NEVER]) assert.ok(!text.includes(s), `${s} reached ${where}: ${text}`);
}
const lines = (store: InstanceType<typeof Store>) => store.all<{ address: string; line: unknown; type: string; tool: unknown }>('SELECT address, line, typeof(line) AS type, tool FROM agent_state');
const byAddress = (store: InstanceType<typeof Store>) => new Map(lines(store).map(r => [r.address, r]));

test("a database main left opens with every agent_state row's line labelled and its tool dropped, and no secret reaches a view", async () => {
  assert.equal(EVENT_LINE_MAX, END_LINE_MAX, "an old line is cut where the runtime cuts a report's or an error's line");
  // the Store gave main's table the new columns, and the old rows have no run, no start and no steps
  const cols = h.store.all<{ name: string }>('PRAGMA table_info(agent_state)').map(c => c.name);
  assert.deepEqual(cols, [...MAIN_COLUMNS, 'since', 'steps', 'run']);

  // each row: its line in clean() form, 300 characters at most, or null; its tool NULL; and every line stored as text
  const now = byAddress(h.store);
  for (const [r, out] of ROWS) {
    const row = now.get(r.address)!;
    assert.deepEqual({ line: row.line, tool: row.tool, type: row.type }, { line: out, tool: null, type: out === null ? 'null' : 'text' }, r.address);
  }
  assert.equal(ROWS[PLAIN][1], ROWS[PLAIN][0].line, 'a line of plain words is as it was');
  assert.ok(h.store.getKv(LABELLED), 'it records that it ran');

  // the views: the store's agentStates, /api/state (its agentStates and the board's step lines), the phone's state, and each agent's steps
  const states = h.store.agentStates();
  assert.deepEqual(new Map(states.map(s => [s.address, [s.line, s.tool]])), new Map(ROWS.map(([r, out]) => [r.address, [out, null]])));
  const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'Add a CSV export', done_when: ['d'] });
  // the objective and the lead's team job these old rows were about, from before team mode was cut, as they were left
  h.store.run("UPDATE objectives SET status = 'started', lead = ?, decided_at = ? WHERE id = ?", lead, Date.now(), o.id);
  const job = h.store.job(h.store.createJob({ project: 'demo', account: 'personal', lead, title: 'Export route', brief: { goal: 'g', done_when: ['d'] }, kind: 'team', objectiveId: o.id }))!;
  h.store.addStep(job.id, { key: 'build', title: 'Build the route', role: 'builder', brief: 'b' });
  h.store.addStep(job.id, { key: 'test', title: 'Test the route', role: 'tester', brief: 't' });
  assert.deepEqual([job.id, h.store.steps(job.id).map(s => [s.key, s.id])], [1, [['build', 1], ['test', 2]]], "the job and steps the old rows were about");
  for (const s of h.store.steps(job.id)) h.store.updateStep(s.id, { status: s.key === 'build' ? 'running' : 'question' });

  const mac = await (await asMac('/api/state')).text();
  const state = JSON.parse(mac);
  assert.deepEqual(new Map((state.agentStates as any[]).map(s => [s.address, [s.line, s.tool]])), new Map(ROWS.map(([r, out]) => [r.address, [out, null]])), "/api/state's agentStates");
  const card = (state.board as any[]).find(c => c.objectiveId === o.id);
  assert.deepEqual(card.jobs[0].steps.map((s: any) => [s.key, s.line]), [['build', ROWS[0][1]], ['test', ROWS[1][1]]], "the board's step lines");
  const phone = await (await asPhone('/api/state')).text();
  const seen: Record<string, string> = {
    agent_state: JSON.stringify(h.store.all('SELECT * FROM agent_state'), (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString() : v)),
    agentStates: JSON.stringify(states), '/api/state': mac, "the board's step lines": JSON.stringify(card.jobs), "the phone's state": phone,
  };
  for (const [r] of ROWS) {
    const route = await asMac(`/api/agents/${encodeURIComponent(r.address)}/steps`);
    assert.equal(route.status, 200, r.address);
    seen[`/api/agents/${r.address}/steps`] = await route.text();
  }
  for (const [where, text] of Object.entries(seen)) noLeaks(where, text);
});

test('it runs once: a raw row written after the first start stays as it was written', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'nova-agent-state-relabel-db-')), 'nova.db');
  mainDatabase(file, ROWS.map(([r]) => r));
  const first = new Store(file);
  assert.deepEqual(ROWS.map(([r]) => byAddress(first).get(r.address)!.line), ROWS.map(([, out]) => out));
  assert.ok(first.getKv(LABELLED));
  first.db.close();

  // written behind Nova's back after the first start: a raw line, a raw tool, and a new row
  const raw = new DatabaseSync(file);
  const later = `written after the first start: API_KEY=${KEY} LINE-TAIL-MARKER`, laterTool = `Bash curl -u admin:${CURL_PASS} TOOL-TAIL-MARKER`;
  raw.prepare('UPDATE agent_state SET line = ?, tool = ? WHERE address = ?').run(later, laterTool, 'demo/job1/build');
  raw.prepare("INSERT INTO agent_state (address, role, state, line, tool, updated_at) VALUES ('demo/job2/build', 'builder', 'done', ?, ?, ?)").run(later, laterTool, Date.now());
  raw.close();
  const again = new Store(file);
  const rows = byAddress(again);
  assert.deepEqual([rows.get('demo/job1/build'), rows.get('demo/job2/build')].map(r => [r!.line, r!.tool]), [[later, laterTool], [later, laterTool]], 'the relabelling ran once, at the first start');
  assert.deepEqual(ROWS.slice(1).map(([r]) => rows.get(r.address)!.line), ROWS.slice(1).map(([, out]) => out), 'and the rest are as it left them');
  again.db.close();
});

test('a failure part-way leaves every row as it was and logs a warning; the Store still opens, and the next start relabels', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'nova-agent-state-relabel-db-')), 'nova.db');
  mainDatabase(file, ROWS.map(([r]) => r));
  const before = (db: DatabaseSync) => db.prepare('SELECT address, line, typeof(line) AS type, tool FROM agent_state ORDER BY address').all();
  const raw = new DatabaseSync(file);
  const was = before(raw);
  // a crash on the third row's update, after two rows were already written in the transaction
  raw.exec(`CREATE TRIGGER crash BEFORE UPDATE ON agent_state WHEN NEW.address = '${ROWS[2][0].address}' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  raw.close();

  const crashed = new Store(file);
  assert.deepEqual(crashed.all<{ text: string }>("SELECT text FROM events WHERE kind = 'warning'").map(r => r.text), ["the agents' old live lines could not be relabelled, so it runs again at the next start: Error: disk I/O error"]);
  assert.equal(crashed.getKv(LABELLED), undefined, 'nothing says it ran');
  assert.ok(crashed.getKv('events-labelled') && crashed.getKv('status-lines-labelled'), 'the other relabellings ran');
  crashed.db.close();
  const check = new DatabaseSync(file);
  assert.deepEqual(before(check), was, 'every row as it was, its BLOB too');
  check.exec('DROP TRIGGER crash');
  check.close();

  const next = new Store(file);
  assert.deepEqual(ROWS.map(([r]) => { const row = byAddress(next).get(r.address)!; return [row.line, row.tool]; }), ROWS.map(([, out]) => [out, null]));
  assert.ok(next.getKv(LABELLED));
  assert.equal(next.all("SELECT 1 FROM events WHERE kind = 'warning'").length, 1, 'no second warning');
  noLeaks('agent_state', JSON.stringify(next.all('SELECT * FROM agent_state')));
  next.db.close();
});
