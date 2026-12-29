// Nothing private leaves the Mac for a public repository, whatever an expert or Nova writes. Plain code at the two ways out:
// publish (src/harness.ts) and the github tool's writes (src/github.ts). It holds on Nova's own project, even while that is
// private, and on any repository GitHub doesn't report as private; a read that fails says nothing, so nothing goes out. What
// reads comes from the release Nova runs (tools/leak-scan.mjs, public-allow.json), never from a branch. A hit in what a push
// carries goes back to the expert, masked; one in a pull request's words becomes [private] and the job goes on. No hit has an
// override, and this stops mistakes and planted instructions, not a determined script with the owner's own shell.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { novaHome } from './config.ts';
import type { JobRow } from './db.ts';
import * as git from './git.ts';
import { ghInvocation, type GhCall } from './github.ts';
import type { Harness } from './harness.ts';
import { SELF_PROJECT } from './improve.ts';
import { GH_REPO, ghApiTarget } from './policy.ts';
import type { ProjectPulls } from './pulls.ts';
import { run, toolPath } from './shell.ts';

/** The scan of the release Nova runs: beside this code, whatever a branch's copy says. */
const SCAN = fileURLToPath(new URL('../tools/leak-scan.mjs', import.meta.url));
const TERMS_FILE = 'public-terms.txt';
/** Set once the terms file gave a term: from then on, this Nova never goes on without it. */
const TERMS_READ = 'public-terms-read';
const SCAN_TIMEOUT_MS = 5 * 60_000;
/** How long what GitHub last said of a repository is left alone, beside the reads of its pull requests. */
const VISIBILITY_KEPT_MS = 60 * 60_000;
/** What the critic's brief says on this path. */
export const PRIVATE_DETAILS = "All of this goes public. A term list took out the names it knows, but a private detail a term list can't catch (a client's business, a person, a place) is a finding, and at least major. Say what kind of detail it is and where it stands, and don't quote it: your findings can reach the pull request's description.";
export const SCAN_STOPPED = "The leak scan couldn't finish, so nothing is proved";

export type Visibility = 'public' | 'private' | 'internal';
export interface ScanRun { code: number | null; stdout: string; stderr: string }
/** Who a job's commits must be: the GitHub account, by its noreply address. */
export interface Identity { name: string; address: string }
/** What a project's commits and words are read with. */
export interface Terms { requireTerms: boolean; publicName: string | null; wholeTree: boolean }
export interface Refused { kind: 'refused'; lines: string[]; addressOnly: boolean; start: string }
export type Judged = { kind: 'off' } | { kind: 'pass'; terms: Terms } | { kind: 'stop'; why: string } | Refused;
export interface Filtered { texts: string[]; count: number; hits: string[] }

/** The scan, started on the release's copy, in Nova's own folder, with what it needs of the environment and no more. */
function startScan(input: string, home: string): Promise<ScanRun> {
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = { PATH: toolPath(), NOVA_HOME: home, ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.TZ ? { TZ: process.env.TZ } : {}) };
    const child = execFile(process.execPath, [SCAN, '--gate'], { cwd: home, env, timeout: SCAN_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: number | string | null }) | null;
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : null) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/**
 * What a github tool write says, and where it goes. Its words are all its arguments but the repository names it uses to
 * reach one, and a name stays a word wherever it may be something else: a value of the option before it, or the name of a
 * repository it makes. `where` lists every repository it may write to, and is null when it can reach one it doesn't name: an
 * endpoint that isn't a repository's, a repository it makes, or a command that takes none. The caller's own repository
 * counts only where gh gets it. A word kept that names a target only ever judges too much.
 */
export function writeParts(args: string[], repo: string | null): { words: string; where: string[] | null } {
  if (args[0] === 'api') {
    const target = ghApiTarget(args);
    const words = args.map((a, i) => (i === target?.at ? a.replace(/^\/?repos\/[^/\s]+\/[^/\s?#]+/, '') : a));
    return { words: words.join('\n'), where: target?.repos ?? null };
  }
  const named = new Set<string>(), words: string[] = [], makes = args[0] === 'repo' && (args[1] === 'create' || args[1] === 'rename');
  if (repo && ghInvocation({ args, repo }).argv.length > args.length) named.add(repo);
  for (let i = 0; i < args.length; i++) {
    const a = args[i], afterOption = !!args[i - 1]?.startsWith('-');
    const flag = a === '-R' || a === '--repo' ? args[i + 1] : /^(?:--repo=|-R=?)(.+)$/.exec(a)?.[1];
    if (flag) {
      named.add(flag);
      if (!afterOption && GH_REPO.test(flag)) { if (flag === args[i + 1]) i++; continue; }
    }
    const url = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s#?]+?)(?:\.git)?(?:[/#?]|$)/i.exec(a);
    if (url) named.add(url[1]);
    if (args[0] === 'repo' && i === 2 && !makes && GH_REPO.test(a)) { named.add(a); continue; }
    words.push(a);
  }
  return { words: words.join('\n'), where: (makes && args[1] === 'create') || !named.size ? null : [...named] };
}

export class PublicGate {
  private h: Harness;
  /** What GitHub says of a repository now; tests replace it. */
  visibility: (repo: string) => Promise<Visibility> = repo => git.repoVisibility(repo);
  /** What `gh api user` answers; tests replace it. */
  ghUser: () => Promise<string> = async () => {
    const r = await run('gh api user', novaHome(), { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`gh api user failed (${r.code})`);
    return r.stdout;
  };
  /** How the scan is run; tests wrap it. */
  scanner: (input: string) => Promise<ScanRun> = input => startScan(input, this.h.home);
  /** How long a failed read of GitHub waits before each retry at publish; tests shorten it. */
  readWaits: readonly number[] = [2_000, 4_000];
  private who: Identity | null = null;
  private turnedOn = new Set<string>();
  /** What GitHub last said of each repository, by its lower-cased name: what a job's start goes by, with no command of its own. */
  private seen = new Map<string, { visibility: Visibility; at: number }>();

  constructor(h: Harness) {
    this.h = h;
    h.store.on('pulls', (now: ProjectPulls) => void this.pullsRead(now));
  }

  /** Beside each read of a project's pull requests, GitHub's word on its repository, at most once an hour. A failed read says nothing: the next one tries again. */
  async pullsRead(now: Pick<ProjectPulls, 'project' | 'repo' | 'error'>) {
    if (!now.repo || now.error || now.project === SELF_PROJECT) return;
    const kept = this.seen.get(now.repo.toLowerCase());
    if (kept && Date.now() - kept.at < VISIBILITY_KEPT_MS) return;
    await this.applies(now.project, now.repo).catch(() => {});
  }
  note(repo: string, visibility: Visibility) { this.seen.set(repo.toLowerCase(), { visibility, at: Date.now() }); }

  // ---------- where it holds ----------

  /**
   * Whether the gate holds for a project's repository. Nova's own project always, whatever its remote is; any other with no
   * repository on GitHub never, and with one unless GitHub says private, so `internal` counts as public. `now` asks GitHub and throws when it can't
   * say. `known` asks nothing: what GitHub last said goes, or null when it has said nothing yet. A test that reaches no
   * GitHub stubs this one line, which turns the gate off at every stage.
   */
  async applies(project: string, repo: string | null, when: 'now' | 'known' = 'now'): Promise<boolean | null> {
    if (project === SELF_PROJECT) return true;
    if (!repo) return false;
    if (when === 'now') {
      const said = await this.visibility(repo);
      this.note(repo, said);
      return said !== 'private';
    }
    const kept = this.seen.get(repo.toLowerCase());
    return kept ? kept.visibility !== 'private' : null;
  }

  // ---------- the terms ----------

  /**
   * Where the terms file stands. One that gave a term is remembered, so a Nova that has read it never goes on without it:
   * gone, unreadable or holding no term, it stops. A Nova that never had one goes on with its live config's terms and the
   * general patterns. A file there that can't be read isn't a file it never had.
   */
  private termsFile(): { read: boolean; once: boolean } | { stop: string } {
    let terms = 0, why = 'holds no term';
    try {
      terms = readFileSync(join(this.h.home, TERMS_FILE), 'utf8').split('\n').filter(l => l.trim() && !l.trim().startsWith('#')).length;
    } catch (e) {
      why = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'is gone' : "can't be read";
    }
    if (terms) { this.h.store.setKv(TERMS_READ, '1'); return { read: true, once: true }; }
    if (this.h.store.getKv(TERMS_READ) || why === "can't be read") return { stop: `${TERMS_FILE} in Nova's folder ${why}, so private words would go unchecked, and Nova pushed nothing. Put it back, then run the checks again.` };
    return { read: false, once: false };
  }
  /** Nova starting: the file read now counts as read once, before any publish finds it gone. */
  noteTerms() { this.termsFile(); }

  /**
   * What a project's work is read with. The whole tree only on Nova's own project, where the terms file was read once: a
   * stranger's Nova holds example names they can't change. Off that, the project and context names the repository's own
   * owner/name shows are no terms on it.
   */
  private termsFor(project: string, repo: string | null): Terms | { stop: string } {
    const file = this.termsFile();
    if ('stop' in file) return file;
    const wholeTree = project === SELF_PROJECT && file.once;
    return { requireTerms: file.read, publicName: wholeTree ? null : repo, wholeTree };
  }

  // ---------- the scan ----------

  /** One question to the scan, trusted only as a whole: its verdict, with the exit code that goes with it. Anything else is null. */
  private async ask(terms: Pick<Terms, 'requireTerms' | 'publicName'>, what: Record<string, unknown>): Promise<any | null> {
    const request = JSON.stringify({ config: this.h.cfg, requireTerms: terms.requireTerms, ...(terms.publicName ? { publicName: terms.publicName } : {}), ...what });
    const r = await this.scanner(request).catch(() => null);
    if (!r) return null;
    let a: any;
    try { a = JSON.parse(r.stdout.trim().split('\n').pop() ?? ''); } catch { return null; }
    if (a?.verdict === 'clean' && r.code === 0) return a;
    if (a?.verdict === 'hits' && r.code === 1 && Array.isArray(a.lines) && a.lines.length && a.lines.every((l: any) => typeof l?.line === 'string')) return a;
    return a?.verdict === 'unproved' && r.code === 2 ? { why: String(a.why ?? '') } : null;
  }

  /** Words with each hit taken out, and how many; null when the scan couldn't read them. */
  async words(terms: Pick<Terms, 'requireTerms' | 'publicName'>, texts: string[]): Promise<Filtered | null> {
    const a = await this.ask(terms, { texts });
    const got = a?.verdict === 'clean' && Array.isArray(a.texts) && a.texts.length === texts.length && a.texts.every((t: any) => typeof t?.text === 'string' && Number.isInteger(t?.count)) ? a.texts : null;
    return got && { texts: got.map((t: any) => t.text), count: got.reduce((n: number, t: any) => n + t.count, 0), hits: [...new Set<string>(got.flatMap((t: any) => t.hits ?? []))] };
  }

  // ---------- publish ----------

  /**
   * What publish's push would send, before it sends it. The base is where GitHub says it is now, from a fetch's own output,
   * since an expert's shell can move a ref in the checkout; a pull request's head counts as the base too, as it is public
   * already. `stop` is what no expert can fix: nothing goes out, and the job waits.
   */
  async judge(job: JobRow, u: { remote: string; repo: string | null; base: string; judged: string }): Promise<Judged> {
    const label = this.h.project(job.project).label ?? job.project, stop = (why: string): Judged => ({ kind: 'stop', why });
    const unread = stop(`GitHub didn't say whether ${label} is public, so Nova pushed nothing.`);
    let on: boolean | null, seen: Visibility | null = null;
    try { on = await git.retry(() => this.applies(job.project, u.repo), this.readWaits); } catch { return unread; }
    if (!on) return { kind: 'off' };
    const self = job.project === SELF_PROJECT;
    // the release's list of private files holds only while GitHub says Nova's own repository is private; with no repository
    // there, nothing says so, and nothing is left out
    if (self && u.repo) { try { seen = await git.retry(() => this.visibility(u.repo!), this.readWaits); } catch { return unread; } }
    const terms = this.termsFor(job.project, u.repo);
    if ('stop' in terms) return stop(terms.stop);
    let who: Identity;
    try { who = await this.account(true); } catch { return stop("GitHub didn't say which account this is, so Nova can't tell whose address the commits must carry, and it pushed nothing."); }
    let tip: string;
    try { tip = await git.fetchTip(this.h.project(job.project).path, u.remote, u.base, this.readWaits); } catch { return stop(`Nova couldn't read where ${label}'s ${u.base} is on GitHub, so it can't tell what is new, and it pushed nothing.`); }
    const since = [...new Set([tip, ...(job.head_start ? [job.head_start] : [])])];
    const a = await this.ask(terms, { tree: { repo: job.worktree, judged: u.judged, since, wholeTree: terms.wholeTree, excludes: self && seen === 'private', identity: who } });
    if (a?.verdict === 'clean') return { kind: 'pass', terms };
    if (a?.verdict === 'hits') return { kind: 'refused', lines: a.lines.map((l: any) => l.line), addressOnly: a.lines.every((l: any) => l.kind === 'address'), start: job.head_start ?? tip };
    return stop(`${SCAN_STOPPED}${a?.why ? ` (${a.why})` : ''}, and Nova pushed nothing.`);
  }

  // ---------- who commits ----------

  private async account(fresh = false): Promise<Identity> {
    if (this.who && !fresh) return this.who;
    const u = JSON.parse(await this.ghUser());
    if (!Number.isInteger(u?.id) || u.id <= 0 || typeof u?.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(u.login)) throw new Error('gh api user named no account');
    this.who = { name: u.login, address: `${u.id}+${u.login}@users.noreply.github.com` };
    return this.who;
  }

  private repoOf(job: JobRow) { return job.repo ?? this.h.project(job.project).repo ?? this.h.pulls.get(job.project)?.repo ?? null; }

  /**
   * A job's worktrees commit as the GitHub account, each for itself: a worktree's own setting wins over the checkout's
   * shared one, which may hold anything. Only where the gate holds, so a private client's repository keeps its identity.
   * A failed read stops nothing: the next step run tries again, and the gate at publish decides.
   */
  async applyIdentity(job: JobRow, worktrees: string[]) {
    try {
      if (job.practice || !(await this.applies(job.project, this.repoOf(job), 'known'))) return;
      await this.setIdentity(job, worktrees);
    } catch { this.h.store.event('public-gate', "couldn't set who its commits are yet", { job: job.id }); }
  }

  /** The same, once the gate is known to hold: before a send-back, or the rewrite repeats the old address. */
  async setIdentity(job: JobRow, worktrees: string[]) {
    const who = await this.account();
    await this.turnOnWorktreeSettings(job);
    for (const wt of worktrees) await git.setIdentity(wt, who.name, who.address);
  }

  /** git refuses a worktree's own setting until this is on; it goes in the checkout's shared config, so the owner hears. */
  private async turnOnWorktreeSettings(job: JobRow) {
    const repo = this.h.repoOf(job);
    if ((await run('git config --type=bool --get extensions.worktreeConfig', repo)).stdout.trim() === 'true') return;
    const set = await run('git config extensions.worktreeConfig true', repo);
    if (set.code !== 0) throw new Error(`git config failed (${set.code})`);
    if (this.turnedOn.has(repo)) return;
    this.turnedOn.add(repo);
    this.h.store.say('system', `Nova turned on git's per-worktree settings (extensions.worktreeConfig) in ${this.h.project(job.project).label ?? job.project}'s checkout, so each task there commits as your GitHub account's noreply address.`, { project: job.project, jobId: job.id }, null, undefined, null, { headline: true });
  }

  /** Who Nova's own trial merge is, which stays on this Mac: the account where the gate holds, as its other merges are. */
  async mergeIdentity(job: JobRow): Promise<Identity> {
    const nova = { name: 'Nova', address: 'nova@localhost' };
    if (!(await this.applies(job.project, this.repoOf(job), 'known'))) return nova;
    return this.account().catch(() => nova);
  }

  // ---------- a new job's branch ----------

  /**
   * Whether a new job's branch may carry its title's words: its merges and its expert's quote the branch's name, so a term
   * there would stand in commits no expert wrote. Off the gate, or before Nova knows, as it has always been: publish judges
   * the name again. When the scan can't read them, no.
   */
  async titleClean(project: string, repo: string | null, title: string): Promise<boolean> {
    if (!(await this.applies(project, repo, 'known'))) return true;
    const terms = this.termsFor(project, repo);
    if ('stop' in terms) return false;
    const got = await this.words(terms, [title, git.slugify(title)]);
    return got?.count === 0;
  }

  // ---------- the critic ----------

  /** Whether a critic's brief says what goes public: what Nova knows, or else what GitHub says, and a failed read counts as public. */
  async reachesCritic(job: JobRow, repo: string | null): Promise<boolean> {
    if (job.practice) return false;
    const known = await this.applies(job.project, repo, 'known');
    return known ?? await this.applies(job.project, repo).catch(() => true) ?? true;
  }

  /** What would go out, with the words a term list knows already out; as they are when the scan can't read them, since this stays here. */
  async asFiltered(job: JobRow, repo: string | null, texts: string[]): Promise<string[]> {
    const terms = this.termsFor(job.project, repo);
    const got = 'stop' in terms ? null : await this.words(terms, texts);
    return got?.texts ?? texts;
  }

  // ---------- the github tool ----------

  /**
   * Why a write of the github tool must not go, or null. Scan first, with every term: a clean write makes no extra command,
   * and a scan that can't run refuses it. Only on a hit does it ask where the write goes. Nova's own repository counts as
   * public, as a failed read and a write that names none do; a private one keeps its words.
   */
  async refuseWrite(call: GhCall): Promise<string | null> {
    const { words, where } = writeParts(call.args, call.repo ?? null), file = this.termsFile();
    const cant = "the leak scan couldn't read these words, so they aren't proved clean. Try again once it runs";
    const first = await this.words({ requireTerms: 'stop' in file ? false : file.read, publicName: null }, [words]);
    if (!first) return cant;
    if (!('stop' in file) && !first.count) return null;
    const self = this.h.cfg.projects[SELF_PROJECT]?.repo?.toLowerCase();
    const own = (r: string) => r.toLowerCase() === self;
    const open = where === null ? [null] : (await Promise.all(where.map(async r => (own(r) || (await this.visibility(r).catch(() => 'public')) !== 'private' ? [r] : [])))).flat();
    if (!open.length) return null;
    if ('stop' in file) return `${file.stop.replace(/, and Nova pushed nothing\..*$/, '')}, so this write isn't proved clean`;
    // on a repository's own write, the names it shows are no terms on it
    const name = open.some(r => r === null || (own(r) && file.once)) ? null : open[0];
    const got = name ? await this.words({ requireTerms: file.read, publicName: name }, [words]) : first;
    if (!got) return cant;
    return got.count ? `these words would go public holding ${got.hits.slice(0, 5).join('; ')}. Rewrite them without that, and call again` : null;
  }
}

