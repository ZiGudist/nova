// The OS sandbox around agent-written code. Agents' shells run in Claude Code's own (Seatbelt on macOS), set up per run;
// the code Nova runs for them (a project's setup, installs, checks) runs in a Seatbelt profile of Nova's own. The rules
// hook judges a command by its text; the sandbox holds whatever that command runs, interpreters and scripts included.
import { spawnSync } from 'node:child_process';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { NOVA_DATABASE, NOVA_RECORDS, within } from './policy.ts';

export interface SandboxSpec {
  /** Nova's state folder: its token, secrets.json and the accounts' logins live there. */
  novaHome: string;
  /** Where the agent's shell starts. Claude Code lets sandboxed commands write there, and in that checkout's .git. */
  cwd: string;
  /** Whether the agent may change files. A read-only agent's shell can't write even in its own folder. */
  writes: boolean;
  /** The account's login folder when it isn't ~/.claude. */
  configDir?: string;
  home?: string;
  /** The user's own temp and cache folders (/private/var/folders/…/T and C); read from getconf when not given. */
  userTemp?: string[];
  /** What in the checkout's git folder is the owner's (git.ts ownersGit): their branches, their checkouts' HEAD and index. Never written. */
  keep?: string[];
  /** Folders never read: another project's, or what Nova keeps for itself (Harness.hidden). */
  hidden?: string[];
}

// .env files hold secrets wherever they are; their documented examples don't (the same split as the rules hook's)
const ENV_FILES = ['/**/.env', '/**/.env.*'];
const ENV_EXAMPLES = ['example', 'sample', 'template', 'dist'].map(x => `/**/.env.${x}`);
// package managers' caches, so installs work inside the sandbox
const CACHES = ['.npm', '.cache', 'Library/pnpm', 'Library/Caches/pnpm', 'Library/Caches/Yarn', '.yarn/berry', 'Library/Caches/pip', 'Library/Caches/node-gyp', 'Library/Caches/ms-playwright'];
// The owner's logins. GitHub and SSH: the login keychain (gh's token, git's osxkeychain helper, their signing identity), gh's
// own folder, their SSH keys, and the files git and curl keep passwords in. Agents reach GitHub through Nova's github tool. The
// cloud and the rest: AWS, Kubernetes, Docker, gcloud and Azure sign-ins, their GPG keys and their pass store. The system's
// keychains (/Library/Keychains, /System/Library/Keychains) stay readable: TLS needs their certificates.
const LOGINS = ['Library/Keychains', '.config/gh', '.ssh', '.git-credentials', '.config/git/credentials', '.netrc', '.aws', '.kube', '.docker', '.config/gcloud', '.azure', '.gnupg', '.password-store'];
// what reaches the owner's SSH or GPG agent or hands out passwords: an agent's code gets neither
const AGENT_VARS = ['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GPG_AGENT_INFO'];
// what tools need to run, kept whatever their values look like
const TOOL_VARS = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|LANG|TMPDIR|LC_.*|XPC_.*|__CF.*)$/;
// names that say they hold a key, token, password or sign-in, or a connection string with one (Sentry's *_DSN): a PAT, a
// pass or passphrase (DB_PASS, MYSQL_PWD; PWD and OLDPWD are the shell's own), a session (Bitwarden's BW_SESSION,
// 1Password's OP_SESSION_<account>), a JWT, a cookie, a webhook's URL, or HTTP headers (OTEL_EXPORTER_OTLP_HEADERS). A
// short word counts only as a whole part of the name, so PATH, NODE_PATH and PASSENGER_* stay
const SECRET_NAMES = /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH|JWT|COOKIE|WEBHOOK|_KEYS?$|_DSN$|_PWD(_|$)|(^|_)(PATS?|PASS|SESSION|HEADERS?)(_|$)|^AWS_ACCESS_KEY_ID$/i;
// git's author identity holds no secret, though AUTH is in its names
const GIT_AUTHOR = /^GIT_AUTHOR_(NAME|EMAIL|DATE)$/;
// where a login lives when it isn't where the sandbox denies it: Kubernetes', Docker's, GPG's, gcloud's, Azure's, AWS's
// and gh's own
const LOGIN_PLACES = /^(KUBECONFIG|DOCKER_CONFIG|GNUPGHOME|CLOUDSDK_CONFIG|AZURE_CONFIG_DIR|AWS_CONFIG_FILE|GH_CONFIG_DIR)$/;
// git's config given through the environment, which can carry a login into every git command (http.extraheader): all of
// it, so no count is left without its keys and values
const GIT_CONFIG_ENV = /^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/;
// a URL with a login in it, anywhere in a value: scheme://user:password@host (DATABASE_URL, a proxy's), or a token as the
// user's name (https://ghp_…@github.com), told from a plain user (git@) by its length. The scheme is matched by its last
// character only, so a long run of letters takes no time. A ? or # ends the user's name, so a link's query or fragment
// holding an @ isn't taken for one; a password with them unencoded still counts
const CREDENTIAL_URL = /[a-z0-9+.-]:\/\/([^\s/?#:@]*:[^\s/@]+|[^\s/?#:@]{20,})@/i;
// an HTTP login in a value: an Authorization header (an OTLP exporter's, git's http.extraheader) or a bearer token
const HTTP_LOGIN = /\bauthorization\s*[:=]|\bbearer\s+[^\s'"]/i;

/** How Claude Code names a folder's transcripts under <config>/projects: every character but letters and digits becomes a dash. */
export const transcriptDir = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

let darwinTemp: string[] | undefined;
/** Where mktemp and Apple's tools write: the user's temp and cache folders, whatever TMPDIR says. */
function userTemp(): string[] {
  darwinTemp ??= ['DARWIN_USER_TEMP_DIR', 'DARWIN_USER_CACHE_DIR'].flatMap(name => {
    const out = spawnSync('/usr/bin/getconf', [name], { encoding: 'utf8' }).stdout?.trim().replace(/\/$/, '');
    // getconf answers /var/folders/…, which is /private/var/folders/… on disk
    return out?.startsWith('/var/folders/') ? [`/private${out}`] : [];
  });
  return darwinTemp;
}

// this Nova's state, and the usual ~/.nova as well when this one runs elsewhere (a dry run): its real token stays out of reach
const novaHomes = (novaHome: string, home: string) => [...new Set([novaHome, join(home, '.nova')])];
// the login folders of the accounts Nova keeps
const accountFolders = (novaHome: string, home: string) => novaHomes(novaHome, home).map(h => join(h, 'accounts'));

/**
 * What agent-written code never reads: Nova's token, its secrets, its push key (what signs its notifications to the
 * owner's phones) and the accounts' logins, Claude's own login files, with the copies of ~/.claude.json the CLI keeps in
 * ~/.claude/backups, and the owner's own logins (LOGINS).
 */
function secrets(novaHome: string, home: string): string[] {
  return [...novaHomes(novaHome, home).flatMap(h => [join(h, 'token'), join(h, 'secrets.json'), join(h, 'push-key.json')]), ...accountFolders(novaHome, home), join(home, '.claude.json'), join(home, '.claude', '.credentials.json'), join(home, '.claude', 'backups'), ...LOGINS.map(p => join(home, p))];
}

/**
 * Nova's records in each Nova home (policy.ts NOVA_RECORDS), which agents get their own share of through Nova's tools
 * alone: the record folders (mail, job boards), and where the database's files start, since every file whose name begins
 * nova.db is one (SQLite's -wal and -shm, the nova.db.before-<commit> copies and theirs). Only these, never the home itself:
 * agents work in its other folders (worktrees, desk), and no rule gives back what another denies.
 */
function records(novaHome: string, home: string): { folders: string[]; databases: string[] } {
  const homes = novaHomes(novaHome, home);
  return { folders: homes.flatMap(h => NOVA_RECORDS.map(r => join(h, r))), databases: homes.map(h => join(h, NOVA_DATABASE)) };
}

/**
 * What else holds every organisation's work at once, which no agent's shell reads: the transcripts of every Claude Code
 * session on the owner's own login (Nova's own conversations and its desks' VM tasks when it runs there, and every other
 * session the owner ran), and Nova's caches in each home (gh's answers for every project, its spoken replies, its log).
 * An agent gets back only its own transcripts (ownTranscripts). Only the shells' sandbox and Nova's own profile deny the
 * transcripts: Claude Code reads an agent's big tool output there with its own Read, which a Read rule would deny with no
 * way to give it back, and the rules hook already refuses the file tools everything there but that.
 */
function histories(novaHome: string, home: string): { transcripts: string[]; caches: string[] } {
  return { transcripts: [join(home, '.claude', 'projects')], caches: novaHomes(novaHome, home).flatMap(h => [join(h, 'github'), join(h, 'voice'), join(h, 'daemon.log')]) };
}

/**
 * What of Nova's own no agent-written code ever writes: its releases (the code Nova.app starts, the `current` link,
 * the record and its pending switch), the live config, the owner's role choices and the private words the gate on public
 * repositories reads. None of it is in any role's writable folders to begin with; this is the second wall.
 */
export function novaOwn(novaHome: string, home: string = homedir()): string[] {
  return novaHomes(novaHome, home).flatMap(h => [join(h, 'releases'), join(h, 'nova.config.json'), join(h, 'roles.json'), join(h, 'public-terms.txt')]);
}

/**
 * The agent's own transcripts for this folder, on whichever login it runs (an account Nova keeps, or the owner's own in
 * ~/.claude): the CLI saves big tool output there and tells the agent to read it. Every other session's are denied.
 */
function ownTranscripts(s: Pick<SandboxSpec, 'cwd' | 'configDir'>, home: string): string[] {
  return [join(s.configDir ?? join(home, '.claude'), 'projects', transcriptDir(s.cwd))];
}

/** Where agent-written code writes besides its own folder: the temp folders and package caches. */
const scratch = (home: string, temp: string[]) => [...temp, '/private/tmp', ...CACHES.map(c => join(home, c))];

/**
 * The environment without keys, tokens and passwords, the way to the owner's SSH or GPG agent, where their other logins
 * live, or Claude's and Nova's own settings: what agents and their code get. A variable goes by its name (*_KEY, *AUTH*,
 * *_DSN, a PAT, a session, AWS_ACCESS_KEY_ID and the like) or by its value: a URL with a password or a token in it, or an
 * HTTP login. What tools need to run (PATH, HOME, the locale, TMPDIR…) always stays.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    // by name only: LC_* is a family, and an LC_GITHUB_TOKEN is still a token
    if (TOOL_VARS.test(k) && !SECRET_NAMES.test(k)) { out[k] = v; continue; }
    if (/^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR|NOVA_.*)$/.test(k) || AGENT_VARS.includes(k)) continue;
    if (SECRET_NAMES.test(k) && !GIT_AUTHOR.test(k)) continue;
    if (LOGIN_PLACES.test(k) || GIT_CONFIG_ENV.test(k)) continue;
    if (CREDENTIAL_URL.test(v) || HTTP_LOGIN.test(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Sandbox settings for one agent run. Its shell can't read Nova's token, Nova's secrets, Nova's records (its database,
 * mail and job boards), any account's login, the owner's own logins (GitHub, SSH, the cloud's…) or a .env file, and
 * writes only in its own folder (nothing at all for a read-only agent), the temp folders and package caches. Local ports
 * stay open, so tests and dev servers work: Seatbelt can't single out Nova's port, so Nova's API is closed by its token
 * instead, which no agent can read.
 */
export function agentSandbox(s: SandboxSpec) {
  const home = s.home ?? homedir();
  const own = ownTranscripts(s, home), rec = records(s.novaHome, home), hist = histories(s.novaHome, home);
  return {
    enabled: true,
    // a run whose sandbox can't start fails instead of running its shell unprotected
    failIfUnavailable: true,
    // the rules hook still decides every command; dangerouslyDisableSandbox is ignored, and a project's settings can't widen this
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    // tests and dev servers listen on local ports; a new host on the internet is asked of canUseTool (sandboxAsk). No unix
    // socket is listed, so Claude Code's Seatbelt profile refuses them all: the owner's SSH agent's among them
    network: { allowLocalBinding: true, allowAllUnixSockets: false },
    // gh and other Go tools check TLS certificates through macOS's trustd
    enableWeakerNetworkIsolation: true,
    filesystem: {
      // the database's files by the start of their names: the CLI reads a * as any part of one name
      denyRead: [...secrets(s.novaHome, home), ...rec.folders, ...rec.databases.map(d => `${d}*`), ...hist.transcripts, ...hist.caches, ...ENV_FILES, ...spellings(s.hidden ?? [])],
      allowRead: [...ENV_EXAMPLES, ...own],
      allowWrite: scratch(home, s.userTemp ?? userTemp()),
      // Claude Code always lets a shell write where it starts, so a read-only agent's folder is denied here. No shell writes
      // a .claude folder, whose hooks, commands and skills the next session there would run, or what in git is the owner's
      denyWrite: [...(s.writes ? [] : [s.cwd]), join(s.cwd, '**', '.claude'), ...(s.keep ?? []), ...spellings(novaOwn(s.novaHome, home))],
    },
  };
}

// what in an account's folder is its login: the CLI's .claude.json, the backups it keeps of it, and .credentials.json
const LOGIN = ['.claude.json', 'backups/**', '.credentials.json'];

/** Whether a sandbox path pattern takes in a path: ** any run of folders, * any part of one name. */
function takesIn(pattern: string, path: string): boolean {
  const re = pattern.split(/(\*\*|\*)/).map(t => (t === '**' ? '.*' : t === '*' ? '[^/]*' : t.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${re}$`).test(path);
}

/**
 * A path as a Claude Code rule: // starts it at the root, a wildcard character in it stands for itself, and its backslashes
 * and parentheses are escaped once more, as the CLI writes rules and its parser undoes before matching.
 */
const rulePath = (p: string) => `/${p.replace(/[\\*?[\]]/g, '\\$&')}`.replace(/[\\()]/g, '\\$&');

/**
 * Read deny rules for every agent run, for Claude Code's own file tools: Read, Grep and Glob run in the CLI itself, outside
 * the OS sandbox. They name what agentSandbox's shells never read. The CLI checks them after the rules hook allows a read,
 * on the path it names and on every path a symlink on the way leads to, then reads only through what it checked, so a link
 * swapped in meanwhile leads to none of them; Grep and Glob leave them out of their search. A rule can't carve an exception
 * out of another as the sandbox's allowRead does, so where the sandbox gives something back they deny less: .env.* stays
 * the rules hook's (their examples stay readable), and an accounts folder holding this agent's own transcripts, where the CLI saves
 * big tool output for it to read, is denied only the accounts' logins.
 */
export function readDenyRules(s: Pick<SandboxSpec, 'novaHome' | 'cwd' | 'configDir' | 'home' | 'hidden'>): string[] {
  const home = s.home ?? homedir();
  const folders = accountFolders(s.novaHome, home), own = ownTranscripts(s, home), rec = records(s.novaHome, home), hist = histories(s.novaHome, home);
  const places = secrets(s.novaHome, home).flatMap(p => (!folders.includes(p) ? [rulePath(p)] : own.some(o => within(o, p)) ? LOGIN.map(f => `${rulePath(p)}/*/${f}`) : [`${rulePath(p)}/**`]));
  // Nova's records, the database's files by the start of their names: the * after the escaped path stays a wildcard
  const kept = [...rec.folders.map(rulePath), ...rec.databases.map(d => `${rulePath(d)}*`), ...hist.caches.map(rulePath)];
  const env = ENV_FILES.filter(f => !ENV_EXAMPLES.some(x => takesIn(f, x))).map(f => `/${f}`);
  const walled = spellings(s.hidden ?? []).map(p => `${rulePath(p)}/**`);
  return [...places, ...kept, ...env, ...walled].map(r => `Read(${r})`);
}

/** Each folder as given and where its links lead, since a deny on one spelling of a path misses the other. */
function spellings(paths: string[]): string[] {
  return [...new Set(paths.flatMap(p => [p, real(p)]))];
}

/**
 * What canUseTool answers when the CLI asks it something: the sandbox asks before a shell command reaches a host on
 * the internet, which agents may (WebFetch reaches any host too). Anything else reaching it is denied.
 */
export function sandboxAsk(toolName: string, input: Record<string, unknown>): { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string } {
  if (toolName === 'SandboxNetworkAccess') return { behavior: 'allow', updatedInput: input };
  // reached only after Nova's rules let the call through, so the agent hears what stopped it and what works instead
  return { behavior: 'deny', message: "Not permitted: Claude Code's own permission check stopped this call after Nova's rules let it through, so it did not run. That check stops a call that reaches outside your working directory (through a link, say) or whose effect it can't read from its text (globs, substitutions, scripts on the fly). Do it another way, with plain commands on literal paths inside your working directory." };
}

export interface CheckSpec {
  novaHome: string;
  /** The worktree the code runs in, which it may change. */
  worktree: string;
  /** The git folder the worktree's checkout keeps everything in, shared by all its worktrees (git rev-parse --git-common-dir). */
  gitDir: string;
  home?: string;
  /** As for agentSandbox; read from getconf when not given. */
  userTemp?: string[];
  /** As for agentSandbox: what in git is the owner's, which this code never writes either. */
  keep?: string[];
  /** The owner's SSH agent's socket, when it isn't launchd's: Nova's own SSH_AUTH_SOCK when not given. */
  sshAgent?: string;
  /** As for agentSandbox: other projects' folders and Nova's own, which this code never reads either. */
  hidden?: string[];
}

// where launchd keeps the SSH agent's socket: /private/var/run on recent macOS, /private/tmp before
const LAUNCHD_AGENT = '^(/private)?/(var/run|tmp)/com\\.apple\\.launchd\\.[^/]+/Listeners$';

/**
 * A path as Seatbelt matches it, and where a write through it lands: symlinks resolved (/tmp is /private/tmp), a link to
 * something not there yet included, since writing through it creates that. A path that isn't there goes by its folder's.
 */
export function real(p: string, hops = 0): string {
  try { return realpathSync(p); } catch {
    const up = dirname(p);
    if (up === p) return p;
    const here = join(real(up, hops), basename(p));
    try { if (hops < 40 && lstatSync(here).isSymbolicLink()) return real(resolve(dirname(here), readlinkSync(here)), hops + 1); } catch { /* not there */ }
    return here;
  }
}

/** A path inside a profile's string or regular expression (#"…" can't hold a quote at all), refused rather than misread. */
function safe(p: string): string {
  if (/["\\\n]/.test(p)) throw new Error(`Nova can't sandbox a path with a quote, a backslash or a line break in it: ${p}`);
  return p;
}
const subpaths = (paths: string[]) => paths.map(p => `(subpath "${safe(p)}")`).join(' ');
const pattern = (p: string) => safe(p).replace(/[.*+?^${}()|[\]]/g, '\\$&');

/** The folders from a path up to the git folder: renamed away and replaced, one would put a new file in its place. */
function holders(paths: string[], git: string): string[] {
  const out = new Set<string>();
  for (const p of paths) for (let d = dirname(p); within(d, git); d = dirname(d)) { out.add(d); if (d === git) break; }
  return [...out];
}

/**
 * The Seatbelt profile around agent-written code Nova itself runs: a project's setup and installs, and the checks of
 * the verify gate and of the git watcher. It reads what agents' shells read, so no token, secrets, logins (the owner's GitHub,
 * SSH and cloud ones included), Nova's records or .env files, and it never reaches the owner's SSH agent. It writes only
 * in its worktree, that checkout's .git, the temp folders and package caches, and never what Nova's own git trusts there:
 * the hooks, the config, and the links from a worktree to its git folder. Nothing it starts runs outside the sandbox. The
 * network stays open, as for agents' shells.
 */
export function checkProfile(s: CheckSpec): string {
  const home = s.home ?? homedir();
  const wt = real(s.worktree), git = real(s.gitDir), g = pattern(git), w = pattern(wt), keep = (s.keep ?? []).map(real);
  const agent = s.sshAgent ?? process.env.SSH_AUTH_SOCK;
  const agentSockets = [`(path-regex #"${LAUNCHD_AGENT}")`, ...(agent ? [...new Set([agent, real(agent)])].map(p => `(path-literal "${safe(p)}")`) : [])];
  // Nova's records: the folders, and every path that starts with the database's name in its home, wherever that really is
  const rec = records(s.novaHome, home), hist = histories(s.novaHome, home), databases = rec.databases.map(d => `(regex #"^${pattern(join(real(dirname(d)), basename(d)))}")`);
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read* ${subpaths([...secrets(s.novaHome, home), ...rec.folders, ...hist.transcripts, ...hist.caches].map(real))} ${databases.join(' ')} (regex #"/\\.env(\\.[^/]+)?$"))`,
    '(allow file-read* (regex #"/\\.env\\.(example|sample|template|dist)$"))',
    // after that allow, since Seatbelt lets the last rule that matches decide: no .env example of another project either
    ...(s.hidden?.length ? [`(deny file-read* ${subpaths([...new Set(s.hidden.map(real))])})`] : []),
    `(deny file-write* (require-not (require-any ${subpaths([wt, git, ...scratch(home, s.userTemp ?? userTemp())].map(real))} (subpath "/dev"))))`,
    // no .claude folder, whose hooks, commands and skills the next agent session there would run, except a package's own
    // under node_modules (thread-stream ships one): an install writes it as the package has it, fixed by the lockfile, and
    // Claude Code loads no settings or hooks from below the folder a session starts in. It does load skills from there once
    // an agent works on files in that folder, and skills, commands and agents can register hooks, so those stay refused, as
    // does a node_modules inside any other .claude folder. Seatbelt lets the last rule that matches decide: this, the one allow
    // on writes, carves its exception out of the .claude deny just above it, and every deny after it holds
    `(deny file-write* (regex #"^${w}/(.*/)?\\.claude(/.*)?$"))`,
    `(allow file-write* (regex #"^${w}/(.*/)?node_modules/(.*/)?\\.claude(/.*)?$"))`,
    `(deny file-write* (regex #"^${w}/(.*/)?\\.claude/(.*/)?node_modules/") (regex #"^${w}/(.*/)?\\.claude/(skills|commands|agents)(/.*)?$"))`,
    // a worktree's .git file and its git folder's commondir say where Nova's own git reads its config, so they stay put too
    `(deny file-write* ${subpaths([join(wt, '.git'), join(git, 'hooks')])} (regex #"^${g}/(config|config\\.worktree)$") (regex #"^${g}/worktrees/[^/]+/(commondir|gitdir|config\\.worktree)$") (regex #"^${g}/modules/(.+/)?(config|config\\.worktree|commondir|gitdir|hooks)(/.*)?$"))`,
    // nor Nova's own releases, live config and role choices, whatever folder the code runs in
    `(deny file-write* ${subpaths([...new Set(novaOwn(s.novaHome, home).map(real))])})`,
    // nor what in git is the owner's, and the folders holding their refs aren't renamed or replaced, so nothing new takes their place
    ...(keep.length ? [`(deny file-write* ${subpaths(keep)})`, `(deny file-write-unlink file-write-create ${holders(keep, git).map(p => `(literal "${safe(p)}")`).join(' ')})`] : []),
    // its environment has no SSH_AUTH_SOCK, and the agent's socket isn't reached by its path either. Only that socket: name
    // resolution goes through /private/var/run/mDNSResponder, and tests may use others
    `(deny network-outbound ${agentSockets.map(a => `(remote unix-socket ${a})`).join(' ')})`,
    // nothing it starts gets out: no app or document opened through LaunchServices (a .command runs in Terminal), no Apple events, no launchd jobs
    '(deny lsopen)',
    '(deny appleevent-send)',
    '(deny job-creation)',
  ].join('\n');
}
