// The activity log (the events table, shown on Activity) keeps labelled forms only. Secrets go in through every event
// that carries what an agent said or a tool was given: a git watcher's and an expert's runs through the runtime's own
// message loop (what they said, the tools they called, the calls the rules blocked, how they ended), a status line, and
// the other kinds that carry agent text (an old lead's error among them). None of them, and no raw command, reaches the events table,
// /api/activity (what Activity reads) or a job's events. Rows from before are labelled once at start-up, 100k in under 2 s.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { walled } from './walled.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-event-log-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { runAgent } = await import('../src/runtime.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { workerTools } = await import('../src/tools.ts');
const { GITHUB_TOOL } = await import('../src/github.ts');
const { HIDDEN } = await import('../src/steps.ts');
const { decide } = await import('../src/policy.ts');
const { deniedLine, relabelled, LABELLED_KEY } = await import('../src/eventlog.ts');
const { STATUS_LABELLED_KEY } = await import('../src/statusline.ts');

const port = await new Promise<number>(resolve => {
  const s: Server = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-event-log-repo-'));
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
const runs: { options: any }[] = [];
let script: unknown[] = [];
h.query = ((args: { options: any }) => {
  runs.push(args);
  const messages = script;
  script = [];
  return (async function* () {
    for (const m of messages) {
      if (m && typeof m === 'object' && 'hook' in m) {
        // what Claude Code does before it runs a tool: the rules hook decides, and a denied call never runs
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

// ---- the secrets, and words only a raw command, path, address or a text's tail would carry ----
const KEY = 'sk-live-Q9fT2mX7rB4kW8zN3pL6vH1c';
const BEARER = 'tok7Hq2Vx9Lm4Rz8Kp3Wn6Yb1D';
const GH = 'ghp_Zx8Vq3Lm7Rt2Kp9Wn4Yb6Hc1Df5Gs0JaTeU';
const URL_TOKEN = 'Ur1T0kenQx7Wv3Zp9Lm';
const PASSWORD = 'hunter2isMyPass';
const SECRETS = [KEY, BEARER, GH, URL_TOKEN, PASSWORD];
/** An API key in an env assignment, a bearer header, and a URL with a user, a password and a token. */
const BASH = `export API_KEY=${KEY} && curl -X POST -H 'Authorization: Bearer ${BEARER}' 'https://deploy:${PASSWORD}@api.example.com/v1/export?token=${URL_TOKEN}'`;
/** A secret-looking path outside every folder an agent may read or write, and one inside the project. */
const OUTSIDE = `/etc/deploy/${GH}/creds.json`;
const INSIDE = join(project, 'deploy', GH, 'creds.json');
const URL = `https://api.example.com/v1/export?token=${URL_TOKEN}&format=csv`;
const NEVER = [
  BASH, 'export API_KEY', 'curl', 'Authorization', 'deploy:', 'api.example.com/v1', '?token=', 'creds.json', 'PROMPT-MARKER', 'BODY-MARKER',
  'SECOND-PARAGRAPH-MARKER', 'TEXT-TAIL-MARKER', 'ANSWER-TAIL-MARKER', 'ERROR-TAIL-MARKER', 'STATUS-TAIL-MARKER', 'TASK-TAIL-MARKER', 'REASON-TAIL-MARKER',
];

/** The events table, /api/activity, and each job's events from /api/jobs/<id>: every place the activity log is read. */
async function views(jobs: number[] = []) {
  const out: Record<string, string> = { events: JSON.stringify(h.store.all('SELECT * FROM events')), '/api/activity': await api('/api/activity') };
  for (const id of jobs) out[`/api/jobs/${id} events`] = JSON.stringify(JSON.parse(await api(`/api/jobs/${id}`)).events);
  return out;
}
function noLeaks(seen: Record<string, string>) {
  for (const [where, text] of Object.entries(seen)) {
    for (const s of [...SECRETS, ...NEVER]) assert.ok(!text.includes(s), `${s} reached ${where}`);
  }
}
const eventsOf = (agent: string, from: number) => h.store.all<{ kind: string; text: string }>('SELECT kind, text FROM events WHERE agent = ? AND id > ? ORDER BY id', agent, from).map(e => [e.kind, e.text]);
const lastId = () => h.store.get<{ id: number | null }>('SELECT max(id) id FROM events')!.id ?? 0;

const o = await h.objectives.propose({ project: 'demo', title: 'CSV export', objective: 'Add a CSV export', done_when: ['d'] });
h.objectives.start(o.id, 'Owner', false);
const lead = 'demo/watcher';
for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
const [step] = h.store.steps(job.id);
const builder = `demo/job${job.id}/expert`;

test("a watcher's and a walled expert's runs: what they said, each tool, each blocked call and how they ended are stored labelled", { timeout: 60_000 }, async () => {
  // ---- the git watcher: it looks, two calls are blocked, and the run fails ----
  let from = lastId();
  script = [
    init,
    A([said(`Planning the export.\n\nThe deploy key is ${KEY}, SECOND-PARAGRAPH-MARKER.`), use('l1', 'Bash', { command: BASH, description: 'call the deploy API' })]),
    hook('Bash', { command: BASH, description: 'call the deploy API' }),
    A([use('l2', 'Read', { file_path: OUTSIDE })]),
    hook('Read', { file_path: OUTSIDE }),
    A([said(`Found API_KEY=${KEY} in the logs, TEXT-TAIL-MARKER.`), use('l3', 'WebFetch', { url: URL, prompt: `PROMPT-MARKER ${KEY}` })]),
    A([use('l4', 'mcp__nova__send_mail', { to: builder, subject: `use token ${GH}`, body: `BODY-MARKER ${KEY}` })]),
    failed(`Request failed with Bearer ${BEARER}; ERROR-TAIL-MARKER`),
  ];
  const lo = await runAgent(h, { address: lead, role: walled(h, 'watcher'), account: 'personal', cwd: project, prompt: 'look at it', readRoots: [] });
  assert.equal(lo.isError, true);
  assert.deepEqual(eventsOf(lead, from), [
    ['agent-start', 'watcher on Personal'],
    ['say', 'Planning the export.'],
    ['tool', 'Running a command'],
    ['denied', 'Running a command — this role may only read from the web'],
    ['tool', `Reading /etc/deploy/${HIDDEN}…`],
    ['denied', `Reading /etc/deploy/${HIDDEN}… — /etc/deploy/${HIDDEN}…`],
    ['say', `Found API_KEY=${HIDDEN}…`],
    ['tool', 'Reading api.example.com'],
    ['tool', `Mailing demo job ${job.id}'s expert: "use token ${HIDDEN}"`],
    ['agent-error', `$0.00 · Request failed with Bearer ${HIDDEN}…`],
  ]);

  // ---- an expert behind the walls it had (it is free now, with no rules but the hard stops; the rules still judge every
  // walled role): a command
  // that waits for Owner's approval (its reason names the URL, which the log leaves out: only the reason's kind is
  // kept), a blocked write, a read inside its project, and a final answer with a key ----
  h.store.updateStep(step.id, { status: 'running' });
  from = lastId();
  script = [
    init,
    A([said(`Writing the export route now.\n\nexport API_KEY=${KEY} SECOND-PARAGRAPH-MARKER`), use('b1', 'Bash', { command: BASH })]),
    hook('Bash', { command: BASH }),
    A([use('b2', 'Write', { file_path: OUTSIDE, content: `API_KEY=${KEY}` })]),
    hook('Write', { file_path: OUTSIDE, content: `API_KEY=${KEY}` }),
    A([use('b3', 'Read', { file_path: INSIDE })]),
    hook('Read', { file_path: INSIDE }),
    A([said(`The key is ${KEY}; the route reads it from the env. TEXT-TAIL-MARKER`)]),
    done(`Done: the route is in. The key was ${KEY}, ANSWER-TAIL-MARKER.`),
  ];
  const bo = await runAgent(h, { address: builder, role: walled(h, 'builder', { name: 'expert' }), account: 'personal', cwd: project, prompt: 'build it', readRoots: [], jobId: job.id, stepId: step.id });
  assert.equal(bo.isError, false);
  const approval = h.store.get<{ id: number }>('SELECT max(id) id FROM approvals')!.id;
  assert.ok(approval);
  assert.deepEqual(eventsOf(builder, from), [
    ['agent-start', 'expert on Personal'],
    ['say', 'Writing the export route now.'],
    ['tool', 'Running a command'],
    ['denied', `Running a command — Needs Owner's approval (#${approval}): web request that changes something`],
    ['tool', `Writing /etc/deploy/${HIDDEN}…`],
    ['denied', `Writing /etc/deploy/${HIDDEN}… — /etc/deploy/${HIDDEN}…`],
    ['tool', `Reading deploy/${HIDDEN}… in demo`],
    ['say', `The key is ${HIDDEN}…`],
    ['agent-end', `$0.12 · Done: the route is in. The key was ${HIDDEN}…`],
  ]);
  // the expert's events are the job's: its page reads them as Activity does
  assert.ok(JSON.parse(await api(`/api/jobs/${job.id}`)).events.some((e: any) => e.kind === 'agent-end' && e.agent === builder));
  noLeaks(await views([job.id]));
});

test("a task's status lines keep only redacted lines", { timeout: 60_000 }, async () => {
  // ---- a status line a step sets with set_status, through the tool itself, and one set in its name ----
  const set = workerTools(h, { address: builder, jobId: job.id }).find(x => x.name === 'set_status')!;
  const r = await set.handler({ text: `deploying with API_KEY=${KEY} STATUS-TAIL-MARKER` } as any, {}) as { isError?: boolean };
  assert.notEqual(r.isError, true);
  const status = h.store.all<{ agent: string; text: string }>("SELECT agent, text FROM events WHERE kind = 'status' AND job_id = ? ORDER BY id", job.id).at(-1)!;
  assert.deepEqual({ ...status }, { agent: builder, text: `expert: deploying with API_KEY=${HIDDEN}…` });
  h.status(job.id, `token ${GH} rotated, STATUS-TAIL-MARKER`, builder);
  assert.equal(h.store.get<{ text: string }>("SELECT text FROM events WHERE kind = 'status' ORDER BY id DESC LIMIT 1")!.text, `token ${HIDDEN}…`);
  // the harness's own status lines read as they did
  assert.ok(h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'status' AND agent IS NULL").some(e => e.text === 'getting ready'));
  noLeaks(await views([job.id]));
});

test("every other kind that can carry an agent's words is redacted; Nova's own events stay as they were", async () => {
  const from = lastId();
  const ids = { job: job.id, agent: 'nova' };
  // kind, what its code passes (an agent's words, a tool's input, what came back), what the log keeps
  const cases: [string, string, string][] = [
    ['watch-error', `gh failed: Authorization: Bearer ${BEARER} ERROR-TAIL-MARKER`, `gh failed: Authorization: Bearer ${HIDDEN}…`],
    ['errand', `#4 on Personal with Slack: post API_KEY=${KEY} to #deploys TASK-TAIL-MARKER`, `#4 on Personal with Slack: post API_KEY=${HIDDEN}…`],
    ['objective', `#${o.id} stopped by nova: the token ${GH} leaked, REASON-TAIL-MARKER`, `#${o.id} stopped by nova: the token ${HIDDEN}…`],
    ['check-noise', `demo: e2e not counted (flaky on password=${PASSWORD} REASON-TAIL-MARKER) by demo/watcher`, `demo: e2e not counted (flaky on password=${HIDDEN}…`],
    ['check', `passed: API_KEY=${KEY} npm test (.)`, `passed: API_KEY=${HIDDEN}…`],
    ['job-planned', `Rotate ${GH} with 2 step(s)`, `Rotate ${HIDDEN}…`],
    ['job-failed', `Still failing after 2 rounds (checks failed):\ncurl -H 'Authorization: Bearer ${BEARER}' ERROR-TAIL-MARKER`, `Still failing after 2 rounds (checks failed): curl -H 'Authorization: Bearer ${HIDDEN}…`],
    ['agent-start', `artifact reader on Personal: read ${URL}`, `artifact reader on Personal: read https://api.example.com/v1/export?${HIDDEN}`],
  ];
  for (const [kind, text] of cases) h.store.event(kind, text, ids);
  // Nova's own events: fixed words, names, ids and exit codes
  const own: [string, string][] = [
    ['agent-start', 'builder on Personal (resumed)'],
    ['check', 'passed: npm test (.)'],
    ['check', 'FAILED: npm run typecheck (web)'],
    ['status', '2 of 3 steps done'],
    ['objective', `#${o.id} started by Owner`],
    ['settings', 'configuration saved; restart needed for port'],
    ['job-done', 'https://github.com/sam/demo/pull/7'],
    ['permission-fallthrough', 'Bash reached canUseTool; denied'],
  ];
  for (const [kind, text] of own) h.store.event(kind, text, ids);
  const stored = eventsOf('nova', from);
  assert.deepEqual(stored.slice(0, cases.length), cases.map(([k, , out]) => [k, out]));
  assert.deepEqual(stored.slice(cases.length), own);
  const seen = await views([job.id]);
  for (const [where, text] of Object.entries(seen)) for (const s of [...SECRETS, 'ERROR-TAIL-MARKER', 'TASK-TAIL-MARKER', 'REASON-TAIL-MARKER', 'token=']) assert.ok(!text.includes(s), `${s} reached ${where}`);

  // the artifact reader, through its own code: a read is logged by the link's host, never the link that opens the page
  const link = 'https://claude.ai/artifact/SampleArtifactOne';
  const before = lastId();
  h.artifacts.call = async () => ({ text: 'Artifact not found.', result: { read: { code: 404, codeText: 'Not Found', bytes: 0, result: '', url: link } } } as any);
  await h.artifacts.read(link).catch(() => null);
  assert.deepEqual(eventsOf('nova/artifacts', before).map(([k, text]) => [k, text.replace(/[\d.]+ s$/, 'N s')]), [
    ['agent-start', 'artifact reader on Personal: read claude.ai'],
    ['agent-end', 'read claude.ai: 404 Not Found in N s'],
  ]);
  assert.ok(!JSON.stringify(await views()).includes('SampleArtifactOne'), "the artifact's link is in no view");
});

test("a blocked call keeps its label, the approval it waits on and the reason's kind: never the command line, address or word the policy's reason quotes", () => {
  // the rules' own reasons, from decide(): for a builder (it can ask, so most wait for Owner) and a tester (it can't)
  const WT = join(root, 'wt'), OPS = join(root, 'orbit_app', 'scripts', 'ops.sh');
  const builderCtx = { role: 'builder', writes: true, canAsk: true, workdir: WT, readRoots: [project], home: root, protectedPids: [4242], branch: 'nova/3-x--build', checkouts: [join(root, 'orbit_app')] };
  const testerCtx = { ...builderCtx, role: 'tester', canAsk: false };
  // each command, and the kind of reason its row keeps for the builder; every MARKER word is the command's own
  const commands: [string, string][] = [
    ['npm publish --access public --tag MARKERa', "Needs Owner's approval (#7): publishing a package"],
    ['npm i -g @acme/MARKERb-cli@4.2.1', "Needs Owner's approval (#7): global install"],
    ['curl -X POST https://api.example.com/v1/patients/MARKERc/delete', "Needs Owner's approval (#7): web request that changes something"],
    ['http POST https://api.example.com/MARKERd', "Needs Owner's approval (#7): web request that changes something"],
    ['aws s3 rm s3://MARKERe-payroll/2026/october.csv', "Needs Owner's approval (#7): cloud change"],
    ['fly secrets set DB_PASSWORD MARKERf', "Needs Owner's approval (#7): cloud change"],
    ['kubectl delete pod MARKERg', "Needs Owner's approval (#7): cloud change"],
    // a shell has no GitHub login (PR #15): gh is refused there, and its writes wait for Owner through Nova's github tool
    ['gh issue close MARKERh', 'gh has no GitHub login here'],
    ['ssh MARKERi.example.com uptime', "Needs Owner's approval (#7): remote command"],
    ['brew install MARKERj', "Needs Owner's approval (#7): changes your Mac"],
    ['fastlane MARKERk', "Needs Owner's approval (#7): publishing an app"],
    ['twine upload -u sam -p MARKERl dist/*', "Needs Owner's approval (#7): publishing a package"],
    ['git $MARKERm status', 'could not read the command'],
    // an Ops reason starts with the call's own environment and operation ("ops.sh staging <operation>: only …")
    [`${OPS} staging MARKERn`, "Needs Owner's approval (#7): an ops.sh call"],
    [`${OPS} --stdin MARKERo sql <<'SQL'\nselect 1\nSQL`, "Needs Owner's approval (#7): an ops.sh call"],
    [`echo hi | ${OPS} --stdin dev MARKERp`, "Needs Owner's approval (#7): an ops.sh call"],
  ];
  const lines: string[] = [];
  for (const [command, kind] of commands) {
    const d = decide('Bash', { command }, builderCtx);
    const line = deniedLine('Running a command', d.reason, d.decision === 'ask' ? 7 : null);
    assert.equal(line, `Running a command — ${kind}`, `${command}: ${d.reason}`);
    const t = decide('Bash', { command }, testerCtx);
    assert.equal(t.decision, 'deny', command);
    lines.push(line, deniedLine('Running a command', t.reason));
    // and the same call as an older Nova logged it: "<tool>: <command> — <the reason the agent was given>"
    const given = d.decision === 'ask' ? `Needs Owner's approval (#7): ${d.reason}. It has NOT run. Stop here and report status "waiting_approval" with approval_id 7; you will be resumed with his decision.` : d.reason;
    const old = relabelled('denied', `Bash: ${command} — ${given}`);
    assert.equal(old, `Bash — ${kind}`, `old row for ${command}`);
    lines.push(old, relabelled('denied', `Bash: ${command} — ${t.reason}`));
  }
  // the tester's rows say why it was refused, in the policy's words, up to where they would quote the command
  assert.ok(lines.includes('Running a command — cloud change'), lines.join('\n'));
  assert.ok(lines.includes("Running a command — ssh needs approval, and the tester role can't request it"), lines.join('\n'));
  assert.ok(lines.includes('Running a command — an ops.sh call'), lines.join('\n'));
  assert.deepEqual(lines.filter(l => /MARKER|:\/\/|DB_PASSWORD|\bziad\b/.test(l)), []);
  // a reason that quotes nothing is kept whole, and one that names a path is redacted
  assert.equal(deniedLine('Reading a file', 'the builder role is read-only'), 'Reading a file — the builder role is read-only');
  assert.equal(deniedLine('Reading a file', `${OUTSIDE} is outside the folders Nova agents may read`), `Reading a file — /etc/deploy/${HIDDEN}…`);
  assert.equal(deniedLine('Running a command', ''), 'Running a command');
  assert.equal(deniedLine('Running a command', '', 9), "Running a command — Needs Owner's approval (#9)");
});

test("Nova's github tool: a read, a refused call, an approved write that runs and one that fails keep none of gh's arguments", { timeout: 30_000 }, async () => {
  // a builder (its writes wait for Owner) and a tester (its writes are refused), each with its own github tool
  const tools = (role: string, canAsk: boolean) => workerTools(h, { address: builder, jobId: job.id, stepId: step.id, role, canAsk, repo: 'owner/name' });
  const call = async (list: any[], args: string[]) => (await list.find((t: any) => t.name === 'github')!.handler({ args }, {})).content[0].text as string;
  const ran: string[][] = [];
  h.publicGate.refuseWrite = async () => null; // what these judge is the rules: the gate's own tests judge its words (test/public-gate.test.ts)
  h.github.runner = async argv => { ran.push(argv); return { code: 0, stdout: 'ok\n', stderr: '', timedOut: false }; };
  const until = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(ok(), 'timed out waiting'); };
  // its own label, which keeps none of gh's arguments
  const label = 'Asking GitHub';
  const from = lastId();

  // a read runs at once
  await call(tools('builder', true), ['pr', 'view', '12', '--json', 'title', '--jq', `.title + "${KEY} BODY-MARKER"`]);
  // refused by the rules, by the placeholder filling, and for a role that can't ask
  await call(tools('builder', true), ['api', `repos/owner/name/contents/x?token=${URL_TOKEN}`, '-F', `body=@${OUTSIDE}`]);
  await call(tools('builder', true), ['api', `repos/{owner}/{repo}/branches/{branch}?token=${URL_TOKEN}`]);
  await call(tools('tester', false), ['issue', 'comment', '12', '--body', `token ${GH} BODY-MARKER`]);
  // a write waits for Owner; approved, Nova runs exactly it and the step hears so
  await call(tools('builder', true), ['issue', 'comment', '12', '--body', `deploy key ${KEY} BODY-MARKER`]);
  const a = h.approvals.pending().at(-1)!;
  assert.equal(a.tool, GITHUB_TOOL);
  assert.ok(a.summary!.includes(KEY), 'the approval keeps the exact call, for Owner');
  h.store.updateStep(step.id, { status: 'waiting_approval' });
  h.approvals.decide(a.id, true);
  await until(() => h.store.step(step.id)!.status === 'pending');
  assert.equal(ran.length, 2, 'the read and the approved write ran');
  // a second write, approved, whose run breaks with an error that quotes the call
  h.store.updateStep(step.id, { status: 'running' });
  await call(tools('builder', true), ['issue', 'comment', '13', '--body', `token ${GH} BODY-MARKER`]);
  const b = h.approvals.pending().at(-1)!;
  h.github.runner = async () => { throw new Error(`gh crashed on --body 'token ${GH}' ERROR-TAIL-MARKER`); };
  h.approvals.decide(b.id, true);
  await until(() => !!h.store.get("SELECT 1 FROM events WHERE kind = 'github-error' AND id > ?", from));

  assert.deepEqual(h.store.all<{ kind: string; text: string }>("SELECT kind, text FROM events WHERE id > ? AND kind IN ('github', 'denied', 'github-error') ORDER BY id", from).map(e => [e.kind, e.text]), [
    ['github', 'ran a read'],
    // the policy's own words, which the labeller reads as a key and blanks (it fails closed)
    ['denied', `${label} — key=${HIDDEN}…`],
    ['denied', `${label} — {branch} and :branch are a checkout's branch, and Nova's gh runs outside any checkout`],
    ['denied', `${label} — GitHub write`],
    ['github', `ran #${a.id} for ${builder}`],
    // logged as Nova starts it, before the run breaks
    ['github', `ran #${b.id} for ${builder}`],
    ['github-error', `#${b.id}: Error: gh crashed on --body 'token ${HIDDEN}…`],
  ]);
  // no secret, and nothing of the gh calls' own words, in any view (an earlier test leaves a redacted check command, so
  // the general list of raw words is not checked here)
  const seen = await views([job.id]);
  const words = ['BODY-MARKER', 'ERROR-TAIL-MARKER', '--jq', 'issue comment', 'pr view', 'contents/x', 'body=@', 'creds.json', 'token='];
  for (const [where, text] of Object.entries(seen)) for (const w of [...SECRETS, ...words]) assert.ok(!text.includes(w), `${w} reached ${where}`);
});

test("setup and gate-error rows keep Nova's own lines as they are, and an install's output or a gate's final text redacted", () => {
  const from = lastId();
  const ids = { job: job.id };
  // Nova's own lines, as harness.ts writes them: commands from the project's config, folders, exit codes. A configured
  // command stays whole, even one the labeller would cut ("export NODE_PATH=…" reads like a key to it)
  const own: [string, string][] = [
    ['setup', 'npm ci in .: ok'],
    ['setup', `printf '#!/bin/sh\\nexport NODE_PATH="%s/node_modules/.pnpm"\\n' "$PWD" > node_modules/.bin/shim in .: ok`],
    ['setup', 'zsh ./setup.sh in web: failed (1)'],
    ['setup', 'npm ci in web: ok'],
    ['setup', 'dependencies unchanged since the last install: setup not run again'],
    ['setup', 'cloned node_modules, web/node_modules from the job worktree into review-2'],
    ['gate-error', 'attempt 1: Error: Command failed: git fetch origin main'],
  ];
  for (const [kind, text] of own) h.store.event(kind, text, ids);
  // what a failed install printed (the worktree's own scripts, which agents can change), and a gate's final text
  const failures: [string, string, string][] = [
    ['setup', `re-setup before verify failed: Error: npm ci failed: postinstall printed API_KEY=${KEY}\nERROR-TAIL-MARKER`, `re-setup before verify failed: Error: npm ci failed: postinstall printed API_KEY=${HIDDEN}…`],
    ['setup', `review copy setup failed: Error: npm ci failed: Authorization: Bearer ${BEARER} ERROR-TAIL-MARKER`, `review copy setup failed: Error: npm ci failed: Authorization: Bearer ${HIDDEN}…`],
    ['setup', `cloning the job worktree's dependencies failed, so setup runs instead: Error: cp ${OUTSIDE}: denied`, `cloning the job worktree's dependencies failed, so setup runs instead: Error: cp /etc/deploy/${HIDDEN}…`],
    ['gate-error', `attempt 2: Error: the reviewer did not return a verdict: token ${GH} is in the diff. ERROR-TAIL-MARKER`, `attempt 2: Error: the reviewer did not return a verdict: token ${HIDDEN}…`],
  ];
  for (const [kind, text] of failures) h.store.event(kind, text, ids);
  const stored = h.store.all<{ kind: string; text: string }>('SELECT kind, text FROM events WHERE id > ? ORDER BY id', from).map(e => [e.kind, e.text]);
  assert.deepEqual(stored, [...own, ...failures.map(([k, , out]) => [k, out])]);
});

// ---- rows written before the activity log kept labelled forms ----

/** A database as an older Nova left it: the events table and kv, with raw rows of every kind in their old shapes. */
function oldDatabase(rows: [string, string][]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'nova-event-log-db-')), 'nova.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, job_id INTEGER, step_id INTEGER, agent TEXT, kind TEXT NOT NULL, text TEXT NOT NULL); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  const insert = db.prepare('INSERT INTO events (at, job_id, step_id, agent, kind, text) VALUES (?, 1, NULL, ?, ?, ?)');
  db.exec('BEGIN');
  rows.forEach(([kind, text], i) => insert.run(i, 'demo/job1/build', kind, text));
  db.exec('COMMIT');
  db.close();
  return file;
}

test('old raw rows come out labelled at start-up, and the relabelling runs once', () => {
  // what main's runtime wrote: 'tool' as "<name> <summary>", 'denied' as "<name>: <command or path> — <reason>"
  const rows: [string, string, string][] = [
    ['say', `Found it: API_KEY=${KEY} in the config.\n\nSECOND-PARAGRAPH-MARKER`, `Found it: API_KEY=${HIDDEN}…`],
    ['say', 'Reading the export code. Then the tests.', 'Reading the export code.'],
    ['tool', `Bash ${BASH}`.slice(0, 201), 'Bash'],
    ['tool', `Read ${OUTSIDE}`, 'Read'],
    ['tool', `mcp__nova__send_mail ${builder}`, 'mcp__nova__send_mail'],
    ['tool', 'browser click @e5', 'browser'],
    ['tool', `<img src=x onerror=alert(1)> ${KEY}`, 'a tool'],
    ['denied', `Bash: ${BASH} — Needs Owner's approval (#3): web request that changes something: https://deploy:${PASSWORD}@api.example.com/v1/export?token=${URL_TOKEN}. It has NOT run.`, `Bash — Needs Owner's approval (#3): web request that changes something`],
    ['denied', `Read: ${OUTSIDE} — ${OUTSIDE} is outside the folders Nova agents may read`, `Read — /etc/deploy/${HIDDEN}…`],
    ['denied', `Bash: echo 'a — b' && cat creds.json — the builder role is read-only`, 'Bash — the builder role is read-only'],
    ['agent-end', `$0.12 · Done: the route is in. The key was ${KEY}, ANSWER-TAIL-MARKER.`, `$0.12 · Done: the route is in. The key was ${HIDDEN}…`],
    ['agent-error', `$0.00 · Request failed with Bearer ${BEARER}; ERROR-TAIL-MARKER`, `$0.00 · Request failed with Bearer ${HIDDEN}…`],
    ['lead-error', `Deploy refused the key ${KEY}: ERROR-TAIL-MARKER`, `Deploy refused the key ${HIDDEN}…`],
    ['status', `build: deploying with API_KEY=${KEY} STATUS-TAIL-MARKER`, `build: deploying with API_KEY=${HIDDEN}…`],
    ['gate-error', `attempt 1: Error: sign-off returned nothing: token ${GH} is in the diff. ERROR-TAIL-MARKER`, `attempt 1: Error: sign-off returned nothing: token ${HIDDEN}…`],
    ['setup', `re-setup before verify failed: Error: npm ci failed: postinstall printed API_KEY=${KEY}\nERROR-TAIL-MARKER`, `re-setup before verify failed: Error: npm ci failed: postinstall printed API_KEY=${HIDDEN}…`],
    // Nova's own rows are as they were: a setup line keeps its configured command whole, however long
    ['setup', `printf 'export NODE_PATH="%s"' "$PWD" > shim in .: ok`, `printf 'export NODE_PATH="%s"' "$PWD" > shim in .: ok`],
    ['setup', `npm ci ${'--no-audit '.repeat(60)}in web: failed (1)`, `npm ci ${'--no-audit '.repeat(60)}in web: failed (1)`],
    ['agent-start', 'builder on Personal', 'builder on Personal'],
    ['status', 'checks running', 'checks running'],
    ['settings', 'configuration saved', 'configuration saved'],
    ['job-done', 'https://github.com/sam/demo/pull/7', 'https://github.com/sam/demo/pull/7'],
    // what main's github tool (PR #15) wrote: a read's whole command line, an approved write's, and a refused one's
    ['github', `gh pr view 12 --json title --jq '.title + "${KEY}"' -R owner/name`, 'ran a read'],
    ['github', `ran #5 for ${builder}: gh issue comment -R owner/name 12 --body 'deploy key ${KEY} BODY-MARKER'`, `ran #5 for ${builder}`],
    ['denied', `github: gh issue comment -R owner/name 12 --body 'token ${GH} BODY-MARKER' — GitHub write: gh issue comment; the tester role can't request approvals`, 'github — GitHub write'],
    ['github-error', `#6: Error: gh crashed on --body 'deploy key ${KEY}' ERROR-TAIL-MARKER`, `#6: Error: gh crashed on --body 'deploy key ${HIDDEN}…`],
  ];
  const file = oldDatabase(rows.map(([k, t]) => [k, t]));
  const store = new Store(file);
  assert.deepEqual(store.all<{ kind: string; text: string }>('SELECT kind, text FROM events ORDER BY id').map(e => [e.kind, e.text]), rows.map(([k, , out]) => [k, out]));
  const all = JSON.stringify(store.all('SELECT * FROM events'));
  for (const s of [...SECRETS, ...NEVER, 'onerror']) assert.ok(!all.includes(s), `${s} is still in an old row`);

  // a row the new code writes is labelled already; a second relabelling would cut it to its first word, and never runs
  store.event('tool', 'Running a command');
  store.db.close();
  const raw = new DatabaseSync(file);
  raw.prepare("INSERT INTO events (at, kind, text) VALUES (1, 'say', ?)").run(`written behind Nova's back: ${KEY}`);
  raw.close();
  const again = new Store(file);
  const last = again.all<{ kind: string; text: string }>('SELECT kind, text FROM events ORDER BY id DESC LIMIT 2').map(e => [e.kind, e.text]);
  assert.deepEqual(last, [['say', `written behind Nova's back: ${KEY}`], ['tool', 'Running a command']], 'the relabelling ran once, at the first start');
  again.db.close();
});

test("a relabelling that fails can't stop the Store opening: it logs a warning, and runs again at the next start; a row that isn't text is labelled", () => {
  // an older table without NOT NULL and with no type on text, so a BLOB, a number and NULL can all be in it
  const file = join(mkdtempSync(join(tmpdir(), 'nova-event-log-db-')), 'nova.db');
  const raw = new DatabaseSync(file);
  raw.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, job_id INTEGER, step_id INTEGER, agent TEXT, kind TEXT NOT NULL, text); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  const insert = raw.prepare("INSERT INTO events (at, kind, text) VALUES (0, ?, ?)");
  const bytes = (s: string) => new Uint8Array(Buffer.from(s));
  insert.run('tool', bytes(`Bash ${BASH}`));
  insert.run('say', bytes(`The key is ${KEY}. TEXT-TAIL-MARKER`));
  insert.run('denied', bytes(`Bash: ${BASH} — Needs Owner's approval (#4): web request that changes something: https://deploy:${PASSWORD}@api.example.com/v1/export?token=${URL_TOKEN}. It has NOT run.`));
  insert.run('say', 12345n);
  insert.run('say', null);
  insert.run('status', `build: deploying with API_KEY=${KEY} STATUS-TAIL-MARKER`);
  // a database that refuses every change to its events: the relabelling can't finish
  raw.exec("CREATE TRIGGER refuse BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'the disk said no'); END;");
  raw.close();
  const typed = (store: InstanceType<typeof Store>) => store.all<{ kind: string; type: string; text: unknown }>('SELECT kind, typeof(text) type, text FROM events ORDER BY id');

  const first = new Store(file);
  const warning = first.all<{ text: string }>("SELECT text FROM events WHERE kind = 'warning'");
  assert.equal(warning.length, 1, 'one warning');
  assert.match(warning[0].text, /^the activity log's old rows could not be relabelled, so it runs again at the next start: .*the disk said no/);
  assert.equal(first.getKv(LABELLED_KEY), undefined, 'not marked as done');
  assert.ok(first.getKv(STATUS_LABELLED_KEY), 'the status lines, a separate relabelling, still ran');
  // every old row is as it was: the failed transaction left nothing half done
  assert.deepEqual(typed(first).filter(r => r.kind !== 'warning').map(r => r.type), ['blob', 'blob', 'blob', 'integer', 'null', 'text']);
  // a job's status line that is a BLOB, for the status lines' next relabelling
  const jobId = first.createJob({ project: 'demo', account: 'personal', lead, title: 'Old job', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  first.db.prepare('UPDATE jobs SET status_line = ? WHERE id = ?').run(bytes(`deploying with API_KEY=${KEY} STATUS-TAIL-MARKER`), jobId);
  first.db.prepare('DELETE FROM kv WHERE key = ?').run(STATUS_LABELLED_KEY);
  first.db.exec('DROP TRIGGER refuse');
  first.db.close();

  // the next start: both run, and every row is text, labelled
  const second = new Store(file);
  assert.ok(second.getKv(LABELLED_KEY));
  assert.deepEqual(typed(second).map(r => [r.kind, r.type, r.text]), [
    ['tool', 'text', 'Bash'],
    ['say', 'text', `The key is ${HIDDEN}…`],
    ['denied', 'text', "Bash — Needs Owner's approval (#4): web request that changes something"],
    ['say', 'text', '12345'],
    ['say', 'text', ''],
    ['status', 'text', `build: deploying with API_KEY=${HIDDEN}…`],
    ['warning', 'text', warning[0].text],
  ]);
  assert.deepEqual({ ...second.get<{ type: string; status_line: string }>('SELECT typeof(status_line) type, status_line FROM jobs WHERE id = ?', jobId) }, { type: 'text', status_line: `deploying with API_KEY=${HIDDEN}…` });
  const all = JSON.stringify([second.all('SELECT * FROM events'), second.all('SELECT status_line FROM jobs')]);
  for (const s of [...SECRETS, ...NEVER]) assert.ok(!all.includes(s), `${s} is still in an old row`);
  second.db.close();
});

/** GitHub's runner is up to twice as slow as the Mac these limits were set on: they catch a rule that blows up, not a slow machine. */
const SLOWER = process.env.GITHUB_ACTIONS ? 3 : 1;

test('100k old rows are relabelled in under 2 s', { timeout: 120_000 }, ctx => {
  // runs as runAgent wrote them: a start, ten tool calls, six lines said (short to the 1,500 kept), a blocked call, a
  // status line and an end or an error, with secrets in the commands and the texts
  const words = 'the export route reads its rows from the database and writes a header first then each row in order'.split(' ');
  const prose = (i: number, n: number) => {
    let s = `Checking the export route ${i} now. The config sets API_KEY=${KEY} there; `;
    for (let k = i; s.length < n; k++) s += `${words[(k * 7) % words.length]}${k % 11 ? ' ' : '. '}`;
    return s.slice(0, n);
  };
  const run = (i: number): [string, string][] => [
    ['agent-start', 'builder on Personal'],
    ...Array.from({ length: 10 }, (_, k): [string, string] => (k % 2 ? ['tool', `Read ${join(project, 'src', `file${k}.ts`)}`] : ['tool', `Bash ${BASH}`.slice(0, 201)])),
    ...[120, 300, 700, 1500, 200, 450].map((n, k): [string, string] => ['say', prose(i + k, n)]),
    ['denied', `Bash: ${BASH} — this role may only read from the web`],
    ['status', `build: deploying with API_KEY=${KEY} now`],
    i % 2 ? ['agent-end', `$0.12 · ${prose(i, 600)}`] : ['agent-error', `$0.00 · ${prose(i, 1500)}`],
  ];
  const rows: [string, string][] = [];
  for (let i = 0; rows.length < 100_000; i++) rows.push(...run(i));
  rows.length = 100_000;
  const file = oldDatabase(rows);

  const t0 = performance.now(), cpu0 = process.threadCpuUsage();
  const store = new Store(file);
  const cpu = process.threadCpuUsage(cpu0), ms = (cpu.user + cpu.system) / 1000, wall = performance.now() - t0;
  ctx.diagnostic(`100k old rows relabelled: ${ms.toFixed(0)} ms of this thread's time, ${wall.toFixed(0)} ms on the clock`);
  assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM events')!.n, 100_000);
  for (const s of [...SECRETS, 'export API_KEY', 'curl', 'creds.json']) assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM events WHERE instr(text, ?) > 0', s)!.n, 0, `${s} is still in an old row`);
  assert.deepEqual(store.all<{ text: string }>("SELECT DISTINCT text FROM events WHERE kind = 'tool' ORDER BY text").map(r => r.text), ['Bash', 'Read']);
  // the relabelling's own work is held to 2 s: it runs on this one thread, start to end. The clock also counts whatever
  // else the machine runs at the time (with the whole suite running at once it reads up to twice as long), so it is shown
  assert.ok(ms < 2_000 * SLOWER, `${ms.toFixed(0)} ms of this thread's time (${wall.toFixed(0)} ms on the clock)`);
  store.db.close();
});
