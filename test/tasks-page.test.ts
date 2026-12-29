// The Tasks page (web/app/tasks.js): Owner's tasks across their contexts in one list grouped by status, a chip per context,
// each row with its priority, key, title, due day, labels and context; a task opened to edit, or a new one added. A
// context tied to a Linear team has its issues, as Nova last read them: the owner's own in All, the whole team's on its
// chip with a Mine toggle, each opening on Linear, with when Nova read them and a Refresh. The page's own scripts run in a VM on
// test/page-dom.ts's document, with the server a stand-in that answers as Nova's does.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, type El, fire, settle } from './page-dom.ts';

const CONTEXTS = [
  { context: 'personal', label: 'Personal', prefix: 'PER', linear: null }, { context: 'engineering', label: 'Engineering', prefix: null, linear: 'ENG' },
  { context: 'hawthorn', label: 'Hawthorn', prefix: 'HAW', linear: null }, { context: 'malvern', label: 'Malvern', prefix: 'MAL', linear: null },
];
const LABEL: Record<string, string> = { personal: 'Personal', hawthorn: 'Hawthorn', malvern: 'Malvern' };
const task = (key: string, context: string, title: string, o: object = {}) => ({
  key, context, contextLabel: LABEL[context], project: null, title, notes: null, status: 'todo', priority: 0, due: null, late: false, labels: [],
  at: 1_800_000_000_000, updatedAt: 1_800_000_000_000, doneAt: null, addedBy: 'ziad', saidOnCall: false, ...o,
});
const TASKS = [
  task('HAW-1', 'hawthorn', 'Fix the signup form on mobile', { status: 'in_progress', priority: 1, due: '2030-01-10', labels: ['ios', 'forms'], project: 'hawthorn', notes: 'On a real phone.', addedBy: 'nubla', saidOnCall: true }),
  task('PER-2', 'personal', 'Renew the passport', { priority: 2, due: '2026-10-01', late: true }),
  task('HAW-2', 'hawthorn', 'Write the release notes'),
  task('MAL-1', 'malvern', 'Malvern Post: open the PR', { status: 'backlog', priority: 3 }),
  task('PER-1', 'personal', 'Pay the domain', { status: 'done', doneAt: 1_800_000_000_000 }),
  task('HAW-3', 'hawthorn', 'Old idea', { status: 'cancelled', doneAt: 1_800_000_000_000 }),
];
const PROJECTS = [{ key: 'hawthorn', label: 'Hawthorn', context: 'hawthorn' }, { key: 'nova', label: 'nova', context: 'personal' }];

// ---------- Engineering's issues, as Nova read them from Linear (src/linear.ts) ----------
const DAY = 86400_000, AT = Date.now() - 2 * 60_000;
/** Engineering's copy before Nova first read it. */
const NOT_READ = { team: 'ENG', at: null, tried: null, error: null, running: false, account: null, accountLabel: null, me: null, more: false, issues: [] };
const STATE: Record<string, string> = { in_progress: 'In Progress', in_review: 'In Review', testing: 'Ready for Testing', todo: 'Todo', backlog: 'Backlog', done: 'Done', cancelled: 'Canceled' };
const issue = (key: string, status: string, o: object = {}) => ({
  key, title: `Issue ${key}`, status, state: STATE[status], priority: 0, due: null, late: false, labels: [], assignee: null, mine: false, project: null,
  url: `https://linear.app/example/issue/${key}/x`, endedAt: null, ...o,
});
const MINE = { assignee: 'Sam Lee', mine: true }, ALEX = { assignee: 'Alex Kim', mine: false };
const ISSUES = [
  issue('ENG-1', 'in_progress', { ...MINE, priority: 1, due: '2030-01-10', labels: ['Bug', 'iOS'], project: 'Checkout' }),
  issue('ENG-2', 'testing', { ...ALEX, priority: 2, state: 'QA' }),
  issue('ENG-3', 'in_review', MINE),
  issue('ENG-4', 'todo', { ...MINE, due: '2020-01-01', late: true }),
  issue('ENG-5', 'todo', ALEX),
  issue('ENG-7', 'backlog', { ...MINE, priority: 4 }),
  issue('ENG-6', 'backlog', { state: 'Triage' }),
  issue('ENG-8', 'done', { ...MINE, endedAt: Date.now() - 2 * DAY }),
  issue('ENG-10', 'cancelled', { ...ALEX, endedAt: Date.now() - DAY }),
];
/** Engineering's copy as Nova read it two minutes ago, on Work A. */
const COPY = { team: 'ENG', at: AT, tried: AT, error: null, running: false, account: 'work-a', accountLabel: 'Work A', me: 'Sam Lee', more: false, issues: ISSUES };

/**
 * The page with S's tasks; `answer` is the server, by path and body; `storage` is the browser's, kept across a reload
 * when passed again; `linear` is each Linear team's copy, Engineering's not read yet unless given.
 */
function page(answer: (path: string, body: any) => { status: number; body: unknown } = (_p, b) => ({ status: 200, body: b }), storage = new Map<string, string>(), linear: object = { engineering: NOT_READ }) {
  const doc = new Doc();
  (doc as any).removeEventListener = () => {};
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const id of ['tasksN', 'taskChips', 'taskList', 'toasts']) { const e = doc.createElement('div'); e.id = id; doc.body.append(e); }
  const posts: { path: string; body: any }[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, URL, performance, setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }), requestAnimationFrame: () => 0,
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    fetch: async (path: string, o: any = {}) => {
      const body = o.body ? JSON.parse(o.body) : undefined;
      posts.push({ path, body });
      const r = answer(path, body);
      return { ok: r.status < 400, status: r.status, statusText: 'refused', json: async () => r.body };
    },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js');
  runInContext(`'use strict'; var S = null, refreshed = 0; function render() { renderTasks(); } function refresh() { refreshed++; }`, sandbox);
  load('tasks.js');
  const run = (code: string) => runInContext(code, sandbox);
  run(`S = ${JSON.stringify({ tracker: { contexts: CONTEXTS, tasks: TASKS, today: '2026-11-02', linear }, projects: PROJECTS, focus: null })}; render()`);
  return { doc, run, posts, storage, list: doc.getElementById('taskList')!, chips: doc.getElementById('taskChips')! };
}
const text = (e: El | null | undefined) => e?.textContent ?? null;
/** A time as the page writes it (core.js's time()). */
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** A dialog's field by its label: the input, select or textarea in it. */
const field = (dlg: El, label: string) => dlg.querySelectorAll('label.field').find(f => text(f.querySelector('span')) === label)?.querySelector('input, select, textarea') ?? null;

test("the list: by status, each row with its priority, key, title, due day, labels and context; a chip per context with its count; done and cancelled folded; Engineering's issues said to come from Linear", () => {
  const { doc, list, chips } = page();
  assert.equal(text(doc.getElementById('tasksN')), '4', 'the open ones');
  assert.deepEqual(chips.querySelectorAll('button').map(b => [text(b), b.getAttribute('aria-pressed')]), [['All4', 'true'], ['Personal1', 'false'], ['Engineering', 'false'], ['Hawthorn2', 'false'], ['Malvern1', 'false']]);
  assert.deepEqual(list.querySelectorAll('.tgroup-h').map(text), ['In Progress1', 'Todo2', 'Backlog1']);
  const rows = list.querySelectorAll('.tgroup button.trow');
  assert.deepEqual(rows.map(r => text(r.querySelector('.tkey'))), ['HAW-1', 'PER-2', 'HAW-2', 'MAL-1'], "in the server's order");
  const [first, late] = rows;
  assert.deepEqual([first.querySelector('.tprio')!.className, text(first.querySelector('.tprio')), first.querySelector('.tprio')!.getAttribute('aria-label')], ['tprio p1', '!', 'Urgent']);
  assert.deepEqual([text(first.querySelector('.ttitle')), text(first.querySelector('.tdue')), first.querySelectorAll('.tlabel').map(text), first.querySelector('.tctx')!.className, text(first.querySelector('.tctx'))],
    ['Fix the signup form on mobile', 'Due Thu 10 Jan 2030', ['ios', 'forms'], 'tctx cx2', 'Hawthorn · hawthorn']);
  assert.ok(late.classList.contains('late'));
  assert.match(text(late.querySelector('.tdue'))!, /^Due Thu 1 Oct( 2026)?$/);
  assert.deepEqual([late.querySelector('.tprio')!.className, late.querySelectorAll('.tprio i').length, late.querySelector('.tctx')!.className], ['tprio p2', 3, 'tctx cx0']);
  assert.equal(late.querySelector('.tprio')!.getAttribute('aria-label'), 'High');
  // the done and cancelled ones fold under their own header, as every group does
  const ended = list.querySelector('section.tended')!;
  assert.deepEqual([text(ended.querySelector('.fold-btn')), ended.querySelectorAll('button.trow').map(r => text(r.querySelector('.tkey')))], ['Done and cancelled in the last two weeks · 2', ['PER-1', 'HAW-3']]);
  assert.equal(text(list.querySelector('.tlin .tlin-at')), "Engineering's issues come from Linear (ENG). Nova hasn't read them yet.");
  assert.ok(list.querySelector('.tlin')!.querySelectorAll('button').some(b => text(b) === 'Refresh'), 'with a Refresh');
});

test("a chip shows one context, and stays picked; Engineering's chip, before Nova first read Linear, says so; a context with nothing open says so", () => {
  const { list, chips, storage, run } = page();
  const chip = (label: string) => chips.querySelectorAll('button').find(b => text(b)!.startsWith(label))!;
  click(chip('Hawthorn'));
  assert.deepEqual([list.querySelectorAll('.tgroup button.trow').map(r => text(r.querySelector('.tkey'))), storage.get('nova-tasks-ctx'), chip('Hawthorn').getAttribute('aria-pressed')], [['HAW-1', 'HAW-2'], 'hawthorn', 'true']);
  assert.equal(list.querySelector('.tlin'), null, 'the word about Linear is for All and Engineering');
  click(chip('Engineering'));
  assert.deepEqual([list.querySelectorAll('.trow').length, text(list.querySelector('.empty')), text(list.querySelector('.tlin-at'))], [0, "Nova hasn't read Engineering's issues from Linear yet.", 'Not read from Linear yet']);
  run(`S.tracker.tasks = S.tracker.tasks.filter(t => t.context !== 'malvern')`);
  click(chip('Malvern'));
  assert.equal(text(list.querySelector('.empty')), 'Nothing on your plate here. Add a task with New task, or ask Nubla: "add an Acme task: …".');
});

test('New task: in the context picked on the page, with its fields as typed; a refusal shows in the dialog, which stays; once added, it closes and says the key', async () => {
  let refuse = true;
  const { doc, run, posts } = page((path, body) => (refuse ? { status: 400, body: { error: '"x" isn\'t a day: write a due date in full, like 2026-11-05.' } } : { status: 201, body: { ...body, key: 'HAW-4' } }));
  click(doc.getElementById('taskChips')!.querySelectorAll('button').find(b => text(b)!.startsWith('Hawthorn'))!);
  run('openTask(null)');
  const dlg = doc.querySelector('.modal-back form.task-dlg')!;
  assert.equal(text(dlg.querySelector('h3')), 'New task');
  assert.deepEqual([field(dlg, 'Context')!.value, field(dlg, 'Status')!.value, field(dlg, 'Priority')!.value, dlg.querySelectorAll('label.field').find(f => text(f.querySelector('span')) === 'Project')!.hidden], ['hawthorn', 'todo', '0', false]);
  assert.deepEqual(field(dlg, 'Project')!.querySelectorAll('option').map(o => o.value), ['', 'hawthorn'], "only the context's own projects");
  field(dlg, 'Title')!.value = 'Fix the signup form'; field(dlg, 'Priority')!.value = '2'; field(dlg, 'Due')!.value = '2026-11-05';
  field(dlg, 'Labels')!.value = 'ios, forms'; field(dlg, 'Notes')!.value = 'On a real phone.';
  fire(dlg, 'submit'); await settle();
  assert.deepEqual(posts.at(-1), { path: '/api/tracker', body: { context: 'hawthorn', title: 'Fix the signup form', status: 'todo', priority: 2, due: '2026-11-05', labels: ['ios', ' forms'], notes: 'On a real phone.', project: null } });
  assert.deepEqual([text(dlg.querySelector('.task-err')), !!doc.querySelector('.modal-back'), dlg.querySelectorAll('button').find(b => text(b) === 'Add task')!.disabled], ['"x" isn\'t a day: write a due date in full, like 2026-11-05.', true, false], 'refused: it says why and stays');
  refuse = false;
  fire(dlg, 'submit'); await settle();
  assert.deepEqual([doc.querySelector('.modal-back'), text(doc.getElementById('toasts')!.querySelector('b')), run('refreshed')], [null, 'Added HAW-4', 1]);
  // a context without projects has no project to pick
  run('openTask(null)');
  const again = doc.querySelector('.modal-back form.task-dlg')!, ctx = field(again, 'Context')!;
  ctx.value = 'malvern'; ctx.onchange();
  assert.equal(again.querySelectorAll('label.field').find(f => text(f.querySelector('span')) === 'Project')!.hidden, true);
  run('openTask(null)');
  assert.equal(doc.querySelectorAll('.modal-back').length, 1, 'one dialog at a time');
  click(again.querySelectorAll('button').find(b => text(b) === 'Cancel')!);
  assert.equal(doc.querySelector('.modal-back'), null);
});

test('a task opened: its fields filled in, who added it and from where, the change posted to its key; a task no longer shown says so', async () => {
  const { doc, run, posts } = page((path, body) => ({ status: 200, body: { ...body, key: 'HAW-1' } }));
  click(doc.getElementById('taskList')!.querySelectorAll('button.trow')[0]);
  const dlg = doc.querySelector('.modal-back form.task-dlg')!;
  assert.deepEqual([text(dlg.querySelector('h3')), field(dlg, 'Context'), field(dlg, 'Title')!.value, field(dlg, 'Status')!.value, field(dlg, 'Priority')!.value, field(dlg, 'Due')!.value, field(dlg, 'Labels')!.value, field(dlg, 'Notes')!.value, field(dlg, 'Project')!.value],
    ['HAW-1', null, 'Fix the signup form on mobile', 'in_progress', '1', '2030-01-10', 'ios, forms', 'On a real phone.', 'hawthorn']);
  assert.match(text(dlg.querySelector('p.tby'))!, /^Added by Nubla, from a call · /);
  field(dlg, 'Status')!.value = 'done'; field(dlg, 'Due')!.value = '';
  fire(dlg, 'submit'); await settle();
  assert.deepEqual(posts.at(-1), { path: '/api/tracker/HAW-1', body: { title: 'Fix the signup form on mobile', status: 'done', priority: 1, due: null, labels: ['ios', ' forms'], notes: 'On a real phone.', project: 'hawthorn' } });
  assert.deepEqual([doc.querySelector('.modal-back'), text(doc.getElementById('toasts')!.querySelector('b'))], [null, 'HAW-1 saved']);
  run("openTask('HAW-99')");
  assert.deepEqual([doc.querySelector('.modal-back'), text(doc.getElementById('toasts')!.querySelectorAll('b').at(-1))], [null, 'HAW-99 is gone']);
});

// ---------- every group folds, and stays as he left it ----------
/** A group as he sees it: its title, whether it is open, its rows shown or not, its count, and the dots on its header. */
function fold(section: El) {
  const b = section.querySelector('.fold-btn')!, body = section.querySelector('.fold-b')!, dots = b.querySelector('.fold-dots')!;
  return [text(b.querySelector('.fold-t')), b.getAttribute('aria-expanded'), !body.hidden, text(b.querySelector('.n')), dots.hidden ? [] : dots.querySelectorAll('.fold-dot').map(d => d.getAttribute('aria-label'))];
}
const groups = (list: El) => [...list.querySelectorAll('section.tgroup'), ...list.querySelectorAll('section.tended')];

test('Tasks: Backlog and the done and cancelled ones folded by default, the other groups open; each folds by its header, and stays as he left it after a reload', () => {
  const { list, storage, run } = page();
  assert.deepEqual(groups(list).map(fold), [
    ['In Progress', 'true', true, '1', []],
    ['Todo', 'true', true, '2', []],
    ['Backlog', 'false', false, '1', []],
    ['Done and cancelled in the last two weeks', 'false', false, '2', []],
  ]);
  // a group's header is a button that names the rows it opens; each group's mark stays in it
  const todo = groups(list)[1], b = todo.querySelector('.fold-btn')!;
  assert.deepEqual([b.tagName, b.type, b.getAttribute('aria-controls')], ['BUTTON', 'button', todo.querySelector('.fold-b')!.id]);
  assert.ok(b.querySelector('.tstat.todo'), 'its status mark');
  // folded rows are still there, out of sight
  assert.deepEqual(groups(list)[2].querySelectorAll('button.trow').map(r => text(r.querySelector('.tkey'))), ['MAL-1']);

  // Todo folded, Backlog and the ended ones opened: kept on this browser
  click(b);
  click(groups(list)[2].querySelector('.fold-btn')!);
  click(groups(list)[3].querySelector('.fold-btn')!);
  assert.deepEqual(groups(list).map(g => fold(g).slice(1, 3)), [['true', true], ['false', false], ['true', true], ['true', true]]);
  assert.deepEqual(['in_progress', 'todo', 'backlog', 'ended'].map(k => storage.get(`nova-fold:tasks:${k}`)), [undefined, 'false', 'true', 'true']);
  // drawn again with a new task, they stay as he left them
  run(`S = { ...S, tracker: { ...S.tracker, tasks: [...S.tracker.tasks, { ...S.tracker.tasks[2], key: 'HAW-9', title: 'One more' }] } }; render()`);
  assert.deepEqual(groups(list).map(g => fold(g).slice(1, 4)), [['true', true, '1'], ['false', false, '3'], ['true', true, '1'], ['true', true, '2']]);

  // a reload: a new page on the same browser
  const again = page(undefined, storage);
  assert.deepEqual(groups(again.list).map(g => fold(g).slice(0, 3)), [['In Progress', 'true', true], ['Todo', 'false', false], ['Backlog', 'true', true], ['Done and cancelled in the last two weeks', 'true', true]]);
  // In Progress folds too, and that is kept
  click(groups(again.list)[0].querySelector('.fold-btn')!);
  assert.equal(page(undefined, storage).list.querySelector('section.tgroup .fold-btn')!.getAttribute('aria-expanded'), 'false');
});

test('a folded group shows its count, and a dot when a task in it is late; a context chip keeps the folds as they are', () => {
  const { list, chips } = page();
  const todo = () => groups(list).find(g => fold(g)[0] === 'Todo')!;
  assert.deepEqual(fold(todo()), ['Todo', 'true', true, '2', []], 'open: the late row says so itself');
  click(todo().querySelector('.fold-btn')!);
  assert.deepEqual(fold(todo()), ['Todo', 'false', false, '2', ['needs you']], 'folded: PER-2 is late');
  assert.equal(todo().querySelector('.fold-dot')!.title, 'Something in here needs you');
  // on Personal's chip Todo holds PER-2 alone, folded as he left it, with its dot
  click(chips.querySelectorAll('button').find(b => text(b)!.startsWith('Personal'))!);
  assert.deepEqual(fold(todo()), ['Todo', 'false', false, '1', ['needs you']]);
  // Hawthorn's Todo has nothing late: folded, with no dot
  click(chips.querySelectorAll('button').find(b => text(b)!.startsWith('Hawthorn'))!);
  assert.deepEqual(fold(todo()), ['Todo', 'false', false, '1', []]);
});

// ---------- Engineering's issues, from Linear ----------

const chipOf = (chips: El, label: string) => chips.querySelectorAll('button').find(b => text(b)!.startsWith(label))!;
const keysOf = (e: El) => e.querySelectorAll('.trow').map(r => text(r.querySelector('.tkey')));
const refreshOf = (list: El) => list.querySelectorAll('.tlin button').find(b => text(b) === 'Refresh')!;

test("Engineering's chip: ENG's issues as Nova read them from Linear, by status with the same folds; each row its priority, key, title, due day, Linear's own state name when it isn't the group's, labels, who it is assigned to ('you' for the owner's), project and Engineering's tag; it opens the issue on Linear in a new tab", () => {
  const { list, chips, doc } = page(undefined, undefined, { engineering: COPY });
  click(chipOf(chips, 'Engineering'));
  assert.deepEqual(groups(list).map(g => fold(g).slice(0, 4)), [
    ['In Progress', 'true', true, '1'], ['In Review', 'true', true, '1'], ['Ready for Testing', 'true', true, '1'], ['Todo', 'true', true, '2'], ['Backlog', 'false', false, '2'],
    ['Done and cancelled in the last two weeks', 'false', false, '2'],
  ], 'the same folds, Backlog and the ended ones folded');
  const rows = list.querySelectorAll('a.trow');
  assert.deepEqual(rows.map(r => text(r.querySelector('.tkey'))), ['ENG-1', 'ENG-3', 'ENG-2', 'ENG-4', 'ENG-5', 'ENG-7', 'ENG-6', 'ENG-8', 'ENG-10'], "group by group, each in the server's order");
  const row = (key: string) => rows.find(r => text(r.querySelector('.tkey')) === key)!;
  const [one, two] = [row('ENG-1'), row('ENG-2')];
  assert.deepEqual([one.href, one.target, one.rel, one.title], ['https://linear.app/example/issue/ENG-1/x', '_blank', 'noopener', 'Open ENG-1 in Linear']);
  assert.deepEqual([one.querySelector('.tprio')!.className, text(one.querySelector('.ttitle')), text(one.querySelector('.tdue')), one.querySelectorAll('.tlabel').map(text), text(one.querySelector('.twho')), one.querySelector('.tctx')!.className, text(one.querySelector('.tctx'))],
    ['tprio p1', 'Issue ENG-1', 'Due Thu 10 Jan 2030', ['Bug', 'iOS'], 'you', 'tctx cx1', 'Engineering · Checkout']);
  assert.equal(one.querySelector('.tstate'), null, "In Progress is the group's own name");
  assert.deepEqual([text(two.querySelector('.tstate')), text(two.querySelector('.twho')), two.querySelector('.tprio')!.className], ['QA', 'Alex Kim', 'tprio p2']);
  assert.deepEqual([text(row('ENG-6').querySelector('.tstate')), text(row('ENG-6').querySelector('.twho'))], ['Triage', 'Unassigned']);
  assert.equal(row('ENG-10').querySelector('.tstate'), null, 'Canceled is Cancelled');
  assert.ok(row('ENG-4').classList.contains('late'), 'red once late');
  // a row opens Linear, never the task dialog
  click(one);
  assert.equal(doc.querySelector('.modal-back'), null);
  // All counts the owner's own, Engineering its team's open ones
  assert.deepEqual(chips.querySelectorAll('button').map(b => text(b)), ['All8', 'Personal1', 'Engineering7', 'Hawthorn2', 'Malvern1']);
  // its line: Mine, as of when, Refresh
  const line = list.querySelector('.tlin')!;
  assert.deepEqual([text(line.querySelector('button.tmine')), text(line.querySelector('.tlin-at')), refreshOf(list).disabled], ['Mine', `From Linear (ENG) as of ${time(AT)}.`, false]);
  assert.equal(list.querySelector('.tlin-err'), null);
});

test("what waits to be tested is a group of its own, Ready for Testing, apart from what is In Progress: after In Review, with its own mark, in All and on Engineering's chip", () => {
  // Engineering's states as its Linear has them: In Progress, and Ready for Testing, where most of its started issues wait
  const issues = [issue('ENG-30', 'in_progress', MINE), issue('ENG-31', 'testing', MINE), issue('ENG-32', 'testing', ALEX), issue('ENG-33', 'testing', { ...MINE, state: 'QA' }), issue('ENG-34', 'in_review', ALEX)];
  const { list, chips, doc, run } = page(undefined, undefined, { engineering: { ...COPY, issues } });
  const named = (name: string) => groups(list).find(g => fold(g)[0] === name);
  // All: the owner's own, under way apart from waiting to be tested
  assert.deepEqual(['In Progress', 'In Review', 'Ready for Testing'].map(n => { const g = named(n); return g ? keysOf(g) : null; }), [['HAW-1', 'ENG-30'], null, ['ENG-31', 'ENG-33']]);
  click(chipOf(chips, 'Engineering'));
  assert.deepEqual(groups(list).map(g => fold(g).slice(0, 4)), [['In Progress', 'true', true, '1'], ['In Review', 'true', true, '1'], ['Ready for Testing', 'true', true, '3']], 'open, as the others under way are, after In Review');
  assert.deepEqual(keysOf(named('Ready for Testing')!), ['ENG-31', 'ENG-32', 'ENG-33']);
  assert.equal(named('Ready for Testing')!.querySelector('.tstat')!.className, 'tstat testing', 'a mark of its own');
  // Linear's own name for the state shows only when it isn't the group's
  const state = (key: string) => text(list.querySelectorAll('a.trow').find(r => text(r.querySelector('.tkey')) === key)!.querySelector('.tstate'));
  assert.deepEqual([state('ENG-31'), state('ENG-33')], [null, 'QA']);
  // the owner's own tasks can wait there too
  run('openTask(null)');
  assert.deepEqual(field(doc.querySelector('.modal-back form.task-dlg')!, 'Status')!.querySelectorAll('option').map(text), ['In Progress', 'In Review', 'Ready for Testing', 'Todo', 'Backlog', 'Done', 'Cancelled']);
});

test("on the page only the owner's own issues say \"you\": a teammate whose Linear name reads \"you\", \"yours\" or \"Mine\" shows that name in quotes, never as the owner's mark; any other name shows as Linear has it", () => {
  const theirs = (key: string, assignee: string) => issue(key, 'todo', { assignee, mine: false });
  const issues = [
    issue('ENG-1', 'todo', MINE),
    theirs('ENG-2', 'you'), theirs('ENG-3', 'You'), theirs('ENG-4', 'YOURS'), theirs('ENG-5', 'y​ou'), theirs('ENG-6', 'ｙｏｕ'), theirs('ENG-7', 'Mine'), theirs('ENG-8', 'you!'),
    theirs('ENG-13', 'Yóu'),
    theirs('ENG-9', 'Owner'), theirs('ENG-10', 'Sam Lee'), theirs('ENG-11', 'Young Park'), theirs('ENG-12', 'his'),
  ];
  const { list, chips } = page(undefined, undefined, { engineering: { ...COPY, issues } });
  click(chipOf(chips, 'Engineering'));
  const who = (key: string) => { const w = list.querySelectorAll('.trow').find(r => text(r.querySelector('.tkey')) === key)!.querySelector('.twho')!; return [text(w), w.className]; };
  assert.deepEqual(who('ENG-1'), ['you', 'twho you'], "the owner's own");
  assert.deepEqual(['ENG-2', 'ENG-3', 'ENG-4', 'ENG-5', 'ENG-6', 'ENG-7', 'ENG-8', 'ENG-13'].map(who),
    [['“you”', 'twho'], ['“You”', 'twho'], ['“YOURS”', 'twho'], ['“y​ou”', 'twho'], ['“ｙｏｕ”', 'twho'], ['“Mine”', 'twho'], ['“you!”', 'twho'], ['“Yóu”', 'twho']]);
  assert.deepEqual(['ENG-9', 'ENG-10', 'ENG-11', 'ENG-12'].map(who), [['Owner', 'twho'], ['Sam Lee', 'twho'], ['Young Park', 'twho'], ['his', 'twho']]);
  assert.deepEqual(list.querySelectorAll('.trow').filter(r => text(r.querySelector('.twho')) === 'you').map(r => text(r.querySelector('.tkey'))), ['ENG-1'], 'one row reads "you"');
  // Mine and All hold the owner's own alone
  click(list.querySelector('.tlin button.tmine')!);
  assert.deepEqual(keysOf(list), ['ENG-1']);
});

test("Mine narrows Engineering's chip to the owner's issues, and stays as they left it on this device, as the chip does; with nothing of theirs open it says so", () => {
  const p = page(undefined, undefined, { engineering: COPY });
  click(chipOf(p.chips, 'Engineering'));
  const mine = () => p.list.querySelector('.tlin button.tmine')!;
  assert.equal(mine().getAttribute('aria-pressed'), 'false');
  click(mine());
  assert.deepEqual([mine().getAttribute('aria-pressed'), p.storage.get('nova-tasks-mine')], ['true', '1']);
  assert.deepEqual(keysOf(p.list), ['ENG-1', 'ENG-3', 'ENG-4', 'ENG-7', 'ENG-8']);
  assert.equal(text(chipOf(p.chips, 'Engineering')), 'Engineering4', 'its count is what it shows');
  // a reload: the same browser
  const again = page(undefined, p.storage, { engineering: COPY });
  assert.deepEqual([keysOf(again.list).length, again.list.querySelector('.tlin button.tmine')!.getAttribute('aria-pressed')], [5, 'true']);
  again.run('S.tracker.linear.engineering.issues = S.tracker.linear.engineering.issues.filter(i => !i.mine); render()');
  assert.equal(text(again.list.querySelector('.empty')), "None of ENG's open issues are yours.");
  click(again.list.querySelector('.tlin button.tmine')!);
  assert.deepEqual(keysOf(again.list), ['ENG-2', 'ENG-5', 'ENG-6', 'ENG-10'], 'off again: the whole team');
  again.run("S.tracker.linear.engineering.issues = S.tracker.linear.engineering.issues.filter(i => i.status === 'cancelled'); render()");
  assert.equal(text(again.list.querySelector('.empty')), 'No open issues in ENG.');
});

test("All is the owner's own list: their tasks and the ENG issues assigned to them, in one order, counted alone; under it, when Nova read Linear, and Refresh, which asks it to read again and then waits 30 seconds", async () => {
  const p = page(() => ({ status: 200, body: { started: true, running: true } }), undefined, { engineering: COPY });
  assert.equal(text(p.doc.getElementById('tasksN')), '8');
  assert.deepEqual(groups(p.list).map(g => [fold(g)[0], keysOf(g)]), [
    ['In Progress', ['ENG-1', 'HAW-1']], ['In Review', ['ENG-3']], ['Todo', ['PER-2', 'ENG-4', 'HAW-2']], ['Backlog', ['MAL-1', 'ENG-7']], ['Done and cancelled in the last two weeks', ['ENG-8', 'PER-1', 'HAW-3']],
  ], "status, then urgent first, the soonest due, then by key, as Nova's lists are");
  const yours = p.list.querySelectorAll('a.trow');
  assert.deepEqual([yours.length, yours.every(r => text(r.querySelector('.twho')) === 'you')], [5, true]);
  // the owner's task still opens to edit
  click(p.list.querySelectorAll('button.trow').find(r => text(r.querySelector('.tkey')) === 'HAW-1')!);
  assert.equal(text(p.doc.querySelector('.modal-back form.task-dlg h3')), 'HAW-1');
  click(p.doc.querySelector('.modal-back form.task-dlg')!.querySelectorAll('button').find(b => text(b) === 'Cancel')!);
  const line = p.list.querySelector('.tlin')!;
  assert.equal(text(line.querySelector('.tlin-at')), `Engineering's issues from Linear (ENG) as of ${time(AT)}: yours only here.`);
  assert.equal(line.querySelector('.tmine'), null, "All is the owner's own already");
  click(refreshOf(p.list));
  await settle();
  const asks = () => p.posts.filter(x => x.path === '/api/tracker/linear/refresh');
  assert.deepEqual(asks(), [{ path: '/api/tracker/linear/refresh', body: { why: 'press' } }]);
  assert.equal(refreshOf(p.list).disabled, true, 'it waits 30 seconds, as Nova does');
  click(refreshOf(p.list));
  await settle();
  assert.equal(asks().length, 1, 'pressed again meanwhile: nothing more is asked');
  // Nova says it read Linear moments ago: the page says so
  const q = page(() => ({ status: 429, body: { error: 'Nova read Linear 4 s ago: refresh again in 26 s.' } }), undefined, { engineering: COPY });
  click(refreshOf(q.list));
  await settle();
  assert.deepEqual([text(q.doc.getElementById('toasts')!.querySelector('b')), text(q.doc.getElementById('toasts')!.querySelector('.toast div span'))], ["Linear wasn't read again", 'Nova read Linear 4 s ago: refresh again in 26 s.']);
});

test("a read under way, a copy not read yet and a read that didn't work: each says so, and the last copy stays, with why", () => {
  const p = page(undefined, undefined, { engineering: { ...NOT_READ, running: true } });
  click(chipOf(p.chips, 'Engineering'));
  assert.deepEqual([text(p.list.querySelector('.tlin-at')), text(p.list.querySelector('.empty')), refreshOf(p.list).disabled], ['Reading Linear…', "Reading Engineering's issues from Linear…", true]);
  assert.equal(text(chipOf(p.chips, 'Engineering')), 'Engineering', 'no count before a copy');
  const set = (copy: object) => p.run(`S = { ...S, tracker: { ...S.tracker, linear: { engineering: ${JSON.stringify(copy)} } } }; render()`);
  const nowhere = "Linear isn't connected on Work A or Work B, Engineering's accounts: sign in to Linear on Work A, in Settings → Connectors.";
  set({ ...NOT_READ, tried: AT, error: nowhere });
  assert.deepEqual([text(p.list.querySelector('.tlin-err')), text(p.list.querySelector('.empty')), refreshOf(p.list).disabled], [`Couldn't read Linear: ${nowhere}`, "Nova hasn't read Engineering's issues from Linear yet.", false]);
  const tried = AT + 60_000;
  set({ ...COPY, tried, error: 'Linear on Work A failed: Linear answered 503' });
  assert.equal(p.list.querySelectorAll('a.trow').length, 9, 'the last copy stays');
  assert.deepEqual([text(p.list.querySelector('.tlin-at')), text(p.list.querySelector('.tlin-err'))], [`From Linear (ENG) as of ${time(AT)}.`, `The last read, at ${time(tried)}, didn't work: Linear on Work A failed: Linear answered 503`]);
  set({ ...COPY, running: true });
  assert.deepEqual([text(p.list.querySelector('.tlin-at')), refreshOf(p.list).disabled], [`From Linear (ENG) as of ${time(AT)}. Reading it again…`, true]);
  click(chipOf(p.chips, 'All'));
  set({ ...COPY, tried, error: 'Linear on Work A failed: Linear answered 503', more: true });
  assert.deepEqual([text(p.list.querySelector('.tlin-at')), text(p.list.querySelector('.tlin-err'))], [`Engineering's issues from Linear (ENG) as of ${time(AT)}: yours only here. Linear holds more than the 9 shown here.`, `The last read, at ${time(tried)}, didn't work: Linear on Work A failed: Linear answered 503`]);
  // a push that carries fewer than the copy holds says so too
  set({ ...COPY, issues: ISSUES.slice(0, 4), kept: 9, left: 5 });
  assert.equal(text(p.list.querySelector('.tlin-at')), `Engineering's issues from Linear (ENG) as of ${time(AT)}: yours only here. Linear holds more than the 4 shown here.`);
});

test('Tasks opening asks Nova to read Linear when its copy is over a minute old or not read yet, once; a fresh copy, or a read under way, asks nothing; opened before the state came, it asks once the state does', async () => {
  const asks = (p: ReturnType<typeof page>) => p.posts.filter(x => x.path === '/api/tracker/linear/refresh');
  const old = page(undefined, undefined, { engineering: COPY });
  old.run('tasksOpened()');
  old.run('render()');
  await settle();
  assert.deepEqual(asks(old), [{ path: '/api/tracker/linear/refresh', body: { why: 'open' } }], 'two minutes old: once');
  const none = page(undefined, undefined, { engineering: NOT_READ });
  none.run('tasksOpened()');
  await settle();
  assert.equal(asks(none).length, 1, 'not read yet');
  for (const copy of [{ ...COPY, at: Date.now() }, { ...NOT_READ, running: true }]) {
    const p = page(undefined, undefined, { engineering: copy });
    p.run('tasksOpened()');
    await settle();
    assert.equal(asks(p).length, 0, JSON.stringify(copy).slice(0, 60));
  }
  const early = page(undefined, undefined, { engineering: COPY });
  early.run('const had = S; S = null; tasksOpened(); S = had; render()');
  await settle();
  assert.equal(asks(early).length, 1);
  // a context of the owner's own only: nothing to ask
  const mine = page(undefined, undefined, {});
  mine.run('tasksOpened()');
  await settle();
  assert.equal(asks(mine).length, 0);
});

test("Linear's text on the page is text: HTML in a title, a label, a name, a project or a state shows as written and makes no element; only https://linear.app/ links open; a thousand issues draw at once", () => {
  const evil = { title: '<img src=x onerror=alert(1)>', labels: ['<script>alert(1)</script>'], assignee: '<b onmouseover=alert(1)>Alex</b>', project: '"><svg onload=alert(1)>', state: '<i>QA</i>' };
  const issues = [
    issue('ENG-1', 'todo', { ...evil, url: 'javascript:alert(1)' }),
    issue('ENG-2', 'todo', { url: 'https://linear.app.evil.example/x' }),
    issue('ENG-3', 'todo', { url: 'http://linear.app/example/issue/ENG-3' }),
    issue('ENG-4', 'todo', { url: '//linear.app/example/issue/ENG-4' }),
    issue('ENG-5', 'todo', { url: null }),
    issue('ENG-6', 'todo'),
  ];
  const p = page(undefined, undefined, { engineering: { ...COPY, issues } });
  click(chipOf(p.chips, 'Engineering'));
  const rows = p.list.querySelectorAll('.trow');
  assert.deepEqual(rows.map(r => [text(r.querySelector('.tkey')), r.tagName, r.href ?? null]), [
    ['ENG-1', 'DIV', null], ['ENG-2', 'DIV', null], ['ENG-3', 'DIV', null], ['ENG-4', 'DIV', null], ['ENG-5', 'DIV', null], ['ENG-6', 'A', 'https://linear.app/example/issue/ENG-6/x'],
  ], 'no link but to https://linear.app/');
  const one = rows[0];
  assert.deepEqual([text(one.querySelector('.ttitle')), text(one.querySelector('.tlabel')), text(one.querySelector('.twho')), text(one.querySelector('.tctx')), text(one.querySelector('.tstate'))],
    [evil.title, evil.labels[0], evil.assignee, `Engineering · ${evil.project}`, evil.state], 'shown as written');
  for (const sel of ['.ttitle', '.tlabel', '.twho', '.tstate', '.tctx span']) assert.ok(one.querySelector(sel)!.childNodes.every((n: any) => n.nodeType === 3), `${sel} holds text only`);
  assert.equal(p.list.querySelectorAll('img, script, b, svg').filter(e => !e.classList.contains('ic')).length, 0, 'no element made from the text: only the page\'s own icons');
  const every = (e: El): El[] => e.children.flatMap(c => [c, ...every(c)]);
  assert.ok(!every(p.list).some(e => [...e.attrs.keys()].some(k => /^on/i.test(k))), 'and no handler');
  // a thousand issues, each with a long title and ten labels
  const many = Array.from({ length: 1000 }, (_, n) => issue(`ENG-${n + 1}`, ['in_progress', 'todo', 'backlog'][n % 3], { title: 'x'.repeat(200), labels: Array.from({ length: 10 }, (_, i) => `label ${i}`) }));
  const t0 = performance.now();
  p.run(`S.tracker.linear.engineering.issues = ${JSON.stringify(many)}; render()`);
  assert.equal(p.list.querySelectorAll('.trow').length, 1000);
  assert.ok(performance.now() - t0 < 3000, `drawn in ${Math.round(performance.now() - t0)} ms`);
});
