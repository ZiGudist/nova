// The north star: how Nova's work lands against the owner's own. On
// each project with a GitHub repository, over the last 30 days: the pull requests the owner's account opened, as
// Nova's (a nova/ branch) and their own (any other), and how many of each merged. Beside it, from Nova's
// records, how its tasks were proved: their "done when" points met, the critic's reads and send-backs, and checks the
// base failed by itself. GitHub is read at most once a day per project, by Nova's own timer, never during a turn.
import { novaHome } from './config.ts';
import type { JobRow } from './db.ts';
import type { Harness } from './harness.ts';
import { q, run } from './shell.ts';

/** One side's pull requests in the window: how many were opened, and of those, how many merged and closed unmerged. */
export interface Side { opened: number; merged: number; closed: number }
/** A project's landing: Nova's pull requests and the owner's own, as GitHub listed them at `at`. */
export interface Landing { nova: Side; own: Side; at: number; days: number }
/**
 * How Nova's published tasks were proved in the window, from its own records: their "done when" points and how many were
 * met; the tasks the critic read, its reads in all (a task gets two when the first sent it back), the tasks it sent back,
 * and the reads that ran the app, which shows how often a held port or a missing service stops one; and the tasks that
 * found a check their base fails by itself.
 */
export interface Proof { tasks: number; points: number; met: number; criticRead: number; criticReads: number; criticBack: number; criticRan: number; baseRed: number }

const DAY = 24 * 3600_000;
/** The days the north star counts, back from now. */
export const WINDOW_DAYS = 30;
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '–');

/** How a side's pull requests read in a line: "6 of 9 merged (67%), 1 open". */
export function sideLine(s: Side): string {
  const open = s.opened - s.merged - s.closed;
  return `${s.merged} of ${s.opened} merged (${pct(s.merged, s.opened)})${open > 0 ? `, ${open} open` : ''}`;
}

/** Counts pull requests as GitHub lists them into Nova's side and the owner's own, by their branch. */
export function landingOf(prs: { head: string; state: string }[], at: number): Landing {
  const side = (): Side => ({ opened: 0, merged: 0, closed: 0 });
  const nova = side(), own = side();
  for (const p of prs) {
    const s = p.head.startsWith('nova/') ? nova : own;
    s.opened++;
    if (p.state === 'MERGED') s.merged++;
    else if (p.state === 'CLOSED') s.closed++;
  }
  return { nova, own, at, days: WINDOW_DAYS };
}

export class NorthStar {
  private h: Harness;
  private timer: NodeJS.Timeout | null = null;
  /** How a repository's pull requests by the owner's account, created since a day, are listed; tests replace it. */
  list: (repo: string, since: string) => Promise<{ head: string; state: string }[]> = async (repo, since) => {
    const r = await run(`gh pr list --repo ${q(repo)} --author @me --state all --limit 500 --search ${q(`created:>=${since}`)} --json headRefName,state`, novaHome(), { timeoutMs: 90_000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 300));
    return (JSON.parse(r.stdout) as { headRefName: string; state: string }[]).map(p => ({ head: String(p.headRefName ?? ''), state: String(p.state ?? '') }));
  };
  constructor(h: Harness) { this.h = h; }

  /** Nova's own timer: a reading a few minutes after it starts, then once a day. */
  start() {
    const go = () => void this.refreshAll().catch(e => this.h.store.event('northstar', `couldn't read: ${String((e as Error)?.message ?? e).slice(0, 200)}`));
    this.timer = setTimeout(() => { go(); this.timer = setInterval(go, DAY); }, 3 * 60_000);
  }
  stop() { if (this.timer) { clearTimeout(this.timer); clearInterval(this.timer); } this.timer = null; }

  /** Reads every project with a repository whose reading is a day old or more. */
  async refreshAll(now = Date.now()) {
    for (const [project, p] of Object.entries(this.h.cfg.projects)) {
      if (!p.repo || p.paused) continue;
      const last = this.landing(project);
      if (last && now - last.at < DAY) continue;
      await this.refresh(project, now);
    }
  }

  /** Reads one project's landing from GitHub now, and keeps it. */
  async refresh(project: string, now = Date.now()): Promise<Landing> {
    const repo = this.h.project(project).repo;
    if (!repo) throw new Error(`${project} has no GitHub repository`);
    const since = new Date(now - WINDOW_DAYS * DAY).toISOString().slice(0, 10);
    const landing = landingOf(await this.list(repo, since), now);
    this.h.store.setKv(`northstar:${project}`, JSON.stringify(landing));
    this.h.store.changed('northstar');
    return landing;
  }

  /** A project's last reading, or null when there is none. */
  landing(project: string): Landing | null {
    try { const v = JSON.parse(this.h.store.getKv(`northstar:${project}`) ?? 'null'); return v && v.nova && v.own ? v as Landing : null; } catch { return null; }
  }

  /** How a project's tasks that opened or added to a pull request in the window were proved, from Nova's records. */
  proof(project: string, now = Date.now()): Proof {
    const jobs = this.h.store.all<JobRow>("SELECT * FROM jobs WHERE project = ? AND practice IS NULL AND kind = 'expert' AND status = 'done' AND pr_url LIKE 'http%' AND updated_at > ?", project, now - WINDOW_DAYS * DAY);
    const out: Proof = { tasks: jobs.length, points: 0, met: 0, criticRead: 0, criticReads: 0, criticBack: 0, criticRan: 0, baseRed: 0 };
    type Read = { verdict?: string; app?: { state?: string } };
    for (const j of jobs) {
      let points: string[] = [], review: { critic?: Read & { sentBack?: boolean; reads?: number; first?: Read }; checks?: { skipped?: string }[] } = {};
      try { points = JSON.parse(j.brief).done_when ?? []; } catch { /* none */ }
      try { review = JSON.parse(j.review ?? '{}'); } catch { /* none */ }
      const expert = this.h.store.steps(j.id).find(s => s.role === 'expert' && s.report);
      let given: { met?: boolean }[] = [];
      try { given = expert ? JSON.parse(expert.report!).done_when ?? [] : []; } catch { /* none */ }
      out.points += points.length;
      out.met += points.filter((_, i) => given[i]?.met === true).length;
      // each read the critic finished: the newest, and read 1 kept beside it (a record from before the loop is one read)
      const c = review.critic, reads: Read[] = !c ? [] : (c.reads ?? 1) >= 2 && c.first ? [c.first, c] : [c];
      const real = reads.filter(r => r.verdict !== 'none');
      if (real.length) out.criticRead++;
      out.criticReads += real.length;
      out.criticRan += reads.filter(r => r.app?.state === 'ran').length;
      if (c?.sentBack) out.criticBack++;
      if ((review.checks ?? []).some(c => /^already fails on /.test(c.skipped ?? ''))) out.baseRed++;
    }
    return out;
  }

  /** The brief's lines: each project's landing against the owner's own, and how its tasks were proved. */
  lines(now = Date.now()): string[] {
    const out: string[] = [];
    for (const [project, p] of Object.entries(this.h.cfg.projects)) {
      const l = this.landing(project), pr = this.proof(project, now);
      if (!l && !pr.tasks) continue;
      const parts = [
        l ? `Nova's pull requests ${sideLine(l.nova)}; yours ${sideLine(l.own)}` : '',
        pr.tasks ? `${pr.tasks} task${pr.tasks === 1 ? '' : 's'} proved ${pr.met} of ${pr.points} "done when" points; the critic read ${pr.criticRead} in ${pr.criticReads} read${pr.criticReads === 1 ? '' : 's'}, sent ${pr.criticBack} back and ran the app in ${pr.criticRan} read${pr.criticRan === 1 ? '' : 's'}${pr.baseRed ? `; ${pr.baseRed} found a check its base fails by itself` : ''}` : '',
      ].filter(Boolean);
      out.push(`${p.label ?? project}, last ${WINDOW_DAYS} days: ${parts.join('. ')}.`);
    }
    return out;
  }
}
