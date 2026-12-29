// An objective's thread: its whole story in time order, read from where each piece already lives. The owner's and Nova's
// chat lines about it, the mail between Nova, its expert and the harness about it (and an old objective's lead's and its
// team's, from before team mode was cut), the steps' reports, the jobs' status lines at every phase change, what the
// gates (and an old lead) put on the jobs' boards, and what its experts posted to the project's board for the others.
import { streamKey, type JobRow, type MailRow, type ObjectiveRow, type StepRow } from './db.ts';
import type { Harness } from './harness.ts';
import { leadView } from './lead-view.ts';
import { agentAddress, NOVA, parseAddress, OWNER } from './mailbox.ts';

export interface ThreadItem {
  at: number; who: 'ziad' | 'nova' | 'lead' | 'watcher' | 'system' | 'step'; from: string | null; text: string; kind: string | null;
  /** A question of Nova's with buttons: its chat line, so the thread can show the buttons and answer it. */
  chat?: { id: number; text: string; choices: unknown; chosen: string | null };
  /** A line of Nova's said by Nubla, the owner's secretary, in a quick turn. */
  persona?: string | null;
}

/** How many items a thread shows at most: the latest ones. */
export const THREAD_ITEMS = 300;
/** Harness mail the thread already tells as a step's report or a status line. */
const ECHOES = new Set(['step-done', 'job-done', 'question']);
/** Board posts that tell the job's story: the plan, decisions and lessons, the gates' results, the pull request. */
const TOLD = new Set(['plan', 'decision', 'lesson', 'artifact', 'note']);

/** Who an address is, as the thread shows it. */
function speaker(address: string | null): ThreadItem['who'] {
  const a = parseAddress(address ?? '');
  // a project called "nova" has agents of its own (nova/job9/expert, and an old lead, nova/lead.personal): they parse first
  if (a.kind === 'lead') return 'lead';
  if (a.kind === 'agent') return 'step';
  if (a.kind === 'watcher') return 'watcher';
  if (a.kind === 'ziad') return 'ziad';
  // Nova itself, and its helpers (nova/research, nova/errand-3)
  if (a.kind === 'nova' || address?.startsWith('nova/')) return 'nova';
  return 'system';
}
const cut = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The latest items of an objective's thread, oldest first. */
export function threadItems(h: Harness, o: ObjectiveRow, limit = THREAD_ITEMS): ThreadItem[] {
  const s = h.store;
  const jobs = s.all<{ id: number; project: string; lead: string }>('SELECT id, project, lead FROM jobs WHERE objective_id = ? ORDER BY id', o.id);
  // job ids come from the database as integers, so they go into the query as they are
  const ids = jobs.length ? jobs.map(j => j.id).join(',') : 'NULL';
  const leads = new Set([o.lead, ...jobs.map(j => j.lead)]);
  const items: ThreadItem[] = [];

  const mail = s.all<MailRow>(`SELECT * FROM mail WHERE objective_id = ? OR job_id IN (${ids}) OR id = ? ORDER BY id DESC LIMIT ?`, o.id, o.mail_id ?? -1, limit).reverse()
    // the owner's own lines to the lead are in the chat already (their words Nova passed on are not), and some of the harness's
    // mail repeats what the thread tells anyway
    .filter(m => !(m.kind === 'ziad' && !m.handed_by) && !(m.from_addr === 'harness' && ECHOES.has(m.kind)));
  const echoes = new Set(mail.map(m => `${m.from_addr}: ${m.subject}`));
  for (const c of s.all<{ id: number; at: number; who: ThreadItem['who']; text: string; kind: string | null; choices: string | null; chosen: string | null; persona: string | null }>(`SELECT id, at, who, text, kind, choices, chosen, persona FROM chat WHERE objective_id = ? OR job_id IN (${ids}) ORDER BY id DESC LIMIT ?`, o.id, limit).reverse()) {
    // a system line that only says a mail arrived: the mail itself is here
    if (c.who === 'system' && echoes.has(c.text)) continue;
    items.push({ at: c.at, who: c.who, from: null, text: c.text, kind: c.kind, ...(c.who === 'nova' && c.choices ? { chat: { id: c.id, text: c.text, choices: JSON.parse(c.choices), chosen: c.chosen } } : {}), ...(c.persona ? { persona: c.persona } : {}) });
  }
  for (const m of mail) items.push({ at: m.at, who: speaker(m.handed_by ?? m.from_addr), from: m.handed_by ?? m.from_addr, text: cut(`${m.subject}\n\n${m.body}`), kind: m.kind });

  const owner = new Map(jobs.map(j => [j.id, j]));
  for (const st of s.all<StepRow>(`SELECT * FROM steps WHERE job_id IN (${ids}) AND report IS NOT NULL ORDER BY id`)) {
    let r: { status?: string; summary?: string; question?: string } = {};
    try { r = JSON.parse(st.report!); } catch { /* an unreadable report still shows that there was one */ }
    const j = owner.get(st.job_id)!;
    items.push({ at: st.updated_at, who: 'step', from: agentAddress(j.project, j.id, st.key), text: cut(`${st.key} (${st.role}), ${r.status ?? st.status}: ${r.summary ?? ''}${r.question ? `\nQuestion: ${r.question}` : ''}`), kind: r.status ?? null });
  }
  for (const e of s.all<{ at: number; job_id: number; agent: string | null; text: string }>(`SELECT at, job_id, agent, text FROM events WHERE kind = 'status' AND job_id IN (${ids}) ORDER BY id DESC LIMIT ?`, limit).reverse()) {
    items.push({ at: e.at, who: e.agent ? speaker(e.agent) : 'system', from: e.agent ?? 'harness', text: `Job ${e.job_id}: ${e.text}`, kind: 'status' });
  }
  for (const b of s.all<{ at: number; job_id: number; author: string; kind: string; text: string }>(`SELECT at, job_id, author, kind, text FROM board WHERE job_id IN (${ids}) ORDER BY id DESC LIMIT ?`, limit).reverse()) {
    if (!TOLD.has(b.kind) || (b.author !== 'harness' && !leads.has(b.author))) continue;
    // Nova's own (a task's plan, a decision), or an old lead's, from before team mode was cut
    items.push({ at: b.at, who: b.author === 'harness' ? 'system' : speaker(b.author), from: b.author, text: cut(b.text), kind: b.kind });
  }
  for (const b of s.all<{ at: number; author: string; kind: string; text: string }>(`SELECT at, author, kind, text FROM project_board WHERE job_id IN (${ids}) ORDER BY id DESC LIMIT ?`, limit).reverse()) {
    items.push({ at: b.at, who: speaker(b.author), from: b.author, text: cut(`On the project board: ${b.text}`), kind: b.kind });
  }
  // a stable sort: what happened at the same moment keeps the order its source gave it
  return items.sort((a, b) => a.at - b.at).slice(-limit);
}

/** One row of the streams list: an objective under way, its latest line, and how many lines the owner hasn't seen yet. */
export interface StreamRow {
  id: number; project: string; label: string; title: string; status: string;
  last: { at: number; who: ThreadItem['who']; text: string } | null;
  unread: number;
  /** Its thread's Nova turn, as the pages show it: whether one is under way, its steps and its text as it streams. */
  nova: { thinking: boolean; live: unknown; aside: unknown; talk: unknown } | null;
}
/** The most unread lines a row counts: more read as "50+". */
export const UNREAD_MAX = 50;

/**
 * The streams list, above the main chat on the Mac and the phone: one row per objective under way, newest news first.
 * Unread counts the lines since the owner last opened its thread (kv thread-seen:<id>) that aren't their own.
 */
export function streamRows(h: Harness, nova?: { streamState(id: number): StreamRow['nova'] }): StreamRow[] {
  return h.store.all<ObjectiveRow>("SELECT * FROM objectives WHERE status = 'started' ORDER BY id DESC LIMIT 50").map(o => {
    const items = threadItems(h, o, UNREAD_MAX + 1);
    const seen = Number(h.store.getKv(`thread-seen:${o.id}`) ?? 0);
    const last = items.at(-1);
    return {
      id: o.id, project: o.project, label: h.cfg.projects[o.project]?.label ?? o.project, title: o.title, status: o.status,
      last: last ? { at: last.at, who: last.who, text: last.text.replace(/\s+/g, ' ').trim().slice(0, 200) } : null,
      unread: items.filter(i => i.at > seen && i.who !== 'ziad').length,
      nova: nova?.streamState?.(o.id) ?? null,
    };
  }).sort((a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0) || b.id - a.id);
}

/**
 * The owner's own words in an objective's thread, to its expert (the thread composer's "To its expert"): their line in the
 * thread and, as the owner's own word, to its open task's expert, or a follow-up task starts on it. Throws when no one is
 * working on it.
 */
export async function sayToTask(h: Harness, o: ObjectiveRow, text: string): Promise<{ chatId: number; told?: string }> {
  // only started work has an expert listening; anything else is new work, which goes through Nova
  if (o.status !== 'started') throw new Error(o.status === 'waiting' ? `Objective #${o.id} hasn't started: press Start or say "go", or talk it over with Nova first.` : `Objective #${o.id} is ${o.status}, so no expert is working on it. New work on it goes through Nova.`);
  // one handed to a lead before team mode was cut has no one listening now: new work on it goes through Nova too
  if (o.lead !== NOVA) throw new Error(`Objective #${o.id} was a lead's, from before team mode was cut, and no lead runs any more. Ask Nova for more work on it: it proposes a new objective.`);
  const chatId = h.store.say('ziad', text, h.objectives.about(o), 'thread', undefined, null, { stream: streamKey(o.id) });
  const told = await h.tellTask(o, text, OWNER);
  // what their own words just did (its task back at work, or a follow-up started) is nothing new to them
  h.store.setKv(`thread-seen:${o.id}`, String(Date.now()));
  return { chatId, told };
}

/** What the thread routes do, on the Mac's server and the phone's: read it, talk to Nova there, talk to its expert, mark it read. */
export type ThreadAction = 'thread' | 'say' | 'nova' | 'seen';
/** What the thread routes need of Nova: its turn in a thread, and that turn's live state. */
interface ThreadNova {
  hear(text: string, opts: { stream: number; via?: 'phone' }): Promise<string | null>;
  streamState(id: number): StreamRow['nova'];
}

/**
 * /api/objectives/<id>/(thread|nova|say|seen), on the Mac's server and the phone's, each behind its own token. GET
 * thread: its story, its design, its Nova turn under way, and a lead's plan and slices (src/lead-view.ts). POST nova:
 * the owner's words to Nova in this thread, answered from this thread's own conversation. POST say: their words straight
 * to its expert, or its lead. POST seen: they read it.
 * `via` is 'phone' for the phone, where Nova's quick commands never merge.
 */
export async function threadRoute(h: Harness, nova: ThreadNova, id: number, action: ThreadAction, method: string, body: () => Promise<any>, via?: 'phone'): Promise<[status: number, reply: unknown]> {
  const o = h.objectives.get(id);
  if (!o) return [404, { error: 'no such objective' }];
  if (method === 'GET' && action === 'thread') {
    const label = h.cfg.projects[o.project]?.label ?? o.project, done_when = JSON.parse(o.done_when);
    // the phone gets what its thread view shows, and nothing of Nova's notes on the code, its accounts or its paths
    const objective = via === 'phone'
      ? { id: o.id, project: o.project, title: o.title, label, status: o.status, objective: o.objective, why: o.why, done_when, repo: o.repo, base: o.base, pr: o.pr, experts: h.objectives.byExperts(o) }
      : { ...o, done_when, label, accountLabel: h.accounts.label(o.account) };
    // what proves each of its tasks' changes, newest first (Harness.proofOf)
    const proof = h.store.all<JobRow>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC', o.id).map(j => h.proofOf(j)).filter(Boolean);
    const lead = leadView(h, o, true);
    return [200, { objective, design: o.design, items: threadItems(h, o), nova: nova.streamState?.(o.id) ?? null, proof, ...(lead ? { lead } : {}) }];
  }
  if (method !== 'POST' || action === 'thread') return [405, { error: action === 'thread' ? 'GET only' : 'POST only' }];
  if (action === 'seen') { h.store.setKv(`thread-seen:${o.id}`, String(Date.now())); h.store.changed('board'); return [200, { ok: true }]; }
  const b = await body();
  const text = typeof b?.text === 'string' ? b.text.trim() : '';
  if (!text) return [400, { error: 'text required' }];
  if (action === 'nova') {
    const reply = await nova.hear(text, { stream: o.id, ...(via ? { via } : {}) });
    h.store.setKv(`thread-seen:${o.id}`, String(Date.now()));
    return [200, { reply }];
  }
  try { return [200, { ok: true, ...(await sayToTask(h, o, text)) }]; } catch (e) { return [409, { error: String((e as Error)?.message ?? e) }]; }
}
