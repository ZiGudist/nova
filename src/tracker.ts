// The owner's tasks: Nova's own tracker, shaped like Linear, for their contexts that have no tracker of their own (a day job,
// a side business, Personal). A task has a key from its context (ACM-3), a status (Linear's six, and Ready for Testing
// between In Review and Done), a priority, a due date, labels and notes. The owner adds and edits them on the Tasks page
// or by saying so, and Nova and Nubla with their task tools. A task is a note of what is on the owner's plate: adding or
// moving one starts nothing. A context whose tasks are a Linear team's issues (ENG's, say) keeps none here: Nova reads
// them from Linear (src/linear.ts), and its lists show them with the owner's tasks, the owner's own in All and the whole
// team's in the team's context. They are changed in Linear.
import { taskPrefix, type Config } from './config.ts';
import type { Harness } from './harness.ts';
import type { LinearCopy } from './linear.ts';
import { redact } from './steps.ts';
import { ownerName } from './owner.ts';

export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'testing', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof STATUSES)[number];
export const STATUS_LABELS: Record<TaskStatus, string> = { backlog: 'Backlog', todo: 'Todo', in_progress: 'In Progress', in_review: 'In Review', testing: 'Ready for Testing', done: 'Done', cancelled: 'Cancelled' };
/** Where a task's life has ended: it shows a while, then only a search finds it. */
export const ENDED: ReadonlySet<TaskStatus> = new Set(['done', 'cancelled']);
/** Linear's priorities, by number: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export const PRIORITIES = ['none', 'urgent', 'high', 'medium', 'low'] as const;
/** A done or cancelled task stays on the pages this long after it ended. */
export const ENDED_SHOWN_MS = 14 * 86400_000;
const TITLE_MAX = 200, NOTES_MAX = 8000, LABELS_MAX = 10, LABEL_MAX = 30;

/** What the owner, Nova or Nubla asked for can't be done as asked: the message says why, in plain words. `missing`: no such task. */
export class TrackerError extends Error {
  readonly missing: boolean;
  constructor(message: string, missing = false) { super(message); this.missing = missing; }
}

export interface TrackerRow {
  id: number; key: string; context: string; project: string | null; title: string; notes: string | null; status: TaskStatus;
  priority: number; due: string | null; labels: string; at: number; updated_at: number; done_at: number | null;
  added_by: string; chat_id: number | null; said_on_call: number;
}
/** A task as the pages and the tools read it. `late`: its due day has passed while it is still open. */
export interface TrackerTask {
  key: string; context: string; contextLabel: string; project: string | null; title: string; notes: string | null; status: TaskStatus;
  priority: number; due: string | null; late: boolean; labels: string[]; at: number; updatedAt: number; doneAt: number | null;
  addedBy: string; saidOnCall: boolean;
}
/**
 * One of a Linear team's issues as the lists read it: shaped like a task (its description as its notes), with Linear's
 * own name for its state, who it is assigned to, whether that is the owner, and its page on Linear.
 */
export interface LinearTask {
  key: string; context: string; contextLabel: string; project: string | null; title: string; notes: string | null; status: TaskStatus;
  priority: number; due: string | null; late: boolean; labels: string[]; updatedAt: number | null; doneAt: number | null;
  linear: true; state: string; assignee: string | null; mine: boolean; url: string | null;
}
/** A line of one of the owner's lists: a task of their tracker's, or a Linear issue. */
export type Task = TrackerTask | LinearTask;
export const isLinear = (t: Task): t is LinearTask => (t as LinearTask).linear === true;
/** One of the owner's contexts as the tracker sees it: the prefix of its keys here, or the Linear team whose issues are its tasks. */
export interface TaskContext { context: string; label: string; prefix: string | null; linear: string | null }
/** What a task can be given: each field as a person or a model may write it. */
export interface TaskFields { title?: unknown; notes?: unknown; status?: unknown; priority?: unknown; due?: unknown; labels?: unknown; project?: unknown }

export function taskContexts(cfg: Pick<Config, 'contexts'>): TaskContext[] {
  return Object.entries(cfg.contexts).map(([context, c]) => ({ context, label: c.label, linear: c.linear ?? null, prefix: c.linear ? null : taskPrefix(c.label, c.key) }));
}

/** Today in the Mac's own time zone, as a due date is written: 2026-11-02. */
export function today(at = Date.now()): string {
  const d = new Date(at), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** A due date as the owner reads it: "today", "tomorrow", or the weekday and day ("Thu 5 Nov"), with its year when not this one. */
export function dueText(due: string, at = Date.now()): string {
  if (due === today(at)) return 'today';
  if (due === today(at + 86400_000)) return 'tomorrow';
  const [y, m, d] = due.split('-').map(Number), when = new Date(y, m - 1, d);
  const words = `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][when.getDay()]} ${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]}`;
  return y === new Date(at).getFullYear() ? words : `${words} ${y}`;
}

const STATUS_WORDS = new Map<string, TaskStatus>([...STATUSES.map(s => [s.replace('_', ' '), s] as [string, TaskStatus]), ['to do', 'todo'], ['canceled', 'cancelled'], ['review', 'in_review'], ['ready for testing', 'testing'], ['in testing', 'testing'], ['qa', 'testing']]);
const PRIORITY_WORDS = new Map<string, number>([['none', 0], ['no priority', 0], ['urgent', 1], ['high', 2], ['medium', 3], ['med', 3], ['normal', 3], ['low', 4]]);
const words = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');

/** A status from its name as written ("In Progress", "in_progress", "done"). */
export function statusOf(v: unknown): TaskStatus {
  const s = STATUS_WORDS.get(words(v));
  if (!s) throw new TrackerError(`"${String(v)}" isn't a status: one of ${STATUSES.map(x => STATUS_LABELS[x]).join(', ')}.`);
  return s;
}
/** A priority from its number (0 to 4) or its name ("urgent", "high", "medium", "low", "none"). */
export function priorityOf(v: unknown): number {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 4) return v;
  const p = PRIORITY_WORDS.get(words(v));
  if (p === undefined) throw new TrackerError(`"${String(v)}" isn't a priority: urgent, high, medium, low or none.`);
  return p;
}
/** A due date as written in full (2026-11-05), a real day; null, '' or "none" clears it. */
export function dueOf(v: unknown): string | null {
  if (v == null || words(v) === '' || words(v) === 'none') return null;
  const s = String(v).trim(), m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  // a day past its month's end (2026-02-30) rolls into the next month, and is no day
  if (!m || !d || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1) throw new TrackerError(`"${s}" isn't a day: write a due date in full, like 2026-11-05.`);
  return s;
}
function titleOf(v: unknown): string {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!t) throw new TrackerError('A task needs a title.');
  if (t.length > TITLE_MAX) throw new TrackerError(`A task's title is at most ${TITLE_MAX} characters: put the rest in its notes.`);
  return t;
}
function notesOf(v: unknown): string | null {
  const n = String(v ?? '').trim();
  if (n.length > NOTES_MAX) throw new TrackerError(`A task's notes are at most ${NOTES_MAX} characters.`);
  return n || null;
}
/** Labels as a list or as words between commas: each kept once, in the case first written. */
function labelsOf(v: unknown): string[] {
  const all = (Array.isArray(v) ? v : String(v ?? '').split(',')).map(x => String(x).replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out: string[] = [];
  for (const l of all) if (!out.some(x => x.toLowerCase() === l.toLowerCase())) out.push(l);
  if (out.length > LABELS_MAX) throw new TrackerError(`A task has at most ${LABELS_MAX} labels.`);
  const long = out.find(l => l.length > LABEL_MAX);
  if (long) throw new TrackerError(`A label is at most ${LABEL_MAX} characters: "${long}" is longer.`);
  return out;
}
/** Statuses in the order a list shows them: work under way first, ended last. */
const ORDER: Record<TaskStatus, number> = { in_progress: 0, in_review: 1, testing: 2, todo: 3, backlog: 4, done: 5, cancelled: 6 };
/** Urgent first, then high, medium and low; no priority after them. */
const rank = (p: number) => (p === 0 ? 5 : p);
const number = (key: string) => Number(key.slice(key.lastIndexOf('-') + 1)) || 0;
/** A list's order: by status, then urgent first, then the soonest due, then by key (HAW-9 before HAW-10). */
export function byPlace(a: Pick<TrackerTask, 'status' | 'priority' | 'due' | 'key'>, b: Pick<TrackerTask, 'status' | 'priority' | 'due' | 'key'>): number {
  return ORDER[a.status] - ORDER[b.status] || rank(a.priority) - rank(b.priority) || (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.key.localeCompare(b.key, 'en', { numeric: true });
}

export class Tracker {
  private h: Harness;
  constructor(h: Harness) { this.h = h; }

  contexts(): TaskContext[] { return taskContexts(this.h.cfg); }
  /**
   * The context a task goes in, from its key, its label or its tasks' prefix ("acme", "Acme", "ACM"): one this
   * tracker keeps, not one whose tasks are a Linear team's.
   */
  context(v: unknown): TaskContext & { prefix: string } {
    const w = words(v), all = this.contexts();
    const c = all.find(x => words(x.context) === w || words(x.label) === w || (x.prefix && words(x.prefix) === w) || (x.linear && words(x.linear) === w));
    const mine = all.filter((x): x is TaskContext & { prefix: string } => !!x.prefix);
    if (!c) throw new TrackerError(mine.length ? `"${String(v ?? '')}" isn't one of your contexts: ${mine.map(x => x.label).join(', ')}.` : 'No context keeps tasks in Nova yet: add one in Settings → Projects → Contexts.');
    if (!c.prefix) throw new TrackerError(`${c.label}'s tasks are its Linear issues (${c.linear}), which Nova only reads: it is changed in Linear, so add it there.`);
    return c as TaskContext & { prefix: string };
  }
  /** Any of the owner's contexts, their tracker's or a Linear team's, by its key, label, prefix or team ("Engineering", "ENG"). */
  find(v: unknown): TaskContext {
    const w = words(v), all = this.contexts();
    const c = all.find(x => words(x.context) === w || words(x.label) === w || (x.prefix && words(x.prefix) === w) || (x.linear && words(x.linear) === w));
    if (!c) throw new TrackerError(all.length ? `"${String(v ?? '')}" isn't one of your contexts: ${all.map(x => x.label).join(', ')}.` : 'No context keeps tasks in Nova yet: add one in Settings → Projects → Contexts.');
    return c;
  }

  /** A task, by its key ("HAW-3", any case). */
  get(key: string): TrackerTask | undefined {
    const row = this.h.store.get<TrackerRow>('SELECT * FROM tracker WHERE key = ?', String(key).trim().toUpperCase());
    return row ? this.view(row) : undefined;
  }

  /** Adds a task, as Todo unless a status is given: who added it, and the chat line it came from, are kept with it. */
  add(context: unknown, f: TaskFields, by: 'ziad' | 'nova' | 'nubla', o: { chatId?: number | null; call?: boolean } = {}): TrackerTask {
    const c = this.context(context), title = titleOf(f.title);
    const status = f.status == null ? 'todo' : statusOf(f.status), priority = f.priority == null ? 0 : priorityOf(f.priority);
    const due = dueOf(f.due), labels = f.labels == null ? [] : labelsOf(f.labels), notes = notesOf(f.notes), project = this.projectOf(c.context, f.project);
    const now = Date.now(), key = this.nextKey(c.prefix);
    this.h.store.run('INSERT INTO tracker (key, context, project, title, notes, status, priority, due, labels, at, updated_at, done_at, added_by, chat_id, said_on_call) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      key, c.context, project, title, notes, status, priority, due, JSON.stringify(labels), now, now, ENDED.has(status) ? now : null, by, o.chatId ?? null, o.call ? 1 : 0);
    this.h.store.changed('tracker');
    return this.get(key)!;
  }

  /** Changes a task: only the fields given. A task keeps its context and its key; ending it, or opening it again, is a status. */
  edit(key: string, f: TaskFields): TrackerTask {
    const k = String(key).trim().toUpperCase(), row = this.h.store.get<TrackerRow>('SELECT * FROM tracker WHERE key = ?', k);
    if (!row) {
      const team = this.contexts().find(c => c.linear && k.startsWith(`${c.linear}-`));
      throw new TrackerError(team ? `${k} is one of ${team.label}'s Linear issues: it is changed in Linear.` : `There is no task ${k}.`, true);
    }
    const next = {
      title: f.title === undefined ? row.title : titleOf(f.title),
      notes: f.notes === undefined ? row.notes : notesOf(f.notes),
      status: f.status === undefined ? row.status : statusOf(f.status),
      priority: f.priority === undefined ? row.priority : priorityOf(f.priority),
      due: f.due === undefined ? row.due : dueOf(f.due),
      labels: f.labels === undefined ? row.labels : JSON.stringify(labelsOf(f.labels)),
      project: f.project === undefined ? row.project : this.projectOf(row.context, f.project),
    };
    // a task that ends now keeps the moment; one that opens again loses it
    const doneAt = ENDED.has(next.status) ? (ENDED.has(row.status) ? row.done_at : Date.now()) : null;
    this.h.store.run('UPDATE tracker SET title = ?, notes = ?, status = ?, priority = ?, due = ?, labels = ?, project = ?, done_at = ?, updated_at = ? WHERE id = ?',
      next.title, next.notes, next.status, next.priority, next.due, next.labels, next.project, doneAt, Date.now(), row.id);
    this.h.store.changed('tracker');
    return this.get(row.key)!;
  }

  /**
   * The owner's tasks, in a list's order: the open ones (`status` "open", the default), every one ("all"), or one status; in a
   * context, and with all of `query`'s words in the title, notes, labels or key. With no context it is the owner's own list:
   * their tracker's tasks and the Linear issues assigned to them. A Linear team's context holds the whole team's issues,
   * as Nova last read them from Linear.
   */
  list(o: { context?: unknown; status?: unknown; query?: string } = {}): Task[] {
    const which = o.status == null || words(o.status) === 'open' ? 'open' : words(o.status) === 'all' ? 'all' : statusOf(o.status);
    const c = o.context == null || words(o.context) === '' || words(o.context) === 'all' ? null : this.find(o.context);
    const terms = words(o.query).split(' ').filter(Boolean);
    const own: Task[] = c?.linear ? [] : this.tasks().filter(t => !c || t.context === c.context);
    const issues = (c ? (c.linear ? [c] : []) : this.contexts().filter(x => x.linear)).flatMap(x => this.linearTasks(x).filter(t => !!c || t.mine));
    return [...own, ...issues]
      .filter(t => which === 'all' || (which === 'open' ? !ENDED.has(t.status) : t.status === which))
      .filter(t => terms.every(w => words(`${t.title} ${t.notes ?? ''} ${t.labels.join(' ')} ${t.key}`).includes(w)))
      .sort(byPlace);
  }

  /**
   * What the pages show: the contexts, every open task of the owner's tracker and those ended in the last two weeks, and each
   * Linear team's copy (its issues the same way, with where its reading stands).
   */
  board(): { contexts: TaskContext[]; tasks: TrackerTask[]; today: string; linear: Record<string, LinearCopy> } {
    const since = Date.now() - ENDED_SHOWN_MS, contexts = this.contexts();
    return {
      contexts, tasks: this.tasks().filter(t => !ENDED.has(t.status) || (t.doneAt ?? t.updatedAt) >= since).sort(byPlace), today: today(),
      linear: Object.fromEntries(contexts.filter(c => c.linear).map(c => [c.context, this.h.linear.view(c)])),
    };
  }

  /** Every task of the owner's tracker. */
  private tasks(): TrackerTask[] { return this.h.store.all<TrackerRow>('SELECT * FROM tracker ORDER BY id').map(r => this.view(r)); }
  /** A Linear team's issues as the copy holds them, as tasks. */
  private linearTasks(c: TaskContext): LinearTask[] {
    const day = today();
    return this.h.linear.issues(c).map(i => ({
      key: i.key, context: c.context, contextLabel: c.label, project: i.project, title: i.title, notes: i.description, status: i.status, priority: i.priority,
      due: i.due, late: !!i.due && !ENDED.has(i.status) && i.due < day, labels: i.labels, updatedAt: i.updatedAt, doneAt: i.endedAt,
      linear: true as const, state: i.state, assignee: i.assignee, mine: i.mine, url: i.url,
    }));
  }

  /** A project of the task's own context, or none. */
  private projectOf(context: string, v: unknown): string | null {
    const p = String(v ?? '').trim();
    if (!p || words(p) === 'none') return null;
    const key = Object.keys(this.h.cfg.projects).find(k => words(k) === words(p) || words(this.h.cfg.projects[k].label ?? '') === words(p));
    if (!key || this.h.cfg.projects[key].context !== context) {
      const ours = Object.keys(this.h.cfg.projects).filter(k => this.h.cfg.projects[k].context === context);
      throw new TrackerError(`"${p}" isn't a project of ${this.h.cfg.contexts[context]?.label ?? context}${ours.length ? `: ${ours.join(', ')}` : ', which has none'}.`);
    }
    return key;
  }

  /** The next key of a prefix. Keys are never given twice, a cancelled task's included: the count only goes up. */
  private nextKey(prefix: string): string {
    const kv = `tracker-next:${prefix}`, used = Number(this.h.store.getKv(kv) ?? 0);
    const top = Math.max(0, ...this.h.store.all<{ key: string }>('SELECT key FROM tracker WHERE key LIKE ?', `${prefix}-%`).map(r => number(r.key)));
    const n = Math.max(used, top) + 1;
    this.h.store.setKv(kv, String(n));
    return `${prefix}-${n}`;
  }

  private view(r: TrackerRow): TrackerTask {
    let labels: string[] = [];
    try { labels = JSON.parse(r.labels); } catch { /* none */ }
    return {
      key: r.key, context: r.context, contextLabel: this.h.cfg.contexts[r.context]?.label ?? r.context, project: r.project, title: r.title, notes: r.notes,
      status: r.status, priority: r.priority, due: r.due, late: !!r.due && !ENDED.has(r.status) && r.due < today(), labels, at: r.at, updatedAt: r.updated_at,
      doneAt: r.done_at, addedBy: r.added_by, saidOnCall: !!r.said_on_call,
    };
  }
}

/** Whether Linear's name for a state is its status's own ("Todo", "To Do"; "Canceled", "Cancelled"). */
export const sameState = (state: string, status: TaskStatus) => {
  const flat = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '').replace('canceled', 'cancelled');
  return flat(state) === flat(STATUS_LABELS[status]);
};
/**
 * A task in a line, as Nova reads its list: "ACM-3 · In Progress · high · due Thu 5 Nov · the title · Acme". A
 * Linear issue's line holds Linear's own name for its state when it isn't its status's, its title in quotes, and who it
 * is assigned to: the owner's name with "'s" right after the key for their own, where no text of Linear's goes, so a
 * teammate with the same name can't pass for them. Its text is Linear's, redacted, and each part of it on the one line.
 */
export function taskLine(t: Task, at = Date.now()): string {
  if (isLinear(t)) {
    // Linear's text on the one line, redacted, whatever it holds
    const one = (s: string, max: number) => redact(String(s)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    const parts = [t.key, ...(t.mine ? [`${ownerName()}'s`] : []), sameState(t.state, t.status) ? STATUS_LABELS[t.status] : `${STATUS_LABELS[t.status]} (Linear: ${one(t.state, 40)})`];
    if (t.priority) parts.push(PRIORITIES[t.priority]);
    if (t.due) parts.push(`due ${dueText(t.due, at)}${t.late ? ' (late)' : ''}`);
    parts.push(JSON.stringify(one(t.title, 200)), t.project ? `${t.contextLabel}, ${one(t.project, 80)}` : t.contextLabel);
    if (!t.mine) parts.push(t.assignee ? `assigned to ${one(t.assignee, 60)}` : 'unassigned');
    if (t.labels.length) parts.push(one(t.labels.join(', '), 340));
    return parts.join(' · ');
  }
  const parts = [t.key, STATUS_LABELS[t.status]];
  if (t.priority) parts.push(PRIORITIES[t.priority]);
  if (t.due) parts.push(`due ${dueText(t.due, at)}${t.late ? ' (late)' : ''}`);
  parts.push(t.title, t.project ? `${t.contextLabel}, ${t.project}` : t.contextLabel);
  if (t.labels.length) parts.push(t.labels.join(', '));
  return parts.join(' · ');
}
