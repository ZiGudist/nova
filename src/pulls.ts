// Pull requests: what GitHub says about each project's open pull requests, read through the owner's own gh sign-in
// by plain code every few minutes. Merging, updating a branch and commenting run only on the owner's own click or
// word, except that Nova keeps its own pull requests current with their base when a setting allows it, and that with a
// project's auto mode on, plain code merges Nova's own pull requests there once auto mode's gate passes (src/auto.ts).
// Turning one of the owner's own into a draft and marking it ready run on their word or click too. Agents never get
// these: the rules keep `gh pr merge` and marking ready blocked for every agent.
import { novaHome, type ProjectConfig } from './config.ts';
import type { DraftRow, NoiseRow, OrderRow } from './db.ts';
import type { Harness } from './harness.ts';
import { AUTO_ORDER, SELF_ORDER } from './improve.ts';
import { ownerName } from './owner.ts';
import { q, run, tail } from './shell.ts';

export type ChecksState = 'success' | 'failure' | 'pending' | 'none';
/** A GitHub Actions run, or a status an outside service posted, which has no run or log on GitHub. */
export interface Check {
  name: string; kind: 'run' | 'status'; state: 'success' | 'failure' | 'pending' | 'skipped'; url: string | null;
  /** What the check says about itself: a status's description, or a run's title. */
  detail: string | null;
  /** Why it doesn't count here: it failed the same way on several pull requests, or for a reason outside the code. */
  notCounted?: string;
}
/** A check failing for a reason outside the code (the same way on several pull requests); it isn't counted while it fails with the same message. */
export interface Noise { name: string; detail: string | null; reason: string }
export interface Pull {
  number: number; title: string; url: string; author: string; draft: boolean; createdAt: string; updatedAt: string;
  base: string; head: string; headOid: string; fork: boolean;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; mergeState: string; review: string | null;
  /** The state of the checks that count, and the counted ones that failed. */
  checks: ChecksState; failing: Check[]; checkCount: number;
  /** Every check on the head commit: passed, running, failed and skipped, counted or not. */
  checkList: Check[];
  files: string[]; additions: number; deletions: number; changedFiles: number;
  /** Opened from the owner's GitHub account, which Nova's pull requests use too. */
  ours: boolean;
  /** Its author is one of the owner's (trustedActor). Anyone else's is outside: Nova only reads it, and names it by number. */
  trusted: boolean;
  /** Opened by a Nova job. */
  nova: boolean; jobId: number | null;
  /** Commits on the base branch that this pull request doesn't have yet; null when unknown. */
  behindBy: number | null;
  /** Each reviewer's latest reviews, from both of GitHub's lists, one row each; empty when GitHub gave none, and for an outside pull request, whose reviews aren't read. */
  reviews?: Review[];
}
/** One review: who, its state and when, GitHub's id for it and its author's type, and whether its author counts (trustedActor). */
export interface Review { by: string; state: string; at: string; id?: string; type?: string | null; trusted?: boolean }
/** A review comment an outside reviewer marked Critical or Major, still open on a pull request. */
export interface ReviewFinding { id: number; by: string; severity: 'critical' | 'major'; path: string; line: number | null; body: string; url: string }
export interface Closed {
  number: number; title: string; url: string; state: 'MERGED' | 'CLOSED'; at: string; author: string; base: string; head: string; ours: boolean; trusted: boolean; fork: boolean;
  /** The checks that failed on its last commit: a merged pull request that failed one shows it doesn't stop work. */
  failing: Check[];
}
export interface ProjectPulls {
  project: string; repo: string | null; base: string; viewer: string | null; mergeMethod: 'MERGE' | 'SQUASH' | 'REBASE' | null;
  baseOid: string | null; baseChecks: Check[]; open: Pull[]; recent: Closed[]; at: number; error?: string;
  /** When this read asked GitHub: a merge after it makes what it read stale for auto mode. */
  asked?: number;
}

const CHECKS = 'statusCheckRollup{state contexts(first:50){nodes{__typename ... on CheckRun{name conclusion status detailsUrl title} ... on StatusContext{context state description targetUrl}}}}';
const REVIEW_FIELDS = 'id author{__typename login} authorAssociation state submittedAt';
const REVIEW_LISTS = `latestReviews(first:100){nodes{${REVIEW_FIELDS}}} latestOpinionatedReviews(first:100){nodes{${REVIEW_FIELDS}}}`;
const PR_FIELDS = `number title url state isDraft createdAt updatedAt author{__typename login} authorAssociation baseRefName headRefName headRefOid isCrossRepository mergeable mergeStateStatus reviewDecision additions deletions changedFiles files(first:100){nodes{path}} commits(last:1){nodes{commit{${CHECKS}}}}`;
const LIST_QUERY = `query($owner:String!,$name:String!,$base:String!){viewer{login} repository(owner:$owner,name:$name){viewerDefaultMergeMethod baseRef:ref(qualifiedName:$base){target{oid ... on Commit{${CHECKS}}}} open:pullRequests(first:50,states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PR_FIELDS}}} recent:pullRequests(first:20,states:[MERGED,CLOSED],orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url state mergedAt closedAt author{__typename login} authorAssociation isCrossRepository baseRefName headRefName commits(last:1){nodes{commit{${CHECKS}}}}}}}}`;
const ONE_QUERY = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){${PR_FIELDS} ${REVIEW_LISTS}}}}`;

/**
 * The state of a commit's checks, every check, and the counted ones that failed. A repository without CI has none.
 * A failing check found failing for an outside reason, with the same message as then, doesn't count.
 */
export function readChecks(rollup: any, noise: readonly Noise[] = []): { checks: ChecksState; failing: Check[]; count: number; items: Check[] } {
  if (!rollup) return { checks: 'none', failing: [], count: 0, items: [] };
  const items: Check[] = (rollup.contexts?.nodes ?? []).map((n: any): Check => n.__typename === 'CheckRun'
    ? { name: n.name, kind: 'run', url: n.detailsUrl ?? null, detail: n.title ?? null, state: n.status !== 'COMPLETED' ? 'pending' : n.conclusion === 'SUCCESS' ? 'success' : ['NEUTRAL', 'SKIPPED'].includes(n.conclusion) ? 'skipped' : 'failure' }
    : { name: n.context, kind: 'status', url: n.targetUrl ?? null, detail: n.description ?? null, state: n.state === 'SUCCESS' ? 'success' : ['PENDING', 'EXPECTED'].includes(n.state) ? 'pending' : 'failure' });
  // checks that were all skipped tested nothing: no CI, whatever green GitHub's rollup shows. A job-level `if` that doesn't
  // match leaves such a check on every commit, on another repository or in a pull request that turns its jobs off, and
  // auto mode's rule 14 rests on this count
  if (items.length && items.every(i => i.state === 'skipped')) return { checks: 'none', failing: [], count: 0, items };
  for (const i of items) {
    const known = i.state === 'failure' ? noise.find(x => x.name === i.name && (x.detail === null || x.detail === i.detail)) : undefined;
    if (known) i.notCounted = known.reason;
  }
  const counted = items.filter(i => !i.notCounted);
  // with every check counted, GitHub's own verdict (it also knows about required checks that haven't reported yet)
  const checks: ChecksState = counted.length === items.length
    ? rollup.state === 'SUCCESS' ? 'success' : ['FAILURE', 'ERROR'].includes(rollup.state) ? 'failure' : 'pending'
    : counted.some(i => i.state === 'failure') ? 'failure' : counted.some(i => i.state === 'pending') ? 'pending' : counted.some(i => i.state === 'success') ? 'success' : 'none';
  return { checks, failing: counted.filter(i => i.state === 'failure'), count: items.length, items };
}

/**
 * Whether a review bot wrote something, whose findings come back to Nova's experts: a Bot by GitHub's own type, which it
 * gives only to apps installed on the repository. Where there is a type nothing else qualifies, so a User never does,
 * whatever its login holds; REST's names, and an answer with no type, count by the exact logins or an app's [bot] ending.
 */
export const reviewBot = (login: string, type?: string | null) => (type ? type === 'Bot' : login === 'coderabbitai' || /\[bot\]$/.test(login));
/** GitHub's word that someone works on a repository with its owner. Its others are CONTRIBUTOR, FIRST_TIMER, FIRST_TIME_CONTRIBUTOR, MANNEQUIN and NONE. */
const WORKS_HERE = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
/**
 * Whether an author or reviewer is one of the owner's, on any repository: the viewer, someone GitHub says works on it with
 * them, or a bot (reviewBot). GitHub says it at each read, so a contributor who becomes a collaborator counts from then on.
 */
export function trustedActor(login: string, association: unknown, viewer: string | null, type?: string | null): boolean {
  return (!!login && login === viewer) || WORKS_HERE.has(String(association)) || reviewBot(login, type);
}
/** Whether the author of a pull request, as GitHub's GraphQL describes it, is one of the owner's. */
const authorTrusted = (n: any, viewer: string | null) => trustedActor(String(n.author?.login ?? ''), n.authorAssociation, viewer, n.author?.__typename);

const OPINIONS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
/** What each trusted reviewer stands on: their newest of APPROVED, CHANGES_REQUESTED and DISMISSED. A later COMMENTED changes nothing. */
function opinions(reviews: readonly Review[]): Review[] {
  const newest = new Map<string, Review>();
  for (const r of reviews) {
    if (!r.trusted || !OPINIONS.has(r.state)) continue;
    const had = newest.get(r.by);
    if (!had || Date.parse(r.at) > Date.parse(had.at)) newest.set(r.by, r);
  }
  return [...newest.values()];
}
/** The latest review of each trusted reviewer who stands on asking for changes. */
export const changesAsked = (p: { reviews?: Review[] }) => opinions(p.reviews ?? []).filter(r => r.state === 'CHANGES_REQUESTED');

/**
 * A pull request's reviews, from both of GitHub's lists: `latestOpinionatedReviews` alone names some change requests and
 * `latestReviews` alone others, and a bot's new COMMENTED review comes from the latter. One row per review.
 */
function readReviews(n: any, viewer: string | null): Review[] {
  const rows = new Map<string, Review>();
  for (const r of [...n.latestReviews?.nodes ?? [], ...n.latestOpinionatedReviews?.nodes ?? []]) {
    const by = String(r?.author?.login ?? ''), type = r?.author?.__typename ?? null, state = String(r?.state ?? ''), at = String(r?.submittedAt ?? '');
    rows.set(r?.id ?? `${by}\u0000${state}\u0000${at}`, { by, state, at, ...(r?.id ? { id: String(r.id) } : {}), type, trusted: trustedActor(by, r?.authorAssociation, viewer, type) });
  }
  return [...rows.values()];
}
/** How many reviews one read lists of each of GitHub's lists: a list that long may be cut. */
const REVIEWS_LISTED = 100;
/**
 * Where a pull request's review stands: changes asked or an approval only from a trusted reviewer, never from GitHub's
 * decision alone, which can't say whose; its REVIEW_REQUIRED stays. A flood of reviews can push a trusted reviewer's out of a
 * full list, so there GitHub's request for changes stands, for the owner to read: it holds the card, and sends nothing back.
 */
function reviewState(n: any, reviews: readonly Review[]): string | null {
  const decision = n.reviewDecision, said = opinions(reviews);
  if (said.some(r => r.state === 'CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';
  if (decision === 'CHANGES_REQUESTED' && [n.latestReviews, n.latestOpinionatedReviews].some(l => (l?.nodes?.length ?? 0) >= REVIEWS_LISTED)) return decision;
  if (decision === 'REVIEW_REQUIRED') return decision;
  return said.some(r => r.state === 'APPROVED') ? 'APPROVED' : null;
}

/** One pull request as GitHub's GraphQL describes it, read into what Nova needs. */
export function readPull(n: any, viewer: string | null, jobs: Map<string, number>, noise: readonly Noise[] = []): Pull {
  const c = readChecks(n.commits?.nodes?.[0]?.commit?.statusCheckRollup, noise);
  const jobId = jobs.get(n.url) ?? null, reviews = readReviews(n, viewer);
  return {
    number: n.number, title: n.title, url: n.url, author: n.author?.login ?? 'ghost', draft: !!n.isDraft, createdAt: n.createdAt, updatedAt: n.updatedAt,
    base: n.baseRefName, head: n.headRefName, headOid: n.headRefOid, fork: !!n.isCrossRepository,
    mergeable: n.mergeable ?? 'UNKNOWN', mergeState: n.mergeStateStatus ?? 'UNKNOWN', review: reviewState(n, reviews), reviews,
    checks: c.checks, failing: c.failing, checkCount: c.count, checkList: c.items,
    files: (n.files?.nodes ?? []).map((f: { path: string }) => f.path), additions: n.additions ?? 0, deletions: n.deletions ?? 0, changedFiles: n.changedFiles ?? 0,
    ours: !!viewer && n.author?.login === viewer, trusted: authorTrusted(n, viewer), nova: jobId !== null || (!n.isCrossRepository && String(n.headRefName).startsWith('nova/')), jobId, behindBy: null,
  };
}

/**
 * Why a pull request can't be merged at all right now, or null when it can. `head` is the commit the owner saw.
 * Checks never block: failed or running ones only need their OK (see unsettledChecks).
 */
export function mergeBlocker(p: { state?: string; draft: boolean; headOid: string; mergeable: string }, head: string): string | null {
  if (p.state && p.state !== 'OPEN') return `it is ${p.state.toLowerCase()}`;
  if (p.draft) return 'it is still a draft';
  if (p.headOid !== head) return 'it has new commits since you looked; look at it again first';
  if (p.mergeable === 'CONFLICTING') return 'it conflicts with its base branch';
  if (p.mergeable !== 'MERGEABLE') return "GitHub hasn't finished checking whether it merges cleanly; try again in a moment";
  return null;
}

/** The counted checks that failed or are still running: the owner confirms these by name before a merge. */
export function unsettledChecks(p: { checkList?: Check[] }): string[] {
  return (p.checkList ?? []).filter(c => !c.notCounted && (c.state === 'failure' || c.state === 'pending')).map(c => c.name);
}

// a stranger's pull request can fill an answer (100 file names of 4 KB each): it must still parse, or the whole read fails with it
const gh = (args: string, timeoutMs = 45_000) => run(`gh ${args}`, novaHome(), { timeoutMs, limit: 64 * 1024 * 1024 });

/**
 * How serious a review comment says it is, from the marks CodeRabbit puts at its top ("_🔴 Critical_", "_🟠 Major_"):
 * only its first lines count, so a word in the text below never does. Null for anything else.
 */
export function severityOf(body: string): 'critical' | 'major' | null {
  const head = body.split('\n').slice(0, 3).join('\n');
  if (/🔴\s*Critical(?![A-Za-z])|_Critical_/.test(head)) return 'critical';
  if (/🟠\s*Major(?![A-Za-z])|_Major_/.test(head)) return 'major';
  return null;
}
const THREADS = 'query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved isOutdated comments(first:1){nodes{databaseId author{__typename login} body path line url}}}}}}}';
/** The findings of a pull request's review threads: each thread's first comment by a review bot, marked Critical or Major, when the thread is neither resolved nor outdated. */
function findingsOf(threads: any[]): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  for (const t of threads) {
    const c = t?.comments?.nodes?.[0];
    if (!c || t.isResolved || t.isOutdated || !reviewBot(String(c.author?.login ?? ''), c.author?.__typename)) continue;
    const severity = severityOf(String(c.body ?? ''));
    if (severity) out.push({ id: Number(c.databaseId), by: String(c.author.login), severity, path: String(c.path ?? ''), line: Number.isInteger(c.line) ? c.line : null, body: String(c.body ?? '').slice(0, 4000), url: String(c.url ?? '') });
  }
  return out;
}
/**
 * A pull request's open review comments that a review bot marked Critical or Major: each thread's first comment, when
 * the thread is neither resolved nor outdated. Their text is outside text, cut short here.
 */
export async function reviewFindings(repo: string, n: number): Promise<ReviewFinding[]> {
  const [owner, name] = repo.split('/');
  const r = await gh(`api graphql -f query=${q(THREADS)} -f owner=${q(owner)} -f name=${q(name)} -F n=${n}`);
  let threads: any[] = [];
  try { threads = JSON.parse(r.stdout)?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []; } catch { throw new Error(`GitHub didn't answer: ${ghError(r)}`); }
  return findingsOf(threads);
}
/**
 * The review lists of these pull requests, by number. They come by a read of their own: a list of 50 pull requests already
 * takes about 8 seconds of the 10 GitHub gives one query (measured on cli/cli), and both lists with it time out, while
 * alone they take a second or two. A read that fails throws.
 */
async function reviewLists(repo: string, numbers: number[]): Promise<Map<number, any>> {
  if (!numbers.length) return new Map();
  const [owner, name] = repo.split('/');
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${numbers.map(n => `pr${n}:pullRequest(number:${Number(n)}){${REVIEW_LISTS}}`).join(' ')}}}`;
  const r = await gh(`api graphql -f query=${q(query)} -f owner=${q(owner)} -f name=${q(name)}`);
  let found: any = null;
  try { found = JSON.parse(r.stdout)?.data?.repository; } catch { /* the error says why */ }
  if (r.code !== 0 || !found) throw new Error(`GitHub didn't answer: ${ghError(r)}`);
  return new Map(numbers.map(n => [n, found[`pr${n}`]]));
}
/** What a trusted reviewer wrote with their request for changes: the review's own text and its comments on the code. */
export interface ReviewText { by: string; body: string; comments: { path: string; line: number | null; body: string }[] }
const REVIEW_TEXT = 'query($id:ID!){node(id:$id){... on PullRequestReview{author{__typename login} authorAssociation state body comments(first:20){nodes{path line body}}}}}';
/**
 * The text of one review, by its id: outside text, and the only words Nova reads of a request for changes, so a stranger's
 * review or comment beside it is never fetched. A read that fails throws. A review that isn't a trusted reviewer's request
 * any more gives null.
 */
export async function reviewText(id: string, viewer: string | null): Promise<ReviewText | null> {
  const r = await gh(`api graphql -f query=${q(REVIEW_TEXT)} -f id=${q(id)}`);
  let data: any = null;
  try { data = JSON.parse(r.stdout)?.data; } catch { /* the error says why */ }
  if (r.code !== 0 || !data) throw new Error(`GitHub didn't answer: ${ghError(r)}`);
  const n = data.node, by = String(n?.author?.login ?? '');
  if (n?.state !== 'CHANGES_REQUESTED' || !trustedActor(by, n.authorAssociation, viewer, n.author?.__typename)) return null;
  return { by, body: String(n.body ?? ''), comments: (n.comments?.nodes ?? []).map((c: any) => ({ path: String(c?.path ?? ''), line: Number.isInteger(c?.line) ? c.line : null, body: String(c?.body ?? '') })) };
}
/** How many review threads one read lists: a list that long may be cut. */
export const THREADS_LISTED = 100;
/**
 * Auto mode's read of a pull request's open findings, right before it merges (src/auto.ts): strict, so a read that
 * failed throws, by gh's exit code or an answer with no thread list (gh prints GitHub's error body to stdout, which
 * parses), and `cut` says GitHub listed as many threads as one read gives, so some may be missing.
 */
export async function autoFindings(repo: string, n: number): Promise<{ findings: ReviewFinding[]; cut: boolean }> {
  const [owner, name] = repo.split('/');
  const r = await gh(`api graphql -f query=${q(THREADS)} -f owner=${q(owner)} -f name=${q(name)} -F n=${n}`);
  let threads: unknown;
  try { threads = JSON.parse(r.stdout)?.data?.repository?.pullRequest?.reviewThreads?.nodes; } catch { threads = undefined; }
  if (r.code !== 0 || !Array.isArray(threads)) throw new Error(`GitHub didn't answer: ${ghError(r)}`);
  return { findings: findingsOf(threads), cut: threads.length >= THREADS_LISTED };
}
/** Why Nova won't switch this pull request between draft and ready, or null: only the owner's own, on its repository's branches. */
export function draftRefusal(p: { number: number; author: string; ours?: boolean; fork: boolean }): string {
  return p.fork ? `#${p.number} comes from a fork: Nova only switches pull requests on its own branches.` : `#${p.number} is ${p.author}'s pull request, not yours: Nova only switches your own.`;
}
/** Where Nova keeps the commit it last asked GitHub to bring a pull request up to date from. */
const updateAsked = (project: string, number: number) => `pr-update-asked:${project}#${number}`;
const ghError = (r: { stderr: string; stdout: string }) => tail((r.stderr || r.stdout).trim().replace(/^gh: /, ''), 400);

/**
 * A line about one of the owner's own orders on a pull request (their standing order taken, stopped, waiting on their
 * Update, failed, or a merge done): a headline, so it shows in the main chat, where they give their orders, as well as in the
 * thread of the objective whose pull request it is.
 */
const FOR_OWNER = { headline: true } as const;
/** A pull request's title as a chat line quotes it, which Nova reads as coming from plain code: never an outside one's. */
const named = (p: { title: string; trusted?: boolean }) => (p.trusted === false ? '' : ` "${p.title}"`);

export class Pulls {
  private h: Harness;
  private cache = new Map<string, ProjectPulls>();
  private reading = new Map<string, Promise<ProjectPulls>>();
  private timer: NodeJS.Timeout | null = null;
  constructor(h: Harness) { this.h = h; }
  /** How plain code runs gh for a switch between draft and ready; tests replace it. */
  ghRun = gh;
  /** How auto mode reads a pull request's open review findings right before it merges (autoFindings); tests replace it. */
  findings: (repo: string, n: number) => Promise<{ findings: ReviewFinding[]; cut: boolean }> = autoFindings;
  /** Automatic merges under way in this process, by order, and the projects with one: at most one per project at a time. */
  private mergingNow = new Set<number>();
  private autoBusy = new Set<string>();
  /** When Nova's code last merged a pull request of each project: a read asked before it is stale for auto mode. */
  private mergedAt = new Map<string, number>();

  all(): ProjectPulls[] { return Object.keys(this.h.cfg.projects).flatMap(k => this.cache.get(k) ?? []); }
  get(project: string) { return this.cache.get(project); }

  /**
   * Our pull requests that are green, free of conflicts and not drafts: each waits for the owner's Merge, unless they said
   * not now for that commit. One with a standing order merges by itself and doesn't wait on them, apart from an automatic
   * order held on anything but its notice's wait or running checks: that one shows, with why auto mode holds it (`held`).
   */
  ready() {
    const order = (project: string, n: number) => this.h.store.get<{ status: string; words: string; reason: string | null; hold_card: number | null }>("SELECT status, words, reason, hold_card FROM merge_orders WHERE project = ? AND pr = ? AND status IN ('waiting', 'merging') ORDER BY id DESC LIMIT 1", project, n);
    const shown = (o: ReturnType<typeof order>) => !o || (o.status === 'waiting' && o.words === AUTO_ORDER && o.hold_card === 1);
    return this.all().flatMap(x => x.open.filter(p => p.ours && !p.fork && !p.draft && p.mergeable === 'MERGEABLE' && (p.checks === 'success' || p.checks === 'none') && p.review !== 'CHANGES_REQUESTED' && this.h.store.getKv(`merge-later:${x.repo}#${p.number}`) !== p.headOid
      && shown(order(x.project, p.number)))
      .map(p => ({ project: x.project, label: this.h.cfg.projects[x.project]?.label ?? x.project, repo: x.repo, number: p.number, title: p.title, url: p.url, head: p.head, base: p.base, headOid: p.headOid, checks: p.checks, checkCount: p.checkCount, checkList: p.checkList, nova: p.nova, jobId: p.jobId, method: (this.h.cfg.projects[x.project]?.mergeMethod ?? x.mergeMethod ?? 'MERGE').toLowerCase(), held: order(x.project, p.number)?.reason ?? null })));
  }
  /** The owner's "not now" for a pull request at this commit; a new commit brings the card back. */
  later(project: string, number: number, head: string) { const x = this.cache.get(project); if (x?.repo) this.h.store.setKv(`merge-later:${x.repo}#${number}`, head); this.h.store.changed('pulls'); }

  drafts() { return this.h.store.all<DraftRow>("SELECT * FROM drafts WHERE status = 'waiting' ORDER BY id"); }

  // ---------- merge when green: the owner's standing order for one pull request ----------

  /** Orders still waiting, for one project or all. */
  orders(project?: string) {
    return project ? this.h.store.all<OrderRow>("SELECT * FROM merge_orders WHERE project = ? AND status IN ('waiting', 'merging') ORDER BY id", project)
      : this.h.store.all<OrderRow>("SELECT * FROM merge_orders WHERE status IN ('waiting', 'merging') ORDER BY id");
  }

  /**
   * Records the owner's order to merge a pull request once its checks pass, pinned to the commit it is on now, with the
   * checks they allowed to fail. `words` are their own; a newer order for the same pull request replaces a waiting one.
   * `auto`: auto mode's order (src/auto.ts), refused unless the pull request is still on the commit its job's gates
   * judged, ready for review and into the project's base; it replaces only an automatic order, never the owner's own.
   */
  async orderMerge(project: string, number: number, allowed: string[], words: string, requestMail: number | null, by: string, o: { quiet?: boolean; auto?: { job: number; judged: string } } = {}): Promise<OrderRow & { checks: string[] }> {
    const repo = await this.repoOf(project);
    const pr = await this.fetchOne(repo, number, this.noise(project));
    if (pr.state !== 'OPEN') throw new Error(`Pull request #${number} is ${pr.state.toLowerCase()}.`);
    if (pr.fork) throw new Error(`Pull request #${number} comes from a fork; Nova only merges branches of ${repo}.`);
    // like "merge N" and the Merge button: only the owner's own pull requests, Nova's included
    const viewer = this.cache.get(project)?.viewer ?? (await this.refresh(project))[0]?.viewer ?? null;
    if (!viewer) throw new Error(`Nova couldn't tell whose pull request #${number} is: it hasn't read ${repo} yet. Try again in a minute.`);
    if (pr.author !== viewer) throw new Error(`Pull request #${number} is ${pr.author}'s, not ${ownerName()}'s: Nova only merges ${ownerName()}'s own.`);
    if (o.auto) {
      // orderMerge pins the head it reads now: an automatic order only ever pins the commit the gates judged
      if (pr.headOid !== o.auto.judged) throw new Error(`its head ${pr.headOid.slice(0, 7)} is not the commit the gates judged, ${o.auto.judged.slice(0, 7)}`);
      if (pr.draft) throw new Error('it is a draft');
      if (pr.base !== this.h.project(project).base) throw new Error(`it goes into ${pr.base}, not ${this.h.project(project).base}`);
    }
    const now = Date.now();
    this.h.store.run(`UPDATE merge_orders SET status = 'cancelled', reason = 'a newer order replaced it', decided_at = ? WHERE project = ? AND pr = ? AND status = 'waiting'${o.auto ? ' AND words = ?' : ''}`, now, project, number, ...(o.auto ? [AUTO_ORDER] : []));
    const clean = [...new Set(allowed.map(a => a.trim()).filter(Boolean))];
    const r = this.h.store.run("INSERT INTO merge_orders (at, project, repo, pr, title, head, allowed, words, request_mail, status, job_id) VALUES (?,?,?,?,?,?,?,?,?, 'waiting', ?)",
      now, project, repo, number, pr.title, pr.headOid, JSON.stringify(clean), words, requestMail, o.auto?.job ?? null);
    const order = this.h.store.get<OrderRow>('SELECT * FROM merge_orders WHERE id = ?', Number(r.lastInsertRowid))!;
    this.h.store.event('merge-order', `${repo}#${number} at ${pr.headOid.slice(0, 7)}, allowed to fail: ${clean.join(', ') || 'none'}, recorded by ${by}`);
    // Nova's own check on itself says it in its thread instead, and the owner isn't told (src/improve.ts)
    if (!o.quiet) this.h.store.say('watcher', `${this.watcherName(project)}: I'll merge #${number} "${pr.title}" into ${pr.base} as soon as its checks pass at ${pr.headOid.slice(0, 7)}${clean.length ? `, apart from ${clean.join(', ')}, which may fail` : ''}. New commits, a conflict or another failed check stop it. Say "cancel merge ${number}" to stop it.`, { project, pr: number }, null, undefined, null, FOR_OWNER);
    this.h.store.changed('pulls');
    void this.refresh(project).catch(() => {});
    return { ...order, checks: pr.checkList.map(c => c.name) };
  }

  // its pull requests' own lines, spoken as 'watcher': the speaker the phone and the Mac app notify for
  private watcherName(project: string) { return `${this.h.cfg.projects[project]?.label ?? project} pull requests`; }

  /**
   * Stops a waiting order. `owner`: the owner's own cancel ("cancel merge N", Cancel), which an automatic order keeps as a
   * mark, so a later publish on that pull request never brings it back. `line` says it in other words, `quiet` not at all.
   */
  cancelOrder(id: number, why: string, opts: { owner?: boolean; line?: string; quiet?: boolean } = {}) {
    const o = this.h.store.get<OrderRow>('SELECT * FROM merge_orders WHERE id = ?', id);
    if (!o || o.status !== 'waiting') return false;
    if (!this.h.store.run("UPDATE merge_orders SET status = 'cancelled', reason = ?, decided_at = ? WHERE id = ? AND status = 'waiting'", why, Date.now(), id).changes) return false;
    if (opts.owner && o.words === AUTO_ORDER) this.h.store.setKv(`auto-cancelled:${o.repo}#${o.pr}`, String(Date.now()));
    this.h.store.event('merge-order', `${o.repo}#${o.pr} order cancelled: ${why}`);
    if (!opts.quiet) this.h.store.say('watcher', opts.line ?? `${this.watcherName(o.project)}: Stopped waiting to merge #${o.pr} "${o.title ?? ''}": ${why}.`, { project: o.project, pr: o.pr }, null, undefined, null, FOR_OWNER);
    this.h.store.changed('pulls');
    return true;
  }

  /**
   * After each read of GitHub: merge what is now green at the commit the owner named, and drop orders that can't hold any
   * more. An automatic order (src/auto.ts) is judged by auto mode's gate instead, and none merges once any merge ran in
   * the pass (the owner's order, Nova's check on itself, or one by itself): the base it read just moved.
   */
  async advanceOrders(now: ProjectPulls) {
    const allowedBy = (o: OrderRow) => { const list: string[] = JSON.parse(o.allowed); return (name: string) => list.some(a => name.toLowerCase().startsWith(a.toLowerCase())); };
    let merged = false;
    for (const listed of this.orders(now.project)) {
      // reads can overlap: an order another read already took up is left to it
      const o = this.h.store.get<OrderRow>('SELECT * FROM merge_orders WHERE id = ?', listed.id)!;
      const auto = o.words === AUTO_ORDER;
      // an automatic merge a restart cut off kept its claim: this read says how it ended
      if (o.status === 'merging' && auto && !this.mergingNow.has(o.id)) { await this.h.auto.afterRestart(o, now); continue; }
      if (o.status !== 'waiting') continue;
      const pr = now.open.find(p => p.number === o.pr);
      if (!pr) {
        const gone = now.recent.find(p => p.number === o.pr);
        this.cancelOrder(o.id, gone?.state === 'MERGED' ? `it was merged already, outside this order` : gone ? 'it was closed' : `#${o.pr} isn't open any more`);
        continue;
      }
      if (pr.headOid !== o.head) {
        // GitHub's own merge of the base into the commit the owner named, made because Nova asked for it (the update below,
        // the keep-current one or their Update branch click), adds nothing of its own: the order follows it and waits for its checks
        const followed = this.h.store.getKv(updateAsked(now.project, o.pr)) === o.head && await this.isBaseUpdate(o.repo, pr.headOid, o.head, now.baseOid).catch(() => false);
        if (!followed) {
          // a later task's judged commit, pushed while its publish runs: that publish replaces this order, or ends it
          const later = auto ? this.h.auto.judgedLater(o, pr.headOid) : null;
          if (later?.publishing) continue;
          if (auto) this.h.auto.cancel(o, { rule: '8', reason: later ? `it has new commits from job ${later.id} (${o.head.slice(0, 7)} became ${pr.headOid.slice(0, 7)}), with no order of their own` : `it has new commits that no gate judged (${o.head.slice(0, 7)} became ${pr.headOid.slice(0, 7)})`, clears: false });
          else this.cancelOrder(o.id, `it has new commits since you asked (${o.head.slice(0, 7)} became ${pr.headOid.slice(0, 7)}); say it again if you still want it merged`);
          continue;
        }
        this.h.store.run('UPDATE merge_orders SET head = ? WHERE id = ?', pr.headOid, o.id);
        this.h.store.event('merge-order', `${o.repo}#${o.pr} follows GitHub's update from ${pr.base}: ${o.head.slice(0, 7)} became ${pr.headOid.slice(0, 7)}`);
        o.head = pr.headOid;
      }
      if (auto) { if (await this.advanceAuto(o, pr, now, merged)) merged = true; continue; }
      if (pr.mergeable === 'CONFLICTING') { this.cancelOrder(o.id, `it conflicts with ${pr.base}`); continue; }
      const allowed = allowedBy(o);
      const failed = pr.checkList.filter(c => !c.notCounted && c.state === 'failure' && !allowed(c.name));
      if (failed.length) { this.cancelOrder(o.id, `${failed.map(c => c.name).join(', ')} failed`); continue; }
      // a base that wants branches up to date refuses the merge while this one is behind. Nova updates its own pull
      // request first, once per commit, and the order follows the update above; the owner's own branch is theirs to update,
      // so they hear once that the order waits for their Update click
      if (!pr.draft && pr.mergeable === 'MERGEABLE' && pr.mergeState === 'BEHIND') {
        if (pr.nova && this.h.store.getKv(updateAsked(now.project, o.pr)) !== o.head) {
          await this.updateBranch(now.project, o.pr, o.head, 'your standing order').catch(e => this.cancelOrder(o.id, `bringing it up to date with ${pr.base} failed: ${String((e as Error).message ?? e)}`));
        } else if (!pr.nova && !this.h.store.getKv(`order-behind-told:${o.id}:${o.head}`)) {
          this.h.store.setKv(`order-behind-told:${o.id}:${o.head}`, String(Date.now()));
          this.h.store.say('watcher', `${this.watcherName(now.project)}: #${o.pr} "${o.title ?? ''}" is behind ${pr.base}, which wants branches up to date before they merge. Press "Update from ${pr.base}" on its card, and I'll merge it once its checks pass on the update.`, { project: now.project, pr: o.pr }, null, undefined, null, FOR_OWNER);
        }
        continue;
      }
      // still waiting: checks running, GitHub still working out conflicts, or a draft
      if (pr.draft || pr.mergeable !== 'MERGEABLE' || pr.checkList.some(c => !c.notCounted && c.state === 'pending' && !allowed(c.name))) continue;
      this.h.store.run("UPDATE merge_orders SET status = 'merging' WHERE id = ?", o.id);
      try {
        // Nova's check on itself merges its own fix, which is news in its thread, not a call on the owner
        const own = o.words === SELF_ORDER;
        await this.merge(now.project, o.pr, o.head, own ? 'Nova, merging its own check on itself' : `${ownerName()}, through their standing order`, unsettledChecks(pr), own ? 'system' : 'watcher');
        this.h.store.run("UPDATE merge_orders SET status = 'merged', decided_at = ? WHERE id = ?", Date.now(), o.id);
        // the read under way is the one that merged it, so the panel catches up with a fresh one
        setTimeout(() => void this.refresh(now.project).catch(() => {}), 5_000).unref?.();
      } catch (e) {
        const why = String((e as Error).message ?? e);
        this.h.store.run("UPDATE merge_orders SET status = 'failed', reason = ?, decided_at = ? WHERE id = ?", why, Date.now(), o.id);
        this.h.store.say('watcher', `${this.watcherName(now.project)}: Couldn't merge #${o.pr} on your standing order. ${why}`, { project: now.project, pr: o.pr }, 'failure', undefined, null, FOR_OWNER);
      }
      // a merge was tried in this pass: what it read of the base is stale for any automatic order after it
      merged = true;
      this.h.store.changed('pulls');
    }
  }

  /**
   * One automatic order at a read: auto mode's gate on it, with every fact read afresh. A hold that can clear keeps it
   * waiting; one that can't cancels it. Nova brings its own branch up to date once per commit when its base wants that.
   * Otherwise it merges. After any merge in this pass (`already`), a merge since the read asked GitHub, or while one runs
   * for the project, it isn't judged at all: the next read judges it on a fresh base. The order is claimed first, so two
   * reads at once never merge it twice. Returns whether it tried to merge.
   */
  private async advanceAuto(o: OrderRow, pr: Pull, now: ProjectPulls, already: boolean): Promise<boolean> {
    // after a merge in this pass, or one since this read asked GitHub (the owner's own, say), what it read is stale: its
    // base just moved, so the next read judges the rest
    if (already || this.autoBusy.has(now.project) || (this.mergedAt.get(now.project) ?? 0) >= (now.asked ?? now.at)) return false;
    const hold = await this.h.auto.judge(o, now, pr);
    if (hold?.rule === '12-merge' && pr.mergeState === 'BEHIND' && pr.mergeable === 'MERGEABLE' && this.h.store.getKv(updateAsked(now.project, o.pr)) !== o.head) {
      await this.updateBranch(now.project, o.pr, o.head, 'auto mode').catch(e => this.h.auto.cancel(o, { rule: '12', reason: `bringing it up to date with ${pr.base} failed: ${String((e as Error).message ?? e)}`, clears: false }));
      return false;
    }
    if (hold) { if (hold.clears) this.h.auto.hold(o, hold, now); else this.h.auto.cancel(o, hold); return false; }
    if (this.autoBusy.has(now.project)) return false;
    if (!this.h.store.run("UPDATE merge_orders SET status = 'merging', reason = NULL, hold_card = 0 WHERE id = ? AND status = 'waiting'", o.id).changes) return false;
    this.autoBusy.add(now.project);
    this.mergingNow.add(o.id);
    try {
      await this.merge(now.project, o.pr, o.head, 'auto mode', [], 'watcher', { auto: { order: o, still: () => this.h.auto.still(o.id) } });
      this.h.store.run("UPDATE merge_orders SET status = 'merged', decided_at = ? WHERE id = ?", Date.now(), o.id);
      this.h.auto.merged(o);
      setTimeout(() => void this.refresh(now.project).catch(() => {}), 5_000).unref?.();
    } catch (e) {
      const why = String((e as Error).message ?? e);
      this.h.store.run("UPDATE merge_orders SET status = 'failed', reason = ?, decided_at = ? WHERE id = ?", why, Date.now(), o.id);
      this.h.store.say('watcher', `${this.watcherName(now.project)}: Auto mode: #${o.pr} "${o.title ?? ''}" did not merge by itself. ${why} It waits for your merge.`, { project: now.project, pr: o.pr }, 'failure', undefined, null, FOR_OWNER);
    } finally {
      this.autoBusy.delete(now.project);
      this.mergingNow.delete(o.id);
    }
    this.h.store.changed('pulls');
    return true;
  }

  /**
   * Whether a commit is GitHub's own merge of the base into `from`, as its Update branch button and API make them:
   * committed and signed by GitHub, `from` its first parent and a commit of the base (its tip or an older one) its second.
   */
  async isBaseUpdate(repo: string, sha: string, from: string, baseOid: string | null): Promise<boolean> {
    if (!baseOid) return false;
    const c = await gh(`api ${q(`repos/${repo}/commits/${sha}`)} --jq '{parents: [.parents[].sha], committer: .committer.login, verified: .commit.verification.verified}'`, 30_000);
    if (c.code !== 0) return false;
    const x = JSON.parse(c.stdout) as { parents: string[]; committer: string | null; verified: boolean };
    if (x.parents.length !== 2 || x.parents[0] !== from || x.committer !== 'web-flow' || x.verified !== true) return false;
    if (x.parents[1] === baseOid) return true;
    const cmp = await gh(`api ${q(`repos/${repo}/compare/${x.parents[1]}...${baseOid}`)} --jq .status`, 30_000);
    return cmp.code === 0 && ['ahead', 'identical'].includes(cmp.stdout.trim());
  }

  /** Checks found failing for an outside reason on this project. */
  noise(project: string): NoiseRow[] { return this.h.store.all<NoiseRow>('SELECT * FROM check_noise WHERE project = ? ORDER BY at', project); }

  /** Stops counting a check while it keeps failing with this message. */
  markNoise(project: string, name: string, detail: string | null, reason: string, by: string) {
    this.h.store.run('INSERT OR REPLACE INTO check_noise (project, name, detail, reason, at, by) VALUES (?,?,?,?,?,?)', project, name, detail, reason, Date.now(), by);
    this.h.store.event('check-noise', `${project}: ${name} not counted (${reason}) by ${by}`);
    this.h.store.say('system', `${by} stopped counting ${name} on ${this.h.project(project).label ?? project}: ${reason}. It counts again once it passes or fails another way; you can also count it again from Pull requests.`, { project });
    void this.refresh(project).catch(() => {});
  }

  /** Counts a check again: the owner's click, or Nova once the check passes. */
  countAgain(project: string, name: string, why: string) {
    const r = this.h.store.run('DELETE FROM check_noise WHERE project = ? AND name = ?', project, name);
    if (!r.changes) return false;
    this.h.store.event('check-noise', `${project}: ${name} counted again (${why})`);
    this.h.store.say('system', `${name} counts again on ${this.h.project(project).label ?? project}: ${why}.`, { project });
    void this.refresh(project).catch(() => {});
    return true;
  }

  /** Posts a drafted comment (one the git watcher drafted, before it went), as the owner edited it, only because they pressed Post. */
  async postDraft(id: number, body: string | undefined, by: string): Promise<string> {
    const d = this.h.store.get<DraftRow>('SELECT * FROM drafts WHERE id = ?', id);
    if (!d || d.status !== 'waiting') throw new Error('That draft is not waiting any more.');
    const text = (body ?? '').trim() || d.body;
    const r = await run(`gh pr comment ${d.pr} --repo ${q(d.repo)} --body-file -`, novaHome(), { input: text, timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`GitHub refused the comment: ${ghError(r)}`);
    const url = r.stdout.trim().split('\n').pop() ?? null;
    this.h.store.run("UPDATE drafts SET status = 'posted', body = ?, decided_at = ?, url = ? WHERE id = ?", text, Date.now(), url, id);
    this.h.store.event('commented', `${d.repo}#${d.pr} by ${by}`);
    this.h.store.say('system', `Posted your comment on ${d.author ?? 'their'}'s pull request #${d.pr}${url ? `: ${url}` : '.'}`, { project: d.project, pr: d.pr });
    this.h.store.changed('drafts');
    return url ?? 'Posted.';
  }
  discardDraft(id: number) {
    const r = this.h.store.run("UPDATE drafts SET status = 'discarded', decided_at = ? WHERE id = ? AND status = 'waiting'", Date.now(), id);
    this.h.store.changed('drafts');
    return r.changes > 0;
  }

  private orderTimer: NodeJS.Timeout | null = null;
  start() {
    this.stop();
    // an order cut off mid-merge by a restart waits again; the next read sees whether it merged. An automatic one keeps its
    // claim, so that read says its merged line once when it did merge (src/auto.ts afterRestart)
    this.h.store.run("UPDATE merge_orders SET status = 'waiting' WHERE status = 'merging' AND words != ?", AUTO_ORDER);
    this.timer = setInterval(() => void this.refresh().catch(() => {}), this.h.cfg.githubPollMinutes * 60_000);
    this.timer.unref?.();
    // a project with a merge order waiting is read every minute, so the merge follows the checks closely
    this.orderTimer = setInterval(() => { for (const p of new Set(this.orders().map(o => o.project))) void this.refresh(p).catch(() => {}); }, 60_000);
    this.orderTimer.unref?.();
    void this.refresh().catch(() => {});
  }
  stop() { if (this.timer) clearInterval(this.timer); if (this.orderTimer) clearInterval(this.orderTimer); this.timer = this.orderTimer = null; }

  /** Reads the pull requests of every project, or of one, from GitHub. Reads already under way are shared. */
  async refresh(project?: string): Promise<ProjectPulls[]> {
    const keys = project ? [project] : Object.keys(this.h.cfg.projects);
    return Promise.all(keys.map(k => {
      const going = this.reading.get(k);
      if (going) return going;
      const read = this.read(k, this.h.project(k)).finally(() => this.reading.delete(k));
      this.reading.set(k, read);
      return read;
    }));
  }

  private async read(key: string, p: ProjectConfig): Promise<ProjectPulls> {
    const asked = Date.now();
    const empty = { project: key, base: p.base, viewer: null, mergeMethod: null, baseOid: null, baseChecks: [], open: [], recent: [], at: Date.now() };
    // a paused project isn't read at all, so its pull requests are watched no more either
    const repo = p.paused ? p.repo ?? null : await this.h.upstream(p).then(u => u.repo, () => p.repo ?? null);
    let out: ProjectPulls;
    if (p.paused) out = { ...empty, repo, error: 'Paused: Nova is not watching it.' };
    else if (!repo) out = { ...empty, repo: null, error: 'This project has no GitHub repository.' };
    else {
      const [owner, name] = repo.split('/');
      const r = await gh(`api graphql -f query=${q(LIST_QUERY)} -f owner=${q(owner)} -f name=${q(name)} -f base=${q(`refs/heads/${p.base}`)}`);
      let data: any = null;
      try { data = JSON.parse(r.stdout)?.data; } catch { /* the error says why */ }
      const viewer: string | null = data?.viewer?.login ?? null;
      // a trusted pull request's reviews decide its card and its send-backs, so without them the read fails as a whole. A
      // stranger's are never read: they count for nothing, and can't slow or fill this read
      const lists = data?.repository ? await reviewLists(repo, (data.repository.open?.nodes ?? []).filter((n: any) => authorTrusted(n, viewer)).map((n: any) => n.number)).catch((e: Error) => e) : new Error(`GitHub didn't answer: ${ghError(r)}`);
      if (lists instanceof Error) out = { ...this.cache.get(key) ?? empty, repo, at: Date.now(), error: lists.message };
      else {
        const jobs = new Map(this.h.store.all<{ id: number; pr_url: string }>("SELECT id, pr_url FROM jobs WHERE project = ? AND pr_url LIKE 'http%'", key).map(j => [j.pr_url, j.id]));
        const noise = this.noise(key);
        const open = (data.repository.open?.nodes ?? []).map((n: any) => readPull({ ...n, ...lists.get(n.number) }, viewer, jobs, noise));
        const baseOid: string | null = data.repository.baseRef?.target?.oid ?? null;
        // how far behind its base each of our pull requests is, from GitHub's compare
        await Promise.all(open.filter((x: Pull) => x.ours && !x.fork && x.base === p.base && baseOid).map(async (x: Pull) => {
          const c = await gh(`api ${q(`repos/${repo}/compare/${baseOid}...${x.headOid}`)} --jq .behind_by`, 30_000);
          if (c.code === 0 && /^\d+$/.test(c.stdout.trim())) x.behindBy = Number(c.stdout.trim());
        }));
        out = {
          project: key, repo, base: p.base, viewer, mergeMethod: data.repository.viewerDefaultMergeMethod ?? null, baseOid, open, at: Date.now(), asked,
          baseChecks: readChecks(data.repository.baseRef?.target?.statusCheckRollup, noise).items,
          recent: (data.repository.recent?.nodes ?? []).map((n: any): Closed => ({ number: n.number, title: n.title, url: n.url, state: n.state, at: n.mergedAt ?? n.closedAt, author: n.author?.login ?? 'ghost', base: n.baseRefName, head: n.headRefName, ours: !!viewer && n.author?.login === viewer, trusted: authorTrusted(n, viewer), fork: !!n.isCrossRepository, failing: readChecks(n.commits?.nodes?.[0]?.commit?.statusCheckRollup).items.filter(c => c.state === 'failure') })),
        };
      }
    }
    const before = this.cache.get(key);
    this.cache.set(key, out);
    this.h.store.changed('pulls');
    this.h.store.emit('pulls', out, before);
    if (!out.error) await this.advanceOrders(out).catch(e => this.h.store.event('order-error', `${key}: ${e}`));
    return out;
  }

  /** One pull request, fresh from GitHub, for the checks just before an action. */
  async fetchOne(repo: string, number: number, noise: readonly Noise[] = []): Promise<Pull & { state: string }> {
    const [owner, name] = repo.split('/');
    const r = await gh(`api graphql -f query=${q(ONE_QUERY)} -f owner=${q(owner)} -f name=${q(name)} -F n=${number}`);
    let n: any = null;
    try { n = JSON.parse(r.stdout)?.data?.repository?.pullRequest; } catch { /* below */ }
    if (!n) throw new Error(`GitHub didn't return pull request #${number} of ${repo}: ${ghError(r)}`);
    return { ...readPull(n, null, new Map(), noise), state: n.state };
  }

  private async repoOf(project: string): Promise<string> {
    const { repo } = await this.h.upstream(this.h.project(project));
    if (!repo) throw new Error(`${project} has no GitHub repository.`);
    return repo;
  }

  /**
   * Merges a pull request, only because the owner said so: it must still be open, on the commit they saw and free of
   * conflicts. Failed or running checks don't block, but each must be one they confirmed by name (`accepted`).
   */
  async merge(project: string, number: number, head: string, by: string, accepted: readonly string[] = [], speaker: 'system' | 'watcher' = 'system', opts: { auto?: { order: OrderRow; still: () => string | null } } = {}): Promise<string> {
    const p = this.h.project(project);
    const repo = await this.repoOf(project);
    const pr = await this.fetchOne(repo, number, this.noise(project));
    const why = mergeBlocker(pr, head);
    if (why) throw new Error(`Not merged: ${why}.`);
    const unsettled = unsettledChecks(pr);
    const unconfirmed = unsettled.filter(n => !accepted.includes(n));
    if (unconfirmed.length) throw new Error(`Not merged: ${unconfirmed.join(', ')} ${unconfirmed.length === 1 ? 'has' : 'have'} failed or ${unconfirmed.length === 1 ? 'is' : 'are'} still running, and you hadn't confirmed ${unconfirmed.length === 1 ? 'it' : 'them'}. Look again and confirm.`);
    const method = (p.mergeMethod ?? this.cache.get(project)?.mergeMethod ?? 'MERGE').toLowerCase();
    // an automatic merge reads its switch, its project, its order and its objective once more, right before it runs
    const stop = opts.auto?.still();
    if (stop) throw new Error(`Not merged: ${stop}.`);
    const r = await gh(`pr merge ${number} --repo ${q(repo)} --${method} --match-head-commit ${q(head)}`, 90_000);
    if (r.code !== 0) throw new Error(`GitHub refused the merge: ${ghError(r)}`);
    this.mergedAt.set(project, Date.now());
    // Nova's own branch is done with once merged; anyone else's branch stays where it is
    if (pr.head.startsWith('nova/') && !pr.fork) await gh(`api -X DELETE ${q(`repos/${repo}/git/refs/heads/${pr.head}`)}`, 30_000);
    const text = opts.auto ? this.h.auto.mergedLine(opts.auto.order, pr.base, method) : `Merged pull request #${number}${named(pr)} into ${pr.base} (${method})${unsettled.length ? `, with ${pr.trusted === false ? `${unsettled.length} checks` : unsettled.join(', ')} not passing` : ''}, as ${by} asked.`;
    this.h.store.event('merged', `${repo}#${number} into ${pr.base} at ${head.slice(0, 7)} by ${by}${unsettled.length ? `, accepting ${unsettled.join(', ')}` : ''}`);
    // a pull request merged is a headline, in the main chat as well as its objective's thread
    this.h.store.say(speaker, opts.auto || speaker !== 'watcher' ? text : `${this.watcherName(project)}: ${text}`, { project, pr: number }, null, undefined, null, FOR_OWNER);
    void this.refresh(project).catch(() => {});
    return text;
  }

  /**
   * Turns one of the owner's own open pull requests into a draft, or marks it ready for review (`draft` false), on their
   * word or click. Never a teammate's, never a fork's: GitHub is
   * read again first. Says what changed in the chat and returns it. `by` reads in "as <by> asked": ownerName(), or
   * "<name>, on iPhone,".
   */
  async setDraft(project: string, number: number, draft: boolean, by: string, speaker: 'system' | 'watcher' = 'system'): Promise<string> {
    const repo = await this.repoOf(project);
    const pr = await this.fetchOne(repo, number);
    if (pr.state !== 'OPEN') throw new Error(`#${number} is ${pr.state.toLowerCase()}.`);
    if (pr.fork) throw new Error(draftRefusal(pr));
    const viewer = this.cache.get(project)?.viewer ?? (await this.refresh(project))[0]?.viewer ?? null;
    if (!viewer) throw new Error(`Nova couldn't tell whose pull request #${number} is: it hasn't read ${repo} yet. Try again in a minute.`);
    if (pr.author !== viewer) throw new Error(draftRefusal(pr));
    if (pr.draft === draft) return draft ? `#${number} is a draft already.` : `#${number} is ready for review already.`;
    const r = await this.ghRun(`pr ready ${number} --repo ${q(repo)}${draft ? ' --undo' : ''}`, 60_000);
    if (r.code !== 0) throw new Error(`GitHub refused: ${ghError(r)}`);
    // marked ready by the owner: an objective still waiting for their Start that continues it doesn't turn it back into a draft
    if (!draft) this.h.store.run("UPDATE objectives SET pr_draft = 0 WHERE project = ? AND pr = ? AND status = 'waiting' AND pr_draft = 1", project, number);
    const text = `#${number} "${pr.title}" is ${draft ? 'a draft now: only you mark it ready' : 'ready for review now'}, as ${by} asked.`;
    this.h.store.event('pr-draft', `${repo}#${number} ${draft ? 'into a draft' : 'marked ready'} by ${by.replace(/,$/, '')}`);
    // a draft made, or marked ready, is always on their order: a headline, in the main chat as well as its objective's thread
    this.h.store.say(speaker, speaker === 'watcher' ? `${this.watcherName(project)}: ${text}` : text, { project, pr: number }, null, undefined, null, FOR_OWNER);
    void this.refresh(project).catch(() => {});
    return text;
  }

  /**
   * Brings a pull request's branch up to date with its base, through GitHub (it merges the base in), only while
   * the branch is still on the commit that was checked. The owner's click for any pull request; Nova's own on its own.
   */
  async updateBranch(project: string, number: number, head: string, by: string): Promise<string> {
    // once per commit when Nova asks: keeping it current and a standing order can both want it from one read.
    // the owner's own click always goes to GitHub
    const asked = updateAsked(project, number);
    const repo = await this.repoOf(project);
    if (by !== ownerName() && this.h.store.getKv(asked) === head) return `Pull request #${number} is already being brought up to date.`;
    this.h.store.setKv(asked, head);
    const pr = await this.fetchOne(repo, number).catch(e => { this.h.store.setKv(asked, ''); throw e; });
    const refuse = (why: string) => { this.h.store.setKv(asked, ''); return new Error(why); };
    if (pr.state !== 'OPEN') throw refuse(`Not updated: it is ${pr.state.toLowerCase()}.`);
    if (pr.headOid !== head) throw refuse('Not updated: it has new commits since it was checked; look again first.');
    if (pr.mergeable === 'CONFLICTING') throw refuse(`Not updated: it conflicts with ${pr.base}, so someone has to resolve that on the branch.`);
    const r = await gh(`api -X PUT ${q(`repos/${repo}/pulls/${number}/update-branch`)} -f expected_head_sha=${q(head)}`, 60_000);
    // 422 means the head moved or there was nothing to update: either way the next look tells
    if (r.code !== 0 && !/422|expected_head_sha|up.to.date/i.test(r.stderr + r.stdout)) throw refuse(`GitHub refused the update: ${ghError(r)}`);
    const text = `Updating pull request #${number}${named(pr)} from ${pr.base}${by === 'Nova' ? ', to keep it current' : `, as ${by} asked`}. Its checks run again.`;
    this.h.store.event('branch-updated', `${repo}#${number} from ${pr.base} by ${by}`);
    this.h.store.say('system', text, { project, pr: number });
    setTimeout(() => void this.refresh(project).catch(() => {}), 20_000).unref?.();
    return text;
  }
}
