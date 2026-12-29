// The lead's work as the pages show it (src/coordinator.ts runs it): its newest plan and Nova's decision on it, each slice
// with the expert's task that does it, where it stands and its pull request, and the order to merge them, which is the
// lead's final report's once it ended. Read from the database and Nova's last read of GitHub, and nothing else: it holds
// no path, account or note of Nova's, so the phone gets it as the Mac does. A plan's words are the lead's, outside text.
import { COORDINATOR, type PlanBody } from './coordinator.ts';
import type { JobRow, ObjectiveRow, PlanRow } from './db.ts';
import type { Harness } from './harness.ts';
import { jobPr } from './objectives.ts';

/** Where a slice stands: its task not started, at work or ended without a pull request, its pull request's state, or dropped by the lead. */
export type SliceState = 'not-started' | 'at-work' | 'pr-open' | 'merged' | 'closed' | 'no-pr' | 'failed' | 'cancelled' | 'dropped';
export interface LeadSlice {
  key: string; title: string; depends_on: string[]; state: SliceState;
  /** What the slice's expert is to do: only in the thread, which has room for it. */
  brief?: string;
  /** The expert's task that does it, once it started. */
  job: number | null;
  pr: { number: number; url: string; state: 'open' | 'merged' | 'closed'; checks: string | null; draft: boolean } | null;
  /** Why the lead dropped it, from its final report. */
  why: string | null;
}
export interface LeadView {
  /** The lead's own job and how it stands, once it has one. */
  job: number | null; status: string | null;
  /** Its newest plan and who decided it ('nova', or 'owner' through Nova); null until it submits one. */
  plan: { id: number; status: PlanRow['status']; by: string | null } | null;
  slices: LeadSlice[];
  /** The slices' keys in the order to merge them: the plan's, then the lead's final report's. */
  mergeOrder: string[];
  /** True once the lead ended with its final report. */
  final: boolean;
}

const list = (x: unknown) => (Array.isArray(x) ? x : []).map(v => String(v ?? '').trim()).filter(Boolean);
/** Stored JSON as an object, or null when it is unreadable or anything else: the board never fails over one row. */
const record = (text: string | null | undefined): Record<string, any> | null => {
  try { const v = text ? JSON.parse(text) : null; return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
};

/** The lead's view of an objective it runs; null for any other. `briefs`: each slice's brief too. */
export function leadView(h: Harness, o: ObjectiveRow, briefs = false): LeadView | null {
  if (o.coordinated !== 1) return null;
  const lead = h.lead.of(o.id), p = lead ? h.lead.latest(lead.id) : undefined;
  const body: Partial<PlanBody> = record(p?.body) ?? {};
  // its final report, while its job is done: the slices it dropped and why, and the merge order it settled on
  const r = lead?.status === 'done' ? record(h.store.steps(lead.id).find(s => s.role === COORDINATOR)?.report) : null;
  const end = r?.status === 'done' ? r : null, drops: { key?: unknown; outcome?: unknown; why?: unknown }[] = Array.isArray(end?.slices) ? end.slices : [];
  const workers = new Map(h.lead.workers(o.id).map(w => [w.slice, w]));
  const read = h.pulls.get(o.project);
  const prOf = (w: JobRow): LeadSlice['pr'] => {
    const n = jobPr(w);
    if (!n) return null;
    const open = read?.open.find(x => x.number === n), gone = read?.recent.find(x => x.number === n);
    // one Nova's last read doesn't show is open while its objective is, as the board's own card reads it
    const state = open ? 'open' : gone ? (gone.state === 'MERGED' ? 'merged' : 'closed') : o.status === 'merged' ? 'merged' : o.status === 'closed' ? 'closed' : 'open';
    return { number: n, url: open?.url ?? gone?.url ?? (w.pr_url?.startsWith('https://') ? w.pr_url : o.repo ? `https://github.com/${o.repo}/pull/${n}` : ''), state, checks: open?.checks ?? null, draft: !!open?.draft };
  };
  const slices = (Array.isArray(body.slices) ? body.slices : []).map((s): LeadSlice => {
    const key = String(s?.key ?? ''), w = workers.get(key), pr = w ? prOf(w) : null;
    const dropped = drops.find(x => x?.key === key && x.outcome === 'dropped');
    // a task at work is the slice at work, on its pull request when it went back to it
    const state: SliceState = dropped ? 'dropped' : !w ? 'not-started' : w.status === 'running' || w.status === 'waiting' ? 'at-work'
      : pr ? ({ open: 'pr-open', merged: 'merged', closed: 'closed' } as const)[pr.state] : w.status === 'done' ? 'no-pr' : w.status === 'failed' ? 'failed' : 'cancelled';
    return { key, title: String(s?.title ?? ''), ...(briefs ? { brief: String(s?.brief ?? '') } : {}), depends_on: list(s?.depends_on), state, job: w?.id ?? null, pr, why: dropped ? String(dropped.why ?? '') : null };
  });
  return { job: lead?.id ?? null, status: lead?.status ?? null, plan: p ? { id: p.id, status: p.status, by: p.decided_by } : null, slices, mergeOrder: list(end ? end.merge_order : body.merge_order), final: !!end };
}
