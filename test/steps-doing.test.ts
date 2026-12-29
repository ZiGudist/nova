import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { Store } from '../src/db.ts';
import { agentAddress } from '../src/mailbox.ts';
import type { RoleCard } from '../src/roles.ts';
import { liveState } from '../src/runtime.ts';

// The tester's sweep of an agent's doing line: many tool calls built from parts, each with a secret only where a
// command's arguments, a search's pattern or a token go. Every call goes the way a run's does: into its step's
// agent_state row through the runtime's live state (a start, then the call, labelled by src/steps.ts), which every page
// shows as the step's doing line (/api/state carries the rows as they are). No secret part shows in a doing line or a row.
// (Moved from the Map's lead layer, which went with team mode: what it tested was the labeller's.)

const ROOT = '/Users/z/.nova/worktrees/thorn/18-x';
const SECRET = 'Zq7hunter2';
/** Where a run's labels show paths from, as runAgent builds it: the projects' checkouts, the home folder, the worktree. */
const PLACES = { projects: [{ name: 'thorn', path: '/Users/z/projects/thorn' }], home: '/Users/z', cwd: `${ROOT}/build` };
const EXPERT = { name: 'expert' } as RoleCard;

const store = new Store(':memory:');

type Call = [tool: string, input: Record<string, unknown>];
/** The most steps one probe task has. */
const TASK = 2_000;
/**
 * Each call as a running step's run keeps it, on probe tasks: a start, then the call. Gives each step's doing line, the
 * tool label in its agent_state row, after checking `leaks` finds nothing in the rows as the pages get them.
 */
async function throughTheRows(calls: Call[], leaks: (text: string) => boolean): Promise<string[]> {
  const lines: string[] = [];
  for (let at = 0; at < calls.length; at += TASK) {
    const part = calls.slice(at, at + TASK);
    const id = store.createJob({ project: 'thorn', account: 'a', lead: 'nova', title: 'Probe', brief: { goal: 'probe', done_when: [] }, kind: 'expert' });
    part.forEach((_, i) => store.addStep(id, { key: `m${i}`, title: `m${i}`, role: 'expert', brief: '-' }));
    store.run("UPDATE steps SET status = 'running' WHERE job_id = ?", id);
    store.run("UPDATE jobs SET status = 'running', phase = 'team', worktree = ? WHERE id = ?", `${ROOT}/main`, id);
    const steps = store.steps(id);
    part.forEach(([tool, input], i) => {
      const live = liveState(store, { address: agentAddress('thorn', id, steps[i].key), role: EXPERT, jobId: id, stepId: steps[i].id }, PLACES);
      live.start();
      live.tool(tool, input);
    });
    const rows = store.all<{ address: string; tool: string | null; line: string | null }>('SELECT address, tool, line FROM agent_state WHERE job_id = ?', id);
    const byAddress = new Map(rows.map(r => [r.address, r]));
    const shown = steps.map(st => byAddress.get(agentAddress('thorn', id, st.key))?.tool ?? null);
    assert.ok(!leaks(JSON.stringify(rows)), 'a secret part in the rows the pages get');
    assert.ok(shown.every(l => typeof l === 'string' && l.length > 0), 'every step called a tool, so every one has a doing line');
    lines.push(...(shown as string[]));
    // finished: the next probe task is the only one running
    store.run("UPDATE jobs SET status = 'done', phase = 'done', updated_at = 0 WHERE id = ?", id);
  }
  return lines;
}
const hunter = (s: string) => s.toLowerCase().includes('hunter');

const PROGRAMS: [cmd: string, name: string][] = [['npm', 'npm'], ['git', 'git'], ['curl', 'curl'], ['node', 'node'], ['python3', 'python3'], ['gh', 'gh'], ['./scripts/deploy.sh', 'deploy.sh'], ['/usr/local/bin/psql', 'psql']];
/** What may come before the program: assignments however quoted, wrappers, and setup the program follows. */
const BEFORE = ['', 'FOO=1 ', `TOKEN=${SECRET} `, `PGPASSWORD="a ${SECRET}" `, `API_KEY='${SECRET} b' `, `KEY=${SECRET}\\ x `, 'sudo ', 'env A=1 ', `env S="${SECRET} x" `, 'time ', 'nohup ', 'timeout 30 ', 'exec ', 'command ',
  `cd /tmp/${SECRET} && `, `export T=${SECRET}; `, `set -a; . ./.env; set +a; `, `source ${SECRET}.sh && `, 'if true; then ', `for f in ${SECRET}; do `];
/** The program's arguments: where the secret is. */
const ARGS = [SECRET, `--token=${SECRET}`, `-p ${SECRET}`, `"${SECRET} x"`, `'${SECRET}'`, `$(echo ${SECRET})`, `\`echo ${SECRET}\``, `https://u:${SECRET}@example.com/x`, `-H "Authorization: Bearer ${SECRET}"`, `<<< ${SECRET}`, `> /tmp/${SECRET}.txt`];
/** What may come after it. */
const AFTER = ['', ` | grep ${SECRET}`, ` && echo ${SECRET}`, ` 2>&1 | tee ${SECRET}.log`, ` ; rm -f ${SECRET}`, ' &'];

test("no command's program, arguments, assignments or setup ever show: every command reads 'Running a command'", { timeout: 120_000 }, async () => {
  const commands: string[] = [];
  for (const [cmd] of PROGRAMS) for (const before of BEFORE) for (const arg of ARGS) for (const after of AFTER) commands.push(`${before}${cmd} ${arg}${after}`);
  assert.ok(commands.length > 10_000, `${commands.length} commands`);
  const lines = await throughTheRows(commands.map(command => ['Bash', { command, description: `run it with ${SECRET}` }]), hunter);
  lines.forEach((got, i) => assert.equal(got, 'Running a command', commands[i]));
});

test('a long command, wherever its secret falls in it, shows none of it', { timeout: 120_000 }, async () => {
  // the old event log kept a command's first 200 characters, so a cut could fall anywhere near there: the runtime now
  // labels the whole command, and these keep the secret at every place around that mark
  const commands: string[] = [];
  for (const [cmd] of PROGRAMS) for (const before of BEFORE) for (const fill of ['x ', '"a b" ', "'c d' ", '$(e f) ']) for (let pad = 0; pad < 60; pad++) {
    commands.push(`${before}${cmd} ${fill.repeat(Math.ceil(170 / fill.length)).slice(0, 170 + pad)}"${SECRET} ${SECRET}"`);
  }
  const lines = await throughTheRows(commands.map(command => ['Bash', { command }]), hunter);
  lines.forEach((got, i) => assert.equal(got, 'Running a command', commands[i].slice(0, 200)));
});

/** A search's patterns, built around a value: as runAgent gets them, the pattern alone or the folder searched. */
const PATTERNS = (s: string) => [s, `${s}.*`, `(${s}|x)`, `**/${s}*`, `src/**/${s}.ts`, `${s} b`, `"${s}"`, `/${s}/`, `^${s}$`,
  `${ROOT}/main/**/${s}*`, `${ROOT}/main/src/(${s})`, `${ROOT}/main/src/${s}?`, `${ROOT}/main/src/[${s}]`, `/etc/${s}`, `~/${s}`];
const searches = (s: string): Call[] => ['Grep', 'Glob'].flatMap(tool => PATTERNS(s).flatMap(p => [[tool, { pattern: p }], [tool, { path: p, pattern: 'x' }]] as Call[]));

test('a search shows no secret in its pattern or its folder: a token, a NAME=value, a URL\'s password, one said in words', { timeout: 60_000 }, async () => {
  // the labeller shows a search's pattern and folder, cut short (src/steps.ts): whatever has a secret's shape is blanked
  const shapes = [`ghp_${SECRET}abcdefghijkl`, `github_pat_11${SECRET}_abcdefgh`, `sk-live-${SECRET}abcdefgh`, `password=${SECRET}`, `API_KEY=${SECRET}`, `"api_key": "${SECRET}"`,
    `https://u:${SECRET}@example.com/x`, `postgres://admin:${SECRET}@db.internal:5432/app`, `Bearer ${SECRET}abcdefghijk`, `the password is ${SECRET}`, `Passwort: ${SECRET}`];
  const calls = shapes.flatMap(searches);
  const lines = await throughTheRows(calls, hunter);
  lines.forEach((got, i) => {
    assert.ok(!hunter(got), `${JSON.stringify(calls[i])} → ${got}`);
    assert.match(got, /^(Searching|Finding files)\b/, JSON.stringify(calls[i]));
  });
  // a folder searched inside the worktree shows as the labeller shows a path
  assert.deepEqual(await throughTheRows([['Grep', { path: `${ROOT}/main/web/app`, pattern: 'renderMap' }], ['Glob', { path: `${ROOT}/review-1/src`, pattern: '**/*.ts' }]], hunter),
    ['Searching ~/.nova/worktrees/thorn/18-x/main/web/app for "renderMap"', 'Finding files like "**/*.ts" in ~/.nova/worktrees/thorn/18-x/review-1/src']);
});

test("a search never shows its pattern's secret, however it is written", { todo: 'backlog: the labeller shows a search pattern cut short (src/steps.ts), so a secret with no shape it knows shows ("Zq7hunter2", "api_key\\s*=\\s*X"), and so does a token right after a regex escape ("\\bghp_…\\b")' }, async () => {
  const calls: Call[] = [...searches(SECRET), ...[SECRET, `ghp_${SECRET}abcdefghijkl`, `sk-live-${SECRET}abcdefgh`].flatMap(s => ['Grep', 'Glob'].map(tool => [tool, { pattern: `\\b${s}\\b` }] as Call)),
    ['Grep', { pattern: `api_key\\s*=\\s*${SECRET}` }]];
  const shown = (await throughTheRows(calls, () => false)).filter(hunter);
  assert.equal(shown.length, 0, `${shown.length} of ${calls.length} show it, such as ${shown.slice(0, 3).join(' | ')}`);
});

test('a token anywhere in a tool call never shows, whatever the tool', { timeout: 60_000 }, async () => {
  const tokens = ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop', 'sk-ant-api03-abcdefghijklmnop', 'sk-proj-abcdefghijklmnopqrstuv', 'xoxb-1234567890-abcdefghij',
    'AKIAABCDEFGHIJKLMNOP', 'AIzaSyA1234567890abcdefghijklmnopqrstu', 'glpat-abcdefghijklmnopqrst', 'npm_abcdefghijklmnopqrstuvwxyz0123456789', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.abc',
    '0123456789abcdef0123456789abcdef01234567', 'aB3dE5fG7hJ9kL1mN0pQ2rS4tU6'];
  const shapes = (t: string): Call[] => [
    ['Bash', { command: t }], ['Bash', { command: `${t} --help` }], ['Bash', { command: `./${t}` }], ['Bash', { command: `/opt/${t}/bin/run` }], ['Bash', { command: `npm config set //registry.npmjs.org/:_authToken=${t}` }],
    ['Bash', { command: `echo ${t} | gh auth login --with-token` }],
    ['Read', { file_path: `${ROOT}/main/${t}` }], ['Read', { file_path: `${ROOT}/main/keys/${t}.pem` }], ['Edit', { file_path: `${ROOT}/main/.secrets/${t}` }], ['Write', { file_path: `${t}.txt` }], ['Read', { file_path: `/tmp/${t}` }],
    ['Grep', { pattern: t }], ['Grep', { path: `${ROOT}/main/${t}`, pattern: 'x' }], ['Glob', { pattern: `${ROOT}/main/${t}` }], ['WebFetch', { url: `https://example.com/?key=${t}` }], ['WebSearch', { query: t }],
    [`mcp__${t}__run`, {}], [`mcp__claude_ai_${t}__x`, {}], ['mcp__nova__send_mail', { to: t, subject: t, body: t }], ['Task', { description: t, prompt: t }], [t, {}],
  ];
  for (const t of tokens) {
    const head = t.slice(0, 10), calls = shapes(t);
    const lines = await throughTheRows(calls, s => s.includes(head));
    lines.forEach((got, i) => assert.ok(!got.includes(head), `${JSON.stringify(calls[i])} → ${got}`));
  }
});
