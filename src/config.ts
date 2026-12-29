import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const command = z.object({ cwd: z.string().default('.'), command: z.string() });

/** A GitHub repository as owner/name. Kept strict because it ends up in git and gh commands. */
export const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A branch name git accepts that can't be read as an option. */
export const BRANCH = /^(?!-)(?!.*\.\.)[^\s~^:?*[\\]+$/;
/** OpenAI's voices that both its text-to-speech model and GPT-Live-1 have, so Nova sounds the same reading aloud and on a call. */
export const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'] as const;
/** A time of day, as 08:00. */
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** A name Nova can put in its prompts: letters, with spaces, dots, apostrophes and dashes between, up to 40 characters. */
const OWNER_NAME = /^\p{L}[\p{L}\p{M} .'’-]{0,39}$/u;
/** Whether a time zone is one this machine knows, as an IANA name like Europe/London. */
export function knownZone(tz: string): boolean {
  if (!/^[A-Za-z0-9_+:/-]{1,64}$/.test(tz)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const configSchema = z.object({
  /** What Nova and its agents call you, in their prompts and in what they write: your first name, say. Unset, "Owner" (src/owner.ts). */
  owner: z.string().trim().regex(OWNER_NAME, 'write a name of up to 40 letters, like Sam').optional(),
  /** Your time zone, like Europe/London: briefs, automations and the git watchers' days follow it. Unset, this Mac's. */
  timeZone: z.string().refine(knownZone, 'write a time zone like Europe/London').optional(),
  claudePath: z.string().optional(),
  port: z.number().int().default(4747),
  /** Hands-on agents running at once, across all accounts: experts and automations. Nova is not counted. */
  maxAgents: z.number().int().min(1).default(8),
  /** Work Nova hands to a project starts only when you say so ("confirm"), or by itself after readBackSeconds unless you cancel. */
  objectiveStart: z.enum(['confirm', 'countdown']).default('confirm'),
  readBackSeconds: z.number().min(0).default(10),
  /** How often plain code asks GitHub about each project's pull requests. */
  githubPollMinutes: z.number().min(1).max(120).default(5),
  /** Nova updates its own pull requests from their base branch when they fall behind and merge cleanly. Yours are never touched. */
  keepPullsCurrent: z.boolean().default(true),
  /**
   * After one of the owner's own pull requests merges into Nova's own main, Nova builds a release of exactly that commit
   * from GitHub's tarball and switches to it once nothing is at work, as its Update button does (src/selfupdate.ts), when
   * all main holds past what it runs is proved to be theirs. It never touches a checkout. Off, or for anything else: Nova
   * updates only when you press Update.
   */
  selfUpdate: z.boolean().default(true),
  /**
   * Nova improving itself (src/improve.ts): each night it reads what went wrong in its work and starts a fix to its own
   * code, or on a quiet night its research or its trust backlog's next item; each merges by itself unless it changes
   * safety code. `weeklyUsd` is what all of it may spend in any 7 days.
   */
  improve: z.object({ weeklyUsd: z.number().min(0).default(400) }).default({ weeklyUsd: 400 }),
  /** New agents on Nova's own account wait above this share of any limit. */
  personalHeadroom: z.number().min(0).max(1).default(0.85),
  quietHours: z.object({ start: z.string(), end: z.string() }).optional(),
  /** How Nova appears in the control center and the Mac app. */
  /**
   * Your phones reach Nova through a second listener on 127.0.0.1 at `port`, which `tailscale serve` publishes to your
   * tailnet. `hosts` are the names the phone uses, like mac.tail1234.ts.net. Without this, phone access is off.
   */
  phone: z.object({
    port: z.number().int().min(1024).max(65535),
    hosts: z.array(z.string().regex(/^[A-Za-z0-9.-]+(:\d+)?$/, 'write a host name like mac.tail1234.ts.net')).default([]),
    /** Who push services may contact about Nova's notifications (a mailto: or https:// address); the phone's address by default. */
    contact: z.string().regex(/^(mailto:\S+@\S+|https:\/\/\S+)$/, 'write a mailto: or https:// address').optional(),
  }).optional(),
  /** The account Nova itself runs on. */
  novaAccount: z.string(),
  /**
   * Connectors Nova may hand an agent: services from the accounts' MCP servers (linear, slack, sentry…), and Nova's own
   * aws (the AWS CLI with `awsProfile`) and openrouter (its key lives in secrets.json, never here).
   */
  connectors: z.object({ enabled: z.array(z.string()).default([]), awsProfile: z.string().optional() }).default({ enabled: [] }),
  accounts: z.record(z.string(), z.object({
    label: z.string(),
    configDir: z.string().optional(),
    /**
     * How it reaches Claude: its own login to the unmodified `claude` program (`login`, the default), or an Anthropic API key
     * (`apiKey`), kept in secrets.json under anthropic.<account>, never here. Without a saved key, it takes ANTHROPIC_API_KEY
     * from the environment Nova started in.
     */
    auth: z.enum(['login', 'apiKey']).default('login'),
  })),
  /**
   * Your sides of work, such as a day job and a side business: each project belongs to one (its `context`), which labels
   * its lines and cards and scopes the ways of working Nova keeps. While a context's `hours` last, Nova holds the other
   * contexts' routine news for your next brief; decisions and failures still reach you at once.
   */
  contexts: z.record(z.string(), z.object({
    label: z.string(),
    /** The prefix of its tasks' keys in Nova's tracker, 2 to 5 capital letters: without it, its label's first three letters. */
    key: z.string().regex(/^[A-Z]{2,5}$/, 'write 2 to 5 capital letters, like ACM').optional(),
    /** The Linear team whose issues are its tasks, by the team's key (Engineering: ENG): Nova's own tracker keeps none of them. */
    linear: z.string().regex(/^[A-Z][A-Z0-9]{1,6}$/, "write the Linear team's key, like ENG").optional(),
    hours: z.object({
      days: z.array(z.enum(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'])).min(1),
      start: z.string().regex(HHMM, 'write a time like 08:00'),
      end: z.string().regex(HHMM, 'write a time like 16:00'),
      /** The clock the hours are on, like Asia/Tokyo; the Mac's own without it. */
      tz: z.string().optional(),
    }).optional(),
  })).default({}),
  /**
   * Claude sessions on remote machines (a client's VMs, say), reached through Remote Control by a desk Nova starts on
   * `account`'s login (the one the VMs run on). Nova messages only the `sessions` you named here, a production one only
   * on your own words for that task. With none, nothing is sent.
   */
  remote: z.object({
    account: z.string().optional(),
    sessions: z.array(z.object({
      /** The session's name as Remote Control lists it, like "Build VM". */
      name: z.string().min(1),
      /** A production machine: a task goes there only on your own words for it. */
      production: z.boolean().default(false),
    })).default([]),
    /** How long a desk waits for its session's final reply. */
    hours: z.number().min(0.1).max(48).default(8),
  }).default({ sessions: [], hours: 8 }),
  /**
   * Nova's voice: reading its lines aloud, hearing you, and live calls, all run by one service whose key is in
   * secrets.json. On OpenAI, `openaiVoice` reads aloud and talks on calls; on ElevenLabs, the voice you designed or
   * picked (`voiceId`) reads aloud with `model` and talks on calls, and Nubla has its own (`nublaVoiceId`). Calls on
   * ElevenLabs run through one agent of Nova's there (`agentId`, with its ask_nova tool `agentToolId`), which Nova sets
   * up itself: Settings' switch keeps those, and `provider`, as Nova wrote them. `dailyChars` caps reading aloud a day,
   * and `call.dailyMinutes` caps calls on either service. A config from before the switch keeps what it had: the calls'
   * service it saved, or ElevenLabs if it picked a voice.
   */
  voice: z.preprocess(
    v => (v && typeof v === 'object' && !('provider' in v) ? { ...v, provider: (v as any).call?.engine ?? ((v as any).voiceId ? 'elevenlabs' : undefined) } : v),
    z.object({
      provider: z.enum(['openai', 'elevenlabs']).default('openai'),
      voiceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'an ElevenLabs voice id').optional(),
      voiceName: z.string().optional(),
      /** Nubla's ElevenLabs voice, apart from Nova's. */
      nublaVoiceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'an ElevenLabs voice id').optional(),
      nublaVoiceName: z.string().optional(),
      /** Nova's agent on ElevenLabs that calls run through, and its ask_nova tool, both set up by Nova. */
      agentId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'an ElevenLabs agent id').optional(),
      agentToolId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'an ElevenLabs tool id').optional(),
      /** The model that fronts a call on ElevenLabs, one of the agents' own (gemini-2.5-flash…); ElevenLabs' default without it. */
      callLlm: z.string().regex(/^[A-Za-z0-9_.@-]{1,60}$/, 'an ElevenLabs agent model, like gemini-2.5-flash').optional(),
      model: z.string().default('eleven_flash_v2_5'),
      /** Nova's voice: one of OpenAI's voices. Cedar, a man's voice, by default: Nova speaks as a man, Nubla as a woman. */
      openaiVoice: z.enum(OPENAI_VOICES).default('cedar'),
      /**
       * Nubla's voice, your secretary, who answers you first: one of OpenAI's voices, apart from Nova's. Marin, a woman's
       * voice, by default, so it is never mistaken for Nova's cedar.
       */
      nublaVoice: z.enum(OPENAI_VOICES).default('marin'),
      dailyChars: z.number().int().min(0).default(20_000),
      call: z.object({ dailyMinutes: z.number().int().min(0).max(1440).default(60) }).default({ dailyMinutes: 60 }),
    }),
  ).default({ provider: 'openai', model: 'eleven_flash_v2_5', openaiVoice: 'cedar', nublaVoice: 'marin', dailyChars: 20_000, call: { dailyMinutes: 60 } }),
  /** Each project is assigned to one or more accounts: each task's expert starts on the one with the most room. */
  projects: z.record(z.string(), z.object({
    path: z.string(),
    label: z.string().optional(),
    /** A paused project takes no new work: Nova won't propose or start objectives there, and the git watcher doesn't look at it. Running jobs finish. */
    paused: z.boolean().default(false),
    /**
     * Auto mode: plain code merges Nova's own pull requests into `base` by itself once a strict gate passes
     * (src/auto.ts). Off by default. Only the owner turns it on, on the Projects page or by typing "auto on <project>";
     * a settings save never does.
     */
    auto: z.boolean().default(false),
    /** The GitHub repository jobs start from, push to and open pull requests on. Without it, `remote` is used as it is. */
    repo: z.string().regex(GITHUB_REPO, 'write the GitHub repository as owner/name').optional(),
    /** The branch jobs start from and pull requests go to. */
    base: z.string().regex(BRANCH, 'not a branch name').default('main'),
    remote: z.string().default('origin'),
    /** How your merges land; without it, the repository's own default on GitHub. */
    mergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(),
    accounts: z.array(z.string()).min(1),
    setup: z.array(command).default([]),
    requiredChecks: z.array(command).default([]),
    /** How long one check may run before verify stops it. Big test suites need more than the default. */
    checkTimeoutMinutes: z.number().min(1).default(60),
    /**
     * A comment Nova posts on each pull request it opens (not a draft), to ask a review bot to read it, like
     * "@coderabbitai review" where CodeRabbit doesn't review that branch by itself. Its serious findings then come back
     * to the expert (src/watch.ts). Unset, Nova posts nothing.
     */
    reviewRequest: z.string().trim().min(1).max(200).optional(),
    /** Accounts this project must never use, as a guard against mistakes when assigning. */
    neverAccounts: z.array(z.string()).default([]),
    /**
     * How its objectives are worked: by experts, always. Nova gives each task to one expert who does all of it and
     * reviews its own change, then verify runs. Teams mode (a lead planning jobs for a team) is
     * gone: a config that still says "teams" loads all the same, worked by experts, and Settings says so (goneSettings).
     */
    mode: z.enum(['teams', 'experts']).default('experts').transform(() => 'experts' as const),
    /** The context it belongs to: one of `contexts`. */
    context: z.string().optional(),
  })),
});

export type Config = z.infer<typeof configSchema>;
export type ProjectConfig = Config['projects'][string];
export type CheckCommand = z.infer<typeof command>;

/**
 * What a raw config still says that Nova no longer does, in words for Settings: a project in teams mode, which now runs
 * as experts. Nothing in it stops the config loading.
 */
export function goneSettings(raw: unknown): string[] {
  const projects = (raw as { projects?: Record<string, { mode?: unknown }> } | null)?.projects;
  if (!projects || typeof projects !== 'object') return [];
  return Object.entries(projects).filter(([, p]) => p?.mode === 'teams')
    .map(([k]) => `${k}: teams mode is gone, so it is worked by experts, one per task. Its "mode": "teams" no longer does anything; you can take it out.`);
}

export function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
}

/** The prefix of a context's task keys in Nova's tracker: its own key, or its label's first three letters (Acme: ACM). */
export function taskPrefix(label: string, key?: string): string | null {
  if (key) return key;
  const letters = label.replace(/[^A-Za-z]/g, '').toUpperCase();
  return letters.length >= 2 ? letters.slice(0, 3) : null;
}

export function parseConfig(raw: unknown): Config {
  const parsed = configSchema.safeParse(raw);
  // one readable line per problem, since Settings shows this message as it is
  if (!parsed.success) throw new Error(parsed.error.issues.map(i => `${i.path.join('.') || 'config'}: ${i.message}`).join('; '));
  const cfg = parsed.data;
  for (const a of Object.values(cfg.accounts)) if (a.configDir) a.configDir = resolve(expandHome(a.configDir));
  for (const p of Object.values(cfg.projects)) p.path = resolve(expandHome(p.path));
  if (!cfg.accounts[cfg.novaAccount]) throw new Error(`novaAccount "${cfg.novaAccount}" is not in accounts`);
  if (cfg.phone?.port === cfg.port) throw new Error('phone.port: the phone needs a port of its own, not the dashboard\'s');
  // Host headers arrive in any case
  if (cfg.phone) cfg.phone.hosts = cfg.phone.hosts.map(x => x.toLowerCase());
  if (cfg.remote.account && !cfg.accounts[cfg.remote.account]) throw new Error(`remote.account: unknown account "${cfg.remote.account}"`);
  const names = cfg.remote.sessions.map(s => s.name.trim());
  if (new Set(names).size !== names.length) throw new Error('remote.sessions: each session is named once');
  for (const [name, c] of Object.entries(cfg.contexts)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`context name "${name}" may only use letters, digits, . _ -`);
    if (c.hours?.tz) try { new Intl.DateTimeFormat('en-US', { timeZone: c.hours.tz }); } catch { throw new Error(`context ${name}: unknown time zone "${c.hours.tz}"`); }
  }
  // each context's tasks have keys of their own: no two contexts share a prefix, and none takes a Linear team's
  const prefixes = new Map<string, string>(), teams = new Set(Object.values(cfg.contexts).map(c => c.linear).filter(Boolean));
  for (const [name, c] of Object.entries(cfg.contexts)) {
    if (c.linear) continue;
    const p = taskPrefix(c.label, c.key);
    if (!p) throw new Error(`context ${name}: its label has fewer than two letters for its tasks' keys: give it a key, like ACM`);
    if (prefixes.has(p)) throw new Error(`contexts ${prefixes.get(p)} and ${name} would both give their tasks keys like ${p}-1: give one a key of its own`);
    if (teams.has(p)) throw new Error(`context ${name}'s tasks would have keys like ${p}-1, as the Linear team ${p}'s issues do: give it a key of its own`);
    prefixes.set(p, name);
  }
  for (const [name, p] of Object.entries(cfg.projects)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`project name "${name}" may only use letters, digits, . _ -`);
    if (p.context && !cfg.contexts[p.context]) throw new Error(`project ${name}: unknown context "${p.context}"`);
    for (const a of p.accounts) {
      if (!cfg.accounts[a]) throw new Error(`project ${name}: unknown account "${a}"`);
      if (p.neverAccounts.includes(a)) throw new Error(`project ${name} must never use account "${a}"`);
    }
  }
  return cfg;
}

/** The live config in Nova's own folder, which updates and rollbacks never touch. */
export const liveConfigPath = (home = novaHome()) => join(home, 'nova.config.json');
/** The code folder's nova.config.json: a checkout's own (git ignores it) until the first switch moves it to ~/.nova. */
const codeConfigPath = () => fileURLToPath(new URL('../nova.config.json', import.meta.url));
/** Whether this code runs from one of Nova's releases in ~/.nova/releases rather than from a checkout. */
function runsFromRelease(): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  const code = real(fileURLToPath(new URL('..', import.meta.url)));
  return /^[0-9a-f]{40}$/.test(basename(code)) && dirname(code) === real(join(novaHome(), 'releases'));
}

/**
 * Where the live config is: NOVA_CONFIG when set, else ~/.nova/nova.config.json once it is there. Before the first
 * switch, Nova running from your checkout reads the checkout's. A release never reads one of its own: main commits only
 * nova.config.example.json, so a release with none in ~/.nova fails to start and says so.
 */
export function defaultConfigPath(): string {
  if (process.env.NOVA_CONFIG) return process.env.NOVA_CONFIG;
  const live = liveConfigPath();
  return existsSync(live) || runsFromRelease() ? live : codeConfigPath();
}

export function loadConfig(path = defaultConfigPath()): Config {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    // with no settings anywhere, a checkout looks in its own folder last: the place to copy them to is the live one
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Nova's settings aren't at ${path === codeConfigPath() ? liveConfigPath() : path}. Copy nova.config.example.json there from Nova's folder, then fill it in.`);
    throw e;
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { throw new Error(`${path} isn't valid JSON: ${(e as Error).message}`); }
  try { return parseConfig(raw); } catch (e) { throw new Error(`${path}: ${(e as Error).message}`); }
}

/** Changes the raw config file (keeping its formatting simple) after validating the result. */
export function editConfig(edit: (raw: any) => void, path = defaultConfigPath()): Config {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  edit(raw);
  const cfg = parseConfig(structuredClone(raw));
  writeConfigFile(path, raw);
  return cfg;
}

/** Writes a config whole or not at all: a temp file beside it, renamed over it, readable by your account alone. */
export function writeConfigFile(path: string, raw: unknown) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

/** Where Nova keeps its state. NOVA_HOME lets tests and dry runs use their own. */
export function novaHome(): string {
  return resolve(expandHome(process.env.NOVA_HOME ?? '~/.nova'));
}
