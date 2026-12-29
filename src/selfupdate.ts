// Nova keeps itself current from copies of its own: releases in ~/.nova/releases, each built from exactly the commit
// GitHub reports for Nova's main (src/releases.ts), never from a checkout, whose .git agents share. The owner's Update
// builds one, waits until nothing is at work (a live call included), points Nova.app's `current` link at it and exits
// the way SIGTERM does, so Nova.app starts the new release; Update now switches at once. Roll back switches to a kept
// release the same way. After a merge into main, `selfUpdate` takes the same path by itself, only when what main holds
// past what Nova runs is proved to be the owner's own merges, commit by commit: anything else waits for their Update. No
// git runs in any checkout for any of it, and the owner's checkout is an ordinary project again.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfigPath, liveConfigPath } from './config.ts';
import { DB_FORMAT } from './db.ts';
import { ghEnv } from './github.ts';
import type { Harness } from './harness.ts';
import { SELF_PROJECT } from './improve.ts';
import type { ProjectPulls } from './pulls.ts';
import {
  buildCache, buildRelease, carryRoleChoices, checkoutHead, CLOSED_JQ, COMPARE_JQ, copyLiveConfig, dbFormatOf, DEFAULT_REPO, lockDiff, markerPath, pointCurrent, prsBetween, prune,
  readCompared, readRecord, releaseDir, releaseOf, runTool, SETTLE_MS, SHA, shortSha as short, StepFailed, tailLine, trialStart, unproved, writeRecord,
  type ClosedPr, type Compared, type DepChanges, type ReleaseEntry, type ReleaseRecord, type RolledBack, type Step, type Tools, type TrialOptions,
} from './releases.ts';
import { roleChoicesPath } from './roles.ts';
import { readState } from './runtime.ts';
import { ownerName } from './owner.ts';
import { redact } from './steps.ts';

/** The folder Nova runs from: a release in ~/.nova/releases, or the owner's checkout before the first one. */
export const NOVA_ROOT = fileURLToPath(new URL('..', import.meta.url));
/** How the owner rebuilds the Mac app when an update changed it: from the release Nova runs, which has its mac/ folder. */
export const MAC_REBUILD = '~/.nova/releases/current/mac/build.sh --install';

/** A request the update refuses, with the status the API answers it with. */
export class UpdateRefused extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** What is under way: building a release, waiting for nothing to be at work, or switching and restarting. */
interface Job {
  kind: 'update' | 'rollback'; sha: string; now: boolean; by: string; auto: boolean;
  phase: 'building' | 'waiting' | 'restarting'; step: Step | null; startedAt: number; cancelled: boolean;
  /**
   * An update's check that main is still where the panel said, settled once GitHub answers: it fails with the refusal
   * (main moved, GitHub failed, cancelled meanwhile), and every press that joins the update waits on it, so each is
   * told what came of it. A rollback asks GitHub nothing.
   */
  confirmed: Promise<void>;
}

/** What GitHub says main has, compared with what Nova runs: read by check(). */
export interface Available {
  sha: string; from: string | null; at: number;
  /** An outside one's `title` names its author instead (prsBetween). */
  prs: { number: number; title: string }[]; commits: number; files: number;
  /** Something under mac/ changed: the owner rebuilds the Mac app. */
  mac: boolean;
  /** The packages the lockfile adds, removes and changes, when package.json or package-lock.json changed. */
  deps: DepChanges | null;
  /** Why what came in can't be listed, when it can't. */
  note: string | null;
}

const tilde = (p: string) => (p.startsWith(homedir() + '/') ? `~${p.slice(homedir().length)}` : p);
/** What is under way, in words: "An update to def5678 is under way". */
const underWay = (j: { kind: 'update' | 'rollback'; sha: string }) => `${j.kind === 'update' ? 'An update' : 'A rollback'} to ${short(j.sha)} is under way`;

export class SelfUpdate {
  private h: Harness;
  /** Where Nova runs from; tests point it at a folder of their own. */
  readonly root: string;
  /** How Nova exits for its restart: as SIGTERM would, so Nova.app starts it again. Tests replace it. */
  exit: () => void = () => process.kill(process.pid, 'SIGTERM');
  /** What else is at work that the harness can't see, in words: Nova's turn, a terminal's command. main.ts says. */
  atWork: () => string[] = () => [];
  /** Every tool the update runs, gh included: tests replace it so nothing reaches GitHub. */
  tools: Tools = runTool;
  /** The trial start of a new release; tests replace it. */
  trial: (dir: string, o: TrialOptions) => Promise<void> = trialStart;
  /** Whether Nova.app started this Nova and starts ~/.nova/releases/current: the marker it sets. Tests replace it. */
  startedByApp: () => boolean = () => process.env.NOVA_APP_RELEASES === '1';
  /** How often a waiting update or rollback looks whether anything is still at work. */
  idleCheckMs = 15_000;
  private job: Job | null = null;
  private failure: { kind: Job['kind']; sha: string; step: string; text: string; at: number } | null = null;
  private info: Available | null = null;
  private checkError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private timers: NodeJS.Timeout[] = [];
  private going: Promise<void> = Promise.resolve();

  private onPulls = (now: ProjectPulls) => void this.look(now).catch(e => this.h.store.event('self-update', `failed: ${tailLine(String((e as Error).message ?? e), 600)}`));

  constructor(h: Harness, root = NOVA_ROOT) {
    this.h = h;
    this.root = root.replace(/\/+$/, '');
    h.store.on('pulls', this.onPulls);
  }

  // ---------- where Nova stands ----------

  /** Nova's own project: the one named `nova`, with its repository, wherever its checkout is. A project with no `repo` isn't one. */
  own(): { key: string; repo: string; base: string } | null {
    const p = this.h.cfg.projects[SELF_PROJECT];
    return p?.repo ? { key: SELF_PROJECT, repo: p.repo, base: p.base } : null;
  }
  private target() { const o = this.own(); return { repo: o?.repo ?? DEFAULT_REPO, base: o?.base ?? 'main' }; }
  private about() { const o = this.own(); return o ? { project: o.key } : {}; }
  /** The release Nova runs, or null when it runs from a checkout. */
  runningSha(): string | null { return releaseOf(this.root, this.h.home); }
  /** The commit Nova runs: its release's, or its checkout's as .git's files say (for what it tells the owner only). */
  from(): string | null { return this.runningSha() ?? checkoutHead(this.root); }

  /** What is at work, in words: a live call, an open VM task, what main.ts says, and the agents at work. Empty when nothing is. */
  working(): string[] {
    const h = this.h, out = [...(h.calls.busy() ? ['a call is on'] : []), ...h.desk.busy(), ...this.atWork()];
    const n = Math.max(h.runningAgents(), h.store.agentStates().filter(a => readState(a) === 'working').length);
    if (n) out.push(n === 1 ? 'an agent is working' : `${n} agents are working`);
    return out;
  }
  /** Nothing at work: no agent, no gate, no automation, no Nova turn, no live call, no open VM task, no terminal command. */
  idle(): boolean { return this.working().length === 0; }

  /** Why Update and Roll back can't run here, or null. Only Nova.app starts the release a switch points at. */
  blocked(): string | null {
    if (this.startedByApp()) return null;
    return this.runningSha()
      ? "Nova wasn't started by Nova.app, so nothing would start it again after a switch: start Nova from Nova.app."
      : `Update works from Nova.app, which starts Nova's releases, and this Nova runs from your checkout. Run mac/build.sh --install in ${this.root}, open Nova.app (quit it first if it is open), then press Update. Or stay on your checkout: git pull, then start Nova again.`;
  }

  /** Everything the update panel shows. */
  view() {
    const home = this.h.home, rec = readRecord(home), running = this.runningSha();
    const entry = running ? rec.releases.find(r => r.sha === running) : undefined;
    const info = this.info, from = this.from();
    // from a checkout, the first switch is on offer whatever commit the checkout has
    const available = info && (running === null || info.sha !== running) ? info : null;
    const j = this.job;
    return {
      running: { sha: from, release: !!running, builtAt: entry?.builtAt ?? null, root: this.root },
      repo: this.target().repo, base: this.target().base,
      available: available ? { ...available, short: short(available.sha), count: available.prs.length || available.commits } : null,
      checkedAt: info?.at ?? null, checkError: this.checkError,
      blocked: this.blocked(),
      job: j ? { kind: j.kind, sha: j.sha, short: short(j.sha), phase: j.phase, step: j.step, now: j.now, by: j.by, startedAt: j.startedAt, cancelled: j.cancelled } : null,
      failure: this.failure,
      atWork: this.working(),
      kept: rec.releases.filter(r => existsSync(releaseDir(home, r.sha))).sort((a, b) => b.builtAt - a.builtAt)
        .map(r => ({ sha: r.sha, short: short(r.sha), builtAt: r.builtAt, prs: r.prs, mac: r.mac, bad: r.bad ?? null, running: r.sha === running, refusal: r.sha === running ? null : this.rollbackRefusal(r, rec, running) })),
      auto: this.h.cfg.selfUpdate,
      macRebuild: MAC_REBUILD,
      configPath: tilde(defaultConfigPath()), roleChoicesPath: tilde(roleChoicesPath(home)),
    };
  }
  private changed() { this.h.store.changed('update'); }

  // ---------- GitHub, through Nova's own gh ----------

  private ghCwd() { const d = join(this.h.home, 'github'); mkdirSync(d, { recursive: true, mode: 0o700 }); return d; }
  /** gh's environment: Nova's hardened one (github.ts ghEnv), with TMPDIR in Nova's own folder. */
  private ghEnv() { const cwd = this.ghCwd(); mkdirSync(join(buildCache(this.h.home), 'tmp'), { recursive: true, mode: 0o700 }); return ghEnv(this.h.home, { ...process.env, TMPDIR: join(buildCache(this.h.home), 'tmp') }, cwd); }
  private async gh(path: string, raw = false, jq?: string): Promise<any> {
    const r = await this.tools({ file: 'gh', args: ['api', ...(jq ? ['--jq', jq] : []), ...(raw ? ['-H', 'Accept: application/vnd.github.raw'] : []), path], cwd: this.ghCwd(), env: this.ghEnv(), timeoutMs: 60_000 });
    if (r.code !== 0) throw new UpdateRefused(502, `GitHub didn't answer: ${tailLine(r.stderr || r.stdout, 200) || `gh exited with ${r.code}`}`);
    if (raw) return r.stdout;
    try { return JSON.parse(r.stdout); } catch { throw new UpdateRefused(502, "GitHub's answer wasn't JSON."); }
  }
  /** The commit GitHub reports for main now. */
  async readHead(): Promise<string> {
    const { repo, base } = this.target();
    const j = await this.gh(`repos/${repo}/git/ref/heads/${base}`);
    const sha = j?.object?.sha;
    if (j?.object?.type !== 'commit' || typeof sha !== 'string' || !SHA.test(sha)) throw new UpdateRefused(502, `GitHub didn't say which commit ${base} is on.`);
    return sha;
  }
  /** GitHub's compare of two commits. */
  private async readCompare(from: string, to: string): Promise<Compared> {
    return readCompared(await this.gh(`repos/${this.target().repo}/compare/${from}...${to}`, false, COMPARE_JQ));
  }
  /** The last 100 pull requests closed into main, as GitHub lists them. */
  private async readClosed(): Promise<ClosedPr[]> {
    const { repo, base } = this.target();
    const l = await this.gh(`repos/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100`, false, CLOSED_JQ);
    if (!Array.isArray(l)) throw new UpdateRefused(502, "GitHub's list of closed pull requests came in another shape.");
    return l;
  }
  /** The pull requests and files between two commits, from GitHub's compare. */
  private async compare(from: string | null, to: string) {
    if (!from) return { prs: [], commits: 0, files: [] as string[], note: "Nova can't tell which commit it runs now, so it can't list what came in." };
    if (from === to) return { prs: [], commits: 0, files: [] as string[], note: null };
    const c = await this.readCompare(from, to);
    // with no list it names no pull request, and the commit count still shows
    const closed = await this.readClosed().catch(() => [] as ClosedPr[]);
    const note = !['ahead', 'identical'].includes(c.status) ? `main and what Nova runs have gone different ways (${c.status}).` : null;
    const own = this.own();
    return { prs: prsBetween(c.commits, closed, own ? this.h.pulls.get(own.key)?.viewer ?? null : null), commits: c.ahead || c.commits.length, files: c.files, note };
  }
  /** Reads what main has that Nova doesn't run: the pull requests with titles, the packages that change, the Mac app. */
  async check(): Promise<Available> {
    try {
      const head = await this.readHead(), from = this.from(), { repo } = this.target();
      const c = await this.compare(from, head).catch(e => ({ prs: [], commits: 0, files: [] as string[], note: `GitHub's compare failed: ${String((e as Error).message ?? e)}` }));
      let deps: DepChanges | null = null;
      if (from !== head && (!from || c.files.some(f => f === 'package.json' || f === 'package-lock.json'))) {
        const theirs = await this.gh(`repos/${repo}/contents/package-lock.json?ref=${head}`, true).catch(() => null);
        const mine = (() => { try { return readFileSync(join(this.root, 'package-lock.json'), 'utf8'); } catch { return null; } })();
        deps = lockDiff(mine, theirs);
      }
      this.info = { sha: head, from, at: Date.now(), prs: c.prs, commits: c.commits, files: c.files.length, mac: c.files.some(f => f.startsWith('mac/')), deps, note: c.note };
      this.checkError = null;
      return this.info;
    } catch (e) {
      this.checkError = String((e as Error).message ?? e);
      throw e;
    } finally { this.changed(); }
  }

  // ---------- Update, Update now, Cancel ----------

  /**
   * The owner's Update, to the commit the panel showed them: it must be main's head as Nova reads it from GitHub now, or
   * nothing happens. Nova builds the release in the background, then switches once nothing is at work, or at once with
   * `now`. Returns what it does, in a line.
   */
  async update(sha: unknown, o: { now?: boolean; by: string; auto?: boolean }): Promise<string> {
    if (typeof sha !== 'string' || !SHA.test(sha)) throw new UpdateRefused(400, 'Say which commit to update to: the whole one the update panel shows.');
    const why = this.blocked();
    if (why) throw new UpdateRefused(409, why);
    const j = this.job;
    if (j) {
      if (j.kind === 'update' && j.sha === sha && o.now && !j.cancelled && j.phase !== 'restarting') {
        // an Update now that joins a press still waiting for GitHub is told what that press is told: main moved,
        // GitHub failed, or it was cancelled, it is refused too, never answered with a restart that won't come
        await j.confirmed;
        // where it stands now: the build may have moved on while GitHub answered
        const phase = (j as Job).phase;
        if (this.job !== j || j.cancelled) throw new UpdateRefused(409, `The update to ${short(sha)} isn't under way any more.`);
        if (phase === 'restarting') return `Nova is restarting on ${short(sha)} now.`;
        j.now = true;
        this.changed();
        if (phase === 'waiting') { this.trySwitch(j); return `Nova switches to ${short(sha)} now.`; }
        return `Nova restarts on ${short(sha)} as soon as it is built and checked.`;
      }
      throw new UpdateRefused(409, j.kind === 'update' && j.sha === sha ? `The update to ${short(sha)} is under way already.` : `${underWay(j)}: cancel it first.`);
    }
    if (sha === this.runningSha()) throw new UpdateRefused(409, `Nova runs ${short(sha)} already.`);
    // the press is taken before GitHub is asked, so a second one meanwhile (a double click, the Mac and the phone
    // together, selfUpdate after a merge) finds it under way and never starts a build of its own
    const job: Job = { kind: 'update', sha, now: !!o.now, by: o.by, auto: !!o.auto, phase: 'building', step: null, startedAt: Date.now(), cancelled: false, confirmed: Promise.resolve() };
    this.job = job;
    job.confirmed = this.confirm(job);
    this.changed();
    await job.confirmed;
    this.failure = null;
    this.h.store.event('self-update', `update to ${short(sha)} asked by ${o.by.replace(/,$/, '')}${job.now ? ', at once' : ''}`);
    this.changed();
    this.going = this.go(job);
    return job.now ? `Nova builds ${short(sha)} and restarts on it as soon as it is ready.` : `Nova builds ${short(sha)} and switches to it once nothing is at work.`;
  }

  /** That main is still at the commit the press named, as GitHub says now; otherwise the press ends, with the refusal. */
  private async confirm(job: Job): Promise<void> {
    let head: string;
    try { head = await this.readHead(); } catch (e) { this.end(job); throw e; }
    if (this.job !== job || job.cancelled) { this.end(job); throw new UpdateRefused(409, `The update to ${short(job.sha)} was cancelled before it began.`); }
    if (head !== job.sha) {
      this.end(job);
      void this.check().catch(() => {});
      throw new UpdateRefused(409, `main moved to ${short(head)} since you looked, so Nova updated nothing. Look at the update again.`);
    }
  }

  /** Waits for what is under way (a build, a switch), for tests and the API. */
  settled(): Promise<void> { return this.going; }

  private async go(job: Job) {
    try {
      if (!this.built(job.sha)) await this.build(job);
      if (job.cancelled) { this.end(job); return; }
      if (job.now) this.trySwitch(job);
      else this.waitThenSwitch(job);
    } catch (e) { this.fail(job, e); }
  }
  private built(sha: string) { return readRecord(this.h.home).releases.some(r => r.sha === sha) && existsSync(join(releaseDir(this.h.home, sha), 'src', 'main.ts')); }

  private async build(job: Job) {
    const home = this.h.home, { repo } = this.target(), from = this.from();
    // what came in, for the record and the line after the switch: the panel's reading when it is of this commit
    const seen = this.info?.sha === job.sha && this.info.from === from ? this.info : null;
    const c = seen ? { prs: seen.prs, files: [] as string[], mac: seen.mac } : await this.compare(from, job.sha).then(x => ({ prs: x.prs, files: x.files, mac: x.files.some(f => f.startsWith('mac/')) }), () => ({ prs: [], files: [], mac: false }));
    const r = await buildRelease({
      home, sha: job.sha, repo, running: this.root, tools: this.tools, gh: { cwd: this.ghCwd(), env: this.ghEnv() },
      trial: dir => this.trial(dir, { home, config: defaultConfigPath() }),
      onStep: s => { job.step = s; this.changed(); },
    });
    const rec = readRecord(home);
    const entry: ReleaseEntry = { sha: job.sha, builtAt: Date.now(), from, prs: c.prs, mac: c.mac, deps: !r.cloned, dbFormat: r.dbFormat };
    writeRecord(home, { ...rec, releases: [...rec.releases.filter(x => x.sha !== job.sha), entry] });
    this.h.store.event('self-update', `built ${short(job.sha)}${r.cloned ? ', its packages cloned from what Nova runs' : ', its packages installed by npm ci'}`);
  }

  /** Stops waiting: a build under way finishes and is kept, but nothing switches. */
  cancel(by: string): boolean {
    const j = this.job;
    if (!j || j.phase === 'restarting' || j.cancelled) return false;
    j.cancelled = true;
    if (j.phase === 'waiting') this.end(j);
    this.h.store.event('self-update', `${j.kind} to ${short(j.sha)} cancelled by ${by.replace(/,$/, '')}`);
    this.changed();
    return true;
  }
  private end(job: Job) { this.clearTimer(); if (this.job === job) this.job = null; this.changed(); }

  private waitThenSwitch(job: Job) {
    job.phase = 'waiting';
    job.step = null;
    this.changed();
    const check = () => {
      if (this.job !== job || job.cancelled) { this.clearTimer(); return; }
      if (!this.idle()) return;
      this.clearTimer();
      this.trySwitch(job);
    };
    this.clearTimer();
    this.timer = setInterval(check, this.idleCheckMs);
    this.timer.unref?.();
    check();
  }
  private clearTimer() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  private trySwitch(job: Job) { try { this.switchTo(job); } catch (e) { this.fail(job, e); } }

  /**
   * Points `current` at the release and exits, so Nova.app starts it. The record says what was running before and that
   * this switch is fresh (pending), for the line after the restart and for the Mac app, which goes back from a release
   * that keeps stopping. The first switch, from a checkout, also copies the live config to ~/.nova and carries the
   * owner's role choices over from the checkout's role cards.
   */
  private switchTo(job: Job) {
    if (this.job !== job || job.cancelled || job.phase === 'restarting') return;
    const home = this.h.home, running = this.runningSha(), first = running === null;
    job.phase = 'restarting';
    this.clearTimer();
    this.changed();
    let carried: string[] = [], config: string | null = null;
    if (first) {
      config = copyLiveConfig(defaultConfigPath(), liveConfigPath(home));
      carried = carryRoleChoices(this.root, releaseDir(home, job.sha), roleChoicesPath(home));
    }
    const rec = readRecord(home);
    writeRecord(home, { ...rec, previous: running, pending: { sha: job.sha, from: this.from(), switchedAt: Date.now(), kind: job.kind, by: job.by, ...(first ? { carried, config } : {}) } });
    pointCurrent(home, job.sha);
    this.h.store.event('self-update', `current now ${job.sha} (${job.kind} asked by ${job.by.replace(/,$/, '')}): restarting`);
    this.h.store.say('system', `Restarting Nova on ${short(job.sha)}; Nova.app starts it again in a few seconds.`, this.about());
    this.exit();
  }

  /**
   * A build or switch that failed: nothing switched, and one chat line says which step and why. The why is a tool's own
   * words, redacted: a failed download quotes GitHub's link to the tarball, whose ?token= opens Nova's private repository.
   */
  private fail(job: Job, e: unknown) {
    this.end(job);
    const step = e instanceof StepFailed ? e.step : 'switch';
    const text = redact(e instanceof StepFailed ? e.message : tailLine(String((e as Error)?.message ?? e)));
    this.failure = { kind: job.kind, sha: job.sha, step, text, at: Date.now() };
    const line = `Nova's ${job.kind} to ${short(job.sha)} stopped at the ${step} step, so Nova keeps running ${short(this.from())}: ${text}`;
    this.h.store.say('system', line.replace(/\s+/g, ' '), this.about(), 'failure');
    this.h.store.event('self-update', line);
    this.changed();
  }

  // ---------- Roll back ----------

  /** Why Nova won't go back to a kept release, or null when it may. */
  private rollbackRefusal(r: ReleaseEntry, rec: ReleaseRecord, running: string | null): string | null {
    if (!existsSync(join(releaseDir(this.h.home, r.sha), 'src', 'main.ts'))) return "That isn't one of the releases Nova keeps.";
    if (r.sha === running) return `Nova runs ${short(r.sha)} now.`;
    if (r.bad) return `${short(r.sha)} kept stopping when it ran, so Nova won't go back to it.`;
    if ((r.dbFormat ?? 1) < (rec.dbFormat ?? DB_FORMAT)) return `${short(r.sha)} can't read the database as it is now: its format changed since that release.`;
    return null;
  }

  /** The owner's Roll back, to one of the releases Nova keeps, never anything else: the same switch and restart as an update. */
  async rollback(sha: unknown, o: { now?: boolean; by: string }): Promise<string> {
    if (typeof sha !== 'string' || !SHA.test(sha)) throw new UpdateRefused(400, 'Say which kept release to go back to: its whole commit.');
    const why = this.blocked();
    if (why) throw new UpdateRefused(409, why);
    if (this.job) throw new UpdateRefused(409, `${underWay(this.job)}: cancel it first.`);
    const rec = readRecord(this.h.home), entry = rec.releases.find(r => r.sha === sha);
    const no = entry ? this.rollbackRefusal(entry, rec, this.runningSha()) : "That isn't one of the releases Nova keeps.";
    if (no) throw new UpdateRefused(409, no);
    const job: Job = { kind: 'rollback', sha, now: !!o.now, by: o.by, auto: false, phase: 'waiting', step: null, startedAt: Date.now(), cancelled: false, confirmed: Promise.resolve() };
    this.job = job;
    this.failure = null;
    this.h.store.event('self-update', `rollback to ${short(sha)} asked by ${o.by.replace(/,$/, '')}${o.now ? ', at once' : ''}`);
    if (o.now) this.trySwitch(job); else this.waitThenSwitch(job);
    return o.now ? `Nova goes back to ${short(sha)} now.` : `Nova goes back to ${short(sha)} once nothing is at work.`;
  }

  // ---------- after a start ----------

  /**
   * At each start (never a trial's): says what the Mac app did when it went back from a release, else, once a fresh
   * switch has held for SETTLE_MS, what came in; records the database's format; tidies up; and reads GitHub soon after.
   */
  afterStart() {
    const home = this.h.home, running = this.runningSha(), rec = readRecord(home);
    let dirty = false;
    if ((rec.dbFormat ?? 0) < DB_FORMAT) { rec.dbFormat = DB_FORMAT; dirty = true; }
    if (running && !rec.releases.some(r => r.sha === running)) {
      rec.releases.push({ sha: running, builtAt: Date.now(), from: null, prs: [], mac: false, deps: false, dbFormat: dbFormatOf(releaseDir(home, running)) });
      dirty = true;
    }
    let marker: RolledBack | null = null;
    try { marker = JSON.parse(readFileSync(markerPath(home), 'utf8')); } catch { /* none */ }
    if (marker) {
      rmSync(markerPath(home), { force: true });
      const from = typeof marker.from === 'string' && SHA.test(marker.from) ? marker.from : null;
      const bad = from ? rec.releases.find(r => r.sha === from) : undefined;
      if (bad && marker.by === 'app') bad.bad = { at: Number(marker.at) || Date.now(), why: 'it kept stopping after the switch' };
      rec.pending = null;
      rec.previous = null;
      dirty = true;
      const to = running ? short(running) : 'your checkout';
      const log = String(marker.log ?? '').trim().split('\n').slice(-20).join('\n');
      this.h.store.say('system', marker.by === 'menu'
        ? `Nova went back to ${to} from ${short(from)}, from the Mac menu.`
        : `Nova went back to ${to}: ${short(from)} kept stopping after the switch, so the Mac app started ${to} again.${log ? ` The log's last lines:\n\`\`\`\n${log.replace(/```/g, "'''")}\n\`\`\`` : ''}`, this.about(), marker.by === 'menu' ? null : 'failure');
      this.h.store.event('self-update', `the Mac app went back to ${running ?? 'the checkout'} from ${from ?? 'an unknown release'} (${marker.by})`);
    } else if (rec.pending) {
      if (rec.pending.sha === running) {
        const t = setTimeout(() => this.settle(), SETTLE_MS);
        t.unref?.();
        this.timers.push(t);
      } else {
        this.h.store.event('self-update', `the switch to ${short(rec.pending.sha)} didn't take: Nova runs ${running ?? 'from the checkout'}`);
        rec.pending = null;
        dirty = true;
      }
    }
    if (dirty) writeRecord(home, rec);
    try { prune(home, running); } catch (e) { this.h.store.event('self-update', `tidying the releases failed: ${tailLine(String(e), 300)}`); }
    // the first reading of GitHub soon after the start, then every hour; each read of Nova's own project brings one too
    const read = () => void this.check().catch(() => {});
    const first = setTimeout(read, 20_000), hourly = setInterval(read, 60 * 60_000);
    first.unref?.(); hourly.unref?.();
    this.timers.push(first, hourly);
  }

  /** A fresh switch held: the switch is no longer pending, and one line says what came in. */
  settle() {
    const home = this.h.home, rec = readRecord(home), p = rec.pending, running = this.runningSha();
    if (!p || p.sha !== running) return;
    writeRecord(home, { ...rec, pending: null });
    const entry = rec.releases.find(r => r.sha === p.sha);
    let line: string;
    if (p.kind === 'rollback') line = `Nova rolled back from ${short(p.from)} to ${short(p.sha)}, as ${p.by} asked.`;
    else {
      const prs = entry?.prs ?? [];
      line = `Nova updated from ${short(p.from)} to ${short(p.sha)}${prs.length ? `: ${prs.map(x => `#${x.number} ${x.title}`).join(', ')}` : ''}.`;
      if (entry?.mac) line += ' The Mac app changed too: rebuild it with mac/build.sh --install.';
    }
    if (p.config) line += ` Its settings now live in ${tilde(p.config)}.`;
    if (p.carried?.length) line += ` It kept your role choices: ${p.carried.join(', ')}.`;
    this.h.store.say('system', line.replace(/\s*\n\s*/g, ' '), this.about());
    this.h.store.event('self-update', `${p.kind} to ${p.sha} held`);
    try { prune(home, running); } catch { /* next start */ }
    this.changed();
  }

  // ---------- after a merge ----------

  /**
   * After each read of GitHub: a new head on Nova's own main refreshes the panel, and with `selfUpdate` on, a pull request
   * newly merged into it takes the Update path by itself, to main's head as Nova reads it then. Another author's merge takes
   * no update, and one line says so with its number and author, never its title. One of the owner's own takes it only when
   * everything main holds past what Nova runs is proved to be theirs (unproved): an earlier merge of someone else's, a direct
   * push or anything Nova can't read holds it for their Update.
   */
  async look(now: ProjectPulls) {
    const h = this.h, own = this.own();
    if (!own || own.key !== now.project || now.error || !now.repo) return;
    if (now.baseOid && now.baseOid !== this.info?.sha) void this.check().catch(() => {});
    // the first look only notes what merged before, and merges while selfUpdate is off are noted too: each merge after
    // that, with it on, is news
    const watching = `self-update:watching:${now.repo}`, first = !h.store.getKv(watching);
    const fresh = now.recent.filter(r => r.state === 'MERGED' && r.base === own.base && !h.store.getKv(`self-update:${now.repo}#${r.number}`));
    for (const r of fresh) h.store.setKv(`self-update:${now.repo}#${r.number}`, String(Date.now()));
    h.store.setKv(watching, String(Date.now()));
    if (first || !fresh.length || !h.cfg.selfUpdate) return;
    const merged = fresh.map(r => `#${r.number}`).join(', ');
    // said before anything below can return, so an update under way doesn't lose it
    const told = `self-update:told:${this.from()}`, stays = `Nova stays on ${short(this.from())} until you press Update.`;
    const others = fresh.filter(r => !r.ours);
    if (others.length) {
      h.store.setKv(told, String(Date.now()));
      h.store.say('system', `${others.map(r => `#${r.number} by ${r.author}`).join(' and ')} merged into ${own.base}. ${stays}`, this.about());
      h.store.event('self-update', `${merged} merged; not updating: ${others.map(r => `#${r.number}`).join(', ')} isn't ${ownerName()}'s own`);
      return;
    }
    if (this.job || this.blocked()) { h.store.event('self-update', `${merged} merged; not updating now: ${this.job ? underWay(this.job) : this.blocked()}`); return; }
    const head = await this.readHead();
    if (head === this.runningSha()) return;
    if (readRecord(h.home).releases.find(r => r.sha === head)?.bad) { h.store.event('self-update', `${merged} merged; ${short(head)} kept stopping before, so Nova waits for ${ownerName()}'s Update`); return; }
    const hold = await this.whyHold(now.viewer, head);
    if (hold) {
      h.store.event('self-update', `${merged} merged; Nova waits for ${ownerName()}'s Update: ${hold.why}`);
      // a commit no pull request of theirs claims, that no outside line told them of: once for each commit Nova runs
      if (hold.commit && !h.store.getKv(told)) {
        h.store.setKv(told, String(Date.now()));
        h.store.say('system', `main has a commit Nova can't tie to a pull request of yours (${short(hold.commit)}), so ${stays}`, this.about());
      }
      return;
    }
    await this.update(head, { by: `Nova, after ${merged} merged`, auto: true }).catch(e => h.store.event('self-update', `after ${merged}: ${String((e as Error).message ?? e)}`));
  }

  /** Why Nova can't take `head` by itself, or null: unproved, or what it needs to tell that it can't read. */
  private async whyHold(viewer: string | null, head: string): Promise<{ why: string; commit?: string } | null> {
    const from = this.from();
    if (!from) return { why: "it can't tell which commit it runs" };
    if (!viewer) return { why: "it doesn't know whose GitHub account reads main" };
    try { return unproved(head, from, viewer, await this.readCompare(from, head), await this.readClosed()); }
    catch (e) { return { why: String((e as Error).message ?? e) }; }
  }

  stop() { this.clearTimer(); for (const t of this.timers) clearTimeout(t); this.timers = []; this.h.store.off('pulls', this.onPulls); }
}
