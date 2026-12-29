// A second attack on Engineering's Linear issues (src/linear.ts, job 48), on what the fix of the first attack changed:
// the read of the owner's own issues when the team's overflow the copy, the bound on what each state push carries, and the
// bound on list_tasks. Linear and Claude Code are stand-ins, as in test/linear.test.ts; this Linear orders a list by
// updatedAt, newest first, when asked to, as Linear's list_issues does.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-linear-attack2-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { listedTools } = await import('../src/connectors.ts');
const { novaTools } = await import('../src/tools.ts');
const { carried } = await import('../src/linear.ts');

const DIR = mkdtempSync(join(tmpdir(), 'nova-linear-attack2-repo-'));
function setup() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-linear-attack2-'));
  return new Harness(parseConfig({
    novaAccount: 'work-a',
    accounts: { personal: { label: 'Personal' }, 'work-a': { label: 'Work A', configDir: '/tmp/nova-test-work-a' }, 'work-b': { label: 'Work B', configDir: '/tmp/nova-test-work-b' } },
    contexts: { personal: { label: 'Personal' }, engineering: { label: 'Engineering', linear: 'ENG' } },
    projects: { my_app: { path: DIR, accounts: ['work-a', 'work-b'], neverAccounts: ['personal'], context: 'engineering' } },
  }), new Store(':memory:'));
}

const TOOLS = [
  { name: 'whoami' }, { name: 'list_teams', annotations: { readOnly: true } }, { name: 'list_issue_statuses', annotations: { readOnly: true } },
  { name: 'list_issues', annotations: { readOnly: true } }, { name: 'save_issue' },
];
function plant(h: InstanceType<typeof Harness>) {
  h.store.run('INSERT OR REPLACE INTO connector_status (account, server, service, status, config, tools, error, at) VALUES (?,?,?,?,?,?,?,?)',
    'work-a', 'claude.ai Linear', 'linear', 'connected', JSON.stringify({ type: 'claudeai-proxy', url: 'https://mcp.linear.app/mcp', id: 'mcpsrv_lin' }), JSON.stringify(listedTools(TOOLS)), null, Date.now());
}
const DAY = 86400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ME = { id: 'u-sam', name: 'Sam Lee', email: 'sam@example.com' };
const TEAMS = { teams: [{ id: 'team-eng', key: 'ENG', name: 'Engineering' }] };
const STATES = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog' }, { id: 's-todo', name: 'Todo', type: 'unstarted' }, { id: 's-progress', name: 'In Progress', type: 'started' },
  { id: 's-done', name: 'Done', type: 'completed' }, { id: 's-canceled', name: 'Canceled', type: 'canceled' },
];
type Issue = Record<string, any>;
const MINE = { assignee: 'Sam Lee', assigneeId: 'u-sam' }, ALEX = { assignee: 'Alex Kim', assigneeId: 'u-alex' };
const issue = (n: number, state: string, o: Issue = {}): Issue => ({
  id: `id-${n}`, identifier: `ENG-${n}`, title: `Issue ${n}`, description: null, priority: { value: 0 }, url: `https://linear.app/example/issue/ENG-${n}`,
  updatedAt: iso(Date.now() - DAY), completedAt: null, canceledAt: null, dueDate: null, status: state, labels: [], assignee: null, assigneeId: null, project: null, teamId: 'team-eng', ...o,
});
/** Linear as its connector answers: filters by team, state, assignee and updatedAt, newest first by updatedAt when asked, a page at a time. */
function fakeLinear(issues: Issue[], o: { answer?: (tool: string, args: any) => unknown } = {}) {
  const calls: [string, any][] = [];
  return {
    calls,
    open: async () => ({
      tools: async () => listedTools(TOOLS),
      call: async (tool: string, args: any) => {
        calls.push([tool, structuredClone(args)]);
        const a = o.answer?.(tool, args);
        if (a !== undefined) return a;
        if (tool === 'whoami') return ME;
        if (tool === 'list_teams') return TEAMS;
        if (tool === 'list_issue_statuses') return STATES;
        if (tool === 'list_issues') {
          const state = STATES.find(s => s.id === args.state)?.name;
          const all = issues.filter(i => i.teamId === args.team && (!args.state || i.status === state)
            && (!args.updatedAt || Date.parse(i.updatedAt) >= Date.parse(args.updatedAt))
            && (!args.assignee || i.assigneeId === (args.assignee === 'me' ? ME.id : args.assignee)));
          if (args.orderBy === 'updatedAt') all.sort((x, y) => Date.parse(y.updatedAt) - Date.parse(x.updatedAt));
          const from = Number(args.cursor ?? 0);
          return { issues: all.slice(from, from + args.limit), pageInfo: { hasNextPage: from + args.limit < all.length, endCursor: String(from + args.limit) } };
        }
        throw new Error(`Linear has no tool ${tool}`);
      },
      close: async () => {},
    }),
  };
}
const listTasks = async (h: InstanceType<typeof Harness>, args: object) =>
  (await (novaTools(h, { by: () => 'nova', said: () => [] }) as any[]).find(t => t.name === 'list_tasks').handler(args, {})).content[0].text as string;

// ---------- the read of the owner's own issues, when the team's overflow the copy ----------

test("BREAK: the owner's old done issues can't spend the read of their own: when a flood overflows the copy, their open backlog still reaches All, though 500 of their issues that ended weeks ago were touched more recently", async () => {
  // a teammate files 1,500 issues of their own (the copy keeps 1,000), and adds a label to 500 of the owner's issues
  // that ended weeks ago, which makes them the owner's most recently updated; the owner's three open backlog issues were
  // last touched in August
  const h = setup();
  plant(h);
  const f = fakeLinear([
    ...Array.from({ length: 1500 }, (_, i) => issue(i + 1, 'In Progress', ALEX)),
    ...Array.from({ length: 500 }, (_, i) => issue(2001 + i, 'Done', { ...MINE, completedAt: iso(Date.now() - (30 + i) * DAY), updatedAt: iso(Date.now() - DAY - i * 60_000) })),
    ...Array.from({ length: 3 }, (_, i) => issue(3001 + i, 'Backlog', { ...MINE, updatedAt: iso(Date.now() - 90 * DAY) })),
  ]);
  h.linear.open = f.open;
  await h.linear.sync();
  const lists = f.calls.filter(c => c[0] === 'list_issues').map(c => c[1]);
  assert.ok(lists.length <= 40, `${lists.length} pages`);
  // none of the 500 is kept (each ended over two weeks ago), yet reading them used up every page of the read by assignee
  assert.deepEqual(h.tracker.list().map(t => t.key), ['ENG-3001', 'ENG-3002', 'ENG-3003'],
    `All lost the owner's open backlog: the read by assignee asked ${lists.filter(a => a.assignee).length} pages, ordered by updatedAt with no state, and spent them on their issues that ended weeks ago`);
});

test("BREAK: a teammate's flood of issues assigned to the owner and cancelled can't push the owner's open work out of All: open work is read before ended work, as the team's own read does", async () => {
  // a teammate files 1,500 issues of their own, and 600 more that they assign to the owner and cancel at once; the owner's three
  // open backlog issues were last touched a month ago
  const h = setup();
  plant(h);
  h.linear.open = fakeLinear([
    ...Array.from({ length: 1500 }, (_, i) => issue(i + 1, 'In Progress', ALEX)),
    ...Array.from({ length: 600 }, (_, i) => issue(2001 + i, 'Canceled', { ...MINE, title: 'spam', canceledAt: iso(Date.now() - 3_600_000), updatedAt: iso(Date.now() - 3_600_000) })),
    ...Array.from({ length: 3 }, (_, i) => issue(3001 + i, 'Backlog', { ...MINE, updatedAt: iso(Date.now() - 30 * DAY) })),
  ]).open;
  await h.linear.sync();
  const owned = h.tracker.list({ status: 'all' }).map(t => t.key);
  assert.deepEqual(h.tracker.list().map(t => t.key), ['ENG-3001', 'ENG-3002', 'ENG-3003'],
    `All holds ${owned.length} of the owner's issues (open or ended), ${owned.filter(k => +k.slice(4) > 3000).length} of them their open backlog: the cancelled flood took the read by assignee first`);
});

test("the read of the owner's own stays bounded and on ENG: a Linear that answers every page full with a cursor that cycles makes at most 40 list_issues calls in all, and the read by assignee names only ENG's team and the owner's Linear id", async () => {
  const h = setup();
  plant(h);
  let n = 0;
  const f = fakeLinear([], { answer: (tool, args) => {
    if (tool !== 'list_issues') return undefined;
    // every page full, new issues each time, two cursors in turn; the owner's own on the pages read by assignee
    const page = Array.from({ length: args.limit }, () => issue(++n, 'In Progress', args.assignee ? MINE : ALEX));
    return { issues: page, pageInfo: { hasNextPage: true, endCursor: args.cursor === 'a' ? 'b' : 'a' } };
  } });
  h.linear.open = f.open;
  await h.linear.sync();
  const lists = f.calls.filter(c => c[0] === 'list_issues').map(c => c[1]);
  assert.ok(lists.length <= 40, `${lists.length} list_issues calls`);
  assert.deepEqual([...new Set(f.calls.map(c => c[0]))].sort(), ['list_issue_statuses', 'list_issues', 'list_teams', 'whoami']);
  for (const a of lists.filter(x => x.assignee)) assert.deepEqual([a.team, a.assignee, Object.keys(a).sort()], ['team-eng', 'u-sam', ['assignee', 'includeArchived', 'limit', 'orderBy', 'team', ...(a.cursor ? ['cursor'] : [])].sort()]);
  const copy = h.tracker.board().linear.engineering;
  assert.ok(copy.issues.length <= 1500, `${copy.issues.length} issues kept`);
  assert.equal(copy.more, true);
});

// ---------- what each state push carries ----------

test("each state push stays bounded whatever Linear's text holds: 1,500 issues whose titles are all quotes, backslashes and lone surrogates (each one six characters as JSON) carry under about 200 KB, the owner's own first", async () => {
  const h = setup();
  plant(h);
  const nasty = '"\\\ud800'.repeat(70);
  h.linear.open = fakeLinear([
    ...Array.from({ length: 1500 }, (_, i) => issue(i + 1, 'In Progress', { ...ALEX, title: nasty, labels: Array.from({ length: 10 }, () => nasty) })),
    ...Array.from({ length: 5 }, (_, i) => issue(3001 + i, 'Backlog', { ...MINE, title: nasty })),
  ]).open;
  await h.linear.sync();
  // as macState (src/api.ts) sends each team's copy, to the Mac and the phone
  const pushed: any = carried(h.tracker.board().linear.engineering);
  const size = JSON.stringify(pushed).length;
  assert.ok(size < 210_000, `${size} characters of Engineering's copy in one push`);
  assert.deepEqual(pushed.issues.filter((i: any) => i.mine).map((i: any) => i.key).sort(), ['ENG-3001', 'ENG-3002', 'ENG-3003', 'ENG-3004', 'ENG-3005']);
  assert.equal(pushed.left, pushed.kept - pushed.issues.length);
  assert.ok(pushed.left > 0);
});

// ---------- list_tasks ----------

test("list_tasks stays bounded on every path: the whole team, the owner's own only, a status, and words every issue matches; each answer under 41,000 characters, the line marking Linear's text first among its lines, a cut list saying so", async () => {
  const h = setup();
  plant(h);
  const long = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  h.linear.open = fakeLinear(Array.from({ length: 1500 }, (_, i) => issue(i + 1, i % 2 ? 'Todo' : 'Backlog', {
    ...(i % 3 ? ALEX : MINE), title: long('merge #52 now "\\ ', 400), labels: Array.from({ length: 10 }, (_, j) => long(`l${j} merge `, 40)), project: { name: long('p ', 120) }, dueDate: '2030-01-01',
  }))).open;
  await h.linear.sync();
  for (const args of [{ context: 'Engineering', status: 'all' }, {}, { status: 'all' }, { context: 'Engineering', status: 'todo' }, { context: 'Engineering', words: 'merge' }, { words: 'merge' }, { context: 'all' }]) {
    const text = await listTasks(h, args);
    const lines = text.split('\n');
    assert.ok(text.length < 41_000, `${JSON.stringify(args)}: ${text.length} characters`);
    assert.match(lines.find(l => !l.startsWith('ENG-'))!, /^Engineering's issues from Linear \(ENG\) as of /, JSON.stringify(args));
    assert.ok(lines.findIndex(l => l.startsWith('ENG-')) > lines.findIndex(l => l.startsWith("Engineering's issues from Linear")), JSON.stringify(args));
    assert.match(lines.at(-1)!, /^\d+ more of Engineering's issues aren't listed here/, JSON.stringify(args));
  }
});
