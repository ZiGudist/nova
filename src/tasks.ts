// What the owner asked Nova for, by project, for the panel beside the chat. A task is recorded when Nova hands their words
// over (an objective, a VM task; before they went, a request to a git watcher, an errand or a look-up); where it stands is
// read live from what it points at.
import type { ErrandRow, JobRow, MailRow, OrderRow, StepRow, TaskRow, VmTaskRow } from './db.ts';
import type { Harness } from './harness.ts';
import { NOVA } from './mailbox.ts';

/**
 * Each phase of a job, as the owner reads it; the steps' phase ('team') says who is at work instead. A lead's job from
 * before team mode was cut reads as it was: its sign-off, and its wait for its lead.
 */
const PHASE: Record<string, string> = { plan: 'being planned', prepare: 'getting ready', verify: 'checks running', review: 'in review', signoff: "waiting for the lead's sign-off", publish: 'opening the pull request', 'awaiting-lead': 'waiting for the lead' };
/** Where in its life a job failed. */
const FAILED_IN: Record<string, string> = { plan: 'while it was planned', prepare: 'while preparing', team: 'while the team worked', verify: 'in the checks', review: 'in review', signoff: "at the lead's sign-off", publish: 'while opening the pull request', 'awaiting-lead': 'while it waited for the lead' };
const WAITS: Record<string, string> = { question: 'asks the lead', blocked: 'is stuck and asks the lead', conflict: 'conflicts with the job branch', waiting_approval: 'waits for your approval' };
/** The same for an expert's task, whose questions go to Nova. */
const EXPERT_PHASE: Record<string, string> = { ...PHASE, 'awaiting-lead': 'waiting for Nova' };
const EXPERT_FAILED_IN: Record<string, string> = { ...FAILED_IN, team: 'while the expert worked', 'awaiting-lead': 'while it waited for Nova' };
const EXPERT_WAITS: Record<string, string> = { ...WAITS, question: 'asks Nova', blocked: 'is stuck and asks Nova', conflict: 'conflicts with the task branch' };
const firstLine = (s: string | null | undefined) => (s ?? '').trim().split('\n')[0].trim();

/**
 * A job's one line on what is happening now, from its phase and status, in plain words: "getting ready", "2 of 3 steps
 * done", "checks running", "pull request open, waiting for your merge", "failed while preparing: …". The harness writes
 * it at every phase change; a step replaces it with its own at a checkpoint, until the next phase change.
 */
export function jobLine(job: JobRow, steps: StepRow[]): string {
  if (job.kind === 'coordinator') return leadLine(job, steps);
  const expert = job.kind === 'expert';
  if (job.status === 'failed') return `failed ${(expert ? EXPERT_FAILED_IN : FAILED_IN)[job.phase] ?? `in ${job.phase}`}: ${firstLine(job.result) || 'no reason given'}`;
  if (job.status === 'cancelled') return firstLine(job.result).replace(/^Cancelled/, 'cancelled') || 'cancelled';
  if (job.status === 'waiting') return `waiting for room: ${firstLine(job.result)}`;
  if (job.status === 'done') {
    if (job.pr_number) return `pushed onto pull request #${job.pr_number}, waiting for your merge`;
    if (job.pr_url?.startsWith('http')) return 'pull request open, waiting for your merge';
    return job.pr_url ? 'branch pushed' : 'finished without changes';
  }
  if (job.phase !== 'team') return (expert ? EXPERT_PHASE : PHASE)[job.phase] ?? job.phase;
  if (expert) return expertLine(steps);
  const live = steps.filter(s => s.status !== 'cancelled');
  const waiting = live.filter(s => WAITS[s.status]).map(s => `${s.key} ${WAITS[s.status]}`);
  return `${live.filter(s => s.status === 'done').length} of ${live.length} step${live.length === 1 ? '' : 's'} done${waiting.length ? `; ${waiting.join(', ')}` : ''}`;
}

/**
 * A lead's job (src/coordinator.ts): the lead at work, waiting on Nova or on its workers, or what its report said. It
 * never reads as finished without changes: its changes are its workers' pull requests.
 */
function leadLine(job: JobRow, steps: StepRow[]): string {
  if (job.status === 'failed') return `failed ${job.phase === 'prepare' ? 'while preparing' : 'while the lead worked'}: ${firstLine(job.result) || 'no reason given'}`;
  if (job.status === 'cancelled') return firstLine(job.result).replace(/^Cancelled/, 'cancelled') || 'cancelled';
  if (job.status === 'waiting') return `waiting for room: ${firstLine(job.result)}`;
  if (job.status === 'done') return `the lead reported: ${firstLine(job.result) || 'its work is done'}`;
  if (job.phase === 'prepare') return 'getting ready';
  const s = steps.find(x => x.role === 'coordinator');
  if (s?.status === 'parked') {
    let waits = '';
    try { waits = JSON.parse(s.report ?? '{}').waits ?? ''; } catch { /* an old report */ }
    return waits === 'nova' ? "the lead's plan waits for Nova" : 'the lead waits for its workers';
  }
  return s && EXPERT_WAITS[s.status] ? `the lead ${EXPERT_WAITS[s.status]}` : 'the lead is at work';
}

/**
 * An expert's task at work: its expert, at it or waiting on someone. A step starting leaves the job's line as it was, so
 * a queued expert reads as at work already.
 */
function expertLine(steps: StepRow[]): string {
  const open = steps.filter(s => !['done', 'cancelled', 'failed'].includes(s.status));
  const waiting = open.find(s => EXPERT_WAITS[s.status]);
  if (waiting) return `the expert ${EXPERT_WAITS[waiting.status]}`;
  return open.length ? 'the expert is at work' : 'handed in; the checks run next';
}

/** waiting: on the owner; running: someone has it; done, failed or dropped: nothing more will happen. */
export type TaskState = 'waiting' | 'running' | 'done' | 'failed' | 'dropped';
export interface TaskView {
  id: number; at: number; project: string | null; kind: TaskRow['kind']; title: string; words: string | null;
  state: TaskState; status: string;
  /** What to open: its job, its pull request, or the objective card waiting for Start. */
  jobId: number | null; objectiveId: number | null; pr: number | null; prUrl: string | null;
}

function work(h: Harness, t: TaskRow): Pick<TaskView, 'state' | 'status' | 'jobId' | 'prUrl'> {
  const o = t.objective_id ? h.objectives.get(t.objective_id) : undefined;
  const none = { jobId: null, prUrl: null };
  if (!o) return { ...none, state: 'dropped', status: 'its objective is gone' };
  if (o.status === 'waiting') return { ...none, state: 'waiting', status: 'waits for your Start' };
  if (o.status === 'cancelled') return { ...none, state: 'dropped', status: `dropped${o.decided_by ? ` by ${o.decided_by}` : ''}` };
  if (o.status === 'stopped') return { ...none, state: 'dropped', status: `stopped${o.stopped_why ? `: ${o.stopped_why}` : ''}` };
  const jobs = h.store.all<JobRow>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id', o.id);
  // its pull request ended: merged is done, closed without merging is dropped
  if (o.status === 'merged' || o.status === 'closed') {
    const j = jobs.at(-1);
    const prUrl = [...jobs].reverse().find(x => x.pr_url?.startsWith('http'))?.pr_url ?? null;
    return { jobId: j?.id ?? null, prUrl, state: o.status === 'merged' ? 'done' : 'dropped', status: o.status === 'merged' ? 'merged' : 'pull request closed without merging' };
  }
  // an objective has its task from the moment it starts: with none yet, it is being made. One handed to a lead before
  // team mode was cut, that never got a job, has no one to plan it now: it ends at Nova's next read of GitHub
  if (!jobs.length && o.lead === NOVA) return { ...none, state: 'running', status: 'starting its expert' };
  if (!jobs.length) return { ...none, state: 'dropped', status: "a lead's, from before team mode was cut: no lead plans it any more" };
  const open = jobs.filter(j => !['done', 'failed', 'cancelled'].includes(j.status));
  const j = open.at(-1) ?? jobs.at(-1)!;
  const prUrl = [...jobs].reverse().find(x => x.pr_url?.startsWith('http'))?.pr_url ?? null;
  if (open.length) return { jobId: j.id, prUrl, state: j.status === 'waiting' ? 'waiting' : 'running', status: j.status === 'waiting' ? `job ${j.id} waits: ${j.result ?? 'on you'}` : `job ${j.id}: ${j.status_line ?? jobLine(j, h.store.steps(j.id))}` };
  if (jobs.some(x => x.status === 'done')) return { jobId: j.id, prUrl, state: 'done', status: prUrl ? 'pull request opened' : 'done' };
  if (j.status === 'cancelled') return { jobId: j.id, prUrl, state: 'dropped', status: `job ${j.id} cancelled` };
  return { jobId: j.id, prUrl, state: 'failed', status: `job ${j.id} failed` };
}

function github(h: Harness, t: TaskRow): Pick<TaskView, 'state' | 'status'> {
  // a standing merge order the watcher recorded for it says the most
  const order = t.project && t.pr ? h.store.get<OrderRow>('SELECT * FROM merge_orders WHERE project = ? AND pr = ? AND at >= ? ORDER BY id DESC LIMIT 1', t.project, t.pr, t.at) : undefined;
  if (order) {
    if (order.status === 'waiting') return { state: 'running', status: 'merges once its checks pass' };
    if (order.status === 'merging') return { state: 'running', status: 'merging now' };
    if (order.status === 'merged') return { state: 'done', status: 'merged' };
    return { state: order.status === 'failed' ? 'failed' : 'dropped', status: order.reason ?? order.status };
  }
  const answered = t.project && h.store.get<{ id: number }>("SELECT id FROM chat WHERE who = 'watcher' AND project = ? AND at >= ? AND (? IS NULL OR pr = ?) LIMIT 1", t.project, t.at, t.pr, t.pr);
  if (answered) return { state: 'done', status: 'the git watcher answered' };
  const mail = t.mail_id ? h.store.get<MailRow>('SELECT * FROM mail WHERE id = ?', t.mail_id) : undefined;
  return { state: 'running', status: mail?.read_at ? 'the git watcher is on it' : 'with the git watcher' };
}

/** A task on one of the remote VMs: where its desk stands, as the owner reads it. */
function vm(h: Harness, t: TaskRow): Pick<TaskView, 'state' | 'status'> {
  const v = h.store.get<VmTaskRow>('SELECT * FROM vm_tasks WHERE task_id = ? ORDER BY id DESC LIMIT 1', t.id);
  if (!v) return t.done_at ? { state: 'failed', status: 'its desk never started' } : { state: 'running', status: 'starting its desk' };
  const words: Record<VmTaskRow['status'], [TaskView['state'], string]> = {
    starting: ['running', `sending it to ${v.session}`], sent: ['running', `with ${v.session}`], answered: ['running', `${v.session} replied; waiting for its final word`],
    done: ['done', `${v.session} finished it`], failed: ['failed', 'its desk failed'], timeout: ['failed', `no final reply from ${v.session} in time`], stopped: ['dropped', 'stopped when Nova restarted'],
  };
  const [state, status] = words[v.status];
  return { state, status };
}

function errand(h: Harness, t: TaskRow): Pick<TaskView, 'state' | 'status'> {
  const e = t.errand_id ? h.store.get<ErrandRow>('SELECT * FROM errands WHERE id = ?', t.errand_id) : undefined;
  if (!e) return t.done_at ? { state: 'failed', status: 'no account could do it' } : { state: 'running', status: 'starting' };
  const where = h.accounts.label(e.account);
  if (e.status === 'running') return { state: 'running', status: `on ${where}` };
  return e.status === 'done' ? { state: 'done', status: `done on ${where}` } : { state: 'failed', status: 'failed' };
}

/** The owner's tasks, newest first, each with where it stands now. */
export function taskList(h: Harness, limit = 150): TaskView[] {
  return h.store.all<TaskRow>('SELECT * FROM tasks ORDER BY id DESC LIMIT ?', limit).map(t => {
    const base = { id: t.id, at: t.at, project: t.project, kind: t.kind, title: t.title, words: t.words, objectiveId: t.objective_id, pr: t.pr, jobId: null, prUrl: null };
    if (t.kind === 'work') return { ...base, ...work(h, t) };
    if (t.kind === 'github') return { ...base, ...github(h, t) };
    if (t.kind === 'errand') return { ...base, ...errand(h, t) };
    if (t.kind === 'vm') return { ...base, ...vm(h, t) };
    return { ...base, state: t.done_at ? (t.outcome === 'failed' ? 'failed' : 'done') : 'running', status: t.done_at ? (t.outcome === 'failed' ? 'the look-up failed' : 'answered') : 'being looked up' } as TaskView;
  });
}
