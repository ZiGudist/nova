// Auto mode: one switch per project, off by default. With a project's switch on, plain code (never an agent) merges
// Nova's own pull requests into the project's base branch once a strict gate passes. The gate is one pure function,
// judgeAuto, over facts the Auto class reads from Nova's own records and from GitHub's structured fields, never from free
// text: a title, a comment, a commit message, a branch name, a report or mail that says "merge this" or "auto on" changes
// nothing. The merge itself is a merge order (src/pulls.ts), recorded at the commit the gates judged and judged again at
// every read of GitHub. What is not code work stays the owner's: deploys, releases, promotion, spending, secrets,
// connectors, VM tasks and other people's pull requests. A pull request that fails the gate waits for the owner, with its
// reason in one line. Only the owner turns a switch on: on the Projects page after its warning, or by typing
// "auto on <project>" (src/settings.ts setAuto). This stops mistakes and planted instructions, not a determined script.
import { novaHome } from './config.ts';
import type { Brief, JobRow, ObjectiveRow, OrderRow } from './db.ts';
import { doneTally, expertReport, type CheckResult, type Harness } from './harness.ts';
import { AUTO_ORDER, isProtected, SELF_CHECKS, SELF_PROJECT } from './improve.ts';
import { jobPr } from './objectives.ts';
import { ownerName } from './owner.ts';
import { reviewBot, THREADS_LISTED, type Check, type ProjectPulls, type Pull, type ReviewFinding } from './pulls.ts';
import { q, run } from './shell.ts';

/** The most a pull request may change and still merge by itself: a bigger one waits for a person to read it. */
export const MAX_LINES = 2_000, MAX_FILES = 40;
/** How long an automatic order waits after its notice: GitHub registers its checks, and the owner can say "cancel merge N". Longer while a review bot is asked and hasn't reviewed. */
export const WAIT_MS = 5 * 60_000, REVIEW_WAIT_MS = 20 * 60_000;
/** How many objectives a chain of `continues` passes the owner's word through, at most. */
export const MAX_CHAIN = 10;
/**
 * How plain code ends a reopened job whose follow-up on its pull request couldn't finish (job 84's restore): back to
 * done, keeping its earlier work. For auto mode that is a follow-up the owner asked for that didn't land.
 */
const FOLLOW_UP_UNFINISHED = /^Its follow-up on pull request #\d+ couldn't finish/;
/** GitHub lists 50 open pull requests a read (src/pulls.ts LIST_QUERY): a list that long may be cut. */
const OPEN_LISTED = 50;

/**
 * The paths a pull request never merges by itself through, whatever else holds: the owner reads these. One constant.
 * - root: CI, deploys and the infrastructure, anchored at the repository's root (a project's frontend/src/components/charts is code)
 * - names: containers, by a file's name at any depth
 * - folders: data, any folder of these names
 * - words: logins and money, a word of the path split on / _ . - (so "author" is not "auth")
 * - deps: dependencies at any depth, where a new package is the easiest way for a planted instruction to land unread
 */
export const HELD_PATHS = {
  root: ['.github/', 'deploy/', 'infra/', 'charts/', 'helm/', 'k8s/', 'terraform/', '.coderabbit.yaml', 'scripts/promote.sh', 'scripts/ops.sh'],
  names: [/^Dockerfile/, /^docker-compose/],
  folders: ['migrations', 'alembic'],
  words: ['auth', 'oauth', 'oidc', 'login', 'sso', 'secret', 'secrets', 'password', 'billing', 'payment', 'payments', 'stripe'],
  deps: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock', /^requirements.*\.txt$/],
} as const;
const HELD_WORDS: Record<'ci' | 'container' | 'data' | 'logins', string> = { ci: 'CI, deploys and infrastructure', container: 'containers', data: 'data migrations', logins: 'logins, secrets and money' };

/** Why a changed file stays the owner's: its kind, or null for one auto mode may merge. */
export function heldPath(file: string): 'ci' | 'container' | 'data' | 'logins' | 'deps' | null {
  const f = file.replace(/^\.\//, ''), parts = f.split('/'), name = parts.at(-1) ?? '';
  if (HELD_PATHS.root.some(r => (r.endsWith('/') ? f.startsWith(r) : f === r))) return 'ci';
  if (HELD_PATHS.names.some(n => n.test(name))) return 'container';
  if (parts.slice(0, -1).some(d => (HELD_PATHS.folders as readonly string[]).includes(d.toLowerCase()))) return 'data';
  if (HELD_PATHS.deps.some(d => (typeof d === 'string' ? name === d : d.test(name)))) return 'deps';
  if (f.split(/[/_.-]/).some(w => (HELD_PATHS.words as readonly string[]).includes(w.toLowerCase()))) return 'logins';
  return null;
}

/**
 * Whether an objective's decided_by shows the owner started it: their typed "go" (their name alone), their Start on the
 * dashboard or on a paired phone, or their go-ahead in Nova's chat. The countdown, Nova's own checks and practice, and any
 * other value carry none of their word.
 */
export function startedByOwner(by: string | null, owner: string, phones: readonly string[]): boolean {
  if (!by) return false;
  return by === owner || by === `${owner}, on the dashboard` || phones.some(p => by === `${owner}, on ${p}`) || by.startsWith(`${owner}, on their go-ahead: "`);
}

type WordRow = Pick<ObjectiveRow, 'id' | 'project' | 'status' | 'decided_by'> & { continues?: number | null };
/**
 * Whether an objective carries the owner's word: they started it, or it continues (`continues`), on the same project,
 * one that carries it and is still started or merged, read now, so their stop of a parent holds its children. Its
 * `links`: how many objectives the word passed through. `word`: null when it carries it, else why not.
 */
export function chainOf(o: WordRow, get: (id: number) => WordRow | undefined, owner: string, phones: readonly string[]): { word: string | null; links: number } {
  const seen = new Set<number>([o.id]);
  let at = o;
  for (let links = 0; ; links++) {
    if (startedByOwner(at.decided_by, owner, phones)) return { word: null, links };
    if (!at.continues) return { word: links ? `you did not start objective #${o.id}, nor any objective it continues` : `you did not start objective #${o.id}, and it continues no objective you started`, links };
    if (links >= MAX_CHAIN) return { word: `objective #${o.id} continues a chain of more than ${MAX_CHAIN} objectives`, links };
    const parent = get(at.continues);
    if (!parent || seen.has(parent.id)) return { word: `objective #${at.id} continues #${at.continues}, which Nova cannot read`, links };
    if (parent.project !== o.project) return { word: `objective #${at.id} continues #${parent.id}, which is on another project`, links };
    if (parent.status !== 'started' && parent.status !== 'merged') return { word: `objective #${at.id} continues #${parent.id}, which is ${parent.status}`, links };
    seen.add(parent.id);
    at = parent;
  }
}

/** What GitHub says, at a read: its structured fields, never its text. */
export interface GithubFacts {
  checkList: Check[]; checkCount: number; review: string | null; mergeable: string; mergeState: string;
  /** Commits on the base this pull request doesn't have; null when unknown. */
  behindBy: number | null;
  reviews: { by: string; state: string; at: string; type?: string | null }[];
  /**
   * Open review bot findings marked critical or major. Null: they couldn't be read. 'cut': GitHub listed as many threads
   * as one read gives, so some may be missing. 'unread': read only once all else passed.
   */
  findings: ReviewFinding[] | null | 'cut' | 'unread';
  /** When the order's notice went out. */
  noticeAt: number;
  baseOid: string | null; baseChecks: Check[];
  /** The files the base changed since this pull request's merge base (GitHub's compare). Null: unreadable. 'unread': as findings. */
  baseChanged: { files: string[]; complete: boolean } | null | 'unread';
  /** The open pull requests of the owner's collaborators into the same base: a stranger's on the same files holds nothing. */
  teammates: { number: number; author: string; files: string[]; changedFiles: number }[];
  /** The read's list of open pull requests may be cut. */
  openCut: boolean;
}
/** Everything the gate decides from. At 'publish' the pull request was just opened or pushed onto; at 'read', GitHub was read. */
export interface AutoFacts {
  stage: 'publish' | 'read';
  now: number;
  project: { key: string; label: string; auto: boolean; paused: boolean; base: string; self: boolean; reviewRequest: boolean; required: { command: string; cwd: string }[] };
  pr: { number: number; base: string; ours: boolean; fork: boolean; draft: boolean };
  /** `word`: why it carries none of the owner's word, or null. */
  objective: { id: number; status: string; pr: number | null; word: string | null } | null;
  /** A job of the objective opened this pull request: its pr_url is this one, and it continued none. */
  opened: boolean;
  /** The job whose judged commit the order pins. */
  job: { id: number } | null;
  judged: string | null;
  head: string;
  /** The head is GitHub's own merge of the base into the judged commit, made because Nova asked for it. */
  followed: boolean;
  /** The checks Nova re-ran on the judged commit. */
  checks: CheckResult[];
  done: { met: number; total: number } | null;
  /** The critic's newest read. `app`: whether it could run the app ('could_not_run' holds). */
  critic: { verdict: string; judged: string; app: string | null } | null;
  /** The owner's "not now" for this commit, and their cancel of a merge by itself of this pull request. */
  later: boolean; cancelled: boolean;
  /** A job of the objective that has not ended, the lead and other slices aside. */
  busy: number | null;
  /** The order's job, or a later one of the objective, failed or was cancelled. */
  failed: { id: number; status: string } | null;
  /** On Nova's own repository: why its evaluation holds its merges, or null. */
  practiceHold: string | null;
  /** What it changes against its base: every file, whether the list is whole, and how many lines and files. */
  scope: { files: string[]; complete: boolean; lines: number; count: number } | null;
  /** A lead's slice: why it waits for a slice before it in the lead's merge order. Null: none does. 'unread': as findings. */
  sliceWait: string | null | 'unread';
  github?: GithubFacts;
}

/**
 * Why a pull request doesn't merge by itself: the rule (its number in the design, "1" to "20", or the name of one beyond
 * them: "failed", "busy", "deps", "base-files", "slice"), its reason in one line, and whether it can clear. One that can
 * clear keeps the order waiting; one that can't cancels it, and the pull request waits for the owner's merge. `read`: a
 * fact Nova reads only now, before it judges again.
 */
export interface Hold { rule: string; reason: string; clears: boolean; read?: 'findings' | 'compare' | 'slice' }
/** A hold that keeps the pull request off the owner's ready card: only while it waits out its notice or its checks run. */
export const offCard = (h: Hold | null) => !h || h.rule === '15' || h.rule === '12-run';

const sha = (s: string) => s.slice(0, 7);
const names = (cs: Check[]) => cs.map(c => c.name).slice(0, 4).join(', ') + (cs.length > 4 ? ', …' : '');

/**
 * The gate, as one pure function: the first rule that fails, or null when every one passes. At 'publish' only the rules
 * fixed by then are judged, and null there means only that an order may be recorded; a merge needs null at a 'read'.
 * Any fact it can't read holds.
 */
export function judgeAuto(f: AutoFacts): Hold | null {
  const stop = (rule: string, reason: string): Hold => ({ rule, reason, clears: false });
  const wait = (rule: string, reason: string, read?: Hold['read']): Hold => ({ rule, reason, clears: true, ...(read ? { read } : {}) });
  const p = f.project, pr = f.pr, o = f.objective;
  // 1. the switch, read when the merge runs
  if (!p.auto) return stop('1', `auto mode is off for ${p.label}`);
  // a hold that can clear never keeps an order from being recorded: at publish, only the fixed rules are judged
  const read = f.stage === 'read';
  if (p.paused && read) return wait('1', `${p.label} is paused`);
  // 2. Nova's own: from the owner's account, on a branch of the repository itself, opened by a job of this objective
  if (pr.fork) return stop('2', 'it comes from a fork');
  if (!pr.ours) return stop('2', 'it is not from your GitHub account');
  if (!o || !f.opened) return stop('2', 'no task of its objective opened it');
  // 3. work on one of the owner's own pull requests is theirs to merge
  if (o.pr !== null) return stop('3', `objective #${o.id} continues your own pull request #${o.pr}`);
  // 4. and 5. started work, with the owner's word
  if (o.status !== 'started') return stop('4', `objective #${o.id} is ${o.status}`);
  if (o.word) return stop('5', o.word);
  // 6. into the project's own base
  if (pr.base !== p.base) return stop('6', `it goes into ${pr.base}, not ${p.base}`);
  // 7. the owner's own holds
  if (pr.draft) return stop('7', 'it is a draft');
  if (f.later) return stop('7', `you said "not now" for ${sha(f.head)}`);
  if (f.cancelled) return stop('7', 'you cancelled its merge by itself');
  // 8. the commit the gates judged, or GitHub's own update of it
  if (!f.job || !f.judged) return stop('8', 'no gate judged a commit of it');
  if (f.head !== f.judged && !f.followed) return stop('8', `its head ${sha(f.head)} is not the commit the gates judged, ${sha(f.judged)}`);
  // beyond the 20: the work on it ended without its fix, or goes on
  if (f.failed) return stop('failed', f.failed.status === 'unfinished' ? `job ${f.failed.id}'s follow-up on it couldn't finish, so it holds only its earlier work` : `job ${f.failed.id} of its objective ${f.failed.status === 'failed' ? 'failed' : 'was cancelled'}`);
  if (f.busy !== null && read) return wait('busy', `job ${f.busy} of its objective is still at work`);
  // 9. every required check passed on that commit: none skipped, none timed out, and at least one
  if (!p.required.length) return stop('9', `${p.label} has no required checks`);
  for (const c of p.required) {
    const r = f.checks.find(x => x.command.trim() === c.command.trim() && (x.cwd || '.') === (c.cwd || '.'));
    if (!r) return stop('9', `the required check \`${c.command}\` did not run on ${sha(f.judged)}`);
    if (r.timedOut) return stop('9', `the required check \`${c.command}\` hit its time limit on ${sha(f.judged)}`);
    if (r.skipped) return stop('9', `the required check \`${c.command}\` was skipped on ${sha(f.judged)}`);
    if (!r.passed) return stop('9', `the required check \`${c.command}\` failed on ${sha(f.judged)}`);
  }
  // 10. every "done when" point met
  if (!f.done || !f.done.total) return stop('10', 'its expert\'s report accounts for no "done when" point');
  if (f.done.met < f.done.total) return stop('10', `${f.done.met} of ${f.done.total} "done when" points are met`);
  // 11. the critic's newest read is of this commit, and passed it
  if (!f.critic) return stop('11', 'no critic read it');
  if (f.critic.judged !== f.judged) return stop('11', `the critic read ${sha(f.critic.judged)}, not ${sha(f.judged)}`);
  if (f.critic.verdict === 'none') return stop('11', 'the critic could not read it');
  if (f.critic.verdict === 'fix') return stop('11', 'the critic found a gap or a serious problem in it');
  if (f.critic.verdict !== 'pass') return stop('11', 'the critic did not pass it');
  if (f.critic.app === 'could_not_run') return stop('11', 'the critic could not run the app');
  // 16 and the dependency files, 17, 18: what it changes
  const scope = f.scope;
  if (!scope || !scope.complete) return stop('16', 'Nova could not list every file it changes');
  for (const file of scope.files) {
    const kind = heldPath(file);
    if (kind === 'deps') return stop('deps', `it changes ${file}, and a new dependency stays yours to read`);
    if (kind) return stop('16', `it changes ${file}, which stays yours: ${HELD_WORDS[kind]}`);
  }
  if (p.self) {
    const safety = scope.files.filter(isProtected);
    if (safety.length) return stop('17', `it changes Nova's safety code (${safety.slice(0, 4).join(', ')}${safety.length > 4 ? ', …' : ''})`);
    if (f.practiceHold) return stop('17', f.practiceHold);
  }
  if (scope.lines > MAX_LINES) return stop('18', `it changes ${scope.lines.toLocaleString('en-US')} lines, and auto mode merges ${MAX_LINES.toLocaleString('en-US')} at most`);
  if (scope.count > MAX_FILES) return stop('18', `it changes ${scope.count} files, and auto mode merges ${MAX_FILES} at most`);
  if (!read) return null;
  const g = f.github;
  if (!g) return wait('12-merge', 'Nova has not read it on GitHub yet');
  // 12. GitHub's own verdicts, and never --admin
  const counted = g.checkList.filter(c => !c.notCounted);
  const failing = counted.filter(c => c.state === 'failure');
  if (failing.length) return stop('12', `${names(failing)} failed on GitHub`);
  if (g.review === 'CHANGES_REQUESTED') return stop('12', 'a reviewer asked for changes');
  if (g.mergeable === 'CONFLICTING') return stop('12', `it conflicts with ${pr.base}`);
  const running = counted.filter(c => c.state === 'pending');
  if (running.length) return wait('12-run', `${names(running)} still run on GitHub`);
  if (g.mergeable !== 'MERGEABLE') return wait('12-merge', 'GitHub has not yet found whether it merges cleanly');
  if (g.mergeState === 'BLOCKED') return wait('12-merge', `GitHub blocks the merge: a rule of ${pr.base} is not met yet`);
  if (g.mergeState === 'BEHIND') return wait('12-merge', `it is behind ${pr.base}, which wants branches up to date`);
  // 15. the wait after the notice, so GitHub registers its checks and the owner can stop it
  const botAfter = g.reviews.some(r => reviewBot(r.by, r.type) && Date.parse(r.at) > g.noticeAt);
  const waitMs = p.reviewRequest && !botAfter ? REVIEW_WAIT_MS : WAIT_MS;
  if (f.now - g.noticeAt < waitMs) return wait('15', `it waits ${Math.ceil((waitMs - (f.now - g.noticeAt)) / 60_000)} more minutes${p.reviewRequest && !botAfter ? ' for the review bot' : ''}, so you can say "cancel merge ${pr.number}"`);
  // 14. a combination nothing tested
  if (g.behindBy === null) return wait('14', `Nova could not read how far behind ${pr.base} it is`);
  if (g.checkCount === 0 && f.head !== f.judged) return stop('14', `its head ${sha(f.head)} is GitHub's merge of ${pr.base} into the checked commit, and GitHub runs no checks on it here, so nothing tested that merge`);
  if (g.checkCount === 0 && g.behindBy > 0) return stop('14', `${pr.base} moved after its checks ran, and GitHub runs no checks on it here, so nothing tested the two together`);
  // beyond the 20: the base changed a file it changes, and its head doesn't have that change
  if (g.behindBy > 0) {
    if (g.baseChanged === 'unread') return wait('base-files', `Nova reads what ${pr.base} changed`, 'compare');
    if (!g.baseChanged) return wait('base-files', `Nova could not read what ${pr.base} changed since its checks`);
    if (!g.baseChanged.complete) return stop('base-files', `GitHub listed only some of what ${pr.base} changed since its checks`);
    const both = g.baseChanged.files.find(x => scope.files.includes(x));
    if (both) return stop('base-files', `${pr.base} changed ${both} after its checks ran, and it changes that file too, so nothing tested the two together`);
  }
  // 19. a teammate's pull request on the same files merges first; a list that may be cut holds
  if (g.openCut) return wait('19', `GitHub listed only ${OPEN_LISTED} open pull requests, so Nova can't see each one that changes its files`);
  for (const t of g.teammates) {
    if (t.files.length < t.changedFiles) return wait('19', `GitHub listed only some of the files of #${t.number}, by ${t.author}`);
    const shared = t.files.find(x => scope.files.includes(x));
    if (shared) return wait('19', `#${t.number}, by ${t.author}, changes ${shared} too, and theirs merges first`);
  }
  // 20. a healthy base: one red base holds every order of the project
  if (!g.baseOid) return wait('20', `Nova could not read the tip of ${pr.base}`);
  const red = g.baseChecks.filter(c => !c.notCounted && c.state === 'failure');
  if (red.length) return wait('20', `${pr.base} is red at ${sha(g.baseOid)}: ${names(red)} failed`);
  if (g.baseChecks.some(c => !c.notCounted && c.state === 'pending')) return wait('20', `the checks on ${pr.base} still run at ${sha(g.baseOid)}`);
  // beyond the 20: a lead's slices merge in the lead's merge order
  if (f.sliceWait === 'unread') return wait('slice', "Nova reads the lead's merge order", 'slice');
  if (f.sliceWait) return wait('slice', f.sliceWait);
  // 13. read last, right before the merge
  if (g.findings === 'unread') return wait('13', 'Nova reads its review findings', 'findings');
  if (g.findings === null) return wait('13', 'Nova could not read its review findings');
  if (g.findings === 'cut') return wait('13', `GitHub listed ${THREADS_LISTED} review threads, as many as one read gives, so Nova can't see each finding`);
  if (g.findings.length) return wait('13', `a review bot's ${g.findings[0].severity} finding is open${g.findings[0].path ? ` on ${g.findings[0].path}` : ''}`);
  return null;
}

/** The footer prBody writes when a pull request's merge is the owner's. */
export const OWNERS_MERGE = "Not merged: that's yours.";
/**
 * A pull request's description with what it says of its merge: as prBody wrote it when auto mode is off for its project
 * (`hold` undefined), else that plain code merges it by itself once its gate passes, or why it waits for the owner all
 * the same. prBody's footer is its last part, so its last "Not merged" is the one replaced.
 */
export function autoBody(body: string, hold: string | null | undefined): string {
  const at = body.lastIndexOf(OWNERS_MERGE);
  if (hold === undefined || at < 0) return body;
  const words = hold
    ? `Auto mode is on for this project, but this pull request waits for your merge: ${hold}.`
    : 'Auto mode is on for this project: plain code merges this pull request by itself once its gate passes on GitHub too, at the commit Nova\'s checks judged and no sooner than 5 minutes after Nova\'s notice. To stop it, tell Nova "cancel merge" and its number, or merge it yourself.';
  return body.slice(0, at) + words + body.slice(at + OWNERS_MERGE.length);
}

/** The kv keys of auto mode: the owner's cancel of a pull request's merge by itself, a line said once, a hold for the brief. */
export const cancelledKey = (repo: string, n: number) => `auto-cancelled:${repo}#${n}`;
const toldKey = (repo: string, n: number, head: string, rule: string) => `auto-told:${repo}#${n}:${head}:${rule}`;
/**
 * What a hold is said once for, with its pull request and commit: its reason, so a new reason on the same commit (an
 * unreadable findings list, then a finding) is said too; for running checks and the notice's wait, whose words change
 * as time passes with no new fact, its rule alone.
 */
const holdKey = (repo: string, n: number, head: string, hold: Hold) => toldKey(repo, n, head, hold.rule === '12-run' || hold.rule === '15' ? hold.rule : `${hold.rule}:${hold.reason}`);
const heldKey = (project: string, n: number) => `auto-held:${project}#${n}`;

/** Auto mode's facts, its lines, and its part in publish and in each read. */
export class Auto {
  private h: Harness;
  /** How the files a pull request changes are read at publish, from git in its worktree (at a read, GitHub's list counts). Tests replace it. */
  diff: (wt: string, baseRef: string, judged: string) => Promise<{ files: string[]; lines: number } | null> = diffOf;
  /** How GitHub's compare of the head with the base's tip is read; tests replace it. */
  compare: (repo: string, head: string, base: string) => Promise<{ files: string[]; complete: boolean } | null> = compareOf;
  constructor(h: Harness) {
    this.h = h;
    // a stopped objective's automatic orders end at once, before any read could merge them
    h.store.on('objective-ended', (o: ObjectiveRow) => { if (o.status !== 'merged') this.cancelFor('objective', o.id, `objective #${o.id} is ${o.status}`); });
  }

  /** Whether a project's switch is on. */
  on(project: string): boolean { return this.h.cfg.projects[project]?.auto === true; }
  /** Whether a job on this project must pass Nova's own full checks for auto mode: on Nova's own repository, while its switch is on. */
  ownChecks(project: string): boolean { return project === SELF_PROJECT && this.on(project); }

  /** The checks a project's pull requests must pass to merge by themselves: its required ones, and Nova's own full checks on Nova. */
  required(project: string): { command: string; cwd: string }[] {
    const p = this.h.cfg.projects[project];
    if (!p) return [];
    const all = [...p.requiredChecks, ...(project === SELF_PROJECT ? SELF_CHECKS : [])].map(c => ({ command: c.command.trim(), cwd: c.cwd || '.' }));
    return all.filter((c, i) => all.findIndex(x => x.command === c.command && x.cwd === c.cwd) === i);
  }

  /** The names of the owner's phones, as their Start on a phone records it. */
  private phones(): string[] { return this.h.store.all<{ name: string }>('SELECT name FROM phones').map(r => r.name); }
  /** Whether an objective carries the owner's word, and through how many links (chainOf). */
  chain(o: WordRow) { return chainOf(o, id => this.h.objectives.get(id) as WordRow | undefined, ownerName(), this.phones()); }

  /** The expert's jobs of an objective that count for its pull request: a slice's own job, or every one that is no slice. The lead never counts. */
  private jobsFor(objectiveId: number, slice: string | null): JobRow[] {
    return this.h.store.all<JobRow>(`SELECT * FROM jobs WHERE objective_id = ? AND kind = 'expert' AND ${slice ? 'slice = ?' : 'slice IS NULL'} ORDER BY id`, ...(slice ? [objectiveId, slice] : [objectiveId]));
  }

  /** The facts Nova's own records hold for a job's pull request: everything but GitHub's. */
  private recordFacts(job: JobRow, n: number, url: string, head: string, stage: AutoFacts['stage']): AutoFacts {
    const h = this.h, p = h.project(job.project), key = job.project;
    const o = job.objective_id ? h.objectives.get(job.objective_id) : undefined;
    const rv = parse<{ judged?: string; checks?: CheckResult[]; critic?: { verdict?: string; judged?: string; app?: { state?: string } } }>(job.review);
    let brief: Brief | null = null;
    try { brief = JSON.parse(job.brief) as Brief; } catch { /* none */ }
    const report = expertReport(h.store.steps(job.id));
    const t = brief && report ? doneTally(brief.done_when ?? [], report.done_when) : null;
    const repo = job.repo ?? p.repo ?? '';
    const mine = o ? this.jobsFor(o.id, job.slice) : [];
    const failed = mine.find(j => j.id >= job.id && (j.status === 'failed' || j.status === 'cancelled' || FOLLOW_UP_UNFINISHED.test(j.result ?? '')));
    const busy = mine.find(j => !['done', 'failed', 'cancelled'].includes(j.status));
    const hold = key === SELF_PROJECT ? h.practice.hold() : null;
    return {
      stage, now: Date.now(),
      project: { key, label: p.label ?? key, auto: p.auto === true, paused: p.paused === true, base: p.base, self: key === SELF_PROJECT, reviewRequest: !!p.reviewRequest, required: this.required(key) },
      pr: { number: n, base: job.base ?? p.base, ours: true, fork: false, draft: false },
      objective: o ? { id: o.id, status: o.status, pr: o.pr, word: this.chain(o).word } : null,
      opened: !!o && !!h.store.get('SELECT 1 FROM jobs WHERE objective_id = ? AND pr_url = ? AND pr_number IS NULL', o.id, url),
      job: { id: job.id }, judged: rv.judged ?? null, head, followed: false,
      checks: rv.checks ?? [], done: t ? { met: t.met, total: t.total } : null,
      critic: rv.critic ? { verdict: String(rv.critic.verdict ?? ''), judged: String(rv.critic.judged ?? ''), app: rv.critic.app?.state ?? null } : null,
      later: !!repo && h.store.getKv(`merge-later:${repo}#${n}`) === head, cancelled: !!repo && !!h.store.getKv(cancelledKey(repo, n)),
      busy: busy?.id ?? null, failed: failed ? { id: failed.id, status: failed.status === 'done' ? 'unfinished' : failed.status } : null,
      practiceHold: hold ? `Nova's evaluation #${hold.run} scored lower than the one before, so its merges wait for you until one recovers` : null,
      scope: null, sliceWait: job.slice ? 'unread' : null,
    };
  }

  /**
   * What the pull request's description says of auto mode, before it opens: undefined when its switch is off or the task
   * is Nova's check on itself (the footer stays "Not merged: that's yours."), null when it may merge by itself, else why not.
   */
  async bodyHold(job: JobRow, wt: string, baseRef: string, judged: string): Promise<string | null | undefined> {
    if (!this.on(job.project) || this.h.improve.isSelf(job) || job.practice) return undefined;
    const f = this.recordFacts(job, 0, '', judged, 'publish');
    f.opened = true;
    f.pr.draft = this.h.opensAsDraft(job);
    f.scope = await this.scopeAt(wt, baseRef, judged);
    return judgeAuto(f)?.reason ?? null;
  }

  private async scopeAt(wt: string, baseRef: string, judged: string): Promise<AutoFacts['scope']> {
    const d = await this.diff(wt, baseRef, judged).catch(() => null);
    return d ? { files: d.files, complete: true, lines: d.lines, count: d.files.length } : null;
  }

  /**
   * The end of publish, for a new pull request and for a push onto one of the objective's own: with the switch on, an
   * automatic order at the judged commit when the rules fixed by then hold; otherwise the owner hears once why it waits,
   * and it stays on their ready card. With the switch off, or for Nova's check on itself, nothing at all.
   */
  async published(job: JobRow, n: number, wt: string, baseRef: string, judged: string) {
    const h = this.h;
    if (!this.on(job.project) || h.improve.isSelf(job) || job.practice || !job.objective_id) return;
    const url = job.pr_url ?? '';
    // an order of the owner's own (or of Nova's check on itself) is never replaced
    if (h.store.get("SELECT 1 FROM merge_orders WHERE project = ? AND pr = ? AND status IN ('waiting', 'merging') AND words != ?", job.project, n, AUTO_ORDER)) return;
    const f = this.recordFacts(job, n, url, judged, 'publish');
    f.pr.draft = h.opensAsDraft(job);
    f.scope = await this.scopeAt(wt, baseRef, judged);
    const title = job.title, repo = job.repo ?? h.project(job.project).repo ?? '';
    const about = { project: job.project, repo, pr: n, title, head: judged, jobId: job.id };
    // held, or its order refused: an earlier automatic order on this pull request, at a commit before this push, ends
    // too (quietly: the hold's own line tells the owner), so nothing is left that waits on a commit no longer its head
    const held = (hold: Hold) => { this.drop(job.project, n, hold.reason); this.say(about, hold, this.proof(job)); };
    const hold = judgeAuto(f);
    if (hold) return held(hold);
    try {
      await h.pulls.orderMerge(job.project, n, [], AUTO_ORDER, null, 'Nova, in auto mode', { quiet: true, auto: { job: job.id, judged } });
    } catch (e) {
      return held({ rule: 'order', reason: String((e as Error).message ?? e).replace(/\.$/, ''), clears: false });
    }
    h.store.run('DELETE FROM kv WHERE key = ?', heldKey(job.project, n));
    // its notice is the wait's one line
    h.store.setKv(toldKey(repo, n, judged, '15'), String(Date.now()));
    const wait = f.project.reviewRequest ? REVIEW_WAIT_MS : WAIT_MS;
    h.store.say('watcher', `${this.who(job.project)}: Auto mode: I'll merge #${n} "${title}" into ${f.pr.base} by itself at ${sha(judged)}, once its gate passes on GitHub too, in ${wait / 60_000} minutes at the earliest. ${this.proof(job)} New commits, a conflict or a failed check stop it. Say "cancel merge ${n}" to stop it.`, { project: job.project, pr: n, jobId: job.id }, null, undefined, null, { headline: true });
    h.store.event('auto', `${repo}#${n}: an automatic order at ${sha(judged)} (job ${job.id})`, { job: job.id });
  }

  /** The order's job, and its objective, from Nova's records. */
  private jobOf(o: OrderRow): JobRow | undefined { return o.job_id ? this.h.store.job(o.job_id) : undefined; }

  /** Cancels the waiting automatic orders on a pull request, with no line of their own: the caller's line says why. */
  private drop(project: string, n: number, why: string) {
    for (const o of this.h.store.all<OrderRow>("SELECT * FROM merge_orders WHERE project = ? AND pr = ? AND status = 'waiting' AND words = ?", project, n, AUTO_ORDER)) this.h.pulls.cancelOrder(o.id, why, { quiet: true });
  }

  /**
   * A later job of the order's objective that judged this commit: 'publishing' while its publish, which pushed it, runs
   * (that publish replaces the order or ends it), 'ended' once it is over, else null.
   */
  judgedLater(o: OrderRow, head: string): { id: number; publishing: boolean } | null {
    const job = this.jobOf(o);
    if (!job?.objective_id) return null;
    const later = this.h.store.get<{ id: number; status: string }>("SELECT id, status FROM jobs WHERE objective_id = ? AND id > ? AND json_extract(review, '$.judged') = ? ORDER BY id DESC LIMIT 1", job.objective_id, job.id, head);
    return later ? { id: later.id, publishing: !['done', 'failed', 'cancelled'].includes(later.status) } : null;
  }

  /**
   * At a read of GitHub: the gate on one automatic order, with every fact read now. Null: it may merge now. The facts
   * read only once all else passed (the lead's merge order, what the base changed, the review findings) are read here.
   */
  async judge(o: OrderRow, now: ProjectPulls, pr: Pull): Promise<Hold | null> {
    const h = this.h, job = this.jobOf(o);
    if (!job) return { rule: '2', reason: 'no task of its objective opened it', clears: false };
    const f = this.recordFacts(job, o.pr, pr.url, pr.headOid, 'read');
    f.pr = { number: pr.number, base: pr.base, ours: pr.ours, fork: pr.fork, draft: pr.draft };
    f.followed = !!f.judged && pr.headOid === o.head && o.head !== f.judged;
    f.later = h.store.getKv(`merge-later:${o.repo}#${o.pr}`) === pr.headOid;
    f.cancelled = !!h.store.getKv(cancelledKey(o.repo, o.pr));
    f.scope = { files: pr.files, complete: pr.files.length >= pr.changedFiles, lines: pr.additions + pr.deletions, count: pr.changedFiles };
    f.github = {
      checkList: pr.checkList, checkCount: pr.checkCount, review: pr.review, mergeable: pr.mergeable, mergeState: pr.mergeState, behindBy: pr.behindBy,
      reviews: pr.reviews ?? [], findings: 'unread', noticeAt: o.at, baseOid: now.baseOid, baseChecks: now.baseChecks, baseChanged: pr.behindBy === 0 ? { files: [], complete: true } : 'unread',
      teammates: now.open.filter(x => !x.ours && x.trusted && x.base === pr.base && x.number !== pr.number).map(x => ({ number: x.number, author: x.author, files: x.files, changedFiles: x.changedFiles })),
      openCut: now.open.length >= OPEN_LISTED,
    };
    for (let i = 0; i < 4; i++) {
      const hold = judgeAuto(f);
      if (!hold?.read) return hold;
      if (hold.read === 'findings') { const r = await h.pulls.findings(o.repo, o.pr).catch(() => null); f.github.findings = !r ? null : r.cut ? 'cut' : r.findings; }
      else if (hold.read === 'compare') f.github.baseChanged = now.baseOid ? await this.compare(o.repo, pr.headOid, now.baseOid).catch(() => null) : null;
      else f.sliceWait = await this.sliceWait(job, now);
    }
    return { rule: '13', reason: 'Nova could not read all it needs', clears: true };
  }

  /** Why a lead's slice waits for one before it in the approved plan's merge order; null when none comes before it unmerged. */
  private async sliceWait(job: JobRow, now: ProjectPulls): Promise<string | null> {
    const h = this.h, o = h.objectives.get(job.objective_id!), lead = h.lead.of(job.objective_id!);
    if (!o || !lead || !job.slice) return "Nova can't read the lead's plan";
    const ap = h.lead.approved(lead.id);
    if ('refused' in ap) return `Nova can't read the lead's approved plan: ${ap.refused.replace(/\.$/, '')}`;
    const order = ap.body.merge_order, at = order.indexOf(job.slice);
    if (at < 0) return `slice ${job.slice} is not in the lead's merge order`;
    for (const key of order.slice(0, at)) {
      const w = h.lead.worker(o.id, key), n = w ? jobPr(w) : null;
      if (!n) return `slice ${key} comes first in the lead's merge order, and it has no pull request yet`;
      let state = now.open.some(p => p.number === n) ? 'OPEN' : now.recent.find(p => p.number === n)?.state ?? null;
      if (!state && o.repo) state = await h.pulls.fetchOne(o.repo, n).then(p => p.state, () => null);
      if (state === 'CLOSED') return `slice ${key}'s pull request #${n}, first in the lead's merge order, closed without merging`;
      if (state !== 'MERGED') return state === 'OPEN' ? `slice ${key}'s pull request #${n} merges first, in the lead's merge order` : `Nova can't read slice ${key}'s pull request #${n}, first in the lead's merge order`;
    }
    return null;
  }

  /**
   * Right before gh pr merge: why the merge must not run now (the switch, the project, the order, the objective, read
   * afresh), or null.
   */
  still(id: number): string | null {
    const h = this.h, o = h.store.get<OrderRow>('SELECT * FROM merge_orders WHERE id = ?', id);
    if (!o || o.status !== 'merging') return 'its order is no longer claimed';
    const p = h.cfg.projects[o.project];
    if (!p?.auto) return `auto mode is off for ${p?.label ?? o.project}`;
    if (p.paused) return `${p.label ?? o.project} is paused`;
    const job = this.jobOf(o), obj = job?.objective_id ? h.objectives.get(job.objective_id) : undefined;
    if (!obj || obj.status !== 'started') return `its objective is ${obj?.status ?? 'gone'}`;
    return null;
  }

  /** One line on the proof of a job's pull request: the checks Nova ran, the critic's verdict and the "done when" tally. */
  proof(job: JobRow | undefined): string {
    if (!job) return 'Nova has no record of its proof.';
    const rv = parse<{ checks?: CheckResult[]; critic?: { verdict?: string; app?: { state?: string } } }>(job.review);
    const checks = (rv.checks ?? []).map(c => `${c.passed && !c.skipped ? '✓' : c.timedOut ? '⏱' : c.skipped ? '–' : '✗'} ${c.command}`).join(', ') || 'none';
    const v = rv.critic?.verdict;
    const critic = !rv.critic ? 'no read' : v === 'pass' ? (rv.critic.app?.state === 'could_not_run' ? 'passed, but it could not run the app' : 'passed') : v === 'fix' ? 'found a gap or a serious problem' : "couldn't read it";
    let points: string[] = [];
    try { points = (JSON.parse(job.brief) as Brief).done_when ?? []; } catch { /* none */ }
    const t = doneTally(points, expertReport(this.h.store.steps(job.id))?.done_when);
    return `Checks: ${checks}. Critic: ${critic}. "Done when": ${t.met} of ${t.total} met.`;
  }
  proofOf(o: OrderRow) { return this.proof(this.jobOf(o)); }

  /** The watcher's name for a project's pull requests, as its lines start. */
  private who(project: string) { return `${this.h.cfg.projects[project]?.label ?? project} pull requests`; }

  /**
   * A hold, said once per pull request, commit and reason (holdKey; a red base once per base commit, for the whole project), with
   * its proof. One that can't clear says it waits for the owner's merge. A hold that keeps the pull request off the
   * owner's card (its checks running) stays in its thread; the rest are headlines.
   */
  private say(a: { project: string; repo: string; pr: number; title: string; head: string; jobId?: number | null; baseOid?: string | null }, hold: Hold, proof: string) {
    const h = this.h;
    h.store.setKv(heldKey(a.project, a.pr), JSON.stringify({ head: a.head, rule: hold.rule, reason: hold.reason, clears: hold.clears, at: Date.now() }));
    const key = hold.rule === '20' && a.baseOid ? `auto-told:${a.project}:base:${a.baseOid}` : holdKey(a.repo, a.pr, a.head, hold);
    if (h.store.getKv(key)) return;
    h.store.setKv(key, String(Date.now()));
    const text = hold.clears
      ? `${this.who(a.project)}: Auto mode: #${a.pr} "${a.title}" waits to merge by itself: ${hold.reason}.${offCard(hold) ? '' : ' Merge it yourself if you want it now.'} At ${sha(a.head)}: ${proof}`
      : `${this.who(a.project)}: Auto mode: #${a.pr} "${a.title}" does not merge by itself: ${hold.reason}. It waits for your merge. At ${sha(a.head)}: ${proof}`;
    h.store.say('watcher', text, { project: a.project, pr: a.pr, jobId: a.jobId ?? null }, null, undefined, null, { headline: !offCard(hold) });
    h.store.event('auto', `${a.repo}#${a.pr} at ${sha(a.head)}: ${hold.clears ? 'waits' : 'held for the owner'} (rule ${hold.rule}): ${hold.reason}`, a.jobId ? { job: a.jobId } : {});
  }

  /** An order that waits on a hold that can clear: the hold is kept on it (the card reads it) and said once. */
  hold(o: OrderRow, hold: Hold, now: ProjectPulls) {
    this.h.store.run("UPDATE merge_orders SET reason = ?, hold_card = ? WHERE id = ? AND status = 'waiting'", hold.reason, offCard(hold) ? 0 : 1, o.id);
    this.say({ project: o.project, repo: o.repo, pr: o.pr, title: o.title ?? '', head: o.head, jobId: o.job_id, baseOid: now.baseOid }, hold, this.proofOf(o));
    this.h.store.changed('pulls');
  }

  /** An order whose hold can't clear: cancelled with its reason, and the pull request waits for the owner's merge. */
  cancel(o: OrderRow, hold: Hold) {
    const job = this.jobOf(o);
    const key = holdKey(o.repo, o.pr, o.head, hold), told = !!this.h.store.getKv(key);
    if (!told) this.h.store.setKv(key, String(Date.now()));
    this.h.store.setKv(heldKey(o.project, o.pr), JSON.stringify({ head: o.head, rule: hold.rule, reason: hold.reason, clears: false, at: Date.now() }));
    this.h.pulls.cancelOrder(o.id, hold.reason, told ? { quiet: true } : { line: `${this.who(o.project)}: Auto mode: #${o.pr} "${o.title ?? ''}" does not merge by itself: ${hold.reason}. It waits for your merge. At ${sha(o.head)}: ${this.proof(job)}` });
  }

  /**
   * Cancels the waiting automatic orders of a project or an objective, at once: the switch turned off, or the objective
   * stopped. Returns the pull requests. `quiet`: the switch's own line names them.
   */
  cancelFor(by: 'project' | 'objective', id: string | number, why: string, quiet = false): number[] {
    const rows = by === 'project'
      ? this.h.store.all<OrderRow>("SELECT * FROM merge_orders WHERE project = ? AND status = 'waiting' AND words = ? ORDER BY id", id, AUTO_ORDER)
      : this.h.store.all<OrderRow>("SELECT m.* FROM merge_orders m JOIN jobs j ON j.id = m.job_id WHERE j.objective_id = ? AND m.status = 'waiting' AND m.words = ? ORDER BY m.id", id, AUTO_ORDER);
    const done: number[] = [];
    for (const o of rows) {
      if (quiet) { if (this.h.pulls.cancelOrder(o.id, why, { quiet: true })) done.push(o.pr); continue; }
      this.cancel(o, { rule: by === 'project' ? '1' : '4', reason: why, clears: false });
      done.push(o.pr);
    }
    return done;
  }

  /** The merged line: it merged by itself, with its commit and proof. */
  mergedLine(o: OrderRow, base: string, method: string | null): string {
    return `${this.who(o.project)}: Merged #${o.pr} "${o.title ?? ''}" into ${base}${method ? ` (${method})` : ''} by itself, in auto mode, at ${sha(o.head)}. ${this.proofOf(o)} Say "auto off ${o.project}" to stop merges by itself there.`;
  }
  /** After a merge by itself: no hold is left to tell. */
  merged(o: OrderRow) {
    this.h.store.run('DELETE FROM kv WHERE key = ?', heldKey(o.project, o.pr));
    this.h.store.event('auto', `${o.repo}#${o.pr} merged by itself at ${sha(o.head)}`, o.job_id ? { job: o.job_id } : {});
  }

  /**
   * An automatic merge a restart cut off keeps its claim, and the next read says how it ended: merged (its merged line,
   * once), still open (it waits, and is judged again), or closed.
   */
  async afterRestart(o: OrderRow, now: ProjectPulls) {
    const h = this.h;
    if (now.open.some(p => p.number === o.pr)) { h.store.run("UPDATE merge_orders SET status = 'waiting' WHERE id = ? AND status = 'merging'", o.id); return; }
    const state = now.recent.find(p => p.number === o.pr)?.state ?? await h.pulls.fetchOne(o.repo, o.pr).then(p => p.state, () => null);
    if (state === 'MERGED') {
      if (!h.store.run("UPDATE merge_orders SET status = 'merged', decided_at = ? WHERE id = ? AND status = 'merging'", Date.now(), o.id).changes) return;
      h.store.say('watcher', this.mergedLine(o, h.project(o.project).base, null), { project: o.project, pr: o.pr }, null, undefined, null, { headline: true });
      this.merged(o);
    } else if (state) {
      h.store.run("UPDATE merge_orders SET status = 'cancelled', reason = ?, decided_at = ? WHERE id = ? AND status = 'merging'", `it is ${state.toLowerCase()}`, Date.now(), o.id);
    }
    h.store.changed('pulls');
  }

  /** What auto mode holds now, for the brief: each open pull request of a project with its switch on, and why it waits. */
  held(): string[] {
    const h = this.h, out: string[] = [];
    for (const x of h.pulls.all()) {
      if (!this.on(x.project)) continue;
      for (const p of x.open) {
        const v = parse<{ head?: string; reason?: string; clears?: boolean }>(h.store.getKv(heldKey(x.project, p.number)) ?? null);
        if (v.head === p.headOid && v.reason) out.push(`${h.cfg.projects[x.project]?.label ?? x.project} #${p.number} "${p.title}": ${v.clears ? 'waits to merge by itself' : 'waits for your merge'}: ${v.reason}`);
      }
    }
    return out;
  }
}

function parse<T>(text: string | null): Partial<T> { try { return (text ? JSON.parse(text) : {}) ?? {}; } catch { return {}; } }

/** The files a branch changes from where it left its base to `judged`, and how many lines: renames as their two paths. */
async function diffOf(wt: string, baseRef: string, judged: string): Promise<{ files: string[]; lines: number } | null> {
  const r = await run(`git diff --numstat --no-renames ${q(`${baseRef}...${judged}`)}`, wt, { timeoutMs: 60_000 });
  if (r.code !== 0) return null;
  const files: string[] = [];
  let lines = 0;
  for (const l of r.stdout.split('\n').filter(Boolean)) {
    const [a, d, ...path] = l.split('\t');
    files.push(path.join('\t'));
    lines += (Number(a) || 0) + (Number(d) || 0);
  }
  return { files, lines };
}

/** What the base changed since a head's merge base, by GitHub's compare of the head with the base's tip: 300 files at most, so a list that long may be cut. */
async function compareOf(repo: string, head: string, base: string): Promise<{ files: string[]; complete: boolean } | null> {
  const r = await run(`gh api ${q(`repos/${repo}/compare/${head}...${base}`)} --jq '[.files[].filename]'`, novaHome(), { timeoutMs: 30_000 });
  if (r.code !== 0) return null;
  try { const files = JSON.parse(r.stdout) as string[]; return Array.isArray(files) ? { files, complete: files.length < 300 } : null; } catch { return null; }
}
