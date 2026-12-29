// The board: one card for each piece of the owner's work, so they can switch between many at once and see first what
// needs them. A card per objective (open ones always, finished ones for three days) and one per running request that isn't
// an objective (a VM task, and the old kinds: a watcher request, an errand, a look-up). One function decides where each card goes: anything waiting
// on the owner wins over everything, then a failure, work under way, a pull request in review, and what is done.
import type { AgentStateRow, ApprovalRow, Choices, DraftRow, ErrandRow, JobRow, ObjectiveRow, StepRow } from './db.ts';
import type { Harness } from './harness.ts';
import { leadView, type LeadView } from './lead-view.ts';
import { agentAddress } from './mailbox.ts';
import { jobPr } from './objectives.ts';
import { IDLE_MS, readState, STALE_MS } from './runtime.ts';
import { jobLine, taskList } from './tasks.ts';
import { threadItems } from './thread.ts';
import { contextOf } from './contexts.ts';

export interface BoardCard {
  key: string;                       // 'objective:12' or 'task:40'
  objectiveId: number | null; taskId: number | null;
  project: string | null; label: string | null;   // project key and its label
  context: string | null;                         // the context its project belongs to
  title: string; words: string | null;            // their words that started it
  bucket: 'needs-you' | 'working' | 'in-review' | 'done' | 'failed' | 'stopped';
  needsYou: null | { kind: 'start' | 'approval' | 'merge' | 'question' | 'draft' | 'failure'; text: string; approvalId?: number; pr?: number };
  statusLine: string;                // what is happening now, one line
  lastLine: string | null; lastAt: number;        // the latest line said about it, and when it last changed
  jobs: { id: number; title: string; kind: JobRow['kind']; status: string; phase: string; statusLine: string | null;
          steps: { id: number; key: string; role: string; status: string; state: 'pending' | 'working' | 'needs-you' | 'done' | 'failed' | 'idle' | 'stale'; line: string | null }[] }[];
  /** `draft`: open as a draft, so it isn't ready to merge until the owner marks it ready. */
  pr: null | { number: number; url: string; state: 'open' | 'merged' | 'closed'; checks: string | null; draft: boolean };
  unread: boolean;                   // something new since the owner last opened its thread
  /** Added: when it was asked for, which orders the board newest first. */
  at: number;
  /** Only a lead's objective: its plan, each slice with its state and pull request, and the merge order (src/lead-view.ts). */
  lead?: LeadView;
}
export type Bucket = BoardCard['bucket'];
export type NeedsYou = NonNullable<BoardCard['needsYou']>;
export type StepState = BoardCard['jobs'][number]['steps'][number]['state'];

/** Buckets that hold open work: their cards stay on the board however old. */
export const OPEN_BUCKETS = new Set<Bucket>(['needs-you', 'working', 'in-review']);
/** How long a finished card stays on the board. */
export const FINISHED_MS = 3 * 24 * 3600_000;
/** What needs the owner most when several things do: an agent stopped on them first, a failure they haven't seen last. */
const NEEDS_ORDER: NeedsYou['kind'][] = ['approval', 'question', 'start', 'merge', 'draft', 'failure'];
const ENDED = new Set(['done', 'failed', 'cancelled']);
const WAITING = new Set(['question', 'waiting_approval', 'blocked', 'conflict']);

/**
 * Where a card goes, in one order: anything waiting on the owner wins over everything; then work they stopped, a
 * failure, work under way, a pull request open (in review), and last what is done, merged or finished. With several
 * things waiting on them, the card shows the one that needs them most.
 */
export function attention(f: { needs: NeedsYou[]; stopped?: boolean; failed?: boolean; working?: boolean; prOpen?: boolean }): { bucket: Bucket; needsYou: NeedsYou | null } {
  const needsYou = [...f.needs].sort((a, b) => NEEDS_ORDER.indexOf(a.kind) - NEEDS_ORDER.indexOf(b.kind))[0] ?? null;
  return { needsYou, bucket: needsYou ? 'needs-you' : f.stopped ? 'stopped' : f.failed ? 'failed' : f.working ? 'working' : f.prOpen ? 'in-review' : 'done' };
}

/**
 * A step's state from its own status and what its runs last showed. Its status decides what it waits for; its runs say
 * whether it is really at work, aged by the read side. A step called off is no one's work any more: idle.
 */
export function stepState(s: Pick<StepRow, 'status' | 'updated_at'>, a: Pick<AgentStateRow, 'state' | 'updated_at'> | undefined, now = Date.now()): StepState {
  if (s.status === 'pending') return 'pending';
  if (WAITING.has(s.status)) return 'needs-you';
  if (s.status === 'done') return now - s.updated_at > IDLE_MS ? 'idle' : 'done';
  if (s.status !== 'running') return 'idle';
  if (!a) return now - s.updated_at > STALE_MS ? 'stale' : 'working';
  const r = readState(a, now);
  // a run that has ended while the harness still handles its report (merging its branch, say) is still the step at work
  return r === 'done' || r === 'idle' ? 'working' : r;
}

interface Ctx {
  now: number;
  agents: Map<string, AgentStateRow>;
  approvals: ApprovalRow[];
  ready: ReturnType<Harness['pulls']['ready']>;
  drafts: DraftRow[];
  /** The owner's latest line in the chat: a question Nova asked before it is one they have moved on from. */
  lastOwner: number;
}

const oneLine = (s: string, n = 200) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** A pull request as the board shows it, from Nova's last read of GitHub; `fallback` and `url` when that read doesn't have it. */
function prCard(h: Harness, project: string, number: number, repo: string | null, fallback: 'open' | 'merged' | 'closed', url?: string | null): NonNullable<BoardCard['pr']> {
  const x = h.pulls.get(project);
  const open = x?.open.find(p => p.number === number), gone = x?.recent.find(p => p.number === number);
  const where = repo ?? x?.repo;
  return {
    number, url: open?.url ?? gone?.url ?? url ?? (where ? `https://github.com/${where}/pull/${number}` : ''),
    state: open ? 'open' : gone ? (gone.state === 'MERGED' ? 'merged' : 'closed') : fallback, checks: open ? open.checks : null, draft: !!open?.draft,
  };
}

function objectiveCard(h: Harness, o: ObjectiveRow, c: Ctx): BoardCard {
  const s = h.store;
  const jobs = s.all<JobRow>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id', o.id);
  const steps = new Map(jobs.map(j => [j.id, s.steps(j.id)]));
  const open = jobs.filter(j => !ENDED.has(j.status)), last = jobs.at(-1);
  const ids = new Set(jobs.map(j => j.id));
  // its pull request: the newest one still open, else the one its latest job opened or works on, else the owner's it continues;
  // a merged one beside work still under way would read as finished
  const read = h.pulls.get(o.project), withPr = [...jobs].reverse().filter(j => jobPr(j));
  const opened = withPr.find(j => read?.open.some(p => p.number === jobPr(j))) ?? withPr[0];
  const number = (opened && jobPr(opened)) ?? o.pr;
  const ended = o.status === 'merged' ? 'merged' : o.status === 'closed' ? 'closed' : 'open';
  const pr = number ? prCard(h, o.project, number, o.repo, ended, opened?.pr_url?.startsWith('http') ? opened.pr_url : null) : null;

  const needs: NeedsYou[] = [];
  if (o.status === 'waiting') needs.push({ kind: 'start', text: `Waits for your Start: ${h.objectives.where(o)}, ${h.objectives.forWhom(o)}.${o.continues ? ` It continues objective #${o.continues}.` : ''}` });
  for (const a of c.approvals.filter(a => a.job_id && ids.has(a.job_id))) needs.push({ kind: 'approval', text: `${a.agent}: ${a.summary}`, approvalId: a.id });
  const jobIds = jobs.length ? jobs.map(j => j.id).join(',') : 'NULL';
  const asked = s.get<{ choices: string }>(`SELECT choices FROM chat WHERE who = 'nova' AND choices IS NOT NULL AND chosen IS NULL AND id > ? AND (objective_id = ? OR job_id IN (${jobIds})) ORDER BY id DESC LIMIT 1`, c.lastOwner, o.id);
  if (asked) needs.push({ kind: 'question', text: (JSON.parse(asked.choices) as Choices).question });
  // a lead's slices each have a pull request of their own: any of them may be ready, the first in its merge order first
  const lead = leadView(h, o), rank = (k: string) => { const i = lead?.mergeOrder.indexOf(k) ?? -1; return i < 0 ? 99 : i; };
  const numbers = lead ? lead.slices.filter(x => x.pr).sort((a, b) => rank(a.key) - rank(b.key)).map(x => x.pr!.number) : pr ? [pr.number] : [];
  for (const n of numbers) {
    const ready = c.ready.find(r => r.project === o.project && r.number === n);
    if (ready) needs.push({ kind: 'merge', text: `#${ready.number} "${ready.title}" is ready to merge into ${ready.base}.${ready.held ? ` Auto mode holds it: ${ready.held}.` : ''}`, pr: ready.number });
  }
  for (const d of c.drafts.filter(d => pr && d.project === o.project && d.pr === pr.number)) needs.push({ kind: 'draft', text: `A comment for ${d.author ?? 'a contributor'} waits for you to post or drop it.`, pr: d.pr });
  // a failure needs the owner until they have opened its thread; after that it waits among the failed
  const failed = o.status === 'started' && !open.length && last?.status === 'failed';
  const seen = Number(s.getKv(`thread-seen:${o.id}`) ?? 0);
  if (failed && last.updated_at > seen) needs.push({ kind: 'failure', text: `Job ${last.id} ${last.status_line ?? jobLine(last, steps.get(last.id) ?? [])}` });
  const calledOff = o.status === 'started' && !open.length && last?.status === 'cancelled' && !jobs.some(j => j.status === 'done');
  const { bucket, needsYou } = attention({
    needs, failed, stopped: o.status === 'stopped' || o.status === 'cancelled' || calledOff,
    working: o.status === 'started' && (open.length > 0 || !jobs.length), prOpen: pr?.state === 'open',
  });

  // what is happening now: its open job's line, or what became of it
  const j = open.at(-1) ?? last;
  let statusLine: string;
  if (o.status === 'waiting') statusLine = 'waits for your Start';
  else if (o.status === 'cancelled') statusLine = 'dropped before it started';
  else if (o.status === 'stopped') statusLine = `stopped${o.stopped_why ? `: ${o.stopped_why}` : ''}`;
  else if (ended !== 'open') statusLine = ended === 'merged' ? `merged into ${o.base}${pr ? ` (#${pr.number})` : ''}` : `pull request${pr ? ` #${pr.number}` : ''} closed without merging`;
  else if (!j && h.objectives.byExperts(o)) statusLine = o.coordinated === 1 ? 'starting its lead' : 'starting its expert';
  // one handed to a lead before team mode was cut, that never got a job: no lead plans it now, and it ends by itself
  else if (!j) statusLine = "a lead's, from before team mode was cut: no lead plans it any more";
  else statusLine = `job ${j.id}: ${j.status_line ?? jobLine(j, steps.get(j.id) ?? [])}`;

  const items = threadItems(h, o, 20);
  const latest = items.at(-1);
  // the owner's own lines are nothing new to them
  const news = items.filter(i => i.who !== 'ziad').at(-1)?.at ?? 0;
  return {
    key: `objective:${o.id}`, objectiveId: o.id, taskId: null, project: o.project, label: h.cfg.projects[o.project]?.label ?? o.project, context: contextOf(h.cfg, o.project),
    title: o.title, words: s.get<{ words: string }>('SELECT words FROM tasks WHERE objective_id = ? AND words IS NOT NULL ORDER BY id LIMIT 1', o.id)?.words ?? null,
    bucket, needsYou, statusLine,
    lastLine: latest ? oneLine(latest.text) : null,
    lastAt: Math.max(o.at, o.decided_at ?? 0, o.stopped_at ?? 0, o.finished_at ?? 0, ...jobs.map(x => x.updated_at), latest?.at ?? 0),
    jobs: jobs.map(x => ({
      id: x.id, title: x.title, kind: x.kind, status: x.status, phase: x.phase, statusLine: x.status_line,
      steps: (steps.get(x.id) ?? []).map(st => {
        const a = c.agents.get(agentAddress(x.project, x.id, st.key));
        return { id: st.id, key: st.key, role: st.role, status: st.status, state: stepState(st, a, c.now), line: a?.line ?? null };
      }),
    })),
    pr, unread: news > seen, at: o.at, ...(lead ? { lead } : {}),
  };
}

/** The owner's requests under way that aren't objectives: a VM task, or one of the old kinds (a git watcher's, an errand, a look-up). */
function taskCards(h: Harness, c: Ctx): BoardCard[] {
  return taskList(h, 150).filter(t => t.kind !== 'work' && (t.state === 'running' || t.state === 'waiting')).map(t => {
    const needs: NeedsYou[] = [];
    if (t.kind === 'errand') {
      const e = h.store.get<ErrandRow>('SELECT * FROM errands WHERE task_id = ? ORDER BY id DESC LIMIT 1', t.id);
      const a = e?.status === 'waiting' && e.approval_id ? c.approvals.find(x => x.id === e.approval_id) : undefined;
      if (a) needs.push({ kind: 'approval', text: `${a.agent}: ${a.summary}`, approvalId: a.id });
    }
    for (const d of c.drafts.filter(d => t.kind === 'github' && t.pr && d.project === t.project && d.pr === t.pr)) needs.push({ kind: 'draft', text: `A comment for ${d.author ?? 'a contributor'} waits for you to post or drop it.`, pr: d.pr });
    const said = t.kind === 'github' && t.project ? h.store.get<{ at: number; text: string }>("SELECT at, text FROM chat WHERE who = 'watcher' AND project = ? AND at >= ? AND (? IS NULL OR pr = ?) ORDER BY id DESC LIMIT 1", t.project, t.at, t.pr, t.pr) : undefined;
    const { bucket, needsYou } = attention({ needs, working: true });
    return {
      key: `task:${t.id}`, objectiveId: null, taskId: t.id, project: t.project, label: t.project ? h.cfg.projects[t.project]?.label ?? t.project : null, context: contextOf(h.cfg, t.project),
      title: t.title, words: t.words, bucket, needsYou, statusLine: t.status, lastLine: said ? oneLine(said.text) : null, lastAt: Math.max(t.at, said?.at ?? 0),
      jobs: [], pr: t.pr && t.project ? prCard(h, t.project, t.pr, null, 'open') : null,
      // a request under way has nothing to read until it is answered, and then it leaves the board
      unread: false, at: t.at,
    };
  });
}

/** Every card on the board, newest first. */
export function board(h: Harness, now = Date.now()): BoardCard[] {
  const c: Ctx = {
    now, agents: new Map(h.store.agentStates().map(a => [a.address, a])), approvals: h.approvals.pending(), ready: h.pulls.ready(), drafts: h.pulls.drafts(),
    lastOwner: h.store.get<{ id: number | null }>("SELECT max(id) id FROM chat WHERE who = 'ziad'")?.id ?? 0,
  };
  const since = now - FINISHED_MS;
  // practice runs (src/practice.ts) are no work of the owner's: their results are in the brief, not on the board
  const objectives = h.store.all<ObjectiveRow>("SELECT * FROM objectives WHERE practice IS NULL AND (status IN ('waiting', 'started') OR COALESCE(finished_at, stopped_at, decided_at, at) > ?) ORDER BY id DESC LIMIT 200", since);
  const cards = objectives.map(o => objectiveCard(h, o, c)).filter(card => OPEN_BUCKETS.has(card.bucket) || card.lastAt > since);
  return [...cards, ...taskCards(h, c)].sort((a, b) => b.at - a.at);
}
