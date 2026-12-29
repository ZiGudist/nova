// Part 5b: Tasks, everything on the owner's plate across their contexts: their tasks in Nova's own tracker (src/tracker.ts),
// and a Linear team's, which are its Linear issues as Nova last read them from Linear (src/linear.ts). One list grouped by
// status, a chip per context, and on each row its priority, key, title, due day (red once late), labels and context.
// All is the owner's own list: their tasks and the Linear issues assigned to them. A Linear team's chip shows the whole
// team's, with a Mine toggle, when Nova read them and a Refresh. A task of theirs opens to edit it; New task, or C on this
// page, adds one. An issue opens on Linear, in a new tab, and is changed there. Nova and Nubla read the same list.
'use strict';
const TASK_STATUS = { in_progress: 'In Progress', in_review: 'In Review', testing: 'Ready for Testing', todo: 'Todo', backlog: 'Backlog', done: 'Done', cancelled: 'Cancelled' };
const TASK_OPEN = ['in_progress', 'in_review', 'testing', 'todo', 'backlog'];
const TASK_PRIORITY = ['No priority', 'Urgent', 'High', 'Medium', 'Low'];
const TASK_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Which context the list shows: 'all', or a context's key. Each group folds as the owner left it (foldSection, in core.js). */
let taskCtx = store.get('nova-tasks-ctx') || 'all';
/** On a Linear team's chip, only the issues assigned to you: kept on this device, as the chip is. */
let taskMine = store.get('nova-tasks-mine') === '1';
/** When Refresh was last pressed here. It then waits as long as Nova does (LIN_WAIT); Nova refuses sooner ones anyway. */
let linPressed = 0;
const LIN_WAIT = 30_000;
/** Tasks has just opened: Nova is asked to read Linear again once the state is here, if its copy is over a minute old. */
let linOpening = false;

/** A list's order, as Nova's lists have it: by status, then urgent first, then the soonest due, then by key (ENG-9 before ENG-10). */
const TASK_ORDER = { in_progress: 0, in_review: 1, testing: 2, todo: 3, backlog: 4, done: 5, cancelled: 6 };
const taskRank = p => (p === 0 ? 5 : p);
const byTaskPlace = (a, b) => (TASK_ORDER[a.status] ?? 9) - (TASK_ORDER[b.status] ?? 9) || taskRank(a.priority) - taskRank(b.priority)
  || (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.key.localeCompare(b.key, 'en', { numeric: true });

/** A due day as the owner reads it: "today", "tomorrow", or "Thu 5 Nov", with its year when not this one. */
function dueWords(due, now = new Date()) {
  const [y, m, d] = due.split('-').map(Number), day = new Date(y, m - 1, d);
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (same(day, now)) return 'today';
  if (same(day, tomorrow)) return 'tomorrow';
  const words = `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day.getDay()]} ${d} ${TASK_MONTHS[m - 1]}`;
  return y === now.getFullYear() ? words : `${words} ${y}`;
}
/** A task's priority as a small mark: Urgent's "!", three bars for the rest, as many filled as it is high. */
function prioMark(p) {
  if (!TASK_PRIORITY[p]) p = 0;
  const s = el('span', `tprio p${p}`);
  s.setAttribute('role', 'img'); s.setAttribute('aria-label', TASK_PRIORITY[p]); s.title = TASK_PRIORITY[p];
  if (p === 1) s.textContent = '!';
  else for (let i = 0; i < 3; i++) s.append(el('i'));
  return s;
}
/** A status's mark: a dashed ring for Backlog, a ring for Todo, filling as it gets on (nearly full, and green, for Ready for Testing). */
const statusMark = s => { const m = el('span', `tstat ${s}`); m.setAttribute('aria-hidden', 'true'); return m; };
/** Each context keeps its colour, by its place in the list. */
const ctxClass = (T, context) => `cx${Math.max(0, T.contexts.findIndex(c => c.context === context)) % 6}`;

// ---------- a Linear team's issues, as Nova read them ----------
/** A Linear team's copy: its issues, when Nova read them, and how its last read went. */
const linCopy = (T, c) => T.linear?.[c.context] ?? null;
/** A team's issues as rows of the list: your own, or every one; each knows its context, as a task does. */
const linItems = (T, c, mine) => (linCopy(T, c)?.issues ?? []).filter(i => !mine || i.mine).map(i => ({ ...i, context: c.context, contextLabel: c.label, linear: true }));
/** Whether Linear's name for a state is its group's own ("To Do" is Todo, "Canceled" Cancelled). */
const linSame = (state, status) => { const flat = s => String(s).toLowerCase().replace(/[^a-z]/g, '').replace('canceled', 'cancelled'); return flat(state) === flat(TASK_STATUS[status] ?? ''); };
/**
 * The page's words for the owner ("you" on their rows, "yours", Mine). A teammate whose Linear name reads as one of them,
 * whatever its case, spacing, width, accents or marks, shows that name in quotes: only the owner's own rows say "you".
 */
const LIN_OWNER_WORDS = ['you', 'yours', 'mine'];
const linWho = name => (LIN_OWNER_WORDS.includes(String(name).normalize('NFKD').toLowerCase().replace(/[^\p{L}]/gu, '')) ? `“${name}”` : name);
/** Only Linear's own pages are links. */
const linLink = url => typeof url === 'string' && /^https:\/\/linear\.app\//.test(url);

function renderTasks() {
  const T = S?.tracker;
  if (!T) return;
  if (linOpening) tasksAsk(T);
  const held = Date.now() - linPressed < LIN_WAIT;
  once('tasks', [T, taskCtx, taskMine, held], () => drawTasks(T, held));
}
function drawTasks(T, held) {
  if (taskCtx !== 'all' && !T.contexts.some(c => c.context === taskCtx)) taskCtx = 'all';
  const isOpen = t => TASK_OPEN.includes(t.status), teams = T.contexts.filter(c => c.linear);
  // your own: your tasks, and every Linear team's issues assigned to you
  const yours = teams.flatMap(c => linItems(T, c, true));
  const own = T.tasks.filter(isOpen).length + yours.filter(isOpen).length;
  $('tasksN').textContent = own ? String(own) : '';
  const chip = (key, label, n) => {
    const b = el('button', 'chip'); b.type = 'button'; b.setAttribute('aria-pressed', String(taskCtx === key));
    b.append(document.createTextNode(label)); if (n != null) b.append(el('span', 'n', String(n)));
    b.onclick = () => { taskCtx = key; store.set('nova-tasks-ctx', key); render(); };
    return b;
  };
  // a team's chip counts what it shows, once Nova has read it
  const count = c => (c.linear ? (linCopy(T, c)?.at ? linItems(T, c, taskMine).filter(isOpen).length : null) : T.tasks.filter(t => t.context === c.context && isOpen(t)).length);
  $('taskChips').replaceChildren(chip('all', 'All', own), ...T.contexts.map(c => chip(c.context, c.label, count(c))));
  const sel = T.contexts.find(c => c.context === taskCtx);
  const shown = !sel ? [...T.tasks, ...yours] : sel.linear ? linItems(T, sel, taskMine) : T.tasks.filter(t => t.context === sel.context);
  // your tasks and your issues share each group, in one order
  const mixed = !sel && yours.length > 0;
  const rows = list => (mixed ? [...list].sort(byTaskPlace) : list).map(t => (t.linear ? linRow(T, t) : taskRow(T, t)));
  const parts = [];
  if (sel?.linear) parts.push(linBar(T, sel, held, false));
  // each status folds; Backlog is later work, so it starts folded, and a late task shows on its folded header
  for (const s of TASK_OPEN) {
    const inIt = shown.filter(t => t.status === s);
    if (!inIt.length) continue;
    parts.push(foldSection('tasks:' + s, TASK_STATUS[s], inIt.length, rows(inIt),
      { open: s !== 'backlog', cls: 'tgroup', head: 'tgroup-h', lead: statusMark(s), needs: inIt.some(t => t.late) }));
  }
  if (!shown.some(isOpen)) {
    if (sel?.linear) {
      const L = linCopy(T, sel);
      parts.push(empty(!L?.at ? (L?.running ? `Reading ${sel.label}'s issues from Linear…` : `Nova hasn't read ${sel.label}'s issues from Linear yet.`)
        : taskMine ? `None of ${sel.linear}'s open issues are yours.` : `No open issues in ${sel.linear}.`, 'layers'));
    } else parts.push(empty(T.contexts.some(c => !c.linear) ? 'Nothing on your plate here. Add a task with New task, or ask Nubla: "add an Acme task: …".' : 'No context keeps tasks in Nova yet: add one in Settings → Projects → Contexts.'));
  }
  const ended = shown.filter(t => !isOpen(t));
  if (ended.length) parts.push(foldSection('tasks:ended', 'Done and cancelled in the last two weeks', ended.length, rows(ended), { cls: 'tended', head: 'tended-h', sep: ' · ' }));
  if (!sel) for (const c of teams) parts.push(linBar(T, c, held, true));
  $('taskList').replaceChildren(...parts);
}
function taskRow(T, t) {
  const r = el('button', `trow ${t.status}${t.late ? ' late' : ''}`); r.type = 'button';
  const meta = el('span', 'tmeta');
  if (t.due) meta.append(el('span', 'tdue', `Due ${dueWords(t.due)}`));
  for (const l of t.labels) meta.append(el('span', 'tlabel', l));
  const where = el('span', `tctx ${ctxClass(T, t.context)}`); where.append(el('span', null, t.project ? `${t.contextLabel} · ${t.project}` : t.contextLabel)); meta.append(where);
  r.append(prioMark(t.priority), el('span', 'tkey', t.key), el('span', 'ttitle', t.title), meta);
  r.onclick = () => openTask(t.key);
  return r;
}
/**
 * A Linear issue's row: its priority, key, title, due day, Linear's own name for its state when it isn't its group's
 * ("QA", "Triage"), labels, who it is assigned to ("you" for yours), its Linear project and its context. It opens the issue
 * on Linear in a new tab; one whose link isn't Linear's own opens nothing. Every word in it is Linear's, drawn as text.
 */
function linRow(T, i) {
  const cls = `trow lin ${i.status}${i.late ? ' late' : ''}`, r = linLink(i.url) ? link('', i.url, cls) : el('div', cls);
  if (r.tagName === 'A') r.title = `Open ${i.key} in Linear`;
  const meta = el('span', 'tmeta');
  if (i.due) meta.append(el('span', 'tdue', `Due ${dueWords(i.due)}`));
  if (i.state && !linSame(i.state, i.status)) meta.append(el('span', 'tstate', i.state));
  for (const l of i.labels) meta.append(el('span', 'tlabel', l));
  meta.append(el('span', 'twho' + (i.mine ? ' you' : i.assignee ? '' : ' none'), i.mine ? 'you' : i.assignee ? linWho(i.assignee) : 'Unassigned'));
  const where = el('span', `tctx ${ctxClass(T, i.context)}`); where.append(el('span', null, i.project ? `${i.contextLabel} · ${i.project}` : i.contextLabel)); meta.append(where);
  r.append(prioMark(i.priority), el('span', 'tkey', i.key), el('span', 'ttitle', i.title), meta);
  return r;
}
/**
 * A Linear team's line: on its chip, Mine, when Nova read it and Refresh; on All, the same words about your own issues.
 * Under it, why the last read didn't work when it didn't: the copy shown is the last one that did.
 */
function linBar(T, c, held, onAll) {
  const L = linCopy(T, c) ?? { team: c.linear, at: null, running: false, error: null }, box = el('div', 'tlin-box');
  const bar = el('div', 'tlin');
  if (!onAll) {
    const m = el('button', 'chip tmine', 'Mine'); m.type = 'button'; m.setAttribute('aria-pressed', String(taskMine));
    m.title = `Only the issues assigned to you${L.me ? ` (${L.me} in Linear)` : ''}`;
    m.onclick = () => { taskMine = !taskMine; store.set('nova-tasks-mine', taskMine ? '1' : '0'); render(); };
    bar.append(m);
  }
  // a copy cut short (Linear holds more than Nova keeps, or than the page carries) says so
  const team = L.team || c.linear, more = L.more || L.left ? ` Linear holds more than the ${(L.issues ?? []).length} shown here.` : '';
  const words = L.at
    ? `${onAll ? `${c.label}'s issues from Linear (${team}) as of ${time(L.at)}: yours only here.` : `From Linear (${team}) as of ${time(L.at)}.`}${L.running ? ' Reading it again…' : ''}${more}`
    : L.running ? (onAll ? `Reading ${c.label}'s issues from Linear…` : 'Reading Linear…')
      : onAll ? `${c.label}'s issues come from Linear (${team}). Nova hasn't read them yet.` : 'Not read from Linear yet';
  bar.append(el('span', 'tlin-at', words));
  const b = btn('Refresh', 'sm ghost', () => void linRefresh(), 'refresh');
  b.disabled = !!L.running || held;
  b.title = L.running ? 'Nova is reading Linear now' : held ? 'Read moments ago' : `Read ${c.label}'s issues from Linear again`;
  bar.append(b);
  box.append(bar);
  if (L.error) { const e = el('p', 'tlin-err', L.at ? `The last read, at ${time(L.tried ?? L.at)}, didn't work: ${L.error}` : `Couldn't read Linear: ${L.error}`); e.setAttribute('role', 'status'); box.append(e); }
  return box;
}
/** Refresh: Nova reads Linear again, at most every 30 seconds from here (and from anywhere, as Nova says). */
async function linRefresh() {
  if (Date.now() - linPressed < LIN_WAIT) return;
  linPressed = Date.now();
  render();
  // drawn again when it may be pressed again
  setTimeout(render, LIN_WAIT + 50);
  try { await post('/api/tracker/linear/refresh', { why: 'press' }); }
  catch (e) { toast('bad', "Linear wasn't read again", e.message); }
}
/** Tasks opened: once the state is here, Nova is asked to read each Linear team whose copy is over a minute old (it checks too). */
function tasksOpened() { linOpening = true; if (S?.tracker) tasksAsk(S.tracker); }
function tasksAsk(T) {
  linOpening = false;
  const stale = Object.values(T.linear ?? {}).some(L => !L.running && (!L.at || Date.now() - L.at > 60_000));
  if (stale) post('/api/tracker/linear/refresh', { why: 'open' }).catch(() => {});
}

/** A task to edit, or a new one (key null): its title, context (a new one's), status, priority, due day, labels, project and notes. */
function openTask(key) {
  const T = S?.tracker;
  if (!T || document.querySelector('.modal-back')) return;
  const t = key ? T.tasks.find(x => x.key === key) : null, mine = T.contexts.filter(c => !c.linear);
  if (key && !t) return toast('bad', `${key} is gone`, 'It may have ended more than two weeks ago.');
  if (!t && !mine.length) return toast('bad', 'No context keeps tasks yet', 'Add one in Settings → Projects → Contexts.');
  const back = el('div', 'modal-back'), m = el('form', 'modal task-dlg');
  m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true'); m.setAttribute('aria-label', t ? `${t.key}: ${t.title}` : 'New task');
  const row = (label, input) => { const f = el('label', 'field'); f.append(el('span', null, label), input); return f; };
  const select = (pairs, value) => { const s = el('select', 'input'); for (const [v, l] of pairs) { const o = el('option', null, l); o.value = String(v); s.append(o); } s.value = String(value); return s; };
  const title = el('input', 'input'); title.value = t?.title ?? ''; title.required = true; title.maxLength = 200; title.placeholder = 'What is it?';
  const ctx = t ? null : select(mine.map(c => [c.context, c.label]), mine.some(c => c.context === taskCtx) ? taskCtx : (mine.find(c => c.context === S.focus?.context) ?? mine[0]).context);
  const status = select(Object.entries(TASK_STATUS), t?.status ?? 'todo');
  const prio = select(TASK_PRIORITY.map((l, i) => [i, l]), t?.priority ?? 0);
  const due = el('input', 'input'); due.type = 'date'; due.value = t?.due ?? '';
  const labels = el('input', 'input'); labels.value = t?.labels.join(', ') ?? ''; labels.placeholder = 'between commas';
  const notes = el('textarea', 'input'); notes.value = t?.notes ?? ''; notes.rows = 4; notes.maxLength = 8000;
  const projects = () => (S.projects || []).filter(p => p.context === (t?.context ?? ctx.value));
  const project = select([['', 'None'], ...projects().map(p => [p.key, p.label])], t?.project ?? '');
  const projRow = row('Project', project);
  const fit = () => { project.replaceChildren(...[['', 'None'], ...projects().map(p => [p.key, p.label])].map(([v, l]) => { const o = el('option', null, l); o.value = v; return o; })); projRow.hidden = !projects().length; };
  fit(); if (t?.project) project.value = t.project;
  if (ctx) ctx.onchange = fit;
  const h = el('h3', null, t ? t.key : 'New task');
  const grid = el('div', 'task-grid');
  grid.append(...(ctx ? [row('Context', ctx)] : []), row('Status', status), row('Priority', prio), row('Due', due));
  const err = el('p', 'task-err'); err.setAttribute('role', 'alert');
  const bar = el('div', 'row'), cancel = btn('Cancel'), save = btn(t ? 'Save' : 'Add task', 'primary'); save.type = 'submit';
  bar.append(cancel, save);
  m.append(h, row('Title', title), grid, row('Labels', labels), projRow, row('Notes', notes));
  if (t) m.append(el('p', 'tby', `Added by ${{ ziad: 'you', nova: 'Nova', nubla: 'Nubla' }[t.addedBy] ?? t.addedBy}${t.saidOnCall ? ', from a call' : ''} · ${when(t.at)}`));
  m.append(err, bar);
  const done = () => { back.remove(); document.removeEventListener('keydown', esc, true); };
  const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
  cancel.onclick = done; back.onclick = e => { if (e.target === back) done(); };
  m.onsubmit = async e => {
    e.preventDefault();
    const fields = { title: title.value, status: status.value, priority: Number(prio.value), due: due.value || null, labels: labels.value.split(','), notes: notes.value, project: project.value || null };
    save.disabled = true; err.textContent = '';
    try {
      const r = t ? await post(`/api/tracker/${t.key}`, fields) : await post('/api/tracker', { context: ctx.value, ...fields });
      done(); toast('live', t ? `${r.key} saved` : `Added ${r.key}`, r.title); refresh();
    } catch (x) { err.textContent = x.message; save.disabled = false; }
  };
  document.addEventListener('keydown', esc, true);
  back.append(m); document.body.append(back); title.focus();
}
