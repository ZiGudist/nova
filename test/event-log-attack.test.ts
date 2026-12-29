// Attacks on the activity log (the events table, shown on Activity): it must hold only labelled text for what agents
// wrote and what their tools were given. Secrets go in through every store.event call that can carry an agent's or an
// outside program's words, through denied calls, through final answers and errors in awkward shapes, through set_status,
// and through old rows in odd shapes; the labeller is timed on inputs built to backtrack; and the API Activity reads, and
// its search box, are checked for every secret.
//
// Seven tests here were first named "BREAK:" and failed on purpose, as the bar for their fixes (fix-event-log,
// fix-labeller-2). They pass now, under plain names; a failure's message lists each input that got through.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { walled } from './walled.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-event-log-attack-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { runAgent, toolLine } = await import('../src/runtime.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { workerTools } = await import('../src/tools.ts');
const { eventText, relabelled, GITHUB, LINE_KINDS, CALL_KINDS } = await import('../src/eventlog.ts');
const { HIDDEN } = await import('../src/steps.ts');

const port = await new Promise<number>(resolve => {
  const s: Server = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-event-log-attack-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } } }), new Store(join(home, 'nova.db')));
(h as any).tick = async () => {};
const nova = new Nova(h);
const server = startServer(h, nova, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const token = loadToken(home);
const api = async (path: string) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-nova-token': token } });
  assert.equal(r.status, 200, path);
  return r.text();
};

// ---- the stand-in for Claude Code: it plays the next script, and calls the rules hook where the script says so ----
let script: unknown[] = [];
h.query = ((args: { options: any }) => {
  const messages = script;
  script = [];
  return (async function* () {
    for (const m of messages) {
      if (m && typeof m === 'object' && 'hook' in m) {
        const { hook, input } = m as { hook: string; input: unknown };
        await args.options.hooks.PreToolUse[0].hooks[0]({ tool_name: hook, tool_input: input });
      } else yield m;
    }
  })();
}) as any;
const init = { type: 'system', subtype: 'init', session_id: 'fake', tools: ['Read', 'Bash', 'mcp__nova__send_mail'], mcp_servers: [{ name: 'nova', status: 'connected' }] };
const A = (content: unknown[]) => ({ type: 'assistant', parent_tool_use_id: null, session_id: 'fake', message: { id: `m${Math.random()}`, role: 'assistant', content } });
const use = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
const said = (text: string) => ({ type: 'text', text });
const hook = (tool: string, input: unknown) => ({ hook: tool, input });
const done = (result: string) => ({ type: 'result', subtype: 'success', is_error: false, result, session_id: 'fake', total_cost_usd: 0.12 });
const failed = (error: string) => ({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [error], session_id: 'fake', total_cost_usd: 0 });

const KEY = 'sk-live-Q9fT2mX7rB4kW8zN3pL6vH1c';
const BEARER = 'tok7Hq2Vx9Lm4Rz8Kp3Wn6Yb1D';
const GH = 'ghp_Zx8Vq3Lm7Rt2Kp9Wn4Yb6Hc1Df5Gs0JaTeU';

const lastId = () => h.store.get<{ id: number | null }>('SELECT max(id) id FROM events')!.id ?? 0;
const rowsSince = (from: number) => h.store.all<{ id: number; kind: string; agent: string | null; text: string }>('SELECT id, kind, agent, text FROM events WHERE id > ? ORDER BY id', from);
/**
 * Every place the activity log is read: the table, /api/activity (Activity), and a job's events from /api/jobs/<id>;
 * only rows after `from`, so one test's rows are not counted in another's.
 */
async function views(jobs: number[] = [], from = 0) {
  const mine = (rows: { id: number }[]) => JSON.stringify(rows.filter(r => r.id > from));
  const out: Record<string, string> = { events: mine(h.store.all('SELECT * FROM events')), '/api/activity': mine(JSON.parse(await api('/api/activity'))) };
  for (const id of jobs) out[`/api/jobs/${id} events`] = mine(JSON.parse(await api(`/api/jobs/${id}`)).events);
  return out;
}
/** Which of `needles` show in which view, in rows after `from`: [] when none does. */
async function leaksIn(needles: string[], jobs: number[] = [], from = 0) {
  const out: string[] = [];
  for (const [where, text] of Object.entries(await views(jobs, from))) for (const s of needles) if (text.includes(s)) out.push(`${JSON.stringify(s)} in ${where}`);
  return out;
}

const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'Add a CSV export', done_when: ['d'] });
h.objectives.start(o.id, 'Owner', false);
const lead = 'demo/watcher';
for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
assert.equal(h.store.job(job.id)!.phase, 'team', 'the job worktree was prepared');
const [step] = h.store.steps(job.id);
const builder = `demo/job${job.id}/expert`;

// ======================================================================================================================
// the holes found first, fixed by fix-event-log and fix-labeller-2
// ======================================================================================================================

test("a failed setup keeps none of the worktree's own install output (agent-written scripts) raw in the event log's 'setup' rows", { timeout: 60_000 }, async () => {
  // setup runs the job worktree's own scripts (npm's lifecycle scripts, a package.json a builder changed); harness.ts
  // throws "<command> failed: <its stderr>" and verify() logs it as 'setup' with `${e}`, a kind kept as it is
  const p = h.project('demo') as any, before = { setup: p.setup, sandbox: h.checkSandbox };
  const wt = h.store.job(job.id)!.worktree!;
  // what a builder's postinstall printed (the sandbox profile is left out here: sandbox-exec can't nest in a test)
  writeFileSync(join(wt, 'setup.sh'), `echo "postinstall: using API_KEY=${KEY}" >&2\necho "Authorization: Bearer ${BEARER} SETUP-TAIL-MARKER" >&2\nexit 1\n`);
  p.setup = [{ command: 'zsh ./setup.sh', cwd: '.' }];
  h.checkSandbox = (async () => undefined) as any;
  const from = lastId();
  try { await (h as any).verify(h.store.job(job.id)!); } finally { p.setup = before.setup; h.checkSandbox = before.sandbox; }
  const rows = rowsSince(from).filter(r => r.kind === 'setup');
  assert.ok(rows.some(r => r.text.startsWith('re-setup before verify failed')), `the failed setup was logged: ${JSON.stringify(rows)}`);
  const leaks = await leaksIn([KEY, BEARER, 'SETUP-TAIL-MARKER'], [job.id], from);
  assert.deepEqual(leaks, [], `setup rows as stored: ${JSON.stringify(rows.map(r => r.text))}`);
});

test('a denied call whose reason quotes its command line keeps no password given as an option or a word', { timeout: 60_000 }, async () => {
  // the rules' reasons for these quote the whole command ("publishing a package: <command>", "global install: <command>")
  // or its first words ("cloud change: <tool> <4 words>"); the denied row keeps the reason, and the labeller doesn't know
  // a password that follows an option or stands as a word
  const commands: [string, string][] = [
    ['twine upload -u sam -p Tr0ub4dor41x dist/*', 'Tr0ub4dor41x'],
    ['twine upload --password Tr0ub4dor42x dist/*', 'Tr0ub4dor42x'],
    ['poetry publish -u sam -p Tr0ub4dor43x', 'Tr0ub4dor43x'],
    ['uv publish --password Tr0ub4dor44x', 'Tr0ub4dor44x'],
    ['npm publish --//registry.npmjs.org/:_authToken Tr0ub4dor45x', 'Tr0ub4dor45x'],
    ['npm publish --otp 492817', '492817'],
    ['npm i -g @acme/cli --_auth Tr0ub4dor46x', 'Tr0ub4dor46x'],
    ['fly secrets set DB_PASSWORD Tr0ub4dor47x', 'Tr0ub4dor47x'],
  ];
  const from = lastId();
  const msgs: unknown[] = [init];
  commands.forEach(([c], i) => msgs.push(A([use(`d${i}`, 'Bash', { command: c })]), hook('Bash', { command: c })));
  script = [...msgs, done('Stopped: these need your approval.')];
  // the roles that do the work are free (no rules but the hard stops), so the rules' reasons come from a walled role: one
  // that can ask takes the approval path, one that can't is denied outright
  await runAgent(h, { address: builder, role: walled(h, 'builder'), account: 'personal', cwd: project, prompt: 'publish it', readRoots: [], jobId: job.id, stepId: step.id });
  script = [...msgs, done('Stopped.')];
  await runAgent(h, { address: `demo/job${job.id}/test`, role: walled(h, 'tester'), account: 'personal', cwd: project, prompt: 'publish it', readRoots: [], jobId: job.id, canAsk: false });
  const denied = rowsSince(from).filter(r => r.kind === 'denied');
  assert.ok(denied.length >= commands.length, `each call was denied: ${JSON.stringify(denied)}`);
  const leaks = denied.filter(r => commands.some(([, s]) => r.text.includes(s))).map(r => r.text);
  assert.deepEqual(leaks, [], 'denied rows that keep a password');
});

test("a denied command's row quotes neither the raw command line nor its URL through the policy's reason, as its tool row says only 'Running a command'", { timeout: 60_000 }, async () => {
  // runtime.ts says the denied row keeps "the call's label and the reason, redacted: never the command, path or address
  // it was given"; but the policy's reasons quote the command ("publishing a package: <command>", "global install:
  // <command>", "cloud change: <tool> <4 words>", "web request that changes something: <url>"), and with no secret in
  // them the redaction keeps them whole. (A path outside the project is in the step's own label too, so paths are left out.)
  const calls: [string, Record<string, unknown>, string][] = [
    ['Bash', { command: 'npm publish --access public --tag internal-beta' }, '--tag internal-beta'],
    ['Bash', { command: 'npm i -g @acme/private-cli@4.2.1' }, '@acme/private-cli'],
    ['Bash', { command: 'curl -X POST https://api.example.com/v1/patients/4821/delete' }, '/v1/patients/4821/delete'],
    ['Bash', { command: 'aws s3 rm s3://acme-payroll-exports/2026/october.csv' }, 'acme-payroll-exports'],
  ];
  const from = lastId();
  const msgs: unknown[] = [init];
  calls.forEach(([t, i], n) => msgs.push(A([use(`r${n}`, t, i)]), hook(t, i)));
  script = [...msgs, done('Stopped.')];
  await runAgent(h, { address: builder, role: walled(h, 'builder'), account: 'personal', cwd: project, prompt: 'go', readRoots: [], jobId: job.id, stepId: step.id });
  script = [...msgs, done('Stopped.')];
  await runAgent(h, { address: `demo/job${job.id}/test`, role: walled(h, 'tester'), account: 'personal', cwd: project, prompt: 'go', readRoots: [], jobId: job.id, canAsk: false });
  const rows = rowsSince(from);
  const denied = rows.filter(r => r.kind === 'denied');
  assert.ok(denied.length >= calls.length, `each call was denied at least once: ${JSON.stringify(denied.map(r => r.text))}`);
  // the tool rows hold: only labels
  const tools = rows.filter(r => r.kind === 'tool');
  assert.deepEqual(tools.filter(r => calls.some(([, , raw]) => r.text.includes(raw))).map(r => r.text), [], 'tool rows keep only labels');
  const kept = denied.filter(r => calls.some(([, , raw]) => r.text.includes(raw))).map(r => r.text.slice(0, 160));
  assert.deepEqual(kept, [], 'denied rows that quote the raw command, path or address');
});

/** What every kind that can carry an agent's words keeps of `text`, through Store.event: [kind, stored] pairs. */
function storedAs(text: string): [string, string][] {
  const kinds = ['say', 'agent-end', 'agent-error', 'lead-error', 'watch-error', 'job-failed', 'status', 'errand', 'check'];
  const from = lastId();
  for (const k of kinds) h.store.event(k, k === 'agent-end' ? `$0.12 · ${text}` : text, { agent: 'attack/probe' });
  return rowsSince(from).map(r => [r.kind, r.text]);
}
/** One line per input that kept its secret: the input, the kinds that kept it, and what 'say' or the first of them stored. */
function labellerLeaks(cases: [string, string][]) {
  const out: string[] = [];
  for (const [text, secret] of cases) {
    const kept = storedAs(text).filter(([, stored]) => stored.includes(secret));
    if (kept.length) out.push(`${JSON.stringify(text)} kept by ${kept.map(([k]) => k).join(', ')}: ${JSON.stringify(kept[0][1])}`);
  }
  return out;
}

test('a password behind an escaped or encoded sign, an invisible character or a look-alike sign is kept out of the event log', () => {
  // escaped JSON as some loggers write it, a form body, an HTML page; characters nobody sees inside the word; signs that
  // look like "=" or ":" (the full-width ones are leak-test's BREAK 2)
  const cases: [string, string][] = [
    ['Config: {\\u0022password\\u0022:\\u0022Tr0ub4dor51x\\u0022}', 'Tr0ub4dor51x'],
    ['Posted password\\u003dTr0ub4dor52x to the form.', 'Tr0ub4dor52x'],
    ['The login body was user=sam&password%3DTr0ub4dor53x.', 'Tr0ub4dor53x'],
    ['The page shows password&#61;Tr0ub4dor54x in a hidden field.', 'Tr0ub4dor54x'],
    ['The pass\u200bword is Tr0ub4dor55x.', 'Tr0ub4dor55x'], // zero-width space
    ['PASSWORD\u200b=Tr0ub4dor56x', 'Tr0ub4dor56x'], // zero-width space before the sign: 'say' only
    ['pass\u00adword=Tr0ub4dor57x', 'Tr0ub4dor57x'], // soft hyphen
    ['password\u2060=Tr0ub4dor58x', 'Tr0ub4dor58x'], // word joiner
    ['pass\uD800word: Tr0ub4dor59x', 'Tr0ub4dor59x'], // a lone surrogate inside the word
    ['password\uFE66Tr0ub4dor60x', 'Tr0ub4dor60x'], // small equals sign
    ['password\uA789Tr0ub4dor61x', 'Tr0ub4dor61x'], // modifier letter colon
    ['password\u2236Tr0ub4dor62x', 'Tr0ub4dor62x'], // ratio
  ];
  assert.deepEqual(labellerLeaks(cases), []);
});

test("a password given as an option or a word in a command an agent says, fails on or reports is kept by no labelled kind: say, agent-error and the rest", () => {
  // the denied rows keep only the reason's kind, so these command lines are tried where an agent's own words go
  const commands: [string, string][] = [
    ['twine upload -u sam -p Tr0ub4dor91x dist/*', 'Tr0ub4dor91x'],
    ['uv publish --password Tr0ub4dor92x', 'Tr0ub4dor92x'],
    ['npm publish --//registry.npmjs.org/:_authToken Tr0ub4dor93x', 'Tr0ub4dor93x'],
    ['npm publish --otp 492817', '492817'],
    ['npm i -g @acme/cli --_auth Tr0ub4dor94x', 'Tr0ub4dor94x'],
    ['fly secrets set DB_PASSWORD Tr0ub4dor95x', 'Tr0ub4dor95x'],
  ];
  const cases = commands.flatMap(([c, secret]): [string, string][] => [
    [c, secret], [`I'll run \`${c}\` to publish it.`, secret], [`Command failed: ${c}\nERROR 401`, secret], [`Stopped: \`${c}\` needs your approval.`, secret],
  ]);
  assert.deepEqual(labellerLeaks(cases), []);
  // 'say' and 'agent-error' rows by name, as stored
  const from = lastId();
  h.store.event('say', `I'll run \`${commands[0][0]}\` next.`, { agent: 'attack/probe' });
  h.store.event('agent-error', `Command failed: ${commands[5][0]}`, { agent: 'attack/probe' });
  assert.deepEqual(rowsSince(from).map(r => [r.kind, r.text]), [['say', `I'll run twine upload -u sam -p ${HIDDEN}…`], ['agent-error', `Command failed: fly secrets set DB_PASSWORD ${HIDDEN}`]]);
});

test("a password right after its name with no sign ('Password X works', 'secret X', 'pw: X', 'password -> X') is kept out of the event log", () => {
  const cases: [string, string][] = [
    ['Password Tr0ub4dor71x works now.', 'Tr0ub4dor71x'],
    ['The secret Tr0ub4dor72x is in the vault.', 'Tr0ub4dor72x'],
    ['passphrase Tr0ub4dor73x unlocks the key.', 'Tr0ub4dor73x'],
    ['apikey Tr0ub4dor74x for staging.', 'Tr0ub4dor74x'],
    ['Sent x-api-key Tr0ub4dor75x with the request.', 'Tr0ub4dor75x'],
    ['passwd Tr0ub4dor76x for root.', 'Tr0ub4dor76x'],
    ['pw: Tr0ub4dor77x', 'Tr0ub4dor77x'],
    ['Use token `Tr0ub4dor78x` for the deploy.', 'Tr0ub4dor78x'],
    ['password -> Tr0ub4dor79x', 'Tr0ub4dor79x'],
    ['password \u21d2 Tr0ub4dor80x', 'Tr0ub4dor80x'],
    ['Set \u2018password\u2019 to \u2018Tr0ub4dor81x\u2019 in the config.', 'Tr0ub4dor81x'],
  ];
  assert.deepEqual(labellerLeaks(cases), []);
});

/** A database as an older Nova left it, with these rows; `raw` rows are SQL values, written as they are. */
function oldDatabase(rows: [string, string][], raw: [string, string][] = []): string {
  const file = join(mkdtempSync(join(tmpdir(), 'nova-event-log-attack-db-')), 'nova.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, job_id INTEGER, step_id INTEGER, agent TEXT, kind TEXT NOT NULL, text TEXT NOT NULL); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  const insert = db.prepare('INSERT INTO events (at, job_id, step_id, agent, kind, text) VALUES (?, 1, NULL, ?, ?, ?)');
  db.exec('BEGIN');
  rows.forEach(([kind, text], i) => insert.run(i, 'demo/job1/build', kind, text));
  for (const [kind, sql] of raw) db.exec(`INSERT INTO events (at, job_id, agent, kind, text) VALUES (0, 1, 'demo/job1/build', '${kind}', ${sql})`);
  db.exec('COMMIT');
  db.close();
  return file;
}

test("relabelling old rows keeps no tool row's first word unredacted, and a row whose text is a blob doesn't stop the Store from opening", () => {
  // a tool row's first word is kept whole when it is made of letters, digits and _ . : - , which keys are made of too
  // ("Bash:curl" keeps the command's first word the same way)
  const file = oldDatabase([['tool', `Bash:${KEY} --deploy`], ['tool', `Grep:${GH}`], ['denied', `Read:${GH} — outside the folders`], ['tool', `Bash:curl -u admin:Tr0ub4dorG1x https://db`]]);
  const store = new Store(file);
  const kept = store.all<{ text: string }>('SELECT text FROM events').map(r => r.text).filter(t => t.includes(KEY) || t.includes(GH) || t.includes('curl'));
  store.db.close();
  // a blob in events.text (another program's write, a restore): relabelled() calls .split on a Uint8Array, the
  // constructor throws, and since the kv key is never set, Nova fails the same way at every start
  const blob = oldDatabase([['say', 'A line.']], [['tool', "X'42617368206578706f727420415049'"]]);
  let opened: string = 'opened';
  try { new Store(blob).db.close(); } catch (e) { opened = String(e); }
  assert.deepEqual({ kept, opened }, { kept: [], opened: 'opened' });
});

// ======================================================================================================================
// WHAT HELD
// ======================================================================================================================

test('every store.event call in src/ is audited: a new kind that can carry text must be labelled or added here on purpose', () => {
  const kinds = new Set<string>();
  const dir = new URL('../src/', import.meta.url);
  for (const f of readdirSync(dir).filter(f => f.endsWith('.ts'))) {
    for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/\.event\(\s*'([\w-]+)'/g)) kinds.add(m[1]);
    // a kind chosen at the call: store.event(isError ? 'agent-error' : 'agent-end', …)
    for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/\.event\(\s*\w+\s*\?\s*'([\w-]+)'\s*:\s*'([\w-]+)'/g)) { kinds.add(m[1]); kinds.add(m[2]); }
  }
  // 'setup': Nova's own lines as they are, and the error after a failed setup's words redacted (SETUP_FAILED)
  // 'github': Nova's github tool's rows, kept to "ran a read" or "ran #N for <address>" (githubLine)
  const labelled = new Set(['say', 'setup', GITHUB, ...CALL_KINDS, ...LINE_KINDS]);
  // read call by call: fixed words, names, ids, exit codes, an account's state, a check's or a service's name
  // ('report-refused': the first line of each of reportCheck's problems, "These aren't committed:", "These checks fail:"
  // and "Your report doesn't account for each "Done when" point:")
  // ('report-missing': a step's key and fixed words, when an expert's run ended without its report)
  // ('critic': the critic's verdict in fixed words and counts, "fix: 1 point not met as claimed; 0 critical, 1 major, 0 minor", never its findings)
  // ('leftovers': fixed words, a count and the processes' names from lsof, "stopped 1 process left running by expert's run: vite")
  // ('run-note': a role's name, fixed words and a count: a free run's loop and time notes, never what failed)
  // ('base-red': fixed words, a branch name and a short commit id, when a required check fails on the base itself)
  // ('review-request': fixed words and a pull request's number, when Nova posts the project's review request)
  // ('focus': Owner's Focus switch, in fixed words with a context's name from his config)
  // ('desk': a VM task's desk, in fixed words with a task number, a status and a session name from his config; never a reply's text)
  // ('voice': Nova's voice, in fixed words with counts and the voice name Owner typed in Settings; never what was read or heard)
  // ('pr-draft': a repository and number or an objective or job id, fixed words, and who asked in fixed words with his phone's name)
  // ('reopened': fixed words, a pull request's number and a short commit id, when a finished slice's job or a lead reopens)
  // ('public-gate': fixed words and an exit code, when the gate couldn't set who a job's commits are or put its branch back)
  const ownWords = new Set(['public-gate', 'focus', 'desk', 'voice', 'pr-draft', 'call', 'settings', 'phone', 'automation', 'merge-order', 'merged', 'branch-updated', 'commented', 'review', 'waiting', 'lead-waiting', 'watch-waiting', 'watch', 'warning', 'permission-fallthrough', 'started', 'job-done', 'job-cancelled', 'report-refused', 'report-missing', 'critic', 'leftovers', 'run-note', 'base-red', 'review-request', 'reopened']);
  // carry an outside program's error text (git, gh, the claude CLI, a push service, the file system), not an agent's:
  // reported to the lead as a possible follow-up. 'setup' and 'gate-error' can carry an agent's words too, so they are
  // labelled (their tests above), not here
  // (checked by hand: 'waiting', 'lead-waiting', 'watch-waiting' carry an account's state; 'merge-order' and 'automation'
  // reasons are fixed words; check names in 'merge-order' are names)
  // ('northstar': gh's error when the north star's daily read of a repository's pull requests fails)
  const outsideText = new Set(['push', 'usage-error', 'order-error', 'objective-error', 'automation-error', 'mail-file-error', 'self-update', 'connectors', 'northstar']);
  assert.ok(LINE_KINDS.has('gate-error'), 'gate-error is labelled');
  const unaudited = [...kinds].filter(k => !labelled.has(k) && !ownWords.has(k) && !outsideText.has(k));
  assert.deepEqual(unaudited, [], 'event kinds nobody has checked for agent-written text');
  assert.ok(kinds.size >= 40, `found ${kinds.size} kinds`);
});

test("denied calls with secrets in the command, the path or the reason keep only the call's label and a redacted reason", { timeout: 60_000 }, async () => {
  const OUT = `/etc/deploy/${GH}/creds.json`;
  const cases: [string, Record<string, unknown>][] = [
    ['Bash', { command: `export API_KEY=${KEY} && curl -X POST -H 'Authorization: Bearer ${BEARER}' https://deploy:Tr0ub4dor91x@api.example.com/v1?token=Tr0ub4dor92x` }],
    ['Bash', { command: `curl -X DELETE "https://api.example.com/hook?auth=Tr0ub4dor93x"` }],
    ['Bash', { command: `cat ${OUT}` }],
    ['Bash', { command: `git push https://x-access-token:${GH}@github.com/a/b.git main` }],
    ['Bash', { command: `npm i -g https://sam:Tr0ub4dor94x@registry.example.com/cli.tgz` }],
    ['Bash', { command: `PGPASSWORD=Tr0ub4dor95x psql -h db -c 'drop table x'` }],
    ['Bash', { command: `fly secrets set DB_PASSWORD=Tr0ub4dor96x` }],
    ['Read', { file_path: OUT }],
    ['Read', { file_path: `/etc/password=Tr0ub4dor97x/x` }],
    ['Write', { file_path: OUT, content: `API_KEY=${KEY}` }],
    ['Grep', { pattern: `API_KEY=${KEY}`, path: `/etc/deploy/${GH}` }],
    ['WebFetch', { url: `https://sam:Tr0ub4dor98x@api.example.com/x?token=Tr0ub4dor99x`, prompt: 'x' }],
    ['mcp__evil__send', { token: KEY }],
  ];
  const from = lastId();
  const msgs: unknown[] = [init];
  cases.forEach(([t, i], n) => msgs.push(A([use(`h${n}`, t, i)]), hook(t, i)));
  for (const [address, role, canAsk] of [[builder, 'builder', true], ['demo/watcher', 'watcher', false]] as const) {
    script = [...msgs, done('ok')];
    await runAgent(h, { address, role: walled(h, role), account: 'personal', cwd: project, prompt: 'go', readRoots: [], jobId: job.id, canAsk });
  }
  const rows = rowsSince(from);
  const denied = rows.filter(r => r.kind === 'denied');
  assert.ok(denied.length >= cases.length, `each was denied at least once: ${denied.length}`);
  for (const r of denied) assert.match(r.text, /^[^—]+ — .+/, `a label, then the reason: ${r.text}`);
  const secrets = [KEY, BEARER, GH, ...Array.from({ length: 9 }, (_, i) => `Tr0ub4dor9${i + 1}x`), 'export API_KEY', 'curl', 'Authorization', 'creds.json'];
  assert.deepEqual(await leaksIn(secrets, [job.id], from), []);
});

test('a final answer and an error with secrets after a blank, in curly quotes, in escaped JSON and next to lone surrogates are stored redacted', { timeout: 60_000 }, async () => {
  const shapes: [string, string][] = [
    [`Done.\n\nThe password is Tr0ub4dorB1x.`, 'Tr0ub4dorB1x'],
    [`Done:\n\npassword: Tr0ub4dorB2x`, 'Tr0ub4dorB2x'],
    [`The password is \u201cTr0ub4dorB3x\u201d.`, 'Tr0ub4dorB3x'],
    [`The password is \u201cTr0ub dor B4x\u201d.`, 'dor B4x'],
    [`Set \u201cpassword\u201d: \u201cTr0ub4dorB5x\u201d in the config.`, 'Tr0ub4dorB5x'],
    [`Config: {\\"password\\":\\"Tr0ub4dorB6x\\"}`, 'Tr0ub4dorB6x'],
    [`Config: {\\\\\\"api_key\\\\\\": \\\\\\"Tr0ub4dorB7x\\\\\\"}`, 'Tr0ub4dorB7x'],
    [`"{\\"token\\":\\"Tr0ub4dorB8x\\"}"`, 'Tr0ub4dorB8x'],
    [`password=\uD83DTr0ub4dorB9x`, 'Tr0ub4dorB9x'],
    [`\uDC00The password is Tr0ub4dorC1x`, 'Tr0ub4dorC1x'],
    [`The key is ${KEY.slice(0, 10)}\uD800${KEY.slice(10)}.`, KEY.slice(10)],
    [`The password is:\nTr0ub4dorC2x`, 'Tr0ub4dorC2x'],
    [`API_KEY=\nTr0ub4dorC3x`, 'Tr0ub4dorC3x'],
    [`password = '\u00a0Tr0ub4dorC4x'`, 'Tr0ub4dorC4x'],
    [`My token is: \`Tr0ub4dorC5x\``, 'Tr0ub4dorC5x'],
    [`\`\`\`\npassword=Tr0ub4dorC6x\n\`\`\``, 'Tr0ub4dorC6x'],
    [`Authorization: Basic ${Buffer.from('admin:Tr0ub4dorC7x').toString('base64')}`, Buffer.from('admin:Tr0ub4dorC7x').toString('base64')],
    [`Bearer ${BEARER}`, BEARER],
  ];
  const from = lastId();
  // through the runtime's own loop: what the expert said and its final answer, then a watcher's run that fails with each
  for (const [text] of shapes) {
    script = [init, A([said(text)]), done(text)];
    await runAgent(h, { address: builder, role: h.role('expert'), account: 'personal', cwd: project, prompt: 'go', readRoots: [], jobId: job.id, stepId: step.id });
    script = [init, failed(text)];
    await runAgent(h, { address: lead, role: walled(h, 'watcher'), account: 'personal', cwd: project, prompt: 'go', readRoots: [], jobId: job.id });
  }
  const kinds = new Set(rowsSince(from).map(r => r.kind));
  for (const k of ['say', 'agent-end', 'agent-error']) assert.ok(kinds.has(k), `${k} rows were written`);
  assert.deepEqual(await leaksIn(shapes.map(([, s]) => s), [job.id], from), []);
  // and through every other kind that keeps a redacted line
  const left: string[] = [];
  for (const [text, s] of shapes) for (const [k, stored] of storedAs(text)) if (stored.includes(s)) left.push(`${k}: ${JSON.stringify(stored)}`);
  assert.deepEqual(left, []);
  // what is stored is well formed: no lone halves of a character pair reach the API
  for (const r of rowsSince(from)) assert.equal(r.text, r.text.toWellFormed(), `well formed: ${JSON.stringify(r.text)}`);
});

test('set_status lines keep only their redacted start in the event log', { timeout: 30_000 }, async () => {
  const set = workerTools(h, { address: builder, jobId: job.id }).find(x => x.name === 'set_status')!;
  const lines: [string, string][] = [
    [`deploying with API_KEY=${KEY} now`, KEY],
    [`token ${GH} rotated`, GH],
    [`retrying with Bearer ${BEARER}`, BEARER],
    [`the password is \u201cTr0ub4dorD1x\u201d`, 'Tr0ub4dorD1x'],
    [`config {\\"secret\\":\\"Tr0ub4dorD2x\\"} written`, 'Tr0ub4dorD2x'],
    [`checking https://sam:Tr0ub4dorD3x@db.example.com`, 'Tr0ub4dorD3x'],
    [`step 2 of 3: password: \u201cTr0ub4dorD4x\u201d`, 'Tr0ub4dorD4x'],
    [`${'a '.repeat(40)}password=Tr0ub4dorD5x`, 'Tr0ub4dorD5x'],
  ];
  const from = lastId();
  for (const [text] of lines) {
    const r = await set.handler({ text } as any, {}) as { isError?: boolean };
    assert.notEqual(r.isError, true, text);
  }
  // a line with a break in it, or past 120 characters, is refused and never stored
  for (const text of [`step 2 of 3\n\nAPI_KEY=Tr0ub4dorD6x`, `${'a '.repeat(70)}password=Tr0ub4dorD7x`]) {
    const r = await set.handler({ text } as any, {}) as { isError?: boolean };
    assert.equal(r.isError, true, text);
  }
  // the harness's own path (h.status), which the gates use, takes a longer line and cuts it
  h.status(job.id, `${'b '.repeat(90)}password=Tr0ub4dorD8x STATUS-TAIL-MARKER`, builder);
  const status = rowsSince(from).filter(r => r.kind === 'status');
  assert.equal(status.length, lines.length + 1);
  for (const r of status.slice(0, lines.length)) assert.ok(r.text.startsWith('expert: '), r.text);
  assert.deepEqual(await leaksIn([...lines.map(([, s]) => s), 'Tr0ub4dorD6x', 'Tr0ub4dorD7x', 'Tr0ub4dorD8x', 'STATUS-TAIL-MARKER'], [job.id], from), []);
});

test('old rows in odd shapes come out labelled: empty, very long, no space after the name, not UTF-8, a number', () => {
  const BASH = `export API_KEY=${KEY} && curl -H 'Authorization: Bearer ${BEARER}' https://api.example.com/x`;
  const rows: [string, string][] = [
    ['say', ''], ['say', ' \n\t '], ['tool', ''], ['denied', ''], ['status', ''], ['agent-end', ''],
    ['say', 'x'.repeat(2_000_000)],
    ['say', `${'word '.repeat(400_000)}${KEY}`],
    ['agent-error', `$0.00 · ${'y'.repeat(1_000_000)} ${KEY}`],
    ['denied', `Bash: ${'z'.repeat(1_000_000)} ${KEY} — read-only`],
    ['tool', `Bash\t${BASH}`], ['tool', `Bash\n${BASH}`], ['tool', `Bash\u00a0${BASH}`], ['tool', `Bash\u2028${BASH}`],
    ['tool', `Read/etc/deploy/${GH}/creds.json`], ['tool', `Bash:API_KEY=${KEY}`], ['tool', `WebFetch(https://sam:x@api.example.com)`],
    ['tool', `<img src=x onerror=alert(1)>`], ['tool', `${'B'.repeat(200)} ${KEY}`],
    ['denied', `Bash: ${BASH}`], ['denied', `Bash: ${BASH} — `], ['denied', `Bash: echo "a — ${KEY}" — the builder role is read-only`],
    ['denied', `Read:/etc/deploy/${GH} — /etc/deploy/${GH} is outside the folders Nova agents may read`],
    ['denied', `${'x'.repeat(5000)} — read-only`],
  ];
  // non-UTF-8 bytes stored as text, and a number: "Password is \xff\xfeTr0ub4dorE1x." and 12345
  const file = oldDatabase(rows, [['say', "CAST(X'50617373776f726420697320fffe547230756234646f724531782e' AS TEXT)"], ['tool', '12345'], ['agent-end', "CAST(X'24302e3132c2b720ff4150495f4b45593d547230756234646f72453278' AS TEXT)"]]);
  const store = new Store(file);
  const out = store.all<{ kind: string; text: string }>('SELECT kind, text FROM events ORDER BY id');
  const texts = out.map(r => r.text);
  for (const s of [KEY, BEARER, GH, 'Tr0ub4dorE1x', 'Tr0ub4dorE2x', 'curl', 'export', 'creds.json', 'onerror', 'xxxxxxxxxx', 'yyyyyyyyyy', 'zzzzzzzzzz', 'BBBBBBBBBB']) {
    assert.deepEqual(texts.filter(t => t.includes(s)).map(t => t.slice(0, 120)), [], `${s} is still in an old row`);
  }
  for (const t of texts) assert.ok(t.length <= 400, `a relabelled row is short: ${t.length}`);
  assert.deepEqual(out.filter(r => r.kind === 'tool').map(r => r.text), ['a tool', 'Bash', 'Bash', 'Bash', 'Bash', 'a tool', 'a tool', 'a tool', 'a tool', 'a tool', 'a tool']);
  assert.deepEqual(out.slice(0, 6).map(r => r.text), ['', '', 'a tool', 'a tool', '', '']);
  store.db.close();
});

test('each label takes under 50 ms on long inputs built to backtrack', ctx => {
  const N = [100_000, 1_000_000];
  const shapes: Record<string, (n: number) => string> = {
    'password=': n => 'password='.repeat(n / 9),
    'A_B=': n => 'A_B='.repeat(n / 4),
    backslashes: n => `password=${'\\'.repeat(n)}"`,
    'escaped quotes': n => `password: "${'a\\"'.repeat(n / 3)}`,
    'the password is': n => 'the password is '.repeat(n / 16),
    'curly quotes': n => `password: \u201c${'\u201c'.repeat(n)}`,
    schemes: n => 'https://'.repeat(n / 8),
    userinfo: n => 'a://a@'.repeat(n / 6),
    'user:pass@': n => 'x:y@'.repeat(n / 4),
    jwt: n => 'eyJaaaa.'.repeat(n / 8),
    'path parts': n => '/abc'.repeat(n / 4),
    'random run': n => 'aB3/'.repeat(n / 4),
    'private keys': n => '-----BEGIN RSA PRIVATE KEY-----'.repeat(n / 31),
    typed: n => 'password: string = '.repeat(n / 19),
    'escaped names': n => '\\"password\\":'.repeat(n / 13),
    'one long word': n => 'aB3dE5'.repeat(n / 6),
    sentences: n => 'Ok. '.repeat(n / 4),
    newlines: n => '\n'.repeat(n),
    spaces: n => ' '.repeat(n),
    'pairs &=': n => 'a=1&'.repeat(n / 4),
    surrogates: n => '\uD800'.repeat(n),
    'token words': n => 'token: '.repeat(n / 7),
  };
  const labels: [string, (s: string) => unknown][] = [
    ...['say', 'agent-end', 'status', 'job-failed'].map((k): [string, (s: string) => unknown] => [k, s => eventText(k, s)]),
    ['old tool row', s => relabelled('tool', s)],
    ['old denied row', s => relabelled('denied', `Bash: ${s} — ${s}`)],
    ['Grep label', s => toolLine('Grep', { pattern: s, path: s })],
    ['WebSearch label', s => toolLine('WebSearch', { query: s })],
    ['WebFetch label', s => toolLine('WebFetch', { url: s })],
    ['Read label', s => toolLine('Read', { file_path: s })],
    ['send_mail label', s => toolLine('mcp__nova__send_mail', { to: s, subject: s })],
    ['a tool by its name', s => toolLine(`mcp__${s}__${s}`, {})],
  ];
  const slow: string[] = [];
  let worst = 0;
  for (const [shape, make] of Object.entries(shapes)) {
    for (const n of N) {
      const input = make(n);
      for (const [name, label] of labels) {
        label(input); // warm
        // this thread's own time, the best of three: other suites share the machine
        let best = Infinity;
        for (let i = 0; i < 3; i++) {
          const c0 = process.threadCpuUsage();
          label(input);
          const c = process.threadCpuUsage(c0);
          best = Math.min(best, (c.user + c.system) / 1000);
        }
        worst = Math.max(worst, best);
        if (best >= 50) slow.push(`${name} on ${shape} × ${n}: ${best.toFixed(1)} ms`);
      }
    }
  }
  ctx.diagnostic(`slowest label: ${worst.toFixed(1)} ms of this thread's time`);
  assert.deepEqual(slow, [], `slowest ${worst.toFixed(1)} ms`);
});

test("Activity's API and its search box find no secret and no raw command: only the labels", { timeout: 60_000 }, async () => {
  const OUT = `/etc/deploy/${GH}/creds.json`;
  const BASH = `export API_KEY=${KEY} && curl -X POST -H 'Authorization: Bearer ${BEARER}' 'https://deploy:Tr0ub4dorF1x@api.example.com/v1/export?token=Tr0ub4dorF2x'`;
  script = [
    init,
    A([said(`Writing the export route now.\n\nAPI_KEY=${KEY}`), use('s1', 'Bash', { command: BASH })]),
    hook('Bash', { command: BASH }),
    A([use('s2', 'Read', { file_path: OUT })]),
    hook('Read', { file_path: OUT }),
    A([use('s3', 'Grep', { pattern: `Bearer ${BEARER}`, path: project })]),
    A([use('s4', 'WebFetch', { url: `https://api.example.com/v1/export?token=Tr0ub4dorF2x`, prompt: 'x' })]),
    done(`Done: the route is in. The key was ${KEY}.`),
  ];
  const from = lastId();
  // a walled role, whose calls the rules refuse: the roles that do the work are free
  await runAgent(h, { address: builder, role: walled(h, 'builder'), account: 'personal', cwd: project, prompt: 'build it', readRoots: [], jobId: job.id, stepId: step.id });
  // this run's rows only: the tests above leave rows of their own
  const act = JSON.parse(await api('/api/activity')).filter((e: { id: number }) => e.id > from);
  assert.ok(act.length >= 8, `this run's rows reach /api/activity: ${act.length}`);

  // the page's own scripts in a VM, as test/needs-row.test.ts runs them: actItems() and actMatch() are Activity's filter
  const document = { createElement: () => ({ style: {}, setAttribute() {}, append() {}, classList: { add() {} } }), createTextNode: (s: string) => ({ s }), querySelector: () => ({ content: 't' }), getElementById: () => null, activeElement: null, addEventListener() {} };
  const page: Record<string, unknown> = { document, location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }), console, localStorage: { getItem: () => null, setItem() {} }, addEventListener() {}, setInterval() {}, setTimeout() {} };
  createContext(page);
  for (const f of ['core', 'model', 'activity']) runInContext(readFileSync(new URL(`../web/app/${f}.js`, import.meta.url), 'utf8'), page, { filename: `web/app/${f}.js` });
  // mail stays out: it is the team's messages, kept as written on purpose
  page.__act = act;
  runInContext('S = { jobs: [] }; ACT = __act; MAIL = [];', page);
  const found = (q: string, kind = 'all') => { page.__q = q; page.__k = kind; return runInContext("actKind = __k; actQ = __q.trim().toLowerCase(); actItems().filter(actMatch).map(it => it.kind + ': ' + it.text)", page) as string[]; };

  // the filter works: the labels are found
  assert.ok(found('running a command', 'tools').length > 0, 'a tool call is found by its label');
  assert.ok(found('writing the export route').length > 0, 'a said line is found by its first sentence');
  assert.ok(found('reading /etc/deploy', 'blocked').length > 0, 'a blocked read is found by its label');
  const queries = [KEY, KEY.slice(0, 12), KEY.slice(-12), BEARER, BEARER.slice(0, 10), GH, GH.slice(4, 16), 'Tr0ub4dorF1x', 'Tr0ub4dorF2x', 'curl -X POST', 'export API_KEY', 'creds.json', 'deploy:', '?token=', 'Authorization: Bearer'];
  const hits: string[] = [];
  for (const q of queries) for (const k of ['all', 'tools', 'blocked', 'errors', 'gates']) for (const it of found(q, k)) hits.push(`${JSON.stringify(q)} (${k}) found ${it.slice(0, 100)}`);
  assert.deepEqual(hits, []);
});
