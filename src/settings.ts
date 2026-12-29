// Settings for the control center: the whole configuration, role models, and whether each account is signed in.
// Every change is validated before it is written, and applied to the running Nova where it can be.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BRANCH, defaultConfigPath, expandHome, GITHUB_REPO, goneSettings, novaHome, parseConfig, writeConfigFile, type Config } from './config.ts';
import * as git from './git.ts';
import type { Harness } from './harness.ts';
import { EFFORTS, loadRoles, MODELS, roleChoicesPath, type Effort, writeRoleChoice } from './roles.ts';
import { q, run, tail, toolPath } from './shell.ts';
import { fillOwner, ownerName, systemZone } from './owner.ts';
import { noProgramWords } from './signin.ts';

export { EFFORTS, MODELS };

export interface AuthStatus {
  loggedIn: boolean; email?: string; method?: string; checkedAt: number; error?: string;
  /** The `claude` program couldn't be started to ask it: `error` says what to do, and no sign-in would help. */
  noProgram?: boolean;
}

/** What GitHub says about a project's repository and branch, as the owner's own gh sign-in sees them. */
export interface GithubInfo {
  found: boolean;
  error?: string;
  name?: string;
  url?: string;
  private?: boolean;
  defaultBranch?: string | null;
  permission?: string | null;
  canPush?: boolean;
  /** The most recently updated branches, newest first. */
  branches?: string[];
  branchCount?: number;
  branch?: string;
  branchExists?: boolean;
}

/** One of the owner's repositories on GitHub, for the add-project picker. */
export interface GithubRepo {
  repo: string;
  description: string | null;
  private: boolean;
  fork: boolean;
  pushedAt: string | null;
  canPush: boolean;
  defaultBranch: string | null;
  /** The owner's clone of it next to their other projects, if there is one. */
  checkout: { path: string; remote: string } | null;
  /** The Nova project already working on it. */
  project: string | null;
}

/** gh's browser sign-in under way: the one-time code and link it printed, never anything else it says. */
interface GhLogin { started: number; code: string | null; url: string | null; done: boolean; failed: string | null; cancelled: boolean; output: string; child: ChildProcess }

/** The one-time code and link gh prints for its browser sign-in. */
export function readDeviceLogin(out: string): { code: string | null; url: string | null } {
  return {
    code: /one-time code[^A-Z0-9]*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(out)?.[1]?.toUpperCase() ?? null,
    url: /(https:\/\/github\.com\/login\/device)\b/.exec(out)?.[1] ?? null,
  };
}

/**
 * Clones of GitHub repositories next to the owner's projects: the projects themselves, then every folder beside them,
 * read from .git/config without running git. Keyed by owner/name in lower case; the first clone found wins.
 */
export function findCheckouts(projectPaths: string[]): Map<string, { path: string; remote: string }> {
  const dirs = new Set(projectPaths);
  for (const parent of new Set(projectPaths.map(p => dirname(p)))) {
    let names: string[] = [];
    try { names = readdirSync(parent); } catch { continue; }
    for (const n of names.sort()) if (!n.startsWith('.')) dirs.add(join(parent, n));
  }
  const found = new Map<string, { path: string; remote: string }>();
  for (const dir of dirs) {
    let text: string;
    try { text = readFileSync(join(dir, '.git', 'config'), 'utf8'); } catch { continue; }  // not a clone (a worktree's .git is a file)
    let remote: string | null = null;
    for (const line of text.split('\n')) {
      const section = /^\s*\[\s*([^\s\]"]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
      if (section) { remote = section[1].toLowerCase() === 'remote' ? section[2] ?? null : null; continue; }
      const url = remote ? /^\s*url\s*=\s*(.+?)\s*$/i.exec(line)?.[1] : undefined;
      const slug = url ? git.parseGithubUrl(url) : null;
      if (slug && remote && !found.has(slug.toLowerCase())) found.set(slug.toLowerCase(), { path: dir, remote });
    }
  }
  return found;
}

const REPOS_QUERY = 'query($endCursor:String){viewer{login repositories(first:100,after:$endCursor,affiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER],ownerAffiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER],orderBy:{field:PUSHED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{nameWithOwner description isPrivate isArchived isFork pushedAt viewerPermission defaultBranchRef{name}}}}}';
const CAN_PUSH = ['ADMIN', 'MAINTAIN', 'WRITE'];
// GitHub can't order branches by their last commit, so each page brings its commit date and Nova sorts them
const BRANCHES_QUERY = 'query($owner:String!,$name:String!,$q:String!,$endCursor:String){repository(owner:$owner,name:$name){nameWithOwner viewerPermission defaultBranchRef{name} refs(refPrefix:"refs/heads/",query:$q,first:100,after:$endCursor){totalCount pageInfo{hasNextPage endCursor} nodes{name target{... on Commit{committedDate}}}}}}';

const GITHUB_QUERY = 'query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){nameWithOwner url isPrivate viewerPermission defaultBranchRef{name} branch:ref(qualifiedName:$ref){name} refs(refPrefix:"refs/heads/",first:100,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){totalCount nodes{name}}}}';

export class Settings {
  private h: Harness;
  private auth = new Map<string, AuthStatus>();
  private github = new Map<string, { at: number; info: Promise<GithubInfo> }>();
  private ghLogin: GhLogin | null = null;
  private repoList: { at: number; list: Promise<{ login: string | null; repos: Omit<GithubRepo, 'checkout' | 'project'>[] }> } | null = null;
  private branchLists = new Map<string, { at: number; list: Promise<{ repo: string; defaultBranch: string | null; canPush: boolean; total: number; names: string[] }> }>();
  constructor(h: Harness) { this.h = h; }

  raw(): any { return JSON.parse(readFileSync(defaultConfigPath(), 'utf8')); }

  /** What the settings page shows: the raw config, the roles, and each account's sign-in. */
  view() {
    const raw = this.raw();
    // each role's last week of runs beside its settings, so effort and models are tuned on numbers
    const week = new Map(this.h.store.runSummary(Date.now() - 7 * 86400_000).map(x => [x.role, x]));
    const roles = [...loadRoles().values()].map(r => ({ name: r.name, model: r.model, effort: r.effort ?? null, maxMinutes: r.maxMinutes ?? null, description: fillOwner(r.description), writes: r.writes, canAsk: r.canAsk, week: week.get(r.name) ?? null }));
    const projectChecks = Object.fromEntries(Object.entries(this.h.cfg.projects).map(([k, p]) => {
      const isGit = existsSync(join(p.path, '.git'));
      return [k, { exists: existsSync(p.path), git: isGit, remotes: isGit ? git.remotes(p.path) : null }];
    }));
    // where the live config and the owner's role choices are kept: in Nova's own folder once Nova runs from its releases
    return { config: raw, roles, models: MODELS, efforts: EFFORTS, auth: Object.fromEntries(this.auth), projectChecks, home: novaHome(), configPath: defaultConfigPath(), roleChoicesPath: roleChoicesPath(), systemZone: systemZone() };
  }

  /**
   * Validates and saves a new config, then applies it to the running harness. The service Nova's voice runs on, and its
   * call agent on ElevenLabs, are Nova's to write (the switch checks the service is ready first): they stay as the file
   * has them, whatever a page's draft from before says. So does a project's auto mode when the file has it off: a save
   * never turns it on (a draft from before "auto off" would, with no warning), only setAuto does. A save that turns one
   * off works, and says so. `by` reads in "as <by> asked".
   */
  save(next: any, by: string = ownerName()): { ok: true; restartNeeded: string[]; warnings: string[] } {
    return this.write(next, by, true, null);
  }

  /** save's work. `allowOn`: the one project whose auto mode setAuto turns on; `announce`: its line is said here. */
  private write(next: any, by: string, announce: boolean, allowOn: string | null): { ok: true; restartNeeded: string[]; warnings: string[]; lines: string[] } {
    const warnings: string[] = [];
    if (next && typeof next === 'object') {
      const held = this.raw()?.voice ?? {}, voice = next.voice && typeof next.voice === 'object' ? { ...next.voice } : {};
      for (const k of ['provider', 'agentId', 'agentToolId']) { if (k in held) voice[k] = held[k]; else delete voice[k]; }
      if (next.voice || Object.keys(voice).length) next = { ...next, voice };
      if (voice.voiceId && voice.voiceId === voice.nublaVoiceId) throw new Error("voice: Nubla's ElevenLabs voice must be apart from Nova's, so you can tell them apart");
      if (next.projects && typeof next.projects === 'object') {
        const file = this.raw()?.projects ?? {};
        next = { ...next, projects: Object.fromEntries(Object.entries(next.projects).map(([k, p]: [string, any]) => {
          if (!p || typeof p !== 'object' || p.auto !== true || file[k]?.auto === true || k === allowOn) return [k, p];
          warnings.push(`${k}: auto mode stays off. Turn it on from the Projects page, which shows what it lets Nova merge by itself first.`);
          const { auto: _, ...rest } = p;
          return [k, rest];
        })) };
      }
    }
    const before = this.h.cfg;
    const wasOn = new Map(Object.entries(before.projects).map(([k, p]) => [k, { on: p.auto === true, label: p.label ?? k }]));
    const parsed: Config = parseConfig(structuredClone(next));
    for (const [k, p] of Object.entries(parsed.projects)) {
      if (!existsSync(p.path)) warnings.push(`${k}: ${p.path} does not exist`);
      else if (!existsSync(join(p.path, '.git'))) warnings.push(`${k}: ${p.path} is not a git repository`);
      else if (p.repo && !git.remoteFor(p.path, p.repo)) warnings.push(`${k}: no remote in ${p.path} points at github.com/${p.repo}, so its jobs can't start until you add one.`);
    }
    if (!Object.values(parsed.projects).length) warnings.push('No projects are configured.');
    warnings.push(...goneSettings(next));
    const restartNeeded = [before.port !== parsed.port ? 'port' : '', before.claudePath !== parsed.claudePath ? 'claudePath' : '', before.githubPollMinutes !== parsed.githubPollMinutes ? 'githubPollMinutes' : ''].filter(Boolean);
    writeConfigFile(defaultConfigPath(), next);
    const dropped = Object.keys(before.accounts).filter(a => !Object.hasOwn(parsed.accounts, a));
    // an account just added, or given another folder or way to Claude: its card and its chip don't wait up to 5 minutes for the next look
    const fresh = Object.entries(parsed.accounts).filter(([k, a]) => before.accounts[k]?.configDir !== a.configDir || before.accounts[k]?.auth !== a.auth).map(([k]) => k);
    // the running parts all hold this same object, so updating it in place applies the change
    for (const k of Object.keys(before)) delete (before as any)[k];
    Object.assign(before, parsed);
    // an account dropped from the config takes its saved API key with it, in the same save. The save stands if that fails
    try { this.h.accounts.forgetKeys(dropped); } catch (e) { warnings.push(`The saved API key of ${dropped.join(', ')} is still in secrets.json: ${(e as Error).message}`); }
    for (const a of Object.values(parsed.accounts)) if (a.configDir) mkdirSync(a.configDir, { recursive: true });
    this.h.store.event('settings', `configuration saved${restartNeeded.length ? `; restart needed for ${restartNeeded.join(', ')}` : ''}`);
    // each auto switch that changed: one line and one event. One turned off cancels its waiting automatic orders at once
    const lines: string[] = [];
    for (const k of new Set([...wasOn.keys(), ...Object.keys(parsed.projects)])) {
      const on = parsed.projects[k]?.auto === true;
      if (on === (wasOn.get(k)?.on ?? false)) continue;
      const p = parsed.projects[k], label = p?.label ?? wasOn.get(k)?.label ?? k;
      const cancelled = on ? [] : this.h.auto.cancelFor('project', k, `auto mode is off for ${label}`, true);
      const line = on
        ? `Auto mode is on for ${label}, as ${by} asked: plain code now merges Nova's own pull requests into ${p.base} by itself, each once its gate passes. Deploys, releases, spending, secrets and other people's pull requests stay yours. Say "auto off ${k}" to stop it.`
        : `Auto mode is off for ${label}, as ${by} asked: you merge every pull request there.${cancelled.length ? ` ${cancelled.length === 1 ? 'Its merge by itself' : `Its ${cancelled.length} merges by themselves`} that waited (${cancelled.map(n => `#${n}`).join(', ')}) ${cancelled.length === 1 ? 'is' : 'are'} cancelled.` : ''}`;
      lines.push(line);
      this.h.store.event('auto', `${k}: auto mode ${on ? 'on' : 'off'}, as ${by.replace(/,$/, '')} asked${cancelled.length ? `; cancelled ${cancelled.map(n => `#${n}`).join(', ')}` : ''}`);
      if (announce) this.h.store.say('system', line, { project: k }, null, undefined, null, { headline: true });
    }
    this.h.store.changed('settings');
    if (!process.env.NOVA_NO_AGENTS) for (const a of fresh) void this.look(a);
    return { ok: true, restartNeeded, warnings, lines };
  }

  /** Adds a project from the Projects & accounts page; when the owner asks, Nova clones it first into a folder that doesn't exist yet. */
  async addProject(b: { key?: string; label?: string; repo?: string; base?: string; path?: string; accounts?: string[]; clone?: boolean }): Promise<{ ok: true; warnings: string[]; cloned: boolean }> {
    const raw = this.raw();
    const key = String(b.key ?? '').trim();
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) throw new Error('Name the project with letters, digits, dots, dashes or underscores.');
    if (raw.projects?.[key]) throw new Error(`There is already a project called ${key}.`);
    const path = String(b.path ?? '').trim();
    if (!path) throw new Error('Say which folder the repository is checked out in.');
    const repo = String(b.repo ?? '').trim() || undefined;
    if (repo && !GITHUB_REPO.test(repo)) throw new Error('Write the GitHub repository as owner/name.');
    const base = String(b.base ?? '').trim() || 'main';
    if (!BRANCH.test(base)) throw new Error(`${base} is not a branch name git allows.`);
    let cloned = false;
    const folder = expandHome(path);
    if (b.clone && !existsSync(folder)) {
      if (!repo) throw new Error('Nova can only clone a project that names its GitHub repository.');
      mkdirSync(dirname(folder), { recursive: true });
      const r = await run(`gh repo clone ${q(repo)} ${q(folder)}`, novaHome(), { timeoutMs: 15 * 60_000 });
      if (r.code !== 0) throw new Error(`Cloning ${repo} failed: ${tail((r.stderr || r.stdout).trim(), 500)}`);
      cloned = true;
      this.h.store.event('settings', `cloned ${repo} into ${folder}`);
    }
    const accounts = (b.accounts ?? []).filter(a => raw.accounts?.[a]);
    const entry = { ...(b.label?.trim() ? { label: b.label.trim() } : {}), path, ...(repo ? { repo } : {}), base, accounts: accounts.length ? accounts : [raw.novaAccount], setup: [], requiredChecks: [] };
    const r = this.save({ ...raw, projects: { ...raw.projects, [key]: entry } });
    void this.h.pulls.refresh(key).catch(() => {});
    return { ok: true, warnings: r.warnings, cloned };
  }

  /**
   * Auto mode's switch for one project: the owner's alone, from the Projects page route (after its warning) or their typed
   * "auto on <project>". No agent tool calls it, and a settings save can't turn a switch on. It refuses to turn on while
   * the project has no required checks (on Nova's own repository, Nova's full checks count). Returns its line, said in
   * the chat unless `announce` is false (a typed command's reply is that line).
   */
  setAuto(key: string, on: boolean, by: string, announce = true): string {
    const raw = this.raw();
    if (!raw.projects?.[key]) throw new Error(`There is no project called ${key}.`);
    const label = this.h.cfg.projects[key]?.label ?? key;
    if (on && !this.h.auto.required(key).length) throw new Error(`Auto mode stays off for ${label}: it has no required checks, so nothing would prove a pull request before it merges by itself. Add its required checks in Settings first.`);
    if ((raw.projects[key].auto === true) === on) return `Auto mode is ${on ? 'on' : 'off'} for ${label} already.`;
    if (on) raw.projects[key].auto = true; else delete raw.projects[key].auto;
    return this.write(raw, by, announce, on ? key : null).lines[0] ?? `Auto mode is ${on ? 'on' : 'off'} for ${label}.`;
  }

  /** Pauses or resumes a project: a paused one takes no new work and isn't watched. */
  setPaused(key: string, paused: boolean) {
    const raw = this.raw();
    if (!raw.projects?.[key]) throw new Error(`There is no project called ${key}.`);
    if (paused) raw.projects[key].paused = true;
    else delete raw.projects[key].paused;
    this.save(raw);
    this.h.store.event('settings', `${key} ${paused ? 'paused: no new work there' : 'resumed'}`);
    void this.h.pulls.refresh(key).catch(() => {});
  }

  /**
   * The owner's choice of model and effort for a role: kept in ~/.nova/roles.json and laid over the role card as it
   * loads, never written into the card, so an update or a rollback of Nova keeps it.
   */
  setRole(name: string, model: string, effort: string | null) {
    if (!MODELS.includes(model)) throw new Error(`unknown model ${model}`);
    if (effort && !EFFORTS.includes(effort)) throw new Error(`unknown effort ${effort}`);
    const card = loadRoles(undefined, {}).get(name);
    if (!card) throw new Error(`no role ${name}`);
    writeRoleChoice(name, { model, effort: (effort || null) as Effort | null }, card);
    this.h.reloadRoles();
    this.h.store.event('settings', `role ${name} now runs ${model}${effort ? ` at ${effort}` : ''}`);
    this.h.store.changed('settings');
  }

  /** Looks a repository and branch up on GitHub through gh, answering repeats from the last minute's lookups. */
  repoInfo(slug: string, branch = ''): Promise<GithubInfo> {
    if (!GITHUB_REPO.test(slug)) throw new Error('Write the repository as owner/name.');
    const key = `${slug.toLowerCase()} ${branch}`;
    const hit = this.github.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.info;
    const info = this.lookUp(slug, branch);
    this.github.set(key, { at: Date.now(), info });
    return info;
  }

  private async lookUp(slug: string, branch: string): Promise<GithubInfo> {
    const [owner, name] = slug.split('/');
    const r = await run(`gh api graphql -f query=${q(GITHUB_QUERY)} -f owner=${q(owner)} -f name=${q(name)} -f ref=${q(`refs/heads/${branch || 'main'}`)}`, novaHome(), { timeoutMs: 20_000 });
    let repo: any = null;
    try { repo = JSON.parse(r.stdout)?.data?.repository; } catch { /* the error text says why */ }
    if (!repo) {
      this.github.delete(`${slug.toLowerCase()} ${branch}`);
      const why = tail((r.stderr || r.stdout).trim(), 300).replace(/^gh: /, '');
      if (r.code === 127) return { found: false, error: 'The GitHub CLI is not installed. Install it with: brew install gh' };
      if (/gh auth login/.test(why)) return { found: false, error: "GitHub isn't signed in on this Mac: press Add a project on the Projects page and log in there, or run gh auth login in your own terminal app." };
      return { found: false, error: /could not resolve to a repository/i.test(why) ? `GitHub has no ${slug} that your account can see.` : why || 'gh gave no answer.' };
    }
    return {
      found: true,
      name: repo.nameWithOwner,
      url: repo.url,
      private: repo.isPrivate,
      defaultBranch: repo.defaultBranchRef?.name ?? null,
      permission: repo.viewerPermission ?? null,
      canPush: ['ADMIN', 'MAINTAIN', 'WRITE'].includes(repo.viewerPermission),
      branches: (repo.refs?.nodes ?? []).map((n: { name: string }) => n.name),
      branchCount: repo.refs?.totalCount ?? 0,
      ...(branch ? { branch, branchExists: !!repo.branch } : {}),
    };
  }

  // ---------- GitHub, through the owner's own gh sign-in: Nova reads as them and never handles a token ----------

  /** Whether gh is signed in to github.com, and as whom: only the login name leaves here, never a token. */
  async githubAuth() {
    const r = await run(`gh auth status --hostname github.com --json hosts --jq ${q('[.hosts["github.com"][]? | select(.active) | {login, state}][0] // {}')}`, novaHome(), { timeoutMs: 20_000 });
    let a: { login?: string; state?: string } = {};
    try { a = JSON.parse(r.stdout.trim() || '{}'); } catch { /* below */ }
    const g = this.ghLogin;
    const missing = r.code === 127 || /command not found/i.test(r.stderr);
    return {
      loggedIn: a.state === 'success' && !!a.login,
      login: a.login ?? null,
      ...(missing ? { error: 'The GitHub CLI is not installed. Install it with: brew install gh' } : a.login && a.state !== 'success' ? { error: `GitHub no longer accepts the sign-in for ${a.login}; log in again.` } : {}),
      flow: g ? { started: g.started, code: g.done ? null : g.code, url: g.url, done: g.done, failed: g.failed } : null,
    };
  }

  /** Starts gh's browser sign-in. The owner enters the one-time code on GitHub; gh keeps the token in the keychain. */
  githubLogin(): { started: boolean } {
    const g = this.ghLogin;
    if (g && !g.done && Date.now() - g.started < 15 * 60_000) return { started: false };
    // no clipboard and no browser of its own: the page shows the code and the link
    const child = spawn('/bin/zsh', ['-c', 'exec gh auth login --web --clipboard=false --hostname github.com --git-protocol https'],
      { cwd: novaHome(), env: { ...process.env, PATH: toolPath(), GH_BROWSER: 'true', BROWSER: 'true', GH_PROMPT_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const state: GhLogin = { started: Date.now(), code: null, url: null, done: false, failed: null, cancelled: false, output: '', child };
    this.ghLogin = state;
    const take = (d: Buffer) => {
      state.output = (state.output + d.toString()).slice(-4000);
      const seen = readDeviceLogin(state.output);
      if (seen.code !== state.code || seen.url !== state.url) { Object.assign(state, seen); this.h.store.changed('settings'); }
    };
    child.stdout!.on('data', take);
    child.stderr!.on('data', take);
    // a one-time code lasts fifteen minutes
    const timer = setTimeout(() => child.kill('SIGTERM'), 15 * 60_000);
    child.on('close', code => {
      clearTimeout(timer);
      state.done = true;
      if (code !== 0) state.failed = state.cancelled ? 'cancelled' : tail(state.output.trim().split('\n').pop() ?? '', 200) || 'gh stopped before you approved it';
      this.repoList = null;  // another account sees other repositories
      this.h.store.event('settings', `GitHub sign-in ${code === 0 ? 'finished' : state.cancelled ? 'cancelled' : 'stopped'}`);
      this.h.store.changed('settings');
    });
    this.h.store.event('settings', 'GitHub sign-in started in the browser');
    return { started: true };
  }

  cancelGithubLogin(): boolean {
    const g = this.ghLogin;
    if (!g || g.done) return false;
    g.cancelled = true;
    g.child.kill('SIGTERM');
    return true;
  }

  /**
   * The owner's repositories, most recently pushed first, without archived ones: GitHub is asked again after ten
   * minutes or on refresh. The owner's clones and Nova's projects are matched to them on each call, so both stay current.
   */
  async githubRepos(refresh = false): Promise<{ login: string | null; repos: GithubRepo[]; at: number }> {
    if (refresh || !this.repoList || Date.now() - this.repoList.at > 10 * 60_000) {
      const list = this.readRepos();
      this.repoList = { at: Date.now(), list };
      list.catch(() => { if (this.repoList?.list === list) this.repoList = null; });
    }
    const { at, list } = this.repoList!;
    const { login, repos } = await list;
    const added = new Map(Object.entries(this.h.cfg.projects).filter(([, p]) => p.repo).map(([k, p]) => [p.repo!.toLowerCase(), k]));
    const clones = findCheckouts(Object.values(this.h.cfg.projects).map(p => expandHome(p.path)));
    return { login, at, repos: repos.map(r => ({ ...r, checkout: clones.get(r.repo.toLowerCase()) ?? null, project: added.get(r.repo.toLowerCase()) ?? null })) };
  }

  private async readRepos() {
    const r = await run(`gh api graphql --paginate --slurp -f query=${q(REPOS_QUERY)}`, novaHome(), { timeoutMs: 120_000 });
    let pages: any = null;
    try { pages = JSON.parse(r.stdout); } catch { /* below */ }
    if (!Array.isArray(pages) || !pages[0]?.data?.viewer) throw new Error(`GitHub didn't list your repositories: ${tail((r.stderr || r.stdout).trim().replace(/^gh: /, ''), 300) || 'no answer from gh'}`);
    const repos = pages.flatMap((p: any) => p.data?.viewer?.repositories?.nodes ?? []).filter((n: any) => n && !n.isArchived).map((n: any) => ({
      repo: n.nameWithOwner as string, description: n.description ?? null, private: !!n.isPrivate, fork: !!n.isFork, pushedAt: n.pushedAt ?? null,
      canPush: CAN_PUSH.includes(n.viewerPermission), defaultBranch: n.defaultBranchRef?.name ?? null,
    }));
    return { login: (pages[0].data.viewer.login as string) ?? null, repos };
  }

  /**
   * A repository's branches for the picker. Without a search: its default first, then the 60 most recently committed,
   * from all its branches (up to a thousand, kept five minutes). With one: GitHub's matches for the name, exact first.
   */
  async githubBranches(slug: string, search = '') {
    if (!GITHUB_REPO.test(slug)) throw new Error('Write the repository as owner/name.');
    const want = search.trim();
    if (want && !BRANCH.test(want)) throw new Error(`${want} is not a branch name git allows.`);
    const key = `${slug.toLowerCase()} ${want}`;
    const hit = this.branchLists.get(key);
    if (!hit || Date.now() - hit.at > 5 * 60_000) {
      const list = this.readBranches(slug, want);
      this.branchLists.set(key, { at: Date.now(), list });
      list.catch(() => this.branchLists.delete(key));
    }
    const b = await this.branchLists.get(key)!.list;
    const d = b.defaultBranch;
    if (!want) return { repo: b.repo, defaultBranch: d, canPush: b.canPush, total: b.total, branches: [...(d ? [d] : []), ...b.names.filter(n => n !== d).slice(0, 60)] };
    const rank = (n: string) => (n === want ? 0 : n.startsWith(want) ? 1 : 2);
    return { repo: b.repo, defaultBranch: d, canPush: b.canPush, total: b.total, exact: b.names.includes(want), branches: [...b.names].sort((x, y) => rank(x) - rank(y)).slice(0, 30) };
  }

  private async readBranches(slug: string, search: string) {
    const [owner, name] = slug.split('/');
    const pages: any[] = [];
    let after: string | null = null;
    for (let i = 0; i < (search ? 1 : 10); i++) {
      const r = await run(`gh api graphql -f query=${q(BRANCHES_QUERY)} -f owner=${q(owner)} -f name=${q(name)} -f q=${q(search)}${after ? ` -f endCursor=${q(after)}` : ''}`, novaHome(), { timeoutMs: 30_000 });
      let repo: any = null;
      try { repo = JSON.parse(r.stdout)?.data?.repository; } catch { /* below */ }
      if (!repo) { const why = tail((r.stderr || r.stdout).trim(), 300).replace(/^gh: /, ''); throw new Error(/could not resolve to a repository/i.test(why) ? `GitHub has no ${slug} that your account can see.` : why || 'gh gave no answer.'); }
      pages.push(repo);
      if (!repo.refs?.pageInfo?.hasNextPage) break;
      after = repo.refs.pageInfo.endCursor;
    }
    const names = pages.flatMap(p => p.refs?.nodes ?? []).map((n: any) => ({ name: n.name as string, at: (n.target?.committedDate as string) ?? '' }))
      .sort((x, y) => y.at.localeCompare(x.at)).map(n => n.name);
    return { repo: pages[0].nameWithOwner as string, defaultBranch: (pages[0].defaultBranchRef?.name as string) ?? null, canPush: CAN_PUSH.includes(pages[0].viewerPermission), total: pages[0].refs?.totalCount ?? names.length, names };
  }

  configDir(account: string): string | undefined { return this.h.cfg.accounts[account]?.configDir; }

  /** Asks Claude whether an account is signed in. */
  /** One look at an account: what Claude says of its sign-in, then its limits, so its card and its chip read the same. It never throws. */
  async look(account: string) {
    const failed = (e: unknown) => this.h.store.event('usage-error', `${account}: ${e}`);
    await this.checkAuth(account).catch(failed);
    await this.h.accounts.refresh(account, this.h.cfg.claudePath).catch(failed);
    this.h.store.changed('usage');
  }

  /** What to do when the Claude program couldn't be started, for a page: nothing runs on the account until it can be. */
  noProgram(account: string): string | null {
    const a = this.auth.get(account);
    return a?.noProgram ? a.error ?? null : null;
  }

  async checkAuth(account: string): Promise<AuthStatus> {
    if (!this.h.cfg.accounts[account]) throw new Error(`no account ${account}`);
    // a key has no sign-in to check, and the program runs below with the key taken out, so it would only say signed out
    if (this.h.accounts.kind(account) === 'apiKey') {
      const k: AuthStatus = { loggedIn: !!this.h.accounts.keySource(account), method: 'apiKey', checkedAt: Date.now() };
      this.auth.set(account, k);
      return k;
    }
    const dir = this.configDir(account);
    const env = { ...process.env, ...(dir ? { CLAUDE_CONFIG_DIR: dir } : {}), PATH: toolPath() };
    delete (env as any).ANTHROPIC_API_KEY;
    const r = await run(`'${this.h.cfg.claudePath ?? 'claude'}' auth status`, novaHome(), { env, timeoutMs: 30_000 });
    let s: AuthStatus;
    try {
      const j = JSON.parse(r.stdout);
      s = { loggedIn: !!j.loggedIn, email: j.email, method: j.authMethod, checkedAt: Date.now() };
    } catch {
      // zsh's codes for a program it couldn't start: 127, not there, by name or by path; 126, there but not one it can run
      s = r.code === 127 || r.code === 126
        ? { loggedIn: false, checkedAt: Date.now(), noProgram: true, error: noProgramWords(this.h.cfg.claudePath) }
        : { loggedIn: false, checkedAt: Date.now(), error: (r.stderr || r.stdout).slice(0, 300) };
    }
    this.auth.set(account, s);
    return s;
  }
}
