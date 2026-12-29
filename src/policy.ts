// The rules hook's brain: decides allow, ask (an approval for the owner) or deny for
// every tool call any Nova agent makes. Pure functions only, so it is easy to test.
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, posix, relative, resolve, sep } from 'node:path';
import { hasSubstitution, isDuplication, parseShell, wholeSubstitution, type ParsedShell, type Segment } from './shellwords.ts';
import { ownerName } from './owner.ts';

export type Verdict = 'allow' | 'ask' | 'deny';
export interface Decision { decision: Verdict; reason: string }

export interface PolicyContext {
  /** Role name, for messages, and for the scout's tighter rules (see scoutShell). */
  role: string;
  /** May edit files, and only inside workdir. */
  writes: boolean;
  /** May request approvals. Roles without it get a plain deny instead. */
  canAsk: boolean;
  /** The agent's working directory: its worktree, or a read-only checkout. */
  workdir: string;
  /** Extra places it may read: project checkouts, Nova's notes and handoffs. */
  readRoots: string[];
  home?: string;
  /** Process ids agents must never signal (the Nova daemon). */
  protectedPids?: number[];
  /** Nova's own port: its dashboard and API are the owner's, so no agent's network command may reach it. */
  novaPort?: number;
  /** The port the owner's phones reach Nova on, when the phone listener is on: as much theirs as the dashboard's, and no agent's either. */
  phonePort?: number;
  /** The branch checked out in its worktree: the one branch it may move. Without one (a detached copy, a read-only checkout) it moves none. */
  branch?: string;
  /**
   * Where a path really leads, every symlink on it followed. A write or a file tool's read is judged where it lands as well,
   * so a link in the worktree is no way to .claude/settings.json, the token or out of the read roots, whatever Claude Code
   * checks on its own.
   */
  realpath?: (path: string) => string;
  /** Nova's state folder, when it isn't ~/.nova (a dry run): its secrets.json is held like the one in ~/.nova. */
  novaHome?: string;
  /**
   * The projects' main checkouts, which no agent writes. Their copy of a project's scripts/ops.sh is the only one that
   * runs dev status and dev logs without the owner's yes; see opsDecision.
   */
  checkouts?: string[];
}

const allow = (reason = 'allowed'): Decision => ({ decision: 'allow', reason });
const deny = (reason: string): Decision => ({ decision: 'deny', reason });
const ask = (reason: string): Decision => ({ decision: 'ask', reason });

function worst(a: Decision, b: Decision): Decision {
  const rank = { allow: 0, ask: 1, deny: 2 };
  return rank[b.decision] > rank[a.decision] ? b : a;
}

// ---------- paths ----------

const SYSTEM_READ_ROOTS = ['/tmp', '/private/tmp', '/private/var/folders', '/var/folders', '/usr', '/opt/homebrew', '/Library/Developer', '/Applications/Xcode.app', '/System/Library', '/dev/null'];
const TMP_ROOTS = ['/tmp', '/private/tmp', '/private/var/folders', '/var/folders', '/dev/null', '/dev/stdout', '/dev/stderr'];

function home(ctx: PolicyContext) { return ctx.home ?? homedir(); }

/** Expands ~ and $HOME; returns null when the path depends on another variable or a substitution. */
export function expandPath(p: string, cwd: string, ctx: PolicyContext, vars?: Map<string, string>): string | null {
  if (hasSubstitution(p)) return null;
  let s = p;
  if (vars?.size) s = s.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name) => vars.get(name) ?? m);
  if (s === '~' || s.startsWith('~/')) s = home(ctx) + s.slice(1);
  s = s.replace(/^\$\{?HOME\}?(?=\/|$)/, home(ctx));
  s = s.replace(/^\$\{?TMPDIR\}?(?=\/|$)/, '/private/var/folders');
  if (s.includes('$')) return null;
  return normalize(isAbsolute(s) ? s : resolve(cwd, s));
}

export function within(path: string, root: string): boolean {
  const r = normalize(root).replace(/\/$/, '');
  return path === r || path.startsWith(r + sep);
}

// where Nova's own fixed places (read roots, secret files) really are, resolved once for each run; never a path an agent
// names, since it makes links of its own as it goes
const resolved = new WeakMap<PolicyContext, Map<string, string>>();

/** A fixed place as written and, when a symlink is on the way, where it really is: a Nova home or project behind a link, /tmp as /private/tmp. */
function spellings(place: string, ctx: PolicyContext): string[] {
  if (!ctx.realpath) return [place];
  let known = resolved.get(ctx);
  if (!known) resolved.set(ctx, known = new Map());
  let real = known.get(place);
  if (real === undefined) known.set(place, real = ctx.realpath(place));
  // a place that resolves to / would hold every path
  return real === place || real === '/' ? [place] : [place, real];
}

const inside = (path: string, place: string, ctx: PolicyContext) => spellings(place, ctx).some(p => within(path, p));

function secretReason(path: string, ctx: PolicyContext): string | null {
  const h = home(ctx);
  const secretDirs = ['.ssh', '.aws', '.azure', '.config/gcloud', '.kube', '.docker', '.gnupg', '.nova/accounts', 'Library/Keychains', '.password-store', '.config/gh'];
  for (const d of secretDirs) if (inside(path, `${h}/${d}`, ctx)) return `~/${d} holds credentials`;
  const secretFiles = ['.netrc', '.npmrc', '.pypirc', '.git-credentials', '.config/git/credentials', '.claude.json', '.claude/.credentials.json', '.nova/token', '.nova/secrets.json', '.nova/push-key.json'];
  for (const f of secretFiles) if (spellings(`${h}/${f}`, ctx).includes(path)) return `~/${f} holds credentials`;
  const b = basename(path);
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/.test(b)) return 'SSH keys are off limits';
  if (b === '.env' || (/^\.env\./.test(b) && !/\.(example|sample|template|dist)$/.test(b))) return '.env files hold secrets';
  if (/\.(pem|p12|pfx|key|mobileprovision|keychain-db)$/.test(b)) return 'key and certificate files are off limits';
  return null;
}

/**
 * Nova's records in its home: the database's files (every name that starts nova.db: SQLite's -wal and -shm beside it, and
 * the copies kept before a migration, nova.db.before-<commit>, with theirs), the mail files and the job boards. Between
 * them they hold every project's chat, mail, approvals and VM tasks, every organisation's at once, so no agent reads them
 * by path: each gets its own share through Nova's tools (read_mail, read_board), which read them in Nova's process. The
 * sandboxes deny the same (src/sandbox.ts), in every Nova home.
 */
export const NOVA_DATABASE = 'nova.db';
export const NOVA_RECORDS = ['mail', 'jobs'];

/** Why no agent reads a path that is one of Nova's records in ~/.nova, by either spelling of it, whatever its read roots hold. */
function recordReason(path: string, ctx: PolicyContext): string | null {
  const nova = `${home(ctx)}/.nova`;
  const db = spellings(nova, ctx).find(n => path.startsWith(`${n}/${NOVA_DATABASE}`));
  const record = db !== undefined ? path.slice(db.length + 1).split(sep)[0] : NOVA_RECORDS.find(r => inside(path, `${nova}/${r}`, ctx));
  return record ? `~/.nova/${record} is one of Nova's own records, which hold every project's chat, mail, approvals and job boards; no agent reads them, and your own mail and board come through Nova's tools (read_mail, read_board)` : null;
}

/** Claude Code saves an oversized tool result to a file and tells the agent to read it from there. */
function isToolResultFile(path: string, ctx: PolicyContext): boolean {
  const h = home(ctx), esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const configs = [...spellings(`${h}/.claude`, ctx).map(esc), ...spellings(`${h}/.nova/accounts`, ctx).map(a => `${esc(a)}/[^/]+`)];
  return new RegExp(`^(${configs.join('|')})/projects/[^/]+/[^/]+/tool-results/[^/]+$`).test(path);
}

/** A read of one spelling of a path: the agent's own tool output, or anywhere in the read roots but a secret or Nova's records. */
function readableAt(path: string, ctx: PolicyContext): Decision {
  if (isToolResultFile(path, ctx)) return allow('own tool output');
  const secret = secretReason(path, ctx) ?? recordReason(path, ctx);
  if (secret) return deny(secret);
  const roots = [ctx.workdir, ...ctx.readRoots, ...SYSTEM_READ_ROOTS];
  if (roots.some(r => inside(path, r, ctx))) return allow();
  return deny(`${path} is outside the folders Nova agents may read`);
}

/**
 * A read, judged by the path it names and where it lands through any symlink. Read, Grep and Glob run in Claude Code
 * itself, outside the OS sandbox, so a link an agent makes in its worktree is no way to the token or out of the read roots.
 */
function readable(path: string, ctx: PolicyContext): Decision {
  const d = readableAt(path, ctx);
  const real = ctx.realpath?.(path);
  if (d.decision !== 'allow' || !real || real === path) return d;
  const r = readableAt(real, ctx);
  return r.decision === 'allow' ? d : deny(`${path} leads to ${real}; ${r.reason}`);
}

/** The scout reads the web for the owner's newsletter; on this Mac it reads only its own folder and its own saved tool output. */
function scoutReadable(path: string, ctx: PolicyContext): Decision {
  const own = (p: string) => isToolResultFile(p, ctx) || inside(p, ctx.workdir, ctx);
  if (!own(path)) return deny(`the scout reads the web, not this Mac: ${path} is outside its own folder`);
  const real = ctx.realpath?.(path) ?? path;
  if (!own(real)) return deny(`the scout reads the web, not this Mac: ${path} leads to ${real}, outside its own folder`);
  return readable(path, ctx);
}

/** The folder Claude Code's Glob searches for an absolute pattern, whatever its path says: the pattern up to the last / before a wildcard. */
function globFolder(pattern: string): string | null {
  if (!isAbsolute(pattern)) return null;
  const wild = pattern.search(/[*?[{]/);
  const lead = wild < 0 ? pattern : pattern.slice(0, wild);
  return normalize(lead.slice(0, lead.lastIndexOf('/')) || '/');
}

// What makes Claude Code, git, an editor or a shell run commands: a .claude folder (settings with hooks, commands, agents,
// skills), which the next session in that folder loads, and the files Claude Code's own sandbox keeps every shell from writing
const COMMAND_DIRS = ['.vscode', '.idea'];
const COMMAND_FILES = ['.mcp.json', '.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc'];

/** Read inside the worktree from its root, so a worktree that happens to sit under such a folder still works. */
function commandFile(path: string, ctx: PolicyContext): string | null {
  const parts = (within(path, ctx.workdir) ? relative(ctx.workdir, path) : path).split(sep);
  if (parts.includes('.claude')) return `a .claude folder holds Claude Code's settings, hooks, commands, agents and skills, which run commands in the next session; only ${ownerName()} changes them`;
  const name = parts[parts.length - 1];
  const hit = parts.find(p => COMMAND_DIRS.includes(p)) ?? (COMMAND_FILES.includes(name) ? name : undefined);
  return hit ? `${hit} can make Claude Code, git, an editor or a shell run commands; only ${ownerName()} changes it` : null;
}

/** Nova's own releases, live config and the owner's role choices and private words in ~/.nova: no agent writes them, whatever its folder. */
const TERMS_FILE = '.nova/public-terms.txt';
const NOVA_OWN = ['.nova/releases', '.nova/nova.config.json', '.nova/roles.json', TERMS_FILE];
/** A word off this list passes the gate on public repositories with nothing said (src/publicgate.ts), so it is no agent's to change. */
const novaOwnWhy = (p: string) => (p === TERMS_FILE
  ? `~/${p} holds ${ownerName()}'s private words, which the gate on public repositories reads: only they change it`
  : `~/${p} is Nova's own code and settings, which only ${ownerName()}'s Update changes`);
function novaOwnReason(path: string, ctx: PolicyContext): string | null {
  const h = home(ctx);
  for (const p of NOVA_OWN) if (inside(path, `${h}/${p}`, ctx)) return novaOwnWhy(p);
  return null;
}

function writable(path: string, ctx: PolicyContext): Decision {
  const secret = secretReason(path, ctx);
  if (secret) return deny(secret);
  const own = novaOwnReason(path, ctx);
  if (own) return deny(own);
  const runs = commandFile(path, ctx);
  if (runs) return deny(runs);
  if (TMP_ROOTS.some(r => within(path, r))) return allow();
  if (!ctx.writes) return deny(`the ${ctx.role} role is read-only`);
  if (!within(path, ctx.workdir)) return deny(`${path} is outside this agent's worktree (${ctx.workdir})`);
  if (path.split(sep).includes('.git')) return deny('the .git folder is managed by Nova');
  return allow();
}

/** A file tool's write, judged where it lands through any symlink as well as by the path it names. */
function writableThrough(path: string, ctx: PolicyContext): Decision {
  const d = writable(path, ctx);
  const real = ctx.realpath?.(path);
  if (d.decision !== 'allow' || !real || real === path) return d;
  // the worktree itself may sit behind a link (a Nova home on another disk): landing inside it is the same path there
  const root = ctx.realpath!(ctx.workdir);
  return writable(within(real, root) ? join(ctx.workdir, relative(root, real)) : real, ctx);
}

// ---------- tools ----------

const ALWAYS_OK = new Set(['StructuredOutput', 'TodoWrite', 'ToolSearch', 'Skill', 'Task', 'Agent', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'TaskOutput', 'BashOutput', 'KillShell', 'KillBash', 'LSP', 'WebSearch', 'WebFetch', 'ExitPlanMode', 'EnterPlanMode', 'ListMcpResourcesTool', 'ReadMcpResourceTool']);
const FILE_READ = new Set(['Read', 'NotebookRead']);
const FILE_SEARCH = new Set(['Grep', 'Glob', 'LS']);
const FILE_WRITE = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/**
 * The tools of the pinned program (Agent SDK 0.3.312) that take a shell line as their `command`. A free role's line is judged
 * the same in each. No walled role's card lists Monitor or PowerShell, and decide refuses both: its approvals name a line only for Bash.
 */
const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);

/** The port a URL goes to, its scheme's default when it names none. */
function urlPort(raw: unknown): number | null {
  try { const u = new URL(String(raw)); return Number(u.port || (u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : NaN)) || null; } catch { return null; }
}

/** Nova's own ports, which no agent reaches, each with why: its dashboard and API, and the listener the owner's phones use. */
function ownPorts(ctx: PolicyContext): [port: number, why: string][] {
  const ports: [number, string][] = [];
  if (ctx.novaPort) ports.push([ctx.novaPort, `port ${ctx.novaPort} is Nova's own dashboard and API, which only ${ownerName()} uses`]);
  if (ctx.phonePort) ports.push([ctx.phonePort, `port ${ctx.phonePort} is where ${ownerName()}'s phones reach Nova, which only their phones use`]);
  return ports;
}

export function decide(tool: string, input: Record<string, unknown>, ctx: PolicyContext): Decision {
  // the newsletter's analyst reads outside text and hands back ideas: nothing it could call acts, whatever its tool list says
  if (ctx.role === 'analyst') return tool === 'StructuredOutput' ? allow('the analyst hands back its ideas') : deny('the analyst only reads the text it was given and hands back ideas');
  if (tool.startsWith('mcp__nova__')) return allow('Nova tool');
  // no agent gets a connector: Nova uses them itself, from plain code (Connectors.use)
  if (tool.startsWith('mcp__')) return deny('outside tools are not available to Nova agents');
  if (tool === 'WebFetch') {
    const own = ownPorts(ctx).find(([port]) => port === urlPort(input.url));
    if (own) return deny(own[1]);
  }
  if (ALWAYS_OK.has(tool)) return allow();
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  if (FILE_READ.has(tool)) {
    const p = str('file_path') ?? str('notebook_path') ?? str('path');
    if (!p) return deny('no path given');
    const abs = expandPath(p, ctx.workdir, ctx);
    return !abs ? deny('use a literal path') : ctx.role === 'scout' ? scoutReadable(abs, ctx) : readable(abs, ctx);
  }
  if (FILE_SEARCH.has(tool)) {
    const p = str('path');
    const abs = p ? expandPath(p, ctx.workdir, ctx) : ctx.workdir;
    if (!abs) return deny('use a literal path');
    const pattern = str('pattern') ?? '';
    if (/(^|\/)\.env($|[^.]|\.(?!example|sample|template))/.test(pattern) && str('glob') === undefined && tool === 'Glob') return deny('.env files hold secrets');
    const judge = (q: string) => (ctx.role === 'scout' ? scoutReadable(q, ctx) : readable(q, ctx));
    // the folder searched is followed through a link, but nothing linked inside it: Claude Code's ripgrep runs without --follow
    const from = tool === 'Glob' ? globFolder(pattern) : null;
    return from ? worst(judge(abs), judge(from)) : judge(abs);
  }
  if (FILE_WRITE.has(tool)) {
    const p = str('file_path') ?? str('notebook_path');
    if (!p) return deny('no path given');
    const abs = expandPath(p, ctx.workdir, ctx);
    return abs ? writableThrough(abs, ctx) : deny('use a literal path');
  }
  if (tool === 'Bash') {
    const cmd = str('command') ?? '';
    if (input.dangerouslyDisableSandbox === true) return deny('the sandbox may not be switched off');
    return decideBash(cmd, ctx);
  }
  return deny(`${tool} is not available to Nova agents`);
}

// ---------- a free role ----------

/**
 * A free role's call (a role card with `free: true`): it works as plain Claude Code does, with no OS sandbox and none
 * of the rules above, so its shell and file tools do whatever the work needs. Only the hard stops hold: it never pushes
 * (so never force-pushes) and never merges, since Nova pushes the reviewed commit after its checks and merging is the
 * owner's. Nor does its shell ask a process for its environment, and neither its shell nor its file tools name Nova's
 * secrets.json, where a person's API key is kept, or search a folder that holds it. Nova's own tools and the connectors a run
 * was granted are judged as they are for every role. All of this catches a mistake, not a planted instruction: a free role has
 * no OS wall, so a script it runs reads what the person's user can read, and more spellings of a line will always exist.
 */
export function decideFree(tool: string, input: Record<string, unknown>, ctx: PolicyContext): Decision {
  if (tool.startsWith('mcp__')) return decide(tool, input, ctx);
  // the critic's file reads are judged as a walled role's: its copy, its screenshots and its own tool output. Nova's own
  // folder stays closed to it: its database holds the expert's report, which a second read must never see, and its mail
  // and token are there too
  if (ctx.role === 'critic' && (FILE_READ.has(tool) || FILE_SEARCH.has(tool))) return decide(tool, input, ctx);
  if (toolNamesSecrets(tool, input, ctx)) return deny(SECRETS_REASON());
  // nor does it write Nova's own code and settings: real work never needs to, and Nova runs from them
  if (FILE_WRITE.has(tool)) {
    const p = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : '';
    const abs = p ? expandPath(p, ctx.workdir, ctx) : null;
    const own = abs ? novaOwnReason(abs, ctx) : null;
    return own ? deny(own) : allow();
  }
  if (!SHELL_TOOLS.has(tool)) return allow();
  const command = typeof input.command === 'string' ? input.command : '';
  const why = freeStop(command, ctx);
  return why ? deny(why) : allow();
}

/** Why a free role's shell line is refused, or null. Its commands are read once, and whatever breaks the judging refuses the line. */
function freeStop(line: string, ctx: PolicyContext): string | null {
  try {
    const named = line.replace(/\$\{?NOVA_HOME\}?/g, ctx.novaHome ?? `${home(ctx)}/.nova`), commands = commandWords(named);
    return stopIn(commands) ?? novaOwnNamed(line, ctx) ?? secretsNamed(named, commands, ctx) ?? (ctx.role === 'critic' ? criticStop(line, commands, ctx) : null);
  } catch { return TOO_MUCH_REASON; }
}

/**
 * Why the critic's shell line is refused, beyond the hard stops every free role has. It runs no gh at all: it needs no
 * GitHub, and a read, a comment or a token from gh is no part of judging a change. And it names no part of Nova's own
 * folder (~/.nova) in any spelling, but for its own copy: the database there holds the expert's report, which a second read
 * must never see, and the mail and the token are there too. A Nova it starts in its copy gets a home and a config of
 * its own there (harness.ts criticEnv). Like the hard stops, this catches a mistake, not a planted instruction or a
 * determined script: a path that climbs out of its copy (../..) or one built at run time isn't read here.
 */
function criticStop(line: string, commands: string[][], ctx: PolicyContext): string | null {
  if (commands.some(w => w[0]?.split('/').pop() === 'gh')) return `the critic needs no GitHub: gh is not for its shell, whatever the command. Judge the change from your copy, and tell ${ownerName()} what you found in your verdict`;
  const h = home(ctx), esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const end = '(?=$|[\\s/\'"`;|&)<>:=])';
  // its own copy, however it is spelled, is the one place under ~/.nova it may name
  const own = spellings(ctx.workdir, ctx);
  const rel = own.filter(o => within(o, h) && o !== h).map(o => o.slice(h.length));
  let rest = line;
  for (const f of [...own, ...rel.flatMap(r => [`~${r}`, `$HOME${r}`, `\${HOME}${r}`])]) rest = rest.replace(new RegExp(`${esc(f)}${end}`, 'gi'), ' ');
  const nova = [...spellings(`${h}/.nova`, ctx), '~/.nova', '$HOME/.nova', '${HOME}/.nova', '.nova'].map(esc).join('|');
  return new RegExp(`(^|[\\s'"\`=:(/])(${nova})${end}`, 'i').test(rest) || new RegExp(`(${nova})${end}`, 'i').test(rest.replace(/["'`\\]/g, ''))
    ? `~/.nova is Nova's own folder (its database, mail and token), which the critic never reads or names, but for its own copy (${ctx.workdir}). Search your copy with Grep instead, and keep any app's home and config in your copy`
    : null;
}

/**
 * Why a free role's shell line is refused for naming Nova's own code and settings (its releases, live config and the
 * owner's role choices in ~/.nova), however it spells the folder: whether it reads or writes them can't be told from the
 * line, and its work never needs either. Its own worktree, under ~/.nova/worktrees, is no part of them.
 */
function novaOwnNamed(line: string, ctx: PolicyContext): string | null {
  const h = home(ctx);
  for (const p of NOVA_OWN) {
    const forms = [`${h}/${p}`, `~/${p}`, `$HOME/${p}`, '${HOME}/' + p].map(f => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (new RegExp(`(${forms.join('|')})(?=$|[\\s/'"\`;|&)<>])`).test(line)) return `${novaOwnWhy(p)}: leave it be${p === TERMS_FILE ? '' : " (Nova's code is changed in a worktree of the nova project)"}`;
  }
  return null;
}

const SECRETS = 'secrets.json';
const SECRETS_REASON = () => `Nova's ${SECRETS} holds ${ownerName()}'s keys, an API key among them: no agent reads, writes or names it, or searches a folder that holds it`;
/** A path as a Mac's disk reads it: case and the form of an accent make no difference, so every spelling of one file reads the same here. */
const sameFile = (p: string) => p.normalize('NFC').toLowerCase();
/** Nova's secrets.json in each of its homes, as sameFile reads it: ~/.nova's, and the one this Nova runs from when that is elsewhere. */
const novaSecrets = (ctx: PolicyContext) => [...new Set([`${home(ctx)}/.nova`, ...(ctx.novaHome ? [ctx.novaHome] : [])])].flatMap(n => spellings(join(n, SECRETS), ctx)).map(sameFile);

/**
 * A glob with each {a,b}, nested ones too, as a wildcard (one that holds a / as any run of folders), each [ab] as a ?, and a } with no
 * { gone, as ripgrep reads it. One walk of it, so no pattern an agent writes can make this slow.
 */
function flatGlob(glob: string): string {
  let out = '', depth = 0, slash = false;
  const lastClose = glob.lastIndexOf(']');
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '{') { if (!depth++) slash = false; }
    else if (c === '}') { if (depth && !--depth) out += slash ? '**/*' : '*'; }
    else if (depth) { if (c === '/') slash = true; }
    else if (c === '[' && i < lastClose) { i = glob.indexOf(']', i + 1); out += '?'; }
    else out += c;
  }
  return depth ? `${out}*` : out;
}

/**
 * Whether a glob takes in a path, part by part: ** any run of folders, * and ? inside a name, and {a,b} and [ab] read as
 * wildcards, so it errs on the side of yes. Each name is walked with two pointers, so no pattern an agent writes can make this slow.
 */
function globTakes(glob: string, path: string): boolean {
  const fits = (g: string, name: string) => {
    let i = 0, n = 0, star = -1, mark = 0;
    while (n < name.length) {
      if (g[i] === '?' || (i < g.length && g[i] === name[n])) { i++; n++; }
      else if (g[i] === '*') { star = i++; mark = n; }
      else if (star >= 0) { i = star + 1; n = ++mark; }
      else return false;
    }
    while (g[i] === '*') i++;
    return i === g.length;
  };
  const names = path.split('/');
  // reach[j]: the glob's parts so far can take in the path's first j names
  let reach = [true, ...names.map(() => false)];
  for (const g of flatGlob(glob).split('/')) {
    const next = reach.map(() => false);
    if (g === '**') { let any = false; reach.forEach((r, j) => { any ||= r; next[j] = any; }); }
    else names.forEach((name, j) => { next[j + 1] = reach[j] && fits(g, name); });
    reach = next;
  }
  return reach[names.length];
}

/** Whether a file tool's call reaches Nova's secrets.json: the file it names, where a link leads, or a search that takes it in. */
function toolNamesSecrets(tool: string, input: Record<string, unknown>, ctx: PolicyContext): boolean {
  const search = FILE_SEARCH.has(tool);
  if (!search && !FILE_READ.has(tool) && !FILE_WRITE.has(tool)) return false;
  const named = [input.file_path, input.notebook_path, input.path].find((p): p is string => typeof p === 'string' && !!p);
  const at = named ? expandPath(named, ctx.workdir, ctx) : search ? ctx.workdir : null;
  if (!at) return false;
  const files = novaSecrets(ctx);
  const here = [at, ...(ctx.realpath ? [ctx.realpath(at)] : [])].map(sameFile);
  if (here.some(p => files.includes(p))) return true;
  if (tool === 'Glob') {
    const full = typeof input.pattern === 'string' ? expandPath(input.pattern, at, ctx) : null;
    return !!full && files.some(f => globTakes(sameFile(full), f));
  }
  if (tool !== 'Grep') return false;
  // a search from the folder that holds it or any above (Claude's Grep reads hidden folders), with no filter or one that lets it
  // through. The real Grep splits a filter on blanks and on commas outside braces, and ripgrep reads a ! as everything else, drops
  // a \ and counts a part with a folder in it from the folder searched: so a blank filter is none, and any part may let it through
  const glob = typeof input.glob === 'string' ? sameFile(input.glob) : '';
  const parts = flatGlob(glob).replace(/\\/g, '').split(/[\s,]+/).filter(Boolean);
  const takes = (rest: string) => !parts.length || glob.includes('!') || parts.some(g => globTakes(g.includes('/') ? g.replace(/^\/+/, '') : `**/${g}`, rest));
  return files.some(f => here.some(p => within(f, p) && takes(relative(p, f))));
}

const WILDCARD = /[*?{[]/;
const GREP = new Set(['grep', 'egrep', 'fgrep']), SEARCHERS = new Set(['rg', 'ag', 'ack']);
const GREP_RECURSIVE = /^(-[A-Za-z]*[rR][A-Za-z]*|--(dereference-)?recursive|--directories=recurse)$/, COPY_RECURSIVE = /^(-[A-Za-z]*[rRa][A-Za-z]*|--recursive|--archive)$/;

/**
 * The paths a command reads whole folders from, if it does: a recursive grep (-r, or -d recurse), ripgrep and its like, a copy,
 * an archive being made, or find running something on what it finds. A search's first word is its pattern, unless -e or -f gives
 * that, and with no path it reads where it stands; a copy's last word is where it goes.
 */
function folderReads(w: string[], runsWhatItFinds: boolean): string[] {
  const name = w[0]?.split('/').pop()?.toLowerCase() ?? '', args = w.slice(1);
  const recurse = (a: string, i: number) => a === 'recurse' && /^(-[A-Za-z]*d|--directories)$/.test(args[i - 1] ?? '');
  const given = args.filter((a, i) => !a.startsWith('-') && !recurse(a, i));
  if (SEARCHERS.has(name) || (GREP.has(name) && args.some((a, i) => GREP_RECURSIVE.test(a) || recurse(a, i)))) {
    const paths = args.some(a => /^(-[A-Za-z]*[ef]|--regexp|--file)/.test(a)) ? given : given.slice(1);
    return paths.length ? paths : ['.'];
  }
  if (name === 'rsync' || name === 'ditto' || ((name === 'cp' || name === 'scp') && args.some(a => COPY_RECURSIVE.test(a)))) return given.slice(0, -1);
  const archive = name === 'zip' || (name === 'tar' && (/^[A-Za-z]*c/.test(args[0] ?? '') || args.some(a => /^(-[A-Za-z]*c|--create)/.test(a))));
  return archive || (name === 'find' && runsWhatItFinds) ? given : [];
}

/**
 * Why a free role's shell line is refused for naming Nova's secrets.json: its path in any spelling and case, from where it
 * works or a folder it goes to, a wildcard that lies on the way to Nova's folder and takes it in, or that folder beside a word
 * that fits the name ("find ~/.nova -name 'secret*'"). So does a command that reads whole folders, from Nova's folder or above,
 * and a listing fed to a command from Nova's folder: each reads the file though it never names it. A project's own secrets.json
 * stays its own. Like the hard stops, this catches a mistake, not a planted instruction or a script.
 */
function secretsNamed(named: string, commands: string[][], ctx: PolicyContext): string | null {
  const s = named.replace(/["'`\\]/g, '').replace(/\/(?:\.?\/)+/g, '/');
  // the path whatever comes before it: a variable, a script's string, or the home folder as where the line starts
  if (/(^|[^\w.-])\.nova\/secrets\.json(?![\w.-])/i.test(s)) return SECRETS_REASON();
  const files = novaSecrets(ctx), folders = files.map(f => dirname(f));
  // where its commands stand: each cd goes on from the last, and a folder it only passes through (cd ~ && cd code) reads nothing
  let here = ctx.workdir, moves = 0;
  const stands = new Set([here]);
  for (const w of commands) {
    if (w[0] === 'cd' || w[0] === 'pushd') {
      if (++moves > MAX_MOVES) return TOO_MUCH_REASON;
      const to = expandPath(w.slice(1).find(a => !a.startsWith('-')) ?? '~', here, ctx);
      // no path this long exists, so a cd there goes nowhere
      if (to && to.length <= PATH_MAX) here = to;
    } else if (w.length) stands.add(here);
  }
  const from = [...stands];
  if (/\bxargs\b|\bfor\s|\bwhile\s+read\b|\$\(|`/.test(named) && from.some(p => folders.includes(sameFile(p).replace(/\/$/, '')))) return SECRETS_REASON();
  let paths = 0;
  const at = (word: string) => {
    if ((paths += from.length) > MAX_PATHS) throw new Error('too many paths to judge');
    // an absolute word is one place from wherever it stands, and a wildcard's judged once
    return [...new Set(from.flatMap(b => expandPath(word, b, ctx) ?? []).map(sameFile))];
  };
  // words that could lead there: a prose heredoc has thousands of others
  const words = s.split(/[\s;|&()<>=]+/).filter(w => /[/~$*?{[]|^\.+$|secrets/i.test(w));
  // a wildcard counts from the literal folder before it, on the way to Nova's: /** in a doc comment is no path
  const onTheWay = (p: string) => { const lead = p.slice(0, p.lastIndexOf('/', p.search(WILDCARD))); return !!lead && folders.some(d => within(d, lead)); };
  if (words.some(w => at(w).some(p => files.some(f => f === p || (WILDCARD.test(p) && onTheWay(p) && globTakes(p, f)))))) return SECRETS_REASON();
  const fitsName = /(^|[^\w.-])secrets\.json(?![\w.-])/i.test(s) || words.some(w => { const n = sameFile(w).replace(/^(\.\/)+/, ''); return WILDCARD.test(n) && !n.includes('/') && globTakes(n, SECRETS); });
  if (fitsName && words.some(w => at(w).some(p => folders.includes(p.replace(/\/$/, ''))))) return SECRETS_REASON();
  const above = (word: string) => at(word).some(p => folders.some(d => within(d, p)));
  const runsWhatItFinds = /-exec|\bxargs\b/.test(s);
  return commands.some(w => folderReads(w, runsWhatItFinds).some(above)) ? SECRETS_REASON() : null;
}

/** A command's words past what runs it and the shell's own words before it: see commandWords. */
function pastRunners(w: string[]): string[] {
  let i = 0;
  // what eval, watch and sh -c are given is a command line, so 'o=eww; ps $o' there sets no variable
  let line = false;
  const setsVariable = (word: string) => /^\w+=/.test(word) && !(line && COMMAND_LINE.test(word));
  for (;;) {
    while (i < w.length && setsVariable(w[i])) i++;
    const name = w[i]?.split('/').pop()?.toLowerCase() ?? '';
    if (PREFIXES.has(name)) {
      const valued = PREFIX_VALUED[name] ?? '';
      i++;
      line = name === 'eval' || name === 'watch';
      // its options, with the value one takes, its variables, and a time or a count (timeout 5, nice -n 10)
      while (i < w.length && (w[i].startsWith('-') || setsVariable(w[i]) || /^\d+(\.\d+)?[smhd]?$/.test(w[i]))) i += w[i] === '-arch' || (w[i].length === 2 && w[i][0] === '-' && valued.includes(w[i][1])) ? 2 : 1;
      continue;
    }
    if (name === 'function') { i += 2; continue; }
    if (i + 2 < w.length && RUNNERS.has(name) && /^-\w*c\w*$/.test(w[i + 1])) { i += 2; line = true; continue; }
    return w.slice(i);
  }
}

/**
 * Each command of a shell line as its words, quotes taken out, past what runs it (env, xargs, sudo, sh -c, timeout) and the
 * shell's own words before it (if, then, do, {): the first word is the command that really runs, so "bash -c 'git -C x push'"
 * and "if git push; then :; fi" are git, and "grep 'git push' notes" is grep. A heredoc's body and a quoted string are text,
 * whatever they say. What the shell runs from them still counts: $( ) and `…` where they expand, a string it is told to run
 * (sh -c, eval, watch), and a heredoc piped or fed to a shell. A $NAME the line sets itself (NAME=eww, for NAME in eww) reads as
 * its value. An interpreter's code, and a line the parser gives up on (a function, zsh's short forms, an unclosed quote), are read
 * roughly: split on the shell's operators, so text can read as a command, and a refused note costs less than a missed push.
 * A line too long to read, or that breaks the reading, comes back as the one command TOO_MUCH, which the stops refuse.
 */
function commandWords(line: string): string[][] {
  const commands: string[][] = [];
  if (line.length > MAX_LINE) return [[TOO_MUCH]];
  try { readCommands(line, commands, { expandable: MAX_EXPANDED, vars: new Map() }, 0); } catch { return [[TOO_MUCH]]; }
  return commands;
}

/**
 * Adds a line's commands to `commands`; a depth past MAX_DEPTH reads it roughly. What it sets and what its $NAMEs have made so far
 * go with it into the strings and substitutions it holds, so the limit counts the whole line and a $( ) reads what the line set.
 */
function readCommands(line: string, commands: string[][], shared: { expandable: number; vars: Map<string, string[]> }, depth: number): void {
  let read: ParsedShell | null = null;
  if (depth <= MAX_DEPTH) {
    // too deep for the parser is no way past the stops
    try { read = parseShell(line); } catch { read = null; }
    if (read?.error) read = null;
  }
  const segments: Pick<Segment, 'words' | 'heredocs' | 'joined'>[] = read?.segments ?? line.replace(/["'\\]/g, '').split(/[;&|()\n`]+|\$\(/).map(command => ({ words: command.trim().split(/\s+/).filter(Boolean) }));
  const { vars } = shared;
  const set = (name: string, value: string) => { const had = vars.get(name); if (had) had.push(value); else vars.set(name, [value]); };
  for (const { words } of segments) {
    if (words[0] === 'for' && words[2] === 'in') for (let i = 3; i < words.length; i++) set(words[1], words[i]);
    // NAME=value sets a name before a command or after what declares one: elsewhere it is an argument, as in eval 'o=eww; ps $o'
    for (const word of words) {
      const assigned = /^([A-Za-z_]\w*)=(.*)$/s.exec(word);
      if (assigned) set(assigned[1], assigned[2]);
      else if (!SHELL_WORDS.has(word) && !DECLARES.has(words[0])) break;
    }
  }
  const expand = (word: string): string[] => {
    const name = word.includes('$') ? /\$\{?([A-Za-z_]\w*)\}?/.exec(word) : null, values = name ? vars.get(name[1]) : undefined;
    if (!values) return [word];
    const parts: string[] = [];
    for (const value of values) {
      const text = word.replace(name![0], () => value);
      if ((shared.expandable -= text.length + 1) < 0) throw new Error('a line that expands past what is read');
      for (const part of text.split(/\s+/)) if (part) parts.push(part);
    }
    return parts;
  };
  let fed: string[] = [], printed = false;
  for (const { words, heredocs, joined } of segments) {
    const w = pastRunners(words.flatMap(expand));
    if (!read) { commands.push(w); continue; }
    // one word that holds a whole command line: what sh -c, eval or watch were given
    if (COMMAND_LINE.test(w[0] ?? '')) { readCommands(w.join(' '), commands, shared, depth + 1); continue; }
    commands.push(w);
    const name = w[0]?.split('/').pop()?.toLowerCase() ?? '';
    // a shell running what a substitution prints (eval "$(cat <<EOF …)", bash <(…)): only the substitution's own text can say what
    if (!printed && w[0] && (hasSubstitution(w[0]) || (RUNNERS.has(name) && w.some(hasSubstitution)))) {
      printed = true;
      for (const body of read.substitutions) readCommands(body, commands, shared, Infinity);
    }
    // what it is fed: its own heredocs and those of what pipes into it, each read once
    if (!joined?.includes('|')) fed = [];
    for (const h of heredocs ?? []) fed.push(h.body);
    if (RUNNERS.has(name) || INTERPRETERS.has(name)) {
      for (const body of fed) readCommands(body, commands, shared, RUNNERS.has(name) ? depth + 1 : Infinity);
      fed = [];
    }
    if (INTERPRETERS.has(name)) readCommands(w.join(' '), commands, shared, Infinity);
  }
  for (const body of read?.substitutions ?? []) readCommands(body, commands, shared, depth + 1);
}

// how far a line is read, so that no line an agent writes can make the judging slow, with Nova's whole process waiting on it. Past
// the first four it is refused, for no model's turn writes that much and no script needs it to: MAX_EXPANDED counts the characters
// a line's $NAMEs make, MAX_PATHS the places its words are looked up. Past MAX_DEPTH strings inside strings, it is read roughly, as
// it is past the parser's own limits. Past PATH_MAX no folder exists
const MAX_LINE = 1_000_000, MAX_EXPANDED = 256_000, MAX_MOVES = 64, MAX_PATHS = 1_000_000, MAX_DEPTH = 8, PATH_MAX = 1024;
/** What makes one word a command line, not one command's name or value. */
const COMMAND_LINE = /[\s;&|()<>`]/;
/** What stands for a line's commands when it is past those limits. */
const TOO_MUCH = '\u0000too much';
const TOO_MUCH_REASON = "Nova's stops can't read a line this long or this tangled, so it didn't run: write it more plainly, or put its commands in a script in your worktree";

// the shell's own words before a command, and what runs the rest of a command line as a command of its own (sudo git push, env
// X=1 git push, xargs git push, watch git status, arch -arm64 git push, stdbuf -o0 git push)
const SHELL_WORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{']);
const PREFIXES = new Set(['env', 'command', 'exec', 'nohup', 'time', 'xargs', 'sudo', 'nice', 'caffeinate', 'timeout', 'watch', 'eval', 'arch', 'stdbuf', ...SHELL_WORDS]);
// which of their one-letter options take the next word as their value
const PREFIX_VALUED: Record<string, string> = { sudo: 'ugpChTr', xargs: 'IJLPnsE', env: 'uCP', nice: 'n', timeout: 'sk', watch: 'n', arch: 'de', stdbuf: 'ioe' };
const RUNNERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'source', '.']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'ruby', 'perl', 'php', 'bun', 'deno', 'awk', 'gawk']);
const DECLARES = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
// git's and gh's options that take the next word as their value
const VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '-R', '--repo', '--hostname']);
// ps's options that take a value, in the rest of their word or the next one: with a dash, and in the old style with none, where u and g are plain flags
const PS_DASHED = new Set([...'oOptUuGgMN']), PS_BARE = new Set([...'oOptU']);

/**
 * Whether ps's words ask for processes' environments: E in a word with a dash (-E, -wwE, -Ep 1), or e in one without (eww,
 * auxe). macOS shows them for any process of the same user, the claude program's among them, whatever its scrub keeps out
 * of a shell's own environment. Lowercase -e is only "all processes".
 */
function psAsksEnvironment(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const dashed = args[i].startsWith('-'), letters = args[i].slice(dashed ? 1 : 0);
    if (!dashed && !/^[A-Za-z]+$/.test(letters)) continue;
    const valued = dashed ? PS_DASHED : PS_BARE;
    for (let n = 0; n < letters.length && /[A-Za-z]/.test(letters[n]); n++) {
      if (letters[n] === 'E' || (!dashed && letters[n] === 'e')) return true;
      if (valued.has(letters[n])) { if (n === letters.length - 1) i++; break; }
    }
  }
  return false;
}

/**
 * Why a free role's shell line is refused: it pushes, merges a pull request or branches on GitHub, or asks ps for a process's
 * environment; null for anything else. Each command in the line is read by its words, quotes taken out, past what runs it
 * (env, xargs, sudo, sh -c), so "bash -c 'git -C x push --force'" is a push and "grep 'git push' notes" or "git stash push"
 * isn't. It catches a mistake, not a planted instruction or a determined script: a free role has no OS wall, so a script it
 * runs reads what the person's user can read, and nothing else stops it.
 */
export function hardStop(line: string): string | null {
  return stopIn(commandWords(line));
}

function stopIn(commands: string[][]): string | null {
  for (const w of commands) {
    if (w[0] === TOO_MUCH) return TOO_MUCH_REASON;
    // a Mac's disk ignores case, so PS and GIT find the same programs
    const name = w[0]?.split('/').pop()?.toLowerCase();
    if (name === 'ps' && psAsksEnvironment(w.slice(1))) return `a process's environment is off limits: the claude program's holds ${ownerName()}'s API key on an API-key account. ps shows a process without it (ps -p <pid> -o command=)`;
    if (name !== 'git' && name !== 'gh') continue;
    const verbs: string[] = [];
    for (let i = 1; i < w.length; i++) {
      if (!w[i].startsWith('-')) verbs.push(w[i]);
      else if (VALUED.has(w[i])) i++;
    }
    if (name === 'git' && verbs[0] === 'push') return 'agents never push: Nova pushes the reviewed commit after its checks';
    if (name === 'gh' && ((verbs[0] === 'pr' && verbs[1] === 'merge') || (verbs[0] === 'api' && verbs.some(v => /\/merges?\b/.test(v)))))
      return `merging is ${ownerName()}'s: Nova merges on their word`;
  }
  return null;
}

// ---------- shell ----------

const DENY_COMMANDS: Record<string, string> = {
  sudo: 'sudo is blocked', su: 'su is blocked', doas: 'doas is blocked',
  osascript: 'AppleScript is blocked', launchctl: 'launchd changes are blocked', tccutil: 'privacy settings are blocked',
  csrutil: 'system security settings are blocked', spctl: 'system security settings are blocked', systemsetup: 'system settings are blocked',
  networksetup: 'network settings are blocked', pmset: 'power settings are blocked', dscl: 'directory services are blocked',
  fdesetup: 'disk encryption settings are blocked', security: 'the keychain is off limits', open: 'opening apps and URLs is blocked',
  pkill: 'killing processes by name is blocked', killall: 'killing processes by name is blocked', shutdown: 'blocked', reboot: 'blocked',
  printenv: 'dumping the environment is blocked', crontab: 'scheduled jobs are blocked', at: 'scheduled jobs are blocked',
};

const READ_ONLY_COMMANDS = new Set(['[[', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'fd', 'tree', 'file', 'stat', 'du', 'df', 'pwd', 'echo', 'printf', 'date', 'which', 'type', 'whereis', 'basename', 'dirname', 'realpath', 'readlink', 'sort', 'uniq', 'cut', 'tr', 'column', 'nl', 'diff', 'cmp', 'comm', 'jq', 'yq', 'xxd', 'hexdump', 'od', 'strings', 'base64', 'shasum', 'sha256sum', 'sha1sum', 'md5', 'md5sum', 'true', 'false', 'test', '[', 'sleep', 'ps', 'uptime', 'uname', 'sw_vers', 'whoami', 'id', 'hostname', 'lsof', 'netstat', 'dig', 'nslookup', 'host', 'ping', 'less', 'more', 'cd', 'paste', 'fold', 'fmt', 'expand', 'rev', 'seq', 'tac', 'look', 'cal', 'xcode-select', 'man', 'apropos', 'awk', 'sed', 'find', 'git', 'gh', 'curl', 'wget', 'xargs', 'env', 'time', 'timeout', 'nice', 'command', 'tee']);

// agents' shells have no GitHub login (src/sandbox.ts keeps the keychain, gh's folder and SSH out of them): Nova reads
// GitHub for them, and carries out a write once the owner approves it
const githubTool = () => `Nova's github tool (mcp__nova__github), which runs gh for you outside the sandbox and turns writes into approvals for ${ownerName()}`;
const ghViaTool = () => `gh has no GitHub login here: use ${githubTool()}`;
const noCredentials = () => `git's credential helpers hold ${ownerName()}'s GitHub login, which no agent reads or stores; read GitHub through ${githubTool()}`;

const CLOUD_TOOLS = new Set(['az', 'aws', 'gcloud', 'gsutil', 'bq', 'kubectl', 'helm', 'terraform', 'tofu', 'pulumi', 'doctl', 'fly', 'flyctl', 'vercel', 'netlify', 'heroku', 'firebase', 'supabase', 'railway', 'wrangler', 'eb', 'sam', 'cdk', 'serverless', 'sls', 'ansible', 'ansible-playbook', 'ibmcloud', 'oci', 'linode-cli', 'hcloud', 'render']);
const READ_VERBS = new Set(['list', 'ls', 'show', 'get', 'describe', 'logs', 'log', 'tail', 'query', 'status', 'version', '--version', 'whoami', 'view', 'inspect', 'top', 'explain', 'info', 'plan', 'validate', 'output', 'providers', 'graph', 'api-resources', 'cluster-info', 'current-context', 'get-contexts', 'help', '--help', 'search', 'history']);
const WRITE_VERBS = new Set(['create', 'delete', 'remove', 'rm', 'update', 'set', 'unset', 'start', 'stop', 'restart', 'deallocate', 'deploy', 'scale', 'apply', 'destroy', 'add', 'purge', 'reset', 'import', 'upload', 'assign', 'invoke', 'run', 'exec', 'execute', 'attach', 'detach', 'resize', 'enable', 'disable', 'rotate', 'renew', 'regenerate', 'swap', 'publish', 'push', 'login', 'logout', 'replace', 'patch', 'edit', 'cordon', 'uncordon', 'drain', 'taint', 'untaint', 'rollout', 'cp', 'mv', 'sync', 'install', 'uninstall', 'upgrade', 'rollback', 'promote', 'release', 'redeploy', 'up', 'down', 'kill', 'label', 'annotate', 'expose', 'autoscale', 'certificate', 'secrets', 'force-unlock', 'refresh', 'init', 'link', 'unlink', 'open', 'ssh', 'connect', 'port-forward', 'proxy', 'grant', 'revoke']);

// options whose value is data (a header, a body, a login, an output file), never where the request goes: a variable there is fine
const DATA_OPTIONS = new Set(['-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json', '-u', '--user', '-A', '--user-agent', '-b', '--cookie', '-c', '--cookie-jar', '-F', '--form', '-o', '--output', '-O', '--output-document', '-X', '--request', '-w', '--write-out', '-m', '--max-time', '--connect-timeout', '-T', '--upload-file', '--post-data', '--password']);

// commands that can open a connection to a port they name; a container reaches this Mac's ports through host.docker.internal
const PORT_COMMANDS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'xhs', 'nc', 'ncat', 'netcat', 'telnet', 'socat', 'openssl', 'docker', 'podman']);

/**
 * Whether a network command would reach this port on any host: a URL, httpie's ":4747/path", a Host header, curl's
 * --connect-to, socat's TCP:host:4747, or nc and telnet's separate port argument. Keyed on the port, because 127.0.0.1,
 * localhost, [::1], 0.0.0.0 and 127.1 all reach the same server.
 */
function reachesPort(cmd: string, args: string[], port: number): boolean {
  const hostPort = new RegExp(`(?:^|[\\w.\\]-]):0*${port}(?![0-9])`);
  if (args.some(a => hostPort.test(a))) return true;
  return ['nc', 'ncat', 'netcat', 'telnet'].includes(cmd) && args.some(a => /^0*\d+$/.test(a) && Number(a) === port);
}

function cloudDecision(tool: string, args: string[]): Decision {
  // the subcommand is the words before the first option; later words are option values like names or formats
  const firstFlag = args.findIndex(a => a.startsWith('-'));
  const words = (firstFlag < 0 ? args : args.slice(0, firstFlag)).filter(a => !a.startsWith('-'));
  const lower = words.map(w => w.toLowerCase());
  if (tool === 'aws') {
    const [service, op = ''] = lower;
    if (service === 's3' && (op === 'ls')) return allow('cloud read');
    if (service === 'sts' && op === 'get-caller-identity') return allow('cloud read');
    if (service === 'logs' && (op === 'tail' || op === 'filter-log-events')) return allow('cloud read');
    if (/^(describe|list|get|head|batch-get)-/.test(op) || op === 'help') return allow('cloud read');
    return ask(`cloud change: aws ${service ?? ''} ${op}`.trim());
  }
  if (lower.length === 0 && args.some(a => a === '--version' || a === '--help' || a === '-h')) return allow('cloud read');
  if (lower.some(w => WRITE_VERBS.has(w) || /^(create|delete|update|set|start|stop|restart|deploy|remove|put|attach|detach|run|invoke|purge|reset)-/.test(w))) {
    return ask(`cloud change: ${tool} ${words.slice(0, 4).join(' ')}`);
  }
  if (tool === 'terraform' || tool === 'tofu') {
    if (lower[0] === 'state' && ['list', 'show'].includes(lower[1] ?? '')) return allow('cloud read');
    if (lower[0] === 'fmt' && args.includes('-check')) return allow('cloud read');
  }
  if (tool === 'kubectl' && lower[0] === 'config' && ['view', 'get-contexts', 'current-context'].includes(lower[1] ?? '')) return allow('cloud read');
  if (lower.some(w => READ_VERBS.has(w) || /^(list|show|get|describe)-/.test(w))) return allow('cloud read');
  return ask(`unrecognised cloud command: ${tool} ${words.slice(0, 4).join(' ')}`);
}

// ---------- GitHub: the gh commands Nova's github tool runs for agents ----------

/** gh's reads, by command group. The rest of a group is a write, which asks the owner. */
const GH_READ: Record<string, Set<string>> = {
  pr: new Set(['view', 'list', 'checks', 'diff', 'status']),
  issue: new Set(['view', 'list', 'status']),
  run: new Set(['view', 'list']),
  workflow: new Set(['view', 'list']),
  repo: new Set(['view', 'list']),
  release: new Set(['view', 'list']),
  label: new Set(['list']),
  search: new Set(['code', 'issues', 'prs', 'repos', 'commits']),
  cache: new Set(['list']),
  gist: new Set(['view', 'list']),
  ruleset: new Set(['list', 'view', 'check']),
  org: new Set(['list']),
  project: new Set(['list', 'view', 'field-list', 'item-list']),
};
/** gh's own commands without subcommands. */
const GH_SINGLE = new Set(['api', 'status', 'version', 'help']);

const KEYS = 'GitHub secrets and keys are off limits';
const EXTENSIONS = 'gh extensions are programs, and would run outside the sandbox';
// groups never run. A group gh doesn't ship itself (an extension, an alias) is refused as well: an extension is a program
// and an alias can be a shell command, either of which would run outside the sandbox with the owner's GitHub login
const ghRefusedGroups = (): Record<string, string> => ({
  secret: KEYS, variable: KEYS, 'ssh-key': KEYS, 'gpg-key': KEYS,
  extension: EXTENSIONS, extensions: EXTENSIONS, ext: EXTENSIONS,
  alias: 'gh aliases can be shell commands, which would run outside the sandbox',
  config: `gh's settings are ${ownerName()}'s`,
  browse: 'opening a browser is blocked',
  codespace: 'codespaces are off limits', cs: 'codespaces are off limits',
  attestation: 'gh attestation reads and writes files on this Mac', at: 'gh attestation reads and writes files on this Mac',
});
// the short names gh gives some subcommands, so `gh pr co` is judged as `gh pr checkout`
const GH_SUB_ALIAS: Record<string, string> = { ls: 'list', new: 'create', co: 'checkout', rm: 'delete', remove: 'delete' };
const CI_WAIT = "waiting on CI blocks the turn; the project's git watcher follows CI";
const ghRefusedSubs = (): Record<string, string> => ({
  'pr merge': `merging is blocked; ${ownerName()} merges`,
  'pr create': 'Nova opens the PR itself after the gates',
  'pr checkout': 'stay on your job branch: gh pr checkout makes or moves a local branch and switches to it',
  'repo clone': 'gh repo clone writes files on this Mac',
  'repo fork': `gh repo fork can clone onto this Mac; forks are ${ownerName()}'s to make`,
  'repo sync': `gh repo sync moves local branches, ${ownerName()}'s included`,
  'repo delete': 'deleting repositories is blocked',
  'repo set-default': "gh repo set-default changes a checkout's git config",
  'repo deploy-key': KEYS,
  'run download': 'gh run download writes files on this Mac; read logs with gh run view --log',
  'run watch': CI_WAIT,
  'release download': 'gh release download writes files on this Mac',
  'release upload': 'gh release upload sends files from this Mac',
  'release verify-asset': 'gh release verify-asset reads a file on this Mac',
  'gist create': 'gh gist create sends files from this Mac',
  'gist edit': 'gh gist edit reads files on this Mac or opens an editor',
  'gist clone': 'gh gist clone writes files on this Mac',
});
/**
 * Options that make gh read or write a file on this Mac, work on a git checkout here, or start a program here, refused in
 * every gh command: one list, by long name. A short letter is judged as the long option it stands for in that command
 * (gh 2.102's man pages): `-e` is --editor in gh pr comment but --exclude in gh pr diff.
 */
const GH_LOCAL: Record<string, 'reads' | 'writes' | 'checkout' | 'editor' | 'browser'> = {
  '--attach': 'reads', '--recover': 'reads', '--body-file': 'reads', '--notes-file': 'reads', '--template-file': 'reads', '--input': 'reads',
  '--env-file': 'reads', '--add': 'reads', '--from-file': 'reads',
  '--output': 'writes', '--dir': 'writes', '--clone': 'writes', '--checkout': 'writes', '--worktree': 'writes',
  // a checkout here, where gh runs git: gh repo create --source names one, adds a remote to its git config (--remote) and
  // pushes from it (--push); gh repo fork --remote and --remote-name change one's remotes; gh release create
  // --notes-from-tag reads a tag from one. That repository's own config can make the git gh runs there start its programs
  '--source': 'checkout', '--remote': 'checkout', '--remote-name': 'checkout', '--push': 'checkout', '--notes-from-tag': 'checkout',
  '--editor': 'editor', '--web': 'browser',
};

/** The GH_LOCAL option this one is in this command (`pr diff`, `api`, `status`…), or null: short letters as gh 2.102 defines them. */
function localOption(name: string, cmd: string): string | null {
  switch (name) {
    case '-e': return ['pr diff', 'status', 'run list'].includes(cmd) ? null : '--editor'; // there it's --exclude or --event
    case '-o': return ['status', 'ruleset list', 'ruleset view'].includes(cmd) ? null : '--output'; // there --org
    case '-O': return ['cache list', 'release list'].includes(cmd) ? null : '--output'; // there --order
    case '-D': return '--dir';
    case '-w': return cmd === 'run list' ? null : '--web'; // there --workflow
    // there --field, whose key=@file is refused on its own; in gh release create and edit, --notes-file
    case '-F': return cmd === 'api' || cmd === 'workflow run' ? null : cmd.startsWith('release ') ? '--notes-file' : '--body-file';
    case '-c': return cmd === 'repo create' ? '--clone' : cmd === 'issue develop' ? '--checkout' : null; // elsewhere --comment(s), --commit…
    // elsewhere --state, --status or --squash; gh repo sync's -s is a GitHub repository, and that command is refused whole
    case '-s': return cmd === 'repo create' ? '--source' : null;
    case '-r': return cmd === 'repo create' ? '--remote' : null; // elsewhere --reason, --ref, --rebase, --reviewer, --raw…
    case '-a': return cmd === 'gist edit' ? '--add' : null; // elsewhere --assignee, --all, --approve, --active…
    case '-f': return cmd === 'secret set' || cmd === 'variable set' ? '--env-file' : null; // elsewhere --force, --fill, --raw-field…
    case '--source': return cmd === 'repo list' ? null : name; // there a filter: only repositories that aren't forks
  }
  return GH_LOCAL[name] ? name : null;
}

function localReason(name: string, long: string): string {
  const as = name === long ? name : `${name} (${long})`;
  switch (GH_LOCAL[long]) {
    case 'reads': return `${as} reads a file on this Mac; put the text in the command (--body, -f key=value) instead`;
    case 'writes': return `${as} writes files on this Mac`;
    case 'checkout': return `${as} works on a git checkout on this Mac, where git would run that repository's own settings outside the sandbox; Nova's gh works on GitHub only`;
    case 'editor': return `${as} starts an editor on this Mac; put the text in --body instead`;
    default: return 'opening a browser is blocked';
  }
}

// options whose value is text (a body, a title, a query): a URL there is just text
const GH_TEXT_OPTIONS = new Set(['-b', '--body', '-t', '--title', '-n', '--notes', '-m', '--message', '-d', '--description', '--homepage', '-S', '--search', '-q', '--jq', '--template', '-f', '--raw-field', '-F', '--field', '-H', '--header']);
// text options that take a value in every gh 2.102 command that has them: gh reads the next word as that value whatever
// it looks like, so a body of '- a list item' is a body, not an option
const GH_ALWAYS_VALUED = new Set(['-b', '--body', '--title', '--notes', '--description', '--homepage', '-S', '--search', '-q', '--jq', '--raw-field', '-F', '--field', '-H', '--header']);
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'api.github.com']);
/**
 * A repository as GitHub names it, owner/name, and nothing else: the owner letters, digits and hyphens (not first), the
 * name letters, digits, '.', '_' and '-' (not . or ..). gh reads [HOST/]OWNER/REPO, a URL or git@HOST:OWNER/REPO as a
 * repository on that host, so a host, a scheme, '@' or ':' never gets through.
 */
export const GH_REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9._-]+$/;
export const GITHUB_ONLY = 'github.com only: write the repository as owner/name';

// The commands that name a repository in an operand (gh 2.102's man pages), which gh reads as [HOST/]OWNER/REPO or a git
// URL and goes to that host: which operands are repositories (the first on, or the second on), and the options each
// command has that take a value, so their values aren't read as operands. An option missing here only refuses more.
const GH_REPO_OPERANDS: Record<string, { from: number; valued: string[] }> = {
  'repo view': { from: 0, valued: ['-b', '--branch', '-q', '--jq', '--json', '-t', '--template'] },
  'repo edit': { from: 0, valued: ['--add-topic', '--default-branch', '-d', '--description', '-h', '--homepage', '--remove-topic', '--squash-merge-commit-message', '--visibility'] },
  'repo archive': { from: 0, valued: [] },
  'repo unarchive': { from: 0, valued: [] },
  'repo create': { from: 0, valued: ['-d', '--description', '-g', '--gitignore', '-h', '--homepage', '-l', '--license', '-r', '--remote', '-s', '--source', '-t', '--team', '-p', '--template'] },
  'label clone': { from: 0, valued: ['-R', '--repo'] },
  'issue transfer': { from: 1, valued: ['-R', '--repo'] },
};
// options whose value is a repository, besides -R/--repo in every command
const GH_REPO_OPTIONS: Record<string, string[]> = { 'repo create': ['-p', '--template'], 'issue develop': ['--branch-repo'] };

// The short options whose value gh reads from the same word (-Rowner/name, -L5, -X=GET). Checked against gh 2.102: each
// takes a value in every command that has it, so pflag can read such a word no other way. A later gh that gives another
// letter a value, or makes one of these a flag, needs this list checked again.
const GH_VALUE_LETTERS = new Set(['R', 'L', 'X', 'F']);

/** A word gh may read as several options (pflag reads -iX=PUT as -i, then -X PUT): every reader of gh's arguments refuses it. */
class Unreadable extends Error {}

/**
 * One option as gh reads it: its name, and its value when it is written into the same word (--repo=x, -Rx, -X=GET).
 * Null for a word that isn't an option. Any other short-option word longer than two characters throws Unreadable, as does
 * a value of letters only (-XPUT reads like a bundle), so no option hides behind another.
 */
function ghOption(word: string): { name: string; inline?: string } | null {
  if (!word.startsWith('-') || word === '-' || word === '--' || /^-\d/.test(word)) return null;
  if (word.startsWith('--')) { const i = word.indexOf('='); return i < 0 ? { name: word } : { name: word.slice(0, i), inline: word.slice(i + 1) }; }
  if (word.length === 2) return { name: word };
  const rest = word.slice(2);
  if (!GH_VALUE_LETTERS.has(word[1]) || /^[A-Za-z]+$/.test(rest)) throw new Unreadable(`write each option on its own, like -X PUT: one at a time, each value its own word (not ${word}, which gh may read as several options)`);
  // pflag: -X=v is -X v, and so is -Xv; a lone '=' is the value itself
  return { name: word.slice(0, 2), inline: rest.length > 1 && rest[0] === '=' ? rest.slice(1) : rest };
}

/** gh's verdict for these words, or a refusal when one of them is a bundle of short options. */
function unbundled(judge: () => Decision): Decision {
  try { return judge(); } catch (e) { if (e instanceof Unreadable) return deny(e.message); throw e; }
}

const readying = () => `marking a pull request ready for review is ${ownerName()}'s alone: they say "ready" and its number, or press Ready`;

/**
 * Whether gh pr ready with these words turns the pull request into a draft: --undo, or --undo=true as pflag reads a
 * boolean, the last one written winning, before any `--` (after it, --undo is a pull request's name, not the option).
 */
function readyUndone(args: string[]): boolean {
  let undo = false;
  for (let i = 2; i < args.length; i++) {
    const w = args[i];
    if (w === '--') break;
    if (w === '-R' || w === '--repo') { i++; continue; }
    const m = /^--undo(?:=(.*))?$/.exec(w);
    if (m) undo = m[1] === undefined || ['1', 't', 'T', 'true', 'TRUE', 'True'].includes(m[1]);
  }
  return undo;
}

/** gh's command group and subcommand, the subcommand under its full name. */
function ghCommand(args: string[]): { group: string; sub: string } {
  const group = args[0] ?? '', raw = GH_SINGLE.has(group) ? '' : args[1] ?? '';
  return { group, sub: GH_SUB_ALIAS[raw] ?? raw };
}

/** Why these gh arguments are refused for every role, or null. */
function ghRefused(args: string[]): string | null {
  if (args.some(a => a.includes('\0'))) return 'no NUL characters in arguments';
  const { group, sub } = ghCommand(args);
  if (group === 'gh') return "leave out 'gh': args start with gh's command (pr, issue, run, api…)";
  if (group.startsWith('-')) return ['--version', '--help', '-h'].includes(group) && args.length === 1 ? null : "write gh's command first (pr, issue, run, api…), then its options";
  const groupRefused = ghRefusedGroups()[group];
  if (groupRefused) return groupRefused;
  if (group === 'auth') { if (sub !== 'status') return `GitHub sign-in is managed by ${ownerName()}`; }
  else if (!GH_READ[group] && !GH_SINGLE.has(group)) return `gh ${group} is not one of gh's own commands; extensions and aliases would run outside the sandbox`;
  // `gh pr -R x merge 1` is gh pr merge: the subcommand comes right after its group, so it is read for what it is
  if (sub.startsWith('-') && sub !== '--help' && sub !== '-h') return `write the subcommand right after ${group}: gh ${group} <subcommand> [options]`;
  const subRefused = ghRefusedSubs()[`${group} ${sub}`];
  if (subRefused) return subRefused;
  // turning a pull request into a draft (--undo) asks the owner as any write does; marking one ready is theirs alone
  if (group === 'pr' && sub === 'ready' && !readyUndone(args)) return readying();
  if (group === 'pr' && sub === 'checks' && args.some(a => a === '--watch' || a.startsWith('--watch='))) return CI_WAIT;
  const cmd = `${group} ${sub}`.trim();
  // every word is read as an option, but the value of an option that always takes one, until a `--` that no option
  // before it can take as its value
  let ended = false;
  for (let i = 1; i < args.length; i++) {
    const w = args[i];
    if (w === '--' && !args[i - 1].startsWith('-')) ended = true;
    const o = ended ? null : ghOption(w);
    if (!o) {
      // a URL gh would follow: github.com only, and gh api takes a path
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w) && !GH_TEXT_OPTIONS.has(args[i - 1] ?? '')) {
        if (group === 'api') return 'give gh api a path (repos/owner/name/…), not a URL';
        let host = '';
        try { host = new URL(w).hostname.toLowerCase(); } catch { /* unreadable */ }
        if (!GITHUB_HOSTS.has(host)) return `github.com only: ${host || w} is another host`;
      }
      continue;
    }
    const { name } = o, value = o.inline ?? args[i + 1] ?? '';
    const local = localOption(name, cmd);
    if (local) return localReason(name, local);
    if (name === '--hostname' || (group === 'auth' && name === '-h')) { if (value !== 'github.com') return 'github.com only: leave out --hostname, or give github.com'; }
    if ((name === '-R' || name === '--repo' || GH_REPO_OPTIONS[cmd]?.includes(name)) && !GH_REPO.test(value)) return `${GITHUB_ONLY}, not ${value || 'nothing'} (${name})`;
    // a field of gh api and gh workflow run: gh reads key=@file from this Mac
    if ((name === '-F' || name === '--field') && /^[^=]*=@/.test(value)) return 'key=@file reads a file on this Mac; write the value itself';
    if ((name === '-q' || name === '--jq') && /\$ENV|\benv\b/.test(value)) return "jq's env reads Nova's environment";
    if (group === 'api' && name === '--verbose') return 'gh api --verbose prints the request with its headers';
    if (group === 'auth' && (name === '--show-token' || name === '-t')) return `GitHub sign-in is managed by ${ownerName()}: no tokens`;
    // its value, judged above, is no option of gh's
    if (o.inline === undefined && GH_ALWAYS_VALUED.has(name)) i++;
  }
  if (group === 'release' && sub === 'create') {
    // every word after the tag is a file to attach, from this Mac
    const assets = operands(args.slice(2), ['-t', '--title', '-n', '--notes', '-F', '--notes-file', '--target', '--notes-start-tag', '--discussion-category', '-R', '--repo']);
    if (assets.length > 1) return 'release assets are files on this Mac; create the release without them';
  }
  const named = GH_REPO_OPERANDS[cmd];
  if (named) for (const r of ghOperands(args, 2, named.valued).slice(named.from)) if (!GH_REPO.test(r)) return `${GITHUB_ONLY}, not ${r}`;
  return null;
}

/**
 * The words gh reads as a command's operands, from `start`: neither options nor the values of the options named or of
 * those that always take one, and every word after a `--` that no option takes as its value.
 */
function ghOperands(args: string[], start: number, valued: string[]): string[] {
  const out: string[] = [];
  for (let i = start; i < args.length; i++) {
    const w = args[i];
    if (w === '--') return [...out, ...args.slice(i + 1)];
    const o = ghOption(w);
    if (!o) out.push(w);
    else if (o.inline === undefined && (valued.includes(o.name) || GH_ALWAYS_VALUED.has(o.name))) i++;
  }
  return out;
}

// gh api's options (gh 2.102), each with whether it takes a value; gh runs with no other, and Nova reads none
const GH_API_OPTIONS: Record<string, boolean> = {
  '-X': true, '--method': true, '-F': true, '--field': true, '-f': true, '--raw-field': true, '-H': true, '--header': true, '--input': true,
  '-q': true, '--jq': true, '-t': true, '--template': true, '--hostname': true, '--cache': true, '-p': true, '--preview': true,
  '-i': false, '--include': false, '--paginate': false, '--slurp': false, '--silent': false, '--verbose': false, '--allow-escape-sequences': false,
  '-h': false, '--help': false,
};

/**
 * One -f or -F field of a gh api request: its key and value (gh splits at the first '='), whether gh fills placeholders
 * in its value (-F, gh's magicFieldValue; never -f), and where that value starts: in args[at], from character `from`
 * (-1 when it has no '=' and so no value).
 */
interface ApiField { key: string; value: string; magic: boolean; at: number; from: number }
/** A gh api request as gh reads its arguments: the endpoint and its index, every method it may use (-X, or a method-override header), its fields. */
interface ApiRequest { endpoint: string; endpointAt: number; methods: string[]; methodGiven: boolean; override: boolean; input: boolean; fields: ApiField[] }

// gh's own request headers, which go-gh reads and never sends: X-GH-CACHE-DIR and X-GH-CACHE-TTL turn on a cache that
// makes the folder the header names and writes the answer there (go-gh 2.16.1 pkg/api/cache.go). Matched without regard
// to case, as Go's headers are
const GH_HEADER = /^\s*x-gh-/i;

/** gh api's arguments read the way gh reads them, each option taking its value where gh would; or why they can't be read. */
function ghApiRequest(args: string[]): ApiRequest | string {
  const r: Omit<ApiRequest, 'endpoint' | 'endpointAt'> & { endpoint?: string; endpointAt?: number } = { methods: [], methodGiven: false, override: false, input: false, fields: [] };
  let ended = false;
  for (let i = 1; i < args.length; i++) {
    const w = args[i];
    if (!ended && w === '--') { ended = true; continue; }
    const o = ended ? null : ghOption(w);
    if (!o) { if (r.endpoint !== undefined) return 'gh api takes one endpoint'; r.endpoint = w; r.endpointAt = i; continue; }
    const takes = GH_API_OPTIONS[o.name];
    if (takes === undefined) return `gh api has no option ${o.name}`;
    // the value, and where it is: inside this word (--field=k=v, -Fk=v), or the next word
    let value = o.inline ?? '', at = i, from = w.length - value.length;
    // an option that takes a value takes the next word, whatever it is (--jq -- is a jq program of '--')
    if (takes && o.inline === undefined) { if (i + 1 >= args.length) return `${o.name} needs a value`; value = args[++i]; at = i; from = 0; }
    if (o.name === '-X' || o.name === '--method') { r.methods.push(value.trim().toUpperCase()); r.methodGiven = true; }
    else if (['-f', '--raw-field', '-F', '--field'].includes(o.name)) {
      const eq = value.indexOf('='), magic = o.name === '-F' || o.name === '--field';
      r.fields.push(eq < 0 ? { key: value, value: '', magic, at, from: -1 } : { key: value.slice(0, eq), value: value.slice(eq + 1), magic, at, from: from + eq + 1 });
    } else if (o.name === '-H' || o.name === '--header') {
      if (GH_HEADER.test(value)) return "X-GH- headers are gh's own, never GitHub's: with X-GH-CACHE-DIR, Nova's gh would make folders and write files on this Mac wherever it says. Leave them out; --cache keeps gh's cache in Nova's own folder";
      const m = /^\s*x-(?:http-)?method(?:-override)?\s*:(.*)$/i.exec(value);
      if (m) { r.override = true; r.methods.push(m[1].trim().toUpperCase()); }
    } else if (o.name === '--input') r.input = true;
  }
  return r.endpoint === undefined ? 'gh api needs an endpoint' : r as ApiRequest;
}

// gh 2.102's placeholderRE (pkg/cmd/api/api.go): gh fills {owner}, {repo} and {branch}, and :owner, :repo and :branch,
// and leaves any other {word} as it is
const GH_PLACEHOLDER = /:(owner|repo|branch)\b|\{[a-z]+\}/g;
const GH_FILLS = /:(owner|repo|branch)\b|\{(owner|repo|branch)\}/;
const BRANCH_PLACEHOLDER = "{branch} and :branch are a checkout's branch, and Nova's gh runs outside any checkout: write the branch's name";
const NO_REPO = "gh api's {owner} and {repo} come from a repository: name it with repo (owner/name), or write the owner and name out";

/** Where gh api fills placeholders: in its endpoint, and in the value of every -F/--field (fillPlaceholders, magicFieldValue). */
const fillable = (r: ApiRequest) => [{ at: r.endpointAt, from: 0 }, ...r.fields.filter(f => f.magic && f.from >= 0)];

/**
 * gh api's placeholders filled the way gh 2.102 fills them, from the repository gh would get as GH_REPO, so the rules
 * judge the words gh sends and gh has nothing left to fill: {owner} and :owner become its owner, {repo} and :repo its
 * name, in the endpoint and in every -F value (not -f, which gh sends as written). {branch} is refused, as is {owner} or
 * {repo} with no repository. Words gh can't read come back as they are, for ghDecision to refuse; other commands too,
 * since only gh api fills anything.
 */
export function ghFill(args: string[], repo?: string | null): { args: string[] } | { refused: string } {
  if (args[0] !== 'api') return { args };
  let r: ApiRequest | string;
  try { r = ghApiRequest(args); } catch (e) { if (e instanceof Unreadable) return { args }; throw e; }
  if (typeof r === 'string') return { args };
  const [owner, name] = repo && GH_REPO.test(repo) ? repo.split('/') : [];
  const out = [...args];
  let refused: string | undefined;
  for (const { at, from } of fillable(r)) {
    out[at] = out[at].slice(0, from) + out[at].slice(from).replace(GH_PLACEHOLDER, m => {
      const key = m[0] === ':' ? m.slice(1) : m.slice(1, -1);
      if (key === 'owner' && owner) return owner;
      if (key === 'repo' && name) return name;
      if (key === 'branch') refused ??= BRANCH_PLACEHOLDER;
      else if (key === 'owner' || key === 'repo') refused ??= NO_REPO;
      return m;
    });
  }
  return refused ? { refused } : { args: out };
}

/**
 * Where a gh api call's endpoint stands in its words, and the repositories it works on, read as the rules read it. `repos`
 * is null when it can reach one it doesn't name, as graphql, gists, orgs/<org>/repos and repositories/<id> can: only a path
 * under repos/<owner>/<name> says.
 */
export function ghApiTarget(args: string[]): { at: number; repos: string[] | null } | null {
  let r: ApiRequest | string;
  try { r = ghApiRequest(args); } catch (e) { if (e instanceof Unreadable) return null; throw e; }
  if (typeof r === 'string') return null;
  const names = apiPaths(r.endpoint)?.map(p => /^repos\/([^/]+\/[^/]+)(?:\/|$)/.exec(p)?.[1]);
  return { at: r.endpointAt, repos: names?.length && names.every(n => n) ? [...new Set(names as string[])] : null };
}

/**
 * An endpoint's path as GitHub may route it, once with its dot segments as written and once resolved: no query or
 * fragment, escapes decoded (%2F is a slash), backslashes as slashes, no doubled, leading or trailing slashes. Null when
 * it can't be read.
 */
function apiPaths(endpoint: string): string[] | null {
  let p = endpoint.replace(/[?#][\s\S]*$/, '');
  for (let n = 0; ; n++) {
    let d: string;
    try { d = decodeURIComponent(p); } catch { return null; }
    if (d === p) break;
    if (n === 4) return null;
    p = d;
  }
  if (/[\x00-\x1f\x7f]/.test(p)) return null;
  p = p.replace(/\\/g, '/');
  const tidy = (s: string) => s.replace(/\/{2,}/g, '/').replace(/^\/|\/$/g, '');
  return [...new Set([tidy(p), tidy(posix.normalize(`/${p}`))])];
}

// a pull request's merge with any prefix (repos/o/n, repositories/<id>) and any suffix GitHub might still route
// (merge.json, merge/), a branch merge, and a fork's merge from upstream
const MERGE_PATH = /(^|\/)(pulls\/[^/]+\/merge|merges|merge-upstream)(?![\w-])/i;
const REPO_PATH = /^(repos\/[^/]+\/[^/]+|repositories\/[^/]+)$/i;
const KEY_PATH = /(^|\/)(secrets|variables|keys|gpg_keys|ssh_signing_keys|authorizations)(\/|$)/i;
// gh api graphql, and any endpoint GitHub may serve it at (/graphql, GraphQL, graphql/)
const isGraphql = (paths: string[]) => paths.some(p => /^graphql/i.test(p));
const merging = () => `merging is blocked; ${ownerName()} merges`;
// GitHub's ways to mark a pull request ready for review besides gh pr ready: a REST route that may serve it, and a write
// to the pull request itself that sets draft to anything but true
const READY_PATH = /(^|\/)pulls\/[^/]+\/ready[_-]?for[_-]?review(?![\w-])/i;
const PULL_PATH = /(^|\/)pulls\/[^/]+$/i;

/** gh api: a read, a write for the owner to approve, or a merge, a repository's deletion or a key, which are refused. */
function ghApi(args: string[]): Decision {
  const r = ghApiRequest(args);
  if (typeof r === 'string') return deny(r);
  // gh fills what is left after the rules have read the words, so the words must be what gh sends: Nova's github tool
  // fills them first (ghFill), and anything still there (unfilled, or made by a fill, like :{owner}) is refused
  for (const { at, from } of fillable(r)) {
    const m = GH_FILLS.exec(args[at].slice(from));
    if (m) return deny(`gh api would fill ${m[0]} itself, after Nova's rules read the words: ${/branch/.test(m[0]) ? BRANCH_PLACEHOLDER : 'write it out, or name the repository with repo and Nova fills {owner} and {repo} before judging'}`);
  }
  const paths = apiPaths(r.endpoint);
  if (!paths) return deny(`gh api: ${r.endpoint} is an endpoint Nova can't read; write it as a plain path, like repos/owner/name/pulls`);
  // a pull request's merge is refused whatever the method
  if (paths.some(p => MERGE_PATH.test(p))) return deny(merging());
  if (paths.some(p => READY_PATH.test(p))) return deny(readying());
  if (isGraphql(paths)) {
    if (/[?#]/.test(r.endpoint)) return deny('give gh api graphql its document as -f query=…, not in the endpoint');
    // the document is the query field; the other fields are its variables, so text passed there never counts as the document
    const doc = r.fields.filter(f => /^query(\[|$)/i.test(f.key)).map(f => f.value).join('\n');
    if (!/mutation/i.test(doc)) return allow('GitHub read');
    if (/ReadyForReview/i.test(doc)) return deny(`${readying()} (a GraphQL mutation that names it, or mentions it in its text, is refused)`);
    if (/merge|enqueuePullRequest/i.test(doc)) return deny(`${merging()} (a GraphQL mutation that names a merge, or mentions one in its text, is refused: pass text as a variable, -f body=…)`);
    return ask('GitHub write: a GraphQL mutation through gh api');
  }
  // fields without -X make gh POST; with -X GET they are the query string
  const writes = r.override || r.methods.some(m => m !== 'GET' && m !== 'HEAD') || (!r.methodGiven && (r.fields.length > 0 || r.input));
  if (!writes) return allow('GitHub read');
  if (paths.some(p => PULL_PATH.test(p)) && r.fields.some(f => /^draft(\[|$)/i.test(f.key) && f.value !== 'true')) return deny(readying());
  if (r.methods.includes('DELETE') && paths.some(p => REPO_PATH.test(p))) return deny('deleting repositories is blocked');
  if (paths.some(p => KEY_PATH.test(p))) return deny(KEYS);
  return ask(`GitHub write through gh api: ${r.methods.at(-1) ?? 'POST'} ${paths[0]}`);
}

/**
 * Whether gh reads --help (or -h) here as its help flag, so the command prints help and does nothing else: not when it
 * is the value of the option before it (gh pr comment 1 --body --help posts '--help'), not after `--`, and not -h in gh
 * repo create and edit, where it is --homepage.
 */
function ghHelp(args: string[], cmd: string): boolean {
  for (let i = 1; i < args.length; i++) {
    const w = args[i], before = args[i - 1];
    if (before.startsWith('-')) continue;
    if (w === '--') return false;
    if (w === '--help' || (w === '-h' && cmd !== 'repo create' && cmd !== 'repo edit')) return true;
  }
  return false;
}

/**
 * What Nova's github tool does with these gh arguments (gh's own, without 'gh'): a read runs, a write asks the owner, and
 * what gh must never do here is refused. With `who`, the scout gets only scoutGh's searches and reads, and a write from
 * a role that can't ask is refused rather than turned into an approval.
 */
export function ghDecision(args: string[], who?: { role: string; canAsk: boolean }): Decision {
  return unbundled(() => {
    const refused = ghRefused(args);
    if (refused) return deny(refused);
    if (who?.role === 'scout') return scoutGh(args);
    const { group, sub } = ghCommand(args);
    let d: Decision;
    if (group === 'api') d = ghApi(args);
    else if (GH_SINGLE.has(group) || group === 'auth' || group.startsWith('-')) d = allow('GitHub read');
    // --help prints help and runs nothing
    else if (!sub || ghHelp(args, `${group} ${sub}`)) d = allow('gh help');
    else d = GH_READ[group]?.has(sub) ? allow('GitHub read') : ask(`GitHub write: gh ${group} ${sub}`);
    return d.decision === 'ask' && who && !who.canAsk ? deny(`${d.reason}; the ${who.role} role can't request approvals`) : d;
  });
}

/** The scout's GitHub: gh search, and gh api GET reads of one REST endpoint. Nothing else. Its arguments are read as ghDecision reads them. */
export function scoutGh(args: string[]): Decision {
  return unbundled(() => {
    const refused = ghRefused(args);
    if (refused) return deny(refused);
    const no = (why: string) => deny(`the scout only runs gh search and gh api reads (${why}); steps for ${ownerName()}'s Mac belong in a card`);
    const { group, sub } = ghCommand(args);
    if (group === 'search') return GH_READ.search.has(sub) ? allow('GitHub search') : no(`gh search ${sub} is not a search`);
    if (group !== 'api') return no(`gh ${group} ${sub}`.trim());
    const r = ghApiRequest(args);
    if (typeof r === 'string') return no(r);
    const changes = r.methods.find(m => m !== 'GET');
    if (changes !== undefined || r.override) return no(`${changes || 'a method-override header'} would change GitHub`);
    if (r.fields.length || r.input) return no('fields and bodies make it a write; put query parameters in the path');
    const paths = apiPaths(r.endpoint);
    if (!paths || isGraphql(paths)) return no('REST reads of GitHub only');
    const d = ghApi(args);
    return d.decision === 'allow' ? allow('GitHub read') : d.decision === 'deny' ? d : no(d.reason);
  });
}

/** A command's words that aren't options, skipping the values of the options named (given as separate words). */
function operands(args: string[], valued: string[] = []): string[] {
  const out: string[] = [];
  for (let j = 0; j < args.length; j++) {
    if (args[j] === '--') return [...out, ...args.slice(j + 1)];
    if (!args[j].startsWith('-')) out.push(args[j]);
    else if (valued.includes(args[j])) j++;
  }
  return out;
}

const FETCH_VALUED = ['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--refmap', '-o', '--server-option', '--upload-pack', '-j', '--jobs', '--negotiation-tip', '--filter', '-s', '--strategy', '-X', '--strategy-option'];
const REBASE_VALUED = ['--onto', '-s', '--strategy', '-X', '--strategy-option', '-x', '--exec'];

/**
 * Why a git command would move a ref other than the agent's own branch, or null. The owner's branches, their checkouts' HEADs
 * and other jobs' branches live in the git folder every worktree of a checkout shares, so this holds wherever git runs.
 */
function refMove(sub: string, rest: string[], ctx: PolicyContext): string | null {
  const mine = (ref: string) => ref === 'HEAD' || (!!ctx.branch && (ref === ctx.branch || ref === `refs/heads/${ctx.branch}`));
  const yours = ctx.branch ? `your own branch (${ctx.branch})` : 'your own checkout';
  switch (sub) {
    case 'update-ref': {
      if (rest.includes('--stdin')) return "git update-ref --stdin moves refs the rules can't read";
      const [ref] = operands(rest, ['-m']);
      return !ref || mine(ref) ? null : `git update-ref moves only HEAD, that is ${yours}`;
    }
    case 'symbolic-ref':
      return rest.some(a => a === '-d' || a === '--delete') || operands(rest, ['-m']).length > 1 ? 'HEAD stays on your job branch' : null;
    case 'fetch': case 'pull': {
      // <src>:<dst> writes dst: into refs/remotes/, or nowhere (FETCH_HEAD), is fine; into a branch it moves that branch
      const refmaps = rest.flatMap((a, j) => a.startsWith('--refmap=') ? [a.slice(9)] : a === '--refmap' ? [rest[j + 1] ?? ''] : []);
      const into = [...operands(rest, FETCH_VALUED).slice(1), ...refmaps].find(s => s.includes(':') && !/^(refs\/remotes\/.+)?$/.test(s.slice(s.indexOf(':') + 1)));
      return into ? `git ${sub} ${into} writes ${into.slice(into.indexOf(':') + 1)}; fetch into refs/remotes/ (git fetch origin) and merge from there` : null;
    }
    case 'rebase': {
      if (rest.includes('--update-refs')) return 'git rebase --update-refs moves every branch that points into what it rebases';
      // git rebase <upstream> <branch> switches to <branch> first, and rebases that
      const ops = operands(rest, REBASE_VALUED);
      const branch = rest.includes('--root') ? ops[0] : ops[1];
      return branch && !mine(branch) ? `git rebase with ${branch} switches to that branch and moves it; rebase ${yours}` : null;
    }
    case 'replace': return `git replace changes what commits read as on every branch, ${ownerName()}'s included`;
    case 'filter-branch': case 'filter-repo': return `rewriting history across branches is ${ownerName()}'s to do`;
    case 'send-pack': case 'http-push': return 'agents never push; Nova pushes the job branch after the gates';
    case 'stash': return operands(rest, ['-m', '--message'])[0] === 'clear' ? `the stash list is shared with ${ownerName()}'s checkouts; drop only your own entries` : null;
    case 'reflog': return ['expire', 'delete'].includes(operands(rest)[0] ?? '') ? `reflogs keep the history of ${ownerName()}'s branches too` : null;
  }
  return null;
}

function gitDecision(args: string[], cwd: string, ctx: PolicyContext, vars?: Map<string, string>): Decision {
  let i = 0;
  let where = cwd;
  while (i < args.length && args[i].startsWith('-')) {
    if (!literalWord(args[i])) return deny(`could not read the command (git's option ${shown(args[i])} is a variable, substitution or pattern the shell expands: write it out)`);
    if (args[i] === '-C' && args[i + 1]) {
      const p = expandPath(args[i + 1], cwd, ctx, vars);
      if (!p) return deny('use a literal path with git -C');
      where = p;
      i += 2;
      continue;
    }
    if (args[i] === '-c' || /^--config-env(=|$)/.test(args[i])) return deny('git -c config overrides are blocked');
    // the main checkout's git folder is every worktree's too: pointed at it, git would commit onto the owner's branch
    if (/^--(git-dir|work-tree)(=|$)/.test(args[i])) return deny('git works on your own worktree: no --git-dir or --work-tree (git -C <folder> reads elsewhere)');
    i += args[i] === '--namespace' ? 2 : 1;
  }
  // the subcommand is what git does: one the shell makes (git $x, git {push,x}, git pus[h]) the rules can't read
  if (i < args.length && !literalWord(args[i])) return deny(`could not read the command (git's subcommand, ${shown(args[i])}, is a variable, substitution, pattern or brace list the shell expands: write it out)`);
  // git runs git-<sub> from its libexec when sub is no builtin, and this Mac's disk ignores case: git PUSH pushes
  const sub = (args[i] ?? '').toLowerCase();
  const rest = args.slice(i + 1);
  const READ = new Set(['status', 'log', 'show', 'diff', 'rev-parse', 'blame', 'ls-files', 'ls-tree', 'cat-file', 'describe', 'shortlog', 'merge-base', 'reflog', 'grep', 'show-ref', 'rev-list', 'name-rev', 'count-objects', 'whatchanged', 'fetch', 'version', 'help', 'check-ignore', 'for-each-ref', 'show-branch', 'range-diff', 'format-patch']);
  if (sub === 'push') return deny('agents never push; Nova pushes the job branch after the gates');
  // git credential and its helpers (credential-osxkeychain, -store, -cache, -manager), for every role
  if (/^credential(-|$)/.test(sub)) return deny(noCredentials());
  const moves = refMove(sub, rest, ctx);
  if (moves) return deny(moves);
  if (sub === 'remote') return rest.length === 0 || rest[0] === '-v' || rest[0] === 'show' || rest[0] === 'get-url' ? allow() : deny('changing git remotes is blocked');
  if (sub === 'config') {
    if (rest.includes('--global') || rest.includes('--system')) return deny('global git config is blocked');
    if (rest.some(a => ['--get', '--get-all', '--list', '-l', '--get-regexp'].includes(a))) return allow();
    return ctx.writes ? allow() : deny(`the ${ctx.role} role is read-only`);
  }
  if (sub === 'worktree') return rest[0] === 'list' ? allow() : deny('worktrees are managed by Nova');
  if (sub === 'stash' && (rest[0] === 'list' || rest[0] === 'show')) return allow('git read');
  if (sub === 'branch') {
    if (rest.some(a => /^-(d|D|m|M|c|C|f)$/.test(a) || ['--delete', '--move', '--copy', '--force', '--set-upstream-to', '-u', '--unset-upstream', '--edit-description'].includes(a))) return deny('changing branches is managed by Nova');
    if (rest.some(a => !a.startsWith('-')) && !rest.some(a => ['-l', '--list', '-a', '--all', '-r', '--remotes', '--contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'].includes(a) || a.startsWith('--sort=') || a.startsWith('--format='))) return deny('creating branches is managed by Nova');
    return allow();
  }
  if (sub === 'tag') return rest.length === 0 || rest.includes('-l') || rest.includes('--list') ? allow() : deny(`tags are managed by ${ownerName()}`);
  if (sub === 'switch') return deny('stay on your job branch');
  // git -C <folder>, or a cd before it, writes there: a file checked out into the owner's main checkout is a change to it
  const elsewhere = () => !within(where, ctx.workdir) || (!!ctx.realpath && !within(ctx.realpath(where), ctx.realpath(ctx.workdir)));
  if (sub === 'checkout') {
    // -b, -B, --orphan, --detach and --track make or move a branch and switch to it, -- or not
    const switches = rest.some(a => /^-[bBt]/.test(a) || /^--(orphan|detach|track|ignore-other-worktrees)(=|$)/.test(a));
    if (switches || !(rest.includes('--') || rest.every(a => a === '.'))) return deny('stay on your job branch; restore files with git restore or git checkout -- <file>');
    if (!ctx.writes) return deny('read-only role');
    return elsewhere() ? deny(`git changes only inside your worktree (${ctx.workdir})`) : allow();
  }
  if (READ.has(sub)) {
    if (!ctx.writes && sub === 'fetch') return allow();
    return readable(where, ctx).decision === 'allow' ? allow('git read') : deny(`git outside the folders Nova agents may read`);
  }
  // everything else changes the repository
  if (!ctx.writes) return deny(`the ${ctx.role} role is read-only`);
  if (elsewhere()) return deny(`git changes only inside your worktree (${ctx.workdir})`);
  return allow();
}

const WRITE_COMMANDS = new Set(['rm', 'rmdir', 'mv', 'cp', 'touch', 'mkdir', 'ln', 'chmod', 'chown', 'chgrp', 'install', 'rsync', 'truncate', 'unlink', 'shred', 'dd']);

function pathArgs(cmd: string, args: string[]): string[] {
  if (cmd === 'dd') return args.filter(a => a.startsWith('of=')).map(a => a.slice(3));
  const out: string[] = [];
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfOpts && a === '--') { endOfOpts = true; continue; }
    if (!endOfOpts && a.startsWith('-')) {
      if ((cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp') && i === 0) continue;
      if (['-t', '--target-directory', '-m', '--mode', '-o', '-g'].includes(a)) i++;
      continue;
    }
    out.push(a);
  }
  // chmod/chown first non-option is the mode or owner
  if ((cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp') && out.length) out.shift();
  return out;
}

/**
 * vars holds what a variable means as a path; literal holds what it was set to, word for word (P=4747 is 4747, not ./4747).
 * sure says cwd is certainly where the command runs; taint, why something before it could change what it runs.
 * settled says everything before this command on the line only set variables to plain text, so literal's values are
 * certainly theirs here: a read, a loop, unset, a trap or a subshell can change a variable where literal doesn't see it.
 */
interface State { cwd: string; vars: Map<string, string>; literal: Map<string, string>; subs: string[]; sure: boolean; taint?: string; mentions?: boolean; bash?: boolean; settled?: boolean }

/**
 * What the command a shell -c, eval or substitution runs inherits from the one around it; mentions, that the command
 * line names ops.sh somewhere; bash, that bash or sh runs it rather than zsh.
 */
interface Outer { taint?: string; sure?: boolean; mentions?: boolean; bash?: boolean }

// variables that point git at another repository, index or config: with GIT_DIR on the main checkout's git folder, a
// commit lands on the owner's branch, and GIT_CONFIG_* is git -c by another name
const GIT_REDIRECTS = /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_CONFIG\w*)$/;
const GIT_REDIRECTED = 'GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_* and the like point git away from your worktree or its config; git works on your own worktree';
const redirectsGit = (word: string) => GIT_REDIRECTS.test(word.split(/\[|\+?=/)[0]);

// NAME=value, and NAME+=value, NAME[i]=value and NAME[i]+=value
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

interface Unwrapped {
  /** The command's name, in lower case: this Mac's disk ignores case, so GH runs gh and SUDO runs sudo. */
  cmd: string;
  args: string[];
  inner?: string;
  /** The words inner was made of, as the parser read them: a shell's -c string, eval's words, trap's command. */
  from?: string[];
  wrapperDeny?: string;
  /** Fed words by xargs, which the rules can't see. */
  piped?: boolean;
  /** The text xargs -I (or -J) replaces with what it reads. */
  replace?: string;
  /** The command word as written: a path, when it has a slash. */
  path: string;
  /** What the wrappers change for the call: a VAR=… set for it, env's options, the options of a shell running a command string. */
  changes: string[];
  /** The wrappers that run it, as written: env, nohup, /usr/bin/nice and the like. */
  programs: string[];
  /** Files the wrappers write: script's typescript. */
  writes: string[];
}

// options of a wrapper that take the next word as their value
const WRAPPER_VALUED: Record<string, string[]> = {
  time: ['-o', '-f'], nohup: [], command: [], builtin: [], exec: ['-a'], caffeinate: ['-t', '-w'], noglob: [], nocorrect: [],
  stdbuf: ['-i', '-o', '-e'], arch: ['-arch', '-e', '-d'],
};
// macOS's stdbuf loads a library into the command it runs, and arch can set or clear its environment
const WRAPPERS_THAT_CHANGE = new Set(['stdbuf', 'arch']);

// where the shells and wrappers that come with the Mac or Homebrew live: a read-only role can write to /tmp, so a
// /tmp/bash or /tmp/x/env is its own program, whatever its name says
const SYSTEM_BIN = new Set(['/bin', '/usr/bin', '/opt/homebrew/bin']);
const systemProgram = (word: string) => !word.includes('/') || SYSTEM_BIN.has(dirname(normalize(word)));

/** A command word's name as the disk finds it: /opt/homebrew/bin/GH is gh. */
const commandName = (word: string) => basename(word).toLowerCase();

/** fill puts in the variables a shell's options and script are given where their values are certain (see filler). */
function unwrap(words: string[], fill?: (w: string) => string): Unwrapped {
  let piped = false;
  let replace: string | undefined;
  const changes: string[] = [];
  const programs: string[] = [];
  const writes: string[] = [];
  let w = [...words];
  const result = (r: Pick<Unwrapped, 'cmd' | 'args' | 'path'> & Partial<Unwrapped>): Unwrapped => ({ piped, replace, changes, programs, writes, ...r });
  const gitDeny = () => result({ cmd: '', args: [], path: '', wrapperDeny: GIT_REDIRECTED });
  // leading VAR=value assignments
  while (w.length && ASSIGNMENT.test(w[0])) {
    if (redirectsGit(w[0])) return gitDeny();
    changes.push(`${w[0].split('=')[0]} is set for the call`);
    w.shift();
  }
  for (let guard = 0; guard < 8 && w.length; guard++) {
    const c = commandName(w[0]);
    if (c === 'env' || c in WRAPPER_VALUED || c === 'nice' || c === 'timeout' || c === 'gtimeout' || c === 'xargs' || c === 'script') programs.push(w[0]);
    if (c === 'env') {
      let j = 1;
      for (; j < w.length; j++) {
        const a = w[j];
        if (a === '--') { j++; break; }
        // env takes any word with an = as a variable to set, BASH_FUNC_name%%=… included
        if (!a.startsWith('-') && a.includes('=')) {
          if (redirectsGit(a)) return gitDeny();
          changes.push(`${a.split('=')[0]} is set for the call`);
          continue;
        }
        if (!a.startsWith('-')) break;
        changes.push(`env ${a.split('=')[0]}`);
        if (a.startsWith('--')) {
          if (a.startsWith('--split-string=')) return result({ cmd: 'env', args: w.slice(1), path: w[0], inner: [a.slice(15), ...w.slice(j + 1)].join(' '), from: w.slice(j) });
          if (a === '--split-string') return result({ cmd: 'env', args: w.slice(1), path: w[0], inner: w.slice(j + 1).join(' '), from: w.slice(j + 1) });
          if (a === '--unset' || a === '--chdir') j++;
          continue;
        }
        // one-letter options: -u, -C and -P take a value, attached or as the next word; -S splits one word into the command
        for (let k = 1; k < a.length; k++) {
          if (!'uCPS'.includes(a[k])) continue;
          const attached = a.slice(k + 1);
          if (!attached) j++;
          if (a[k] === 'S') return result({ cmd: 'env', args: w.slice(1), path: w[0], inner: [attached || (w[j] ?? ''), ...w.slice(j + 1)].join(' '), from: w.slice(j) });
          break;
        }
      }
      if (j >= w.length) return result({ cmd: 'printenv', args: [], path: 'printenv' });
      w = w.slice(j);
      continue;
    }
    if (c in WRAPPER_VALUED) {
      if (WRAPPERS_THAT_CHANGE.has(c)) changes.push(`${c} runs it`);
      w = w.slice(1);
      while (w[0]?.startsWith('-') && w[0] !== '-') {
        if (w[0] === '--') { w = w.slice(1); break; }
        w = w.slice(WRAPPER_VALUED[c].includes(w[0]) ? 2 : 1);
      }
      continue;
    }
    // script [-aeFkqr] [-t time] [file [command …]] writes what the command prints to file; -p plays a file back
    if (c === 'script') {
      const rest = w.slice(1);
      let j = 0;
      for (; rest[j]?.startsWith('-'); j++) { if (rest[j] === '--') { j++; break; } if (/^-\w*p/.test(rest[j])) return result({ cmd: 'script', args: rest, path: w[0] }); if (rest[j] === '-t' || rest[j] === '-T') j++; }
      if (j < rest.length) writes.push(rest[j]);
      // with no command it starts an interactive shell
      if (j + 1 >= rest.length) return result({ cmd: 'script', args: rest, path: w[0] });
      w = rest.slice(j + 1);
      continue;
    }
    if (c === 'nice') { w = w.slice(1); if (w[0] === '-n') w = w.slice(2); else if (w[0]?.startsWith('-')) w = w.slice(1); continue; }
    if (c === 'timeout' || c === 'gtimeout') {
      w = w.slice(1);
      while (w[0]?.startsWith('-')) { if (w[0] === '--') { w = w.slice(1); break; } w = w.slice(['-s', '--signal', '-k', '--kill-after'].includes(w[0]) ? 2 : 1); }
      w = w.slice(1);
      continue;
    }
    if (c === 'xargs') {
      piped = true;
      w = w.slice(1);
      while (w[0]?.startsWith('-')) {
        // -I and -J name the text xargs replaces with its input (GNU's -i and --replace too, {} by default)
        const set = /^(-[IJ]|-i|--replace=?)(.*)$/.exec(w[0]);
        if (set) replace = set[2] || ((set[1] === '-I' || set[1] === '-J') ? w[1] : '{}');
        if (['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-J', '-R', '-S', '-a'].includes(w[0])) w = w.slice(2); else w = w.slice(1);
      }
      if (!w.length) return result({ cmd: 'echo', args: [], path: 'echo' });
      continue;
    }
    if (SHELLS.has(c)) {
      // its words as the shell reads them, with known values put in: later readings of args then agree with this one
      const sh = shellCall(w.slice(1), fill);
      if (sh.command !== undefined) return result({ cmd: c, args: sh.args, inner: sh.command, from: [sh.command], path: w[0], changes: [...changes, ...sh.risky.map(o => `${c} ${o}`)] });
      w = [w[0], ...sh.args];
      break;
    }
    if (c === 'eval') {
      // eval drops one leading -- (written "--" too, once quotes are gone) before it runs its words
      const rest = w[1] === '--' ? w.slice(2) : w.slice(1);
      return result({ cmd: 'eval', args: rest, inner: rest.join(' '), from: rest, path: w[0] });
    }
    // trap 'cmd' SIGNAL… runs cmd later, at exit or on the signal: judged like eval's string. trap -p, trap - SIG and
    // trap '' SIG run nothing
    if (c === 'trap' && w[0] === 'trap') {
      const rest = w[1] === '--' ? w.slice(2) : w.slice(1);
      if (rest.length < 2 || rest[0] === '-' || (rest[0].startsWith('-') && w[1] !== '--') || !rest[0].trim()) return result({ cmd: 'trap', args: w.slice(1), path: w[0] });
      return result({ cmd: 'trap', args: w.slice(1), path: w[0], inner: rest[0], from: [rest[0]], changes: [...changes, 'a trap runs it later'] });
    }
    if (c === 'npx' || c === 'bunx' || c === 'pnpx') { w = w.slice(1).filter(x => !x.startsWith('-')); continue; }
    if ((c === 'pnpm' || c === 'npm' || c === 'yarn') && (w[1] === 'exec' || w[1] === 'dlx')) { w = w.slice(2).filter(x => x !== '--'); continue; }
    if ((c === 'uv' || c === 'poetry' || c === 'pipenv') && w[1] === 'run') { w = w.slice(2).filter(x => x !== '--'); continue; }
    break;
  }
  return result({ cmd: w.length ? commandName(w[0]) : '', args: w.slice(1), path: w[0] ?? '' });
}

// a shell's one-letter options that only print, stop on errors or limit what it does; -c, -s and -n are read apart
const SAFE_SHELL_LETTERS = 'xveufhnBCHPTEp';
const SAFE_SHELL_OPTIONS = new Set(['errexit', 'nounset', 'pipefail', 'xtrace', 'verbose', 'noglob', 'noclobber', 'errtrace', 'functrace', 'physical', 'privileged', 'noexec']);
const SAFE_SHELL_LONG = new Set(['--norc', '--noprofile', '--posix', '--verbose', '--noediting']);

// a word the shell can make into several: "$@", $*, an array's [@] or [*], zsh's $argv, and zsh's $=x, $~x and $^x,
// which split a value into words, match it as a pattern or spread an array (patterns and brace lists fail literalWord)
const SEVERAL_WORDS = /\$\{?!?[@*]|\$\{?argv\b|\[[@*]\]|\$\{?[=~^]/;

/**
 * How a shell (bash, sh, zsh, dash, ksh) was asked to run: a command string (-c, also inside -ec or -lc), commands from
 * standard input (-s), nothing at all (-n), or a script file and its arguments. risky lists the options that run other
 * code first (-i reads an rc file, --rcfile, -l) or change how it reads its script.
 * fill puts in variables whose values are certain; args are the words as read, with those put in (the -c string stays as
 * written). unreadable is the first word the rules can't read where the shell reads options: an option or its value
 * that isn't literal, or a first word after the options that isn't, with words after it or making several of its own.
 * The shell reads options until its first word that isn't one, so $X there could be -c, and -? could match a file named -c.
 */
function shellCall(given: string[], fill: (w: string) => string = w => w): { command?: string; script?: string; rest: string[]; risky: string[]; noexec: boolean; fromStdin: boolean; args: string[]; unreadable?: string } {
  const args = [...given];
  const risky: string[] = [];
  let noexec = false, fromStdin = false, command = false;
  let unreadable: string | undefined;
  const read = (k: number) => {
    if (k >= args.length) return undefined;
    args[k] = fill(args[k]);
    if (!literalWord(args[k])) unreadable ??= args[k];
    return args[k];
  };
  let j = 0, ended = false;
  for (; j < args.length; j++) {
    const a = fill(args[j]);
    if (a === '--' || a === '-') { args[j] = a; j++; ended = true; break; }
    // the first word that isn't an option is the -c string, kept as written, or the script
    if (!/^[-+]./.test(a)) break;
    read(j);
    if (a.startsWith('--')) {
      if (a === '--rcfile' || a === '--init-file') read(++j);
      if (!SAFE_SHELL_LONG.has(a)) risky.push(a);
      continue;
    }
    for (const l of a.slice(1)) {
      if (l === 'o' || l === 'O') {
        const value = read(++j) ?? '';
        if (value === 'noexec' && a[0] === '-') noexec = true;
        if (l === 'O' || !SAFE_SHELL_OPTIONS.has(value)) risky.push(`${a[0]}${l} ${value}`);
        continue;
      }
      if (a[0] === '+') continue;
      if (l === 'c') command = true;
      else if (l === 's') fromStdin = true;
      else if (l === 'n') noexec = true;
      else if (!SAFE_SHELL_LETTERS.includes(l)) risky.push(`-${l}`);
    }
  }
  if (command) return { command: args[j] ?? '', rest: args.slice(j + 1), risky, noexec, fromStdin, args, unreadable };
  // the script, or with -s the first word for it: alone, `bash "$f"` runs one file; with words after it, or making
  // several, its value could be -c and the next word the command. After -- or - every shell reads it as a file name
  if (j < args.length) {
    args[j] = fill(args[j]);
    if (!ended && !literalWord(args[j]) && (j + 1 < args.length || SEVERAL_WORDS.test(args[j]))) unreadable ??= args[j];
  }
  return { script: args[j], rest: args.slice(j + 1), risky, noexec, fromStdin, args, unreadable };
}

// ---------- a project's scripts/ops.sh ----------

// ops.sh starts its project's Ops workflow with the owner's gh login: a shell, SQL or a rollback on a live server. Only these
// operations only read, and only on dev
const OPS_READS = new Set(['status', 'logs']);

/** Where the copies of ops.sh that run freely are, by each spelling of the checkout: as configured, and where it really is. */
function mainOpsCopies(ctx: PolicyContext): string[] {
  return (ctx.checkouts ?? []).flatMap(c => spellings(normalize(c).replace(/(.)\/$/, '$1'), ctx)).map(c => join(c, 'scripts', 'ops.sh'));
}

function mainOpsNamed(ctx: Pick<PolicyContext, 'checkouts'>): string {
  const named = (ctx.checkouts ?? []).map(c => join(c, 'scripts', 'ops.sh'));
  return named.length ? named.join(' or ') : "scripts/ops.sh in a project's main checkout";
}

export interface OpsCall { env?: string | null; operation?: string | null; stdin?: boolean }

/**
 * The judgement on one call of a project's ops.sh, by environment and operation: dev status and dev logs run freely,
 * anything else (another operation, demo or staging, input sent along) is the owner's to approve, or refused for a role that
 * can't ask. problem, when given, is why the call can't run freely whatever it does. Pure, so a Nova-run ops tool can use it as is.
 */
export function opsDecision(call: OpsCall, ctx: Pick<PolicyContext, 'role' | 'canAsk' | 'checkouts'>, problem?: string): Decision {
  const what = `ops.sh ${call.stdin ? '--stdin ' : ''}${call.env || '(no environment)'} ${call.operation || '(no operation)'}`;
  if (!problem && !call.stdin && call.env === 'dev' && OPS_READS.has(call.operation ?? '')) return allow(`${what}: a read of dev`);
  const why = `${what}${problem ? ` (${problem})` : ''}: only ${mainOpsNamed(ctx)} runs dev status and dev logs freely`;
  return ctx.canAsk ? ask(`${why}; everything else waits for ${ownerName()}'s yes`) : deny(`${why}; everything else needs ${ownerName()}'s yes, and the ${ctx.role} role can't ask for it`);
}

// what makes a word a pattern to bash or zsh: globs, [[:class:]] sets, {a,b} and {a..b} lists, and zsh's ^ ~ # when
// extended globbing is on (a { } with nothing between is just two characters)
const PATTERN = /[*?[^~#]|\{[^}]/;

/** The index of the ] that closes the bracket set opening at p[i], [[:alpha:]] included, or -1 when it doesn't close. */
function bracketEnd(p: string, i: number): number {
  let j = i + 1;
  if (p[j] === '!' || p[j] === '^') j++;
  if (p[j] === ']') j++;
  for (; j < p.length; j++) {
    if (p[j] === '[' && ':=.'.includes(p[j + 1] ?? ' ')) {
      const close = p.indexOf(`${p[j + 1]}]`, j + 2);
      if (close < 0) return -1;
      j = close + 1;
      continue;
    }
    if (p[j] === ']') return j;
  }
  return -1;
}

/** A pattern as a regular expression that matches at least what it does, in any case: a set is any one character, a {…} list anything. */
function patternRegex(p: string): RegExp {
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if ('*^~#'.includes(c)) { re += '.*'; continue; }
    if (c === '?') { re += '.'; continue; }
    if (c === '[') { const end = bracketEnd(p, i); if (end > 0) { re += '.'; i = end; continue; } }
    if (c === '{') {
      let depth = 0, end = -1;
      for (let j = i; j < p.length && end < 0; j++) { if (p[j] === '{') depth++; else if (p[j] === '}' && --depth === 0) end = j; }
      if (end > i + 1) { re += '.*'; i = end; continue; }
    }
    re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/**
 * Whether a word could name ops.sh: its last part is ops.sh in any case (this Mac's disk ignores it), or a pattern that
 * could match it. A / inside a {…} list is part of the last part, since the list can make a path of its own.
 */
function couldBeOps(word: string): boolean {
  let slash = -1;
  for (let i = 0, depth = 0; i < word.length; i++) {
    if (word[i] === '{') depth++;
    else if (word[i] === '}' && depth) depth--;
    else if (word[i] === '/' && !depth) slash = i;
  }
  const base = word.slice(slash + 1);
  return base.toLowerCase() === 'ops.sh' || (PATTERN.test(base) && patternRegex(base).test('ops.sh'));
}

const opaque = (w: string) => w.includes('$') || hasSubstitution(w);
const shown = (w: string) => w.replace(/\u0000SUBST\d+\u0000/g, '$(…)');

/**
 * Whether a word could name ops.sh, with the variables this command line set put in. A variable or substitution that
 * stays unknown counts when its text mentions ops, or when the words a $(…) in it prints could name it.
 */
function namesOps(word: string, state: Pick<State, 'literal' | 'subs' | 'mentions'>, depth = 0): boolean {
  // the file find -exec or xargs -I{} puts in, which is ops.sh when the command line names it
  if (word === '{}') return !!state.mentions;
  if (!opaque(word)) return couldBeOps(word);
  const known = word.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name) => state.literal.get(name) ?? m);
  if (!opaque(known)) return couldBeOps(known);
  if (/ops/i.test(shown(word))) return true;
  return [...word.matchAll(/\u0000SUBST(\d+)\u0000/g)].some(m => {
    const p = parseShell(state.subs[Number(m[1])] ?? '');
    return !!p.error || depth > 2 || p.segments.some(s => [...s.words, ...s.redirects.map(r => r.target)].some(w => namesOps(w, { literal: state.literal, subs: p.substitutions }, depth + 1)));
  });
}

/** Whether any word or redirect of a command line could name ops.sh, its substitutions' included. */
function mentionsOps(parsed: ParsedShell, state: State): boolean {
  return parsed.segments.some(s => [...s.words, ...s.redirects.map(r => r.target)].some(w => namesOps(w, state)));
}

/** Whether a script's arguments read like an ops.sh call: --stdin, an environment, or a variable that could be one. */
function opsCall(args: string[]): boolean {
  const env = args[0] === '--stdin' ? args[1] : args[0];
  return args[0] === '--stdin' || (env !== undefined && (/^(dev|demo|staging)$/.test(env) || opaque(env)));
}

/**
 * A run of ops.sh: by a shell (bash scripts/ops.sh), as a path (./scripts/ops.sh), sourced (. scripts/ops.sh), or as
 * the input of a shell that could be reading it (standard input, a command string, xargs), with why it could be.
 */
interface OpsRun { script: string; args: string[]; how: 'shell' | 'path' | 'source' | 'input'; risky: string[]; why?: string }

const STDIN_FILES = new Set(['/dev/stdin', '/dev/fd/0']);

function opsRun(u: Unwrapped, seg: Segment, state: State, ctx: PolicyContext): OpsRun | null {
  let run: OpsRun;
  const input = (script: string, args: string[], why: string, risky: string[] = []): OpsRun => ({ script, args, how: 'input', risky, why });
  if (SHELLS.has(u.cmd)) {
    const sh = shellCall(u.args);
    // -n reads without running
    if (sh.noexec) return null;
    const risky = sh.risky.map(o => `${u.cmd} ${o}`);
    if (sh.command !== undefined) {
      // bash -c '…' $0 $1 …: the string can run its $0 and arguments as a script, and a string held in a variable or
      // substitution can be ops.sh's own text
      const named = sh.rest.find(a => namesOps(a, state));
      if (named !== undefined) return input(named, sh.rest.slice(sh.rest.indexOf(named) + 1), `a shell's command string can run its arguments, and ${shown(named)} is one`, risky);
      if (opaque(sh.command) && (namesOps(sh.command, state) || opsCall(sh.rest.slice(1)))) return input(sh.command, sh.rest.slice(1), 'a shell runs a command string held in a variable or substitution', risky);
      return null;
    }
    // a shell reading its script from standard input (bash -s, bash < file, cat file | sh, bash /dev/stdin), or given
    // it by xargs: ops.sh when the command line names it anywhere, or the shell's arguments read like an ops call
    const fromStdin = sh.fromStdin || sh.script === undefined || STDIN_FILES.has(sh.script);
    if (fromStdin || (u.piped && state.mentions && !namesOps(sh.script!, state))) {
      const params = sh.fromStdin || sh.script === undefined ? [sh.script, ...sh.rest].filter((a): a is string => a !== undefined) : sh.rest;
      if (!state.mentions && !opsCall(params)) return null;
      return u.piped
        ? input('(from xargs)', params, 'xargs gives the shell its script and words, and the command line names ops.sh', risky)
        : input('(standard input)', params, 'the shell reads its script from standard input, which could be ops.sh', risky);
    }
    run = { script: sh.script!, args: sh.rest, how: 'shell', risky };
  } else if (u.cmd === 'eval') {
    return u.inner !== undefined && opaque(u.inner) && namesOps(u.inner, state) ? input(u.inner, [], 'eval runs a string held in a variable or substitution') : null;
  } else if (u.cmd === 'source' || u.cmd === '.') {
    if (!u.args.length) return null;
    if (STDIN_FILES.has(u.args[0])) return state.mentions || opsCall(u.args.slice(1)) ? input('(standard input)', u.args.slice(1), 'it sources standard input, which could be ops.sh') : null;
    run = { script: u.args[0], args: u.args.slice(1), how: 'source', risky: [] };
  } else {
    run = { script: u.path, args: u.args, how: 'path', risky: [] };
  }
  // a script named by a pattern, a variable or a substitution is ops.sh when it could name it, or when what follows reads like an ops call
  if (namesOps(run.script, state) || (opaque(run.script) && opsCall(run.args))) return run;
  // and so is a link by another name that leads to a main copy; a bare command name is looked up on PATH, not here
  if (run.how === 'path' && !run.script.includes('/')) return null;
  const abs = expandPath(run.script, state.cwd, ctx, state.vars);
  const real = abs && ctx.realpath?.(abs);
  return real && real !== abs && mainOpsCopies(ctx).includes(real) ? run : null;
}

/** Where --stdin's input comes from: 'written' when it is in the command for the owner to see, otherwise why not. */
function opsInput(seg: Segment, prev: Segment | undefined): string {
  // a file or heredoc on another descriptor, or standard input copied from one opened earlier (exec 3< file; … <&3)
  if (seg.redirects.some(r => (r.fd !== undefined && r.fd !== 0 && r.op.startsWith('<')) || r.op === '<&' || (r.fd === 0 && !r.op.startsWith('<'))) || seg.heredocs?.some(h => h.fd !== undefined && h.fd !== 0)) return 'comes through another file descriptor';
  if (seg.redirects.some(r => r.op.startsWith('<') && r.op !== '<<<')) return 'comes from a file';
  const strings = seg.redirects.filter(r => r.op === '<<<');
  const docs = seg.heredocs ?? [];
  if (strings.length || docs.length) {
    // zsh sends what a pipe brings in and then the heredoc or here-string, both: the owner would see only the second
    if (seg.joined?.replace(/\|\|/g, '').includes('|')) return 'comes from a pipe as well as the heredoc or here-string, and zsh sends both';
    if (strings.some(r => opaque(r.target))) return 'is a variable or substitution';
    if (docs.some(h => !h.quoted && /[$`]/.test(h.body))) return "has $ or ` in a heredoc whose delimiter isn't quoted, so the shell changes it before it is sent (quote the delimiter: <<'EOF')";
    return 'written';
  }
  // the shell's own echo or printf: a path (/tmp/echo, ./echo) is a program of its own
  if (seg.joined === '|' && prev && ['echo', 'printf'].includes(prev.words[0] ?? '') && !prev.redirects.length && !prev.heredocs?.length && !prev.words.slice(1).some(opaque)) return 'written';
  if (seg.joined?.includes('|')) return 'comes from another program';
  return 'is not written in the command';
}

/**
 * A project's ops.sh, however it is run. The main checkout's copy, run as written with nothing before it but a chain of
 * `cd <absolute> &&`, runs dev status and dev logs freely. Everything else asks the owner, or is refused for a role that can't ask.
 * A link an agent names is never the main copy: ops.sh loads lib/dispatch.sh from beside the path it was run by, not from
 * where a link leads, and a link can change between this check and the run.
 */
function judgeOps(run: OpsRun, u: Unwrapped, seg: Segment, prev: Segment | undefined, state: State, ctx: PolicyContext, looped: boolean): Decision {
  const problems: string[] = [];
  if (run.how === 'input') problems.push(run.why ?? 'a shell reads it from its input');
  else if (run.how === 'source') problems.push('sourced, it runs inside this shell and loads lib/dispatch.sh from the current folder');
  else if (opaque(run.script)) problems.push(`its path, ${shown(run.script)}, is a variable or substitution`);
  else if (PATTERN.test(run.script.replace(/^~(?=\/|$)/, ''))) problems.push(`its path, ${run.script}, is a pattern the shell expands`);
  else if (seg.ansiC?.includes(run.script)) problems.push(`its path is written with $'…' quoting`);
  // after a link, .. climbs from wherever the link leads: the path as written could read as the main copy and be another
  else if (run.script.split('/').includes('..')) problems.push(`its path, ${run.script}, has a .. in it`);
  else {
    const abs = expandPath(run.script, state.cwd, ctx, state.vars);
    const mains = mainOpsCopies(ctx);
    const real = abs && ctx.realpath ? ctx.realpath(abs) : abs;
    if (!abs || !mains.includes(abs) || !real || !mains.includes(real)) problems.push(`${abs ?? run.script} is not a main checkout's copy`);
    else if (!isAbsolute(run.script) && !run.script.startsWith('~') && !state.sure) problems.push(`the rules can't be sure which folder ${run.script} is in; use its absolute path, or cd <absolute> && right before it`);
  }
  // the shell and wrappers that run it: by name, or from the Mac's or Homebrew's own folders
  const untrusted = [...u.programs, ...(run.how === 'shell' || run.how === 'input' ? [u.path] : [])].find(p => !systemProgram(p));
  if (untrusted) problems.push(`${untrusted} is no shell or wrapper of the Mac's or Homebrew's own (/bin, /usr/bin, /opt/homebrew/bin)`);
  if (state.taint) problems.push(state.taint);
  if (looped) problems.push('it runs in a loop');
  problems.push(...u.changes, ...run.risky);
  if (u.piped && run.how !== 'input') problems.push('xargs can add or replace its words');
  let args = run.args;
  const stdin = args[0] === '--stdin';
  if (stdin) args = args.slice(1);
  const [env, operation] = args;
  if ([env, operation].some(w => w !== undefined && opaque(w))) problems.push('its environment or operation is a variable or substitution');
  const call = { env: env === undefined ? null : shown(env), operation: operation === undefined ? null : shown(operation), stdin };
  if (stdin) {
    // the owner approves what they can read: the input sent along has to be in the command itself
    const input = opsInput(seg, prev);
    if (input !== 'written') return deny(`ops.sh --stdin ${call.env ?? ''} ${call.operation ?? ''}: its input ${input}; write the input into the command (a heredoc) so ${ownerName()} sees exactly what is sent`);
  }
  return opsDecision(call, ctx, problems.length ? problems.join('; ') : undefined);
}

// ---------- what the rules can't read literally ----------

/**
 * Text the shell runs as written: no variable, substitution, pattern or brace list in it, nor the {} that find -exec and
 * xargs -I fill in. [ and [[ are names, and a ~ that starts a path is the home folder.
 */
function literalWord(w: string): boolean {
  if (w === '[' || w === '[[') return true;
  return !opaque(w) && !w.includes('{}') && !PATTERN.test(w.replace(/^~(?=\/|$)/, ''));
}

// variables the shell sets itself, whatever was assigned: $_ is the last command's last word, $RANDOM a new number, and
// an assignment to a read-only one fails and leaves the old value
const SHELL_SET = new Set(['_', 'RANDOM', 'SRANDOM', 'SECONDS', 'LINENO', 'EPOCHSECONDS', 'EPOCHREALTIME', 'BASHPID', 'HISTCMD', 'PPID', 'UID', 'EUID', 'SHELLOPTS', 'BASHOPTS', 'status', 'pipestatus', 'PIPESTATUS']);
// an expansion that can set a variable as the command's words are made: ${x=…}, ${x:=…}, zsh's ${x::=…}, $((x=…)), $[…]
const SETS_AS_IT_EXPANDS = /\$(\(\(|\[)|\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/;

/** A run of NAME=text assignments and nothing else: nothing in it runs code or sets a variable another way. */
const plainAssignments = (s: Segment) => s.words.length > 0 && !s.redirects.length && !s.heredocs?.length && s.words.every(w => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !opaque(w) && !s.expanded?.includes(w));

/**
 * How a shell's call reads with the variables set earlier on the line put in, where the value is certain: only plain
 * assignments came before (state.settled), nothing in this command sets a variable as it expands, IFS keeps its
 * default, the shell doesn't set the name itself, no zsh :modifier or [subscript] follows it, and the value is one
 * plain word. Anything else stays as written, for the rules to refuse.
 */
function filler(seg: Segment, state: State): (w: string) => string {
  const texts = [...seg.words, ...seg.redirects.map(r => r.target), ...(seg.heredocs ?? []).filter(h => !h.quoted).map(h => h.body)];
  if (!state.settled || state.literal.has('IFS') || texts.some(t => SETS_AS_IT_EXPANDS.test(t))) return w => w;
  return w => !seg.expanded?.includes(w) ? w : w.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_:[]))/g, (m, braced?: string, bare?: string) => {
    const name = braced ?? bare ?? '';
    const value = SHELL_SET.has(name) ? undefined : state.literal.get(name);
    return value && literalWord(value) && !/\s/.test(value) ? value : m;
  });
}

// a command string reading the words after it: $0 to $9, $@, $*, ${…} of them, zsh's argv, and getopts
const POSITIONAL = /\$\{?[#!]?(?:[0-9@*]|argv\b|BASH_ARGV\b)|\bgetopts\b|\bOPTARG\b/;
const STDIN_PATH = /^\/dev\/(stdin|fd\/\d+)$/;

/** Why a shell's script, or what source reads, is code the rules can't see: a substitution, or standard input by another name. */
function unseenScript(script: string, state: State, ctx: PolicyContext): string | null {
  if (hasSubstitution(script)) return `it runs code from ${shown(script)}, a substitution or process substitution the rules can't see: put the commands in a script file, or write them out`;
  const p = expandPath(script, state.cwd, ctx, state.vars);
  if (p && STDIN_PATH.test(p)) return `it runs code from ${p}, standard input or another descriptor, which the rules can't see: write the commands out`;
  return null;
}

/**
 * What a shell reading its commands from standard input reads: the text, when it is written in the command (a heredoc
 * whose delimiter is quoted, or one with nothing to expand, or a here-string of plain text); a file; or why the rules
 * can't see it.
 */
function shellInput(seg: Segment): { text: string } | { file: string } | { why: string } {
  if (seg.joined?.includes('|')) return { why: 'it reads its commands from a pipe, which another program writes' };
  const docs = (seg.heredocs ?? []).filter(h => (h.fd ?? 0) === 0);
  const reads = seg.redirects.filter(r => (r.fd ?? 0) === 0 && r.op.startsWith('<'));
  if (docs.length + reads.length !== 1) return { why: docs.length + reads.length ? 'it reads its commands from more than one place' : 'it reads its commands from standard input, which the command line doesn\'t show' };
  const [doc] = docs;
  if (doc) return doc.quoted || !/[$`\\]/.test(doc.body) ? { text: doc.body } : { why: "its heredoc's delimiter isn't quoted, so the shell expands the commands first (quote it: <<'EOF')" };
  const [r] = reads;
  if (r.op === '<<<') return opaque(r.target) ? { why: 'its here-string holds a variable or substitution' } : { text: r.target };
  if (r.op === '<' && !opaque(r.target) && !STDIN_PATH.test(r.target)) return { file: r.target };
  return { why: `it reads its commands from ${shown(r.target)}, which the rules can't read` };
}

/**
 * Why a command runs code the rules can't read, because the shell or another program makes it as the command runs:
 * a command name that is a variable, substitution or pattern; words xargs supplies to git, gh or a shell; a string run
 * as code that isn't written out; a shell's -c string reading its arguments; a shell or source reading standard input
 * or a substitution. Null when the command is written out.
 */
function madeAtRunTime(u: Unwrapped, seg: Segment, state: State, ctx: PolicyContext): string | null {
  const { cmd, args } = u;
  if (!literalWord(u.path)) return `the command's name, ${shown(u.path)}, is a variable, substitution, pattern or brace list the shell expands: write the command's name or path`;
  if (u.piped && u.replace && u.path.includes(u.replace)) return "xargs puts what it reads into the command's name";
  if (u.piped && (cmd === 'git' || cmd.startsWith('git-') || cmd === 'gh' || SHELLS.has(cmd) || cmd === 'eval' || cmd === 'source' || cmd === '.')) {
    // gh is refused whatever its words: point at the github tool rather than at writing them out
    return cmd === 'gh' ? `xargs gives gh words the rules can't see, and ${ghViaTool()}` : `xargs gives ${cmd} words the rules can't see: write them in the command`;
  }
  // a string run as code (a shell's -c, eval, trap, env -S) has to be written out: a variable, substitution or pattern
  // in it makes the code as it runs. In single quotes, $ is text the inner command reads
  const made = u.from?.find(w => hasSubstitution(w) || seg.expanded?.includes(w));
  if (made !== undefined) return `${cmd} runs a string the shell makes as it runs, ${shown(made)}: write the command out, in single quotes where it has a $ or a pattern`;
  if (SHELLS.has(cmd)) {
    const sh = shellCall(args);
    if (sh.unreadable !== undefined) return `${cmd} reads options up to its first word that isn't one, and ${shown(sh.unreadable)} there is a variable, substitution or pattern the shell expands: it could be -c and run the next word. Write the options out, and put -- before a script held in a variable: ${cmd} -- "$f" …`;
    if (sh.command !== undefined) {
      return sh.rest.length && POSITIONAL.test(sh.command) ? `${cmd} -c runs the words after its string as part of the command ($1, $@ and the like): write them into the string` : null;
    }
    if (sh.noexec || args.some(a => a === '--version' || a === '--help')) return null;
    if (sh.fromStdin || sh.script === undefined) { const input = shellInput(seg); return 'why' in input ? input.why : null; }
    return unseenScript(sh.script, state, ctx);
  }
  if ((cmd === 'source' || cmd === '.') && args.length) return unseenScript(args[0], state, ctx);
  return null;
}

const RENAMING_TABLES = /^((dis_)?[gs]?aliases|(dis_)?functions|commands|BASH_ALIASES|BASH_CMDS)(\[|\+?=)/;

/** A `cd <absolute path>` on its own: after it, and a &&, the folder is certain. */
function absoluteCd(seg: Segment): boolean {
  if (seg.words[0] !== 'cd' || seg.redirects.length || seg.heredocs?.length) return false;
  const targets = seg.words.slice(1).filter(w => w !== '--' && !/^-[LPe@]+$/.test(w));
  return targets.length === 1 && /^(\/|~(\/|$))/.test(targets[0]) && !targets[0].split('/').includes('..') && !opaque(targets[0]) && !/[*?[{]/.test(targets[0]);
}

function judgeSegment(seg: Segment, state: State, ctx: PolicyContext, depth: number, prev?: Segment): Decision {
  let d = allow();
  for (const r of seg.redirects) {
    // 2>&1, <&3 and >&- copy or close a descriptor: no file
    if (isDuplication(r) || r.op === '<<<') continue;
    if (r.op.startsWith('<')) {
      // reading from a path held in an unknown variable is treated like `cat "$x"`: allowed
      const p = expandPath(r.target, state.cwd, ctx, state.vars);
      if (p) d = worst(d, readable(p, ctx));
      // <> opens the file for writing too, and makes it when it isn't there
      if (r.op !== '<>') continue;
    }
    // >, >>, >|, zsh's >!, &>, and >& with a file instead of a descriptor all write
    const p = expandPath(r.target, state.cwd, ctx, state.vars);
    d = worst(d, p ? writable(p, ctx) : deny('write to a literal path'));
  }
  if (!seg.words.length) return d;
  let words = seg.words;
  // shell keywords are structure, not commands; bash's time takes -p, and /usr/bin/time -o and -f a value
  while (words.length && ['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'time'].includes(words[0])) {
    const time = words[0] === 'time';
    words = words.slice(1);
    while (time && words[0]?.startsWith('-')) words = words.slice(['-o', '-f'].includes(words[0]) ? 2 : 1);
  }
  // (( … )) is arithmetic: what it runs is in its substitutions, judged on their own
  if (words.length === 1 && /^\(\(.*\)\)$/s.test(words[0])) return d;
  // zsh's aliases, functions and commands tables, and bash's BASH_ALIASES and BASH_CMDS, give a name another command
  if (words.some(w => RENAMING_TABLES.test(w))) return deny("could not read the command (setting zsh's aliases, functions or commands, or bash's BASH_ALIASES or BASH_CMDS, makes a name run something else)");
  if (words[0] === 'for' || words[0] === 'select') {
    // a loop variable over plain names (no slashes) stays inside whatever folder it is used in
    const name = words[1];
    const items = words[2] === 'in' ? words.slice(3) : [];
    if (name && items.length && items.every(w => !w.includes('/') && !w.includes('..') && !hasSubstitution(w) && !w.includes('$'))) state.vars.set(name, items[0].replace(/[*?[\]]/g, 'x'));
    else if (name) state.vars.delete(name);
    return d;
  }
  if (!words.length || ['fi', 'done', 'esac', 'case', 'in', ';;'].includes(words[0])) return d;
  // the parser refuses a function definition; a quoted 'function' still starts none
  if (words[0] === 'function') return deny('could not read the command (a function definition: define functions in a script in your worktree)');
  if (words[0] === 'export' || words[0] === 'local' || words[0] === 'readonly' || words[0] === 'declare') {
    words = words.slice(1).filter(w => !w.startsWith('-'));
    if (words.some(redirectsGit)) return deny(GIT_REDIRECTED);
  }
  if (words.length && words.every(w => ASSIGNMENT.test(w))) {
    if (words.some(redirectsGit)) return deny(GIT_REDIRECTED);
    // VAR=value on its own: remember it so later paths like $VAR/file resolve
    for (const w of words) {
      // VAR+=more and VAR[i]=value change a value the rules no longer know
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { const name = w.split(/\[|\+?=/)[0]; state.vars.delete(name); state.literal.delete(name); continue; }
      const i = w.indexOf('=');
      const raw = w.slice(i + 1);
      const sub = wholeSubstitution(raw);
      // VAR=$(mktemp …) is always a fresh folder or file in the system temp area
      if (sub !== null && /^\s*mktemp\b/.test(state.subs[sub] ?? '')) { state.vars.set(w.slice(0, i), '/private/var/folders/nova-mktemp'); state.literal.delete(w.slice(0, i)); continue; }
      const value = expandPath(raw, state.cwd, ctx, state.vars);
      if (value && !hasSubstitution(w)) state.vars.set(w.slice(0, i), value); else state.vars.delete(w.slice(0, i));
      if (!hasSubstitution(w) && !raw.includes('$')) state.literal.set(w.slice(0, i), raw); else state.literal.delete(w.slice(0, i));
    }
    return d;
  }
  if (!words.length) return d;
  // a keyword before it (while, if, !) runs it again or apart from the assignments before it: no value is certain then
  const u = unwrap(words, filler(seg, words.length === seg.words.length ? state : { ...state, settled: false }));
  const { cmd, args, inner, wrapperDeny, piped } = u;
  if (wrapperDeny) return deny(wrapperDeny);
  for (const f of u.writes) { const p = expandPath(f, state.cwd, ctx, state.vars); d = worst(d, p ? writable(p, ctx) : deny('write to a literal path')); }
  if (!cmd || d.decision === 'deny') return d;
  // zsh's - precommand runs the command after it, also after exec, command or noglob
  if (cmd === '-') return deny("could not read the command (zsh's - precommand: write the command on its own)");
  // a name made to run another command from here on: the rules would judge the name, not what it runs. zsh expands
  // aliases in later lines of the same command, and alias -g ones anywhere in a line; listing them is fine
  if (cmd === 'alias' && args.some(a => !a.startsWith('-') && a.includes('='))) return deny('could not read the command (an alias definition: write the command out instead)');
  if (cmd === 'hash' && args.some(a => /^-\w*p/.test(a) || (!a.startsWith('-') && a.includes('=')))) return deny("could not read the command (hash -p or hash name=path makes a name run another program: write the program's path instead)");
  const looped = seg.words.slice(0, seg.words.length - words.length).some(k => k === 'while' || k === 'until');
  // a project's ops.sh, for every role: judged before the read-only fallbacks, which would refuse even its free reads
  const ops = opsRun(u, seg, state, ctx);
  // what a command string run inside this one inherits: anything before this one, a loop, VAR=… or a shell's options on
  // the call, xargs, and a shell or wrapper that is the agent's own program; and whether bash runs it, not zsh
  const untrusted = [...u.programs, u.path].find(p => !systemProgram(p));
  const taint = state.taint ?? (looped ? 'it runs in a loop' : undefined) ?? u.changes[0] ?? (piped ? 'xargs can add or replace its words' : undefined) ?? (untrusted ? `${untrusted} is no shell or wrapper of the Mac's or Homebrew's own (/bin, /usr/bin, /opt/homebrew/bin)` : undefined);
  const runInside = (code: string, bash: boolean | undefined) => depth > 3 ? deny('too deeply nested') : decideBash(code, ctx, depth + 1, state.cwd, state.vars, { taint, sure: state.sure, mentions: state.mentions, bash });
  if (inner !== undefined) {
    // a shell's command string or eval that could be running ops.sh: its $0, or a string held in a variable
    if (ops) return worst(d, judgeOps(ops, u, seg, prev, state, ctx, looped));
    const runs = runInside(inner, SHELLS.has(cmd) ? cmd !== 'zsh' : state.bash);
    // code made as it runs is never free; what waits for the owner's yes, or is refused, stays so
    const made = madeAtRunTime(u, seg, state, ctx);
    return worst(d, made && runs.decision === 'allow' ? deny(`could not read the command (${made})`) : runs);
  }

  // every literal argument that names a secret path or one of Nova's records (sqlite3 ~/.nova/nova.db) is refused, so the
  // agent hears why and the activity log shows it, where the sandbox would refuse it unexplained. The one exception is
  // checking that a .env file exists (test -f .env, ls -la .env), which reveals nothing inside it. Claude Code itself still
  // refuses ls and stat of a .env file (its Read rules from readDenyRules cover the paths ls, stat and the like name), not test
  const metadataOnly = ['test', '[', '[[', 'ls', 'stat'].includes(cmd);
  for (const a of args) {
    if (a.startsWith('-') && !a.includes('/')) continue;
    const candidate = a.includes('=') && !a.startsWith('/') && !a.startsWith('~') ? a.slice(a.indexOf('=') + 1) : a;
    if (!candidate || hasSubstitution(candidate)) continue;
    const p = expandPath(candidate, state.cwd, ctx, state.vars);
    if (!p) continue;
    const secret = secretReason(p, ctx) ?? recordReason(p, ctx);
    if (secret && !(metadataOnly && secret === '.env files hold secrets')) return deny(secret);
  }

  if (ops) return worst(d, judgeOps(ops, u, seg, prev, state, ctx, looped));
  const made = madeAtRunTime(u, seg, state, ctx);
  if (made) return deny(`could not read the command (${made})`);
  // a shell given options, reading its commands from a heredoc or here-string written in the command, runs them as it
  // would a -c string (a bare bash, sh or zsh reading standard input stays refused below)
  if (SHELLS.has(cmd) && ctx.writes && args.length) {
    const sh = shellCall(args);
    const input = sh.command === undefined && !sh.noexec && (sh.fromStdin || sh.script === undefined) ? shellInput(seg) : null;
    if (input && 'text' in input) return worst(d, runInside(input.text, cmd !== 'zsh'));
  }

  if (DENY_COMMANDS[cmd]) {
    if (cmd === 'security' && args[0] === 'verify-cert') return allow();
    return deny(DENY_COMMANDS[cmd]);
  }
  // Nova's own dashboard and API, and the listener the owner's phones use, are theirs: no agent's command reaches their ports, by any host name
  const own = ownPorts(ctx);
  if (own.length && PORT_COMMANDS.has(cmd)) {
    const nova = own.map(([, why]) => why).join('; ');
    const said = args.map(a => a.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name) => state.literal.get(name) ?? m));
    for (const [port, why] of own) if (reachesPort(cmd, said, port)) return deny(why);
    // an address the rules can't read could be one of those ports: fed in by xargs, kept in a file, or held in a variable
    if (piped) return deny(`write the address in the command itself, not through xargs (${nova})`);
    if ((cmd === 'curl' && said.some(a => a === '-K' || a.startsWith('--config'))) || (cmd === 'wget' && said.some(a => a === '-i' || a.startsWith('--input-file')))) return deny(`write the address in the command itself, not in a file (${nova})`);
    if (cmd !== 'docker' && cmd !== 'podman' && said.some((a, i) => (a.includes('$') || hasSubstitution(a)) && !DATA_OPTIONS.has(said[i - 1] ?? '') && !DATA_OPTIONS.has(a.split('=')[0]))) return deny(`write the address and port as plain text, not in a variable (${nova})`);
  }
  if (cmd === 'defaults') return args[0] === 'read' ? d : deny('changing system defaults is blocked');
  if (cmd === 'kill') {
    const pids = (ctx.protectedPids ?? []).map(String);
    if (args.some(a => pids.includes(a))) return deny('that process is Nova itself');
    return worst(d, ctx.writes ? allow() : deny(`the ${ctx.role} role is read-only`));
  }
  // only the shell's own cd moves it: CD or /usr/bin/cd runs a program that changes nothing here
  if (cmd === 'cd' && u.path === 'cd') {
    const target = args.find(a => !a.startsWith('-')) ?? home(ctx);
    const p = expandPath(target, state.cwd, ctx, state.vars);
    if (!p) return deny('cd to a literal path');
    const r = readable(p, ctx);
    if (r.decision !== 'allow') return r;
    state.cwd = p;
    return d;
  }
  if (cmd === 'git') return worst(d, gitDecision(args, state.cwd, ctx, state.vars));
  // a credential helper run on its own (git's libexec holds git-credential-osxkeychain), as git credential is
  if (cmd.startsWith('git-credential')) return deny(noCredentials());
  // GitHub goes through Nova's github tool, for every role: reads run there, writes become approvals for the owner
  if (cmd === 'gh') return deny(ghViaTool());
  if (CLOUD_TOOLS.has(cmd)) {
    const c = cloudDecision(cmd, args);
    return worst(d, c.decision === 'ask' && !ctx.canAsk ? deny(`${c.reason}; the ${ctx.role} role can't request approvals`) : c);
  }
  if (cmd === 'ssh' || cmd === 'scp' || cmd === 'sftp' || cmd === 'mosh' || cmd === 'ssh-copy-id') {
    return ctx.canAsk ? ask(`remote command: ${cmd} ${args.filter(a => !a.startsWith('-')).slice(0, 2).join(' ')}`) : deny(`${cmd} needs approval, and the ${ctx.role} role can't request it`);
  }
  if (cmd === 'rsync' && args.some(a => /^[^/~.][^/]*:/.test(a))) return ctx.canAsk ? ask('rsync to another machine') : deny('rsync to another machine is not allowed for this role');
  if (cmd === 'docker' || cmd === 'podman') {
    const sub = args.find(a => !a.startsWith('-')) ?? '';
    if (sub === 'login') return deny(`registry sign-in is managed by ${ownerName()}`);
    if (sub === 'push') return ctx.canAsk ? ask('pushing a container image') : deny('pushing images is not allowed for this role');
    if (['ps', 'images', 'logs', 'inspect', 'version', 'info', 'stats'].includes(sub)) return d;
    return worst(d, ctx.writes ? allow() : deny(`the ${ctx.role} role is read-only`));
  }
  if (cmd === 'curl' || cmd === 'wget' || cmd === 'http' || cmd === 'xh') {
    const url = args.find(a => /^https?:\/\//.test(a)) ?? '';
    const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(url);
    const writes = args.some((a, i) => ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form', '-T', '--upload-file', '--json', '--post-data', '--post-file'].includes(a) || a.startsWith('--data') || ((a === '-X' || a === '--request' || a === '--method') && !/^(GET|HEAD|OPTIONS)$/i.test(args[i + 1] ?? '')));
    if (cmd === 'http' || cmd === 'xh') { if (/^(POST|PUT|PATCH|DELETE)$/i.test(args[0] ?? '')) return local ? d : (ctx.canAsk ? ask('web request that changes something') : deny('this role may only read from the web')); }
    for (let i = 0; i < args.length; i++) {
      if (['-o', '--output', '-O', '--output-document'].includes(args[i]) && args[i + 1] && args[i] !== '-O') {
        const p = expandPath(args[i + 1], state.cwd, ctx, state.vars);
        d = worst(d, p ? writable(p, ctx) : deny('write to a literal path'));
      }
    }
    if (writes && !local) return ctx.canAsk ? ask(`web request that changes something: ${url}`) : deny('this role may only read from the web');
    return d;
  }
  for (const piped of ['sh', 'bash', 'zsh']) if (cmd === piped && args.length === 0) return deny('running piped scripts is blocked');
  if (cmd === 'brew' && args[0] && !['list', 'info', 'search', '--version', 'doctor', 'config', 'deps', 'outdated', 'leaves'].includes(args[0])) return ctx.canAsk ? ask(`changes your Mac: brew ${args[0]}`) : deny('read-only role');
  if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') && args.some(a => a === '-g' || a === '--global' || a === 'global')) return ctx.canAsk ? ask(`global install: ${cmd} ${args.join(' ')}`) : deny('read-only role');
  if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'cargo' || cmd === 'twine' || cmd === 'gem' || cmd === 'poetry' || cmd === 'uv') && args.some(a => a === 'publish' || a === 'upload' || a === 'push')) return ctx.canAsk ? ask(`publishing a package: ${cmd} ${args.join(' ')}`) : deny('read-only role');
  if ((cmd === 'pip' || cmd === 'pip3') && args[0] === 'install' && !args.includes('--target') && !args.includes('-t')) return ctx.canAsk ? ask('pip install outside a project environment; use uv or a venv') : deny('read-only role');
  if (cmd === 'pod' && args[0] === 'trunk') return ctx.canAsk ? ask('publishing a pod') : deny('read-only role');
  if (cmd === 'fastlane' || (cmd === 'xcrun' && ['altool', 'notarytool'].includes(args[0] ?? ''))) return ctx.canAsk ? ask(`publishing an app: ${cmd} ${args[0] ?? ''}`) : deny('read-only role');

  if (WRITE_COMMANDS.has(cmd)) {
    if (!ctx.writes) {
      const targets = pathArgs(cmd, args).map(a => expandPath(a, state.cwd, ctx, state.vars));
      if (targets.length && targets.every(t => t && TMP_ROOTS.some(r => within(t, r)))) return d;
      return deny(`the ${ctx.role} role is read-only`);
    }
    const targets = pathArgs(cmd, args);
    if (cmd === 'cp' || cmd === 'rsync' || cmd === 'install' || cmd === 'ln') {
      // only the destination is written; sources must be readable
      const dest = targets.pop();
      for (const s of targets) { const p = expandPath(s, state.cwd, ctx, state.vars); d = worst(d, p ? readable(p, ctx) : deny('use literal paths')); }
      if (dest) { const p = expandPath(dest, state.cwd, ctx, state.vars); d = worst(d, p ? writable(p, ctx) : deny('write to a literal path')); }
      return d;
    }
    for (const t of targets) {
      const p = expandPath(t, state.cwd, ctx, state.vars);
      if (!p) { d = worst(d, deny(`${cmd} with a variable path is blocked; use a literal path`)); continue; }
      if (cmd === 'rm' && (p === '/' || p === home(ctx) || p === normalize(ctx.workdir))) { d = worst(d, deny('refusing to delete a whole tree')); continue; }
      d = worst(d, writable(p, ctx));
    }
    return d;
  }
  if (cmd === 'sed' && args.some(a => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='))) {
    if (!ctx.writes) return deny(`the ${ctx.role} role is read-only`);
    for (const a of args.filter(x => !x.startsWith('-')).slice(1)) { const p = expandPath(a, state.cwd, ctx, state.vars); d = worst(d, p ? writable(p, ctx) : deny('use literal paths')); }
    return d;
  }
  if (cmd === 'tee') {
    for (const a of args.filter(x => !x.startsWith('-'))) { const p = expandPath(a, state.cwd, ctx, state.vars); d = worst(d, p ? writable(p, ctx) : deny('write to a literal path')); }
    return d;
  }
  if (cmd === 'find') {
    // what -exec, -execdir, -ok and -okdir run is a command of its own, run for each file found: its words up to ; or {} +
    for (let k = 0; k < args.length; k++) {
      if (!['-exec', '-execdir', '-ok', '-okdir'].includes(args[k])) continue;
      let e = k + 1;
      while (e < args.length && args[e] !== ';' && !(args[e] === '+' && args[e - 1] === '{}')) e++;
      const runs = args.slice(k + 1, e);
      // -execdir runs it in each file's folder; and what it changes stays with it, as a subshell's would
      const each: State = { ...state, vars: new Map(state.vars), literal: new Map(state.literal), sure: state.sure && !args[k].endsWith('dir'), taint: state.taint ?? 'find runs it for each file it finds' };
      if (runs.length) d = worst(d, depth > 3 ? deny('too deeply nested') : judgeSegment({ words: runs, redirects: [], joined: '', expanded: seg.expanded }, each, ctx, depth + 1));
      if (d.decision === 'deny') return d;
      k = e;
    }
  }
  if (cmd === 'find' && args.some(a => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls'].includes(a))) {
    return ctx.writes && within(state.cwd, ctx.workdir) ? d : deny('find with -delete or -exec is only allowed in your own worktree');
  }
  if (cmd === 'awk' && /system\s*\(|>\s*"|\|\s*"/.test(args.join(' '))) return ctx.writes && within(state.cwd, ctx.workdir) ? d : deny('awk that writes or runs commands is not allowed here');

  // version checks are always fine
  if (args.length === 1 && ['--version', '-v', '-V', 'version', '-version'].includes(args[0])) return d;

  if (!ctx.writes) {
    if (READ_ONLY_COMMANDS.has(cmd)) {
      // for these the first plain argument is a pattern or program, not a path
      const patternFirst = ['grep', 'egrep', 'fgrep', 'rg', 'ag', 'awk', 'sed', 'jq', 'yq'].includes(cmd) && !args.some(a => a === '-e' || a === '--regexp' || a === '-f' || a === '--file');
      let skipped = !patternFirst;
      for (const a of args) {
        if (a.startsWith('-') || hasSubstitution(a)) continue;
        if (!skipped) { skipped = true; continue; }
        if (!(a.startsWith('/') || a.startsWith('~') || a.startsWith('..'))) continue;
        const p = expandPath(a, state.cwd, ctx, state.vars);
        if (p) d = worst(d, readable(p, ctx));
      }
      return d;
    }
    return deny(`the ${ctx.role} role is read-only; ${cmd} is not on its list of read commands`);
  }
  if (!within(state.cwd, ctx.workdir) && !TMP_ROOTS.some(r => within(state.cwd, r)) && !READ_ONLY_COMMANDS.has(cmd)) {
    return deny(`run ${cmd} inside your worktree (${ctx.workdir}), not in ${state.cwd}`);
  }
  return d;
}

/**
 * The scout's shell. It reads web pages for the newsletter, and a page can carry instructions, so its shell runs nothing:
 * no commands against this Mac, its files or its processes, even read-only ones, and no gh, since its GitHub searches
 * and reads go through Nova's github tool like everyone's. When a story looks like it affects the owner, the scout writes
 * the steps into a card for them instead.
 */
function scoutShell(parsed: ParsedShell): Decision {
  if (parsed.segments.some(s => basename(s.words[0] ?? '') === 'gh')) return deny(`${ghViaTool()}; the scout's searches and GitHub reads run there`);
  const no = (why: string) => deny(`the scout's shell runs no commands (${why}); its GitHub searches and reads go through Nova's github tool (mcp__nova__github), and steps for ${ownerName()}'s Mac belong in a card`);
  if (parsed.substitutions.length) return no('no command substitutions');
  if (parsed.segments.length !== 1) return no('one command, no pipes or chains');
  const [seg] = parsed.segments;
  if (seg.redirects.some(r => r.target !== '/dev/null' && !isDuplication(r))) return no('no redirects to files');
  const [cmd = '', ...args] = seg.words;
  if (basename(cmd) !== 'gh') return no(`${cmd || 'that'} is not gh`);
  return scoutGh(args);
}

export function decideBash(command: string, ctx: PolicyContext, depth = 0, startCwd?: string, vars?: Map<string, string>, outer: Outer = {}): Decision {
  const trimmed = command.trim();
  if (!trimmed) return deny('empty command');
  const parsed = parseShell(trimmed, { bash: outer.bash });
  if (parsed.error) return deny(`could not read the command (${parsed.error})`);
  if (ctx.role === 'scout') return scoutShell(parsed);
  const state: State = { cwd: startCwd ?? ctx.workdir, vars: new Map(vars ?? []), literal: new Map(), subs: parsed.substitutions, sure: outer.sure ?? true, bash: outer.bash };
  // a shell reading its script from standard input or xargs could be reading ops.sh when the command line names it anywhere
  state.mentions = outer.mentions || mentionsOps(parsed, state);
  const taints: (string | undefined)[] = [];
  let d = allow();
  // whether this command is still a plain chain from the start: the first one, then only `cd <absolute> &&` before it
  let chain = true;
  for (let i = 0; i < parsed.segments.length; i++) {
    const seg = parsed.segments[i];
    chain = i === 0 ? /^\(*$/.test(seg.joined ?? '') : chain && absoluteCd(parsed.segments[i - 1]) && seg.joined === '&&';
    state.sure = chain && (i > 0 || (outer.sure ?? true));
    state.taint = outer.taint ?? (chain ? undefined : 'other commands come before it in the same command line');
    // the values literal holds are certain only after nothing but plain assignments, run one after another in this shell
    state.settled = outer.taint === undefined && parsed.segments.slice(0, i).every(plainAssignments) && parsed.segments.slice(1, i + 1).every(s => /^(;|\n|&&)+$/.test(s.joined ?? ''));
    taints[i] = state.taint;
    const first = seg.words[0] ? commandName(seg.words[0]) : '';
    // curl ... | sh
    if (['sh', 'bash', 'zsh', 'python', 'python3', 'node', 'perl', 'ruby'].includes(first) && seg.words.length === 1 && i > 0) {
      const prev = parsed.segments[i - 1].words[0] ? commandName(parsed.segments[i - 1].words[0]) : '';
      if (prev === 'curl' || prev === 'wget') return deny('piping a download into a shell is blocked');
    }
    d = worst(d, judgeSegment(seg, state, ctx, depth, parsed.segments[i - 1]));
    if (d.decision === 'deny') return d;
  }
  for (let k = 0; k < parsed.substitutions.length; k++) {
    // a substitution runs where its command is, after whatever came before that; the folder it runs in isn't tracked
    const owner = parsed.owners?.[k];
    const taint = owner !== undefined && owner < taints.length ? taints[owner] : 'it runs inside a substitution';
    d = worst(d, depth > 3 ? deny('too deeply nested') : decideBash(parsed.substitutions[k], ctx, depth + 1, state.cwd, state.vars, { taint, sure: false, mentions: state.mentions, bash: outer.bash }));
    if (d.decision === 'deny') return d;
  }
  return d;
}
