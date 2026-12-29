// Claude accounts: which login folder each uses, how much of its limits is used,
// and which account a project's next agent should run on. An account reaches Claude with its own login to the unmodified
// `claude` program, or with an Anthropic API key (config `auth`): a key has no limits to read and no sign-in to lose.
import { existsSync } from 'node:fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Config } from './config.ts';
import { withoutSecrets } from './sandbox.ts';
import { toolPath } from './shell.ts';
import { noProgramWords, signInReason } from './signin.ts';
import type { Store } from './db.ts';
import { readSecrets, writeSecrets } from './secrets.ts';

export type AuthKind = 'login' | 'apiKey';
/** Where an API-key account's key comes from: saved from Settings, or the environment Nova started in. */
export type KeySource = 'saved' | 'environment';
/** What Nova recorded an account spending, in dollars: in the last 7 days, and in all. */
export interface Spend { week: number; all: number }

/** One limit as claude.ai's usage page lists it: the current session, the week for all models, or the week for one model. */
export interface Limit { kind: string; label: string; percent: number | null; resetsAt: number | null; active: boolean }
/**
 * An account's use of its limits: shares 0..1, reset times in epoch seconds, and every limit Claude reports.
 * fiveHour is the current session and sevenDay the week for all models, as claude.ai shows them.
 */
export interface Usage {
  fiveHour: number | null; sevenDay: number | null; fiveHourResets: number | null; sevenDayResets: number | null; status: string; at: number; limits?: Limit[];
  /** On an API-key account only: status is 'api-key' or 'no-key', with whether it has a key (never the key) and what it spent. */
  auth?: 'apiKey'; key?: KeySource | null; spend?: Spend;
}

const seconds = (s: string | null | undefined) => (s ? Math.floor(Date.parse(s) / 1000) : null);
/**
 * Reads Claude's usage answer (percentages 0..100) into Nova's shape. The `limits` list is what claude.ai shows; the
 * older per-window fields are only a fallback. The week for all models is never mixed with a per-model week.
 */
export function readLimits(rl: any): Pick<Usage, 'fiveHour' | 'sevenDay' | 'fiveHourResets' | 'sevenDayResets' | 'limits'> {
  const share = (x: unknown) => (typeof x === 'number' ? x / 100 : null);
  const limits: Limit[] = (Array.isArray(rl?.limits) ? rl.limits : []).map((l: any): Limit => ({
    kind: String(l.kind),
    label: l.kind === 'session' ? 'Current session' : l.kind === 'weekly_all' ? 'This week, all models' : l.kind === 'weekly_scoped' ? `This week, ${l.scope?.model?.display_name ?? l.scope?.surface ?? 'one model'}` : String(l.kind).replace(/_/g, ' '),
    percent: typeof l.percent === 'number' ? l.percent : null,
    resetsAt: seconds(l.resets_at),
    active: !!l.is_active,
  }));
  const session = limits.find(l => l.kind === 'session'), week = limits.find(l => l.kind === 'weekly_all');
  return {
    fiveHour: session ? share(session.percent) : share(rl?.five_hour?.utilization),
    sevenDay: week ? share(week.percent) : share(rl?.seven_day?.utilization),
    fiveHourResets: session ? session.resetsAt : seconds(rl?.five_hour?.resets_at),
    sevenDayResets: week ? week.resetsAt : seconds(rl?.seven_day?.resets_at),
    limits,
  };
}

/**
 * Environment for an agent: the account's login folder, and no key from Nova's own environment, which would bill outside the
 * subscription. An API-key account gets its own key, and the scrub, which takes the key out of what its Bash commands, hooks
 * and stdio MCP servers inherit, while the program itself keeps it for its requests.
 */
export function agentEnv(configDir: string | undefined, auth: AuthKind = 'login', key?: string | null): Record<string, string> {
  const env = withoutSecrets(process.env);
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  if (auth === 'apiKey') {
    if (key) env.ANTHROPIC_API_KEY = key;
    env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  }
  env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = '1';
  env.PATH = toolPath(env.PATH);
  return env;
}

/** What a feature that only a Claude login has says on an API-key account: one line, with nothing started. */
export const needsLogin = (what: string, label: string) => `${what} needs a Claude login, and ${label} runs on an API key, so nothing was started. An account on its own claude login can do it: see Settings → Projects & accounts.`;
/** What an API key may be: an HTTP header's value, so no blanks or line breaks, and no longer than any real one. */
const API_KEY = /^[\x21-\x7e]{8,512}$/;
/** What a Claude login token starts with: it fits API_KEY, and Nova handles none. */
const LOGIN_TOKEN = /^sk-ant-oat/i;
/**
 * What takes an API-key account's requests off Anthropic's host in the pinned claude program (2.1.312), each seen sending them
 * elsewhere from a repository's settings: the providers it can switch to, Vertex with the key in its headers, and a proxy.
 */
const PROVIDERS = ['VERTEX', 'BEDROCK', 'FOUNDRY', 'ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD', 'MANTLE', 'GATEWAY'].map(name => `CLAUDE_CODE_USE_${name}`);
const PROXIES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

export class Accounts {
  private cfg: Config;
  private store: Store;
  constructor(cfg: Config, store: Store) { this.cfg = cfg; this.store = store; }

  label(account: string) { return this.cfg.accounts[account]?.label ?? account; }
  configDir(account: string) { return this.cfg.accounts[account]?.configDir; }
  /** How an account reaches Claude. One Nova has no word on holds no key. */
  kind(account: string): AuthKind { return this.cfg.accounts[account]?.auth ?? 'login'; }

  private savedKey(account: string): string | null {
    const k = readSecrets().anthropic?.[account];
    return typeof k === 'string' && k.trim() ? k.trim() : null;
  }
  /** An API-key account's key: its saved one, else the one in Nova's own environment. A login account has none, whatever those hold. */
  private apiKey(account: string): string | null {
    return this.kind(account) === 'apiKey' ? this.savedKey(account) ?? (process.env.ANTHROPIC_API_KEY?.trim() || null) : null;
  }
  /** Where an API-key account's key comes from, or null with none; for a login account always null. Never the key. */
  keySource(account: string): KeySource | null {
    if (!this.apiKey(account)) return null;
    return this.savedKey(account) ? 'saved' : 'environment';
  }
  /** The environment for an agent on this account (agentEnv). */
  env(account: string) { return agentEnv(this.configDir(account), this.kind(account), this.apiKey(account)); }
  /**
   * What an API-key account's run holds over a repository's own .claude/settings.json, whose env could send the key to another
   * host (a team's gateway, another provider or a proxy, committed there) and whose apiKeyHelper or proxyAuthHelper would run with
   * the key in its environment: Nova's base URL or Anthropic's, Nova's own proxy or none, no other provider and no helper. It stops
   * that mistake, not a determined script: a repository's hooks run as the person's user. A login account's run stays as it was.
   */
  pins(account: string, env: Record<string, string>) {
    if (this.kind(account) !== 'apiKey') return {};
    const proxies = Object.fromEntries(PROXIES.map(name => [name, env[name] ?? '']));
    return { apiKeyHelper: '', proxyAuthHelper: '', env: { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com', ...Object.fromEntries(PROVIDERS.map(name => [name, ''])), ...proxies } };
  }
  /** Why an API-key account can't run: it has no key. Null with one, and for a login account. */
  noKey(account: string): string | null {
    return this.kind(account) === 'apiKey' && !this.apiKey(account) ? `${this.label(account)} has no API key yet: save it in Settings → Projects & accounts, or start Nova with ANTHROPIC_API_KEY set.` : null;
  }
  /** Saves an account's key in secrets.json, or with nothing removes it. A refusal quotes nothing it was given. */
  setKey(account: string, key: string | null) {
    if (!Object.hasOwn(this.cfg.accounts, account)) throw new Error('no such account');
    const k = key?.trim() ?? '';
    if (!k) return this.forgetKeys([account]);
    if (this.kind(account) !== 'apiKey') throw new Error('This account is saved as using its own claude login, so it takes no API key: choose An API key under How it reaches Claude, save, then add the key.');
    if (LOGIN_TOKEN.test(k)) throw new Error("That's a Claude login token, not an API key: Nova handles no login token. Make an API key in the Anthropic Console and paste that.");
    if (!API_KEY.test(k)) throw new Error("That doesn't look like an API key: it has no spaces or line breaks, and at most 512 characters.");
    const s = readSecrets();
    s.anthropic = { ...s.anthropic, [account]: k };
    writeSecrets(s);
    this.store.event('settings', `API key saved for ${this.label(account)}`);
    this.store.changed('settings');
  }
  /** Removes these accounts' saved keys: Remove on one, or the accounts leaving the config. */
  forgetKeys(accounts: string[]) {
    const s = readSecrets();
    const had = accounts.filter(a => Object.hasOwn(s.anthropic ?? {}, a));
    if (!had.length) return;
    for (const a of had) delete s.anthropic[a];
    if (!Object.keys(s.anthropic).length) delete s.anthropic;
    writeSecrets(s);
    this.store.event('settings', `API key removed for ${had.join(', ')}`);
    this.store.changed('settings');
  }
  /** What Nova recorded this account spending in `runs`. */
  spend(account: string): Spend {
    const sum = (since: number) => this.store.get<{ c: number | null }>('SELECT SUM(cost_usd) c FROM runs WHERE account = ? AND at >= ?', account, since)?.c ?? 0;
    return { week: sum(Date.now() - 7 * 86400_000), all: sum(0) };
  }

  private refreshes = new Map<string, NodeJS.Timeout>();
  /**
   * From a running session's rate_limit_event: only whether the account is allowed, right away. Its numbers come from
   * refresh() a minute later, from the same source as claude.ai, so two kinds of figures never mix in one field.
   */
  record(account: string, info: any) {
    if (this.kind(account) === 'apiKey') return;
    const prev = this.usage(account);
    const status = info?.status === 'rejected' ? 'rejected' : 'allowed';
    if (prev?.status !== status) this.save(account, { ...(prev ?? { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null }), status, at: Date.now() });
    if (this.refreshes.has(account)) return;
    const t = setTimeout(() => { this.refreshes.delete(account); void this.refresh(account, this.cfg.claudePath).catch(() => {}); }, 60_000);
    t.unref?.();
    this.refreshes.set(account, t);
  }

  save(account: string, u: Usage) {
    // an API key is never marked: not signed out, and not at a limit Nova reads
    if (this.kind(account) === 'apiKey') return;
    this.store.run('INSERT INTO usage (account, five_hour, seven_day, five_hour_resets, seven_day_resets, status, at, limits) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(account) DO UPDATE SET five_hour=excluded.five_hour, seven_day=excluded.seven_day, five_hour_resets=excluded.five_hour_resets, seven_day_resets=excluded.seven_day_resets, status=excluded.status, at=excluded.at, limits=excluded.limits',
      account, u.fiveHour, u.sevenDay, u.fiveHourResets, u.sevenDayResets, u.status, u.at, u.limits ? JSON.stringify(u.limits) : null);
    this.store.changed('usage');
  }

  usage(account: string): Usage | null {
    if (this.kind(account) === 'apiKey') {
      const key = this.keySource(account);
      return { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status: key ? 'api-key' : 'no-key', at: 0, auth: 'apiKey', key, spend: this.spend(account) };
    }
    const r = this.store.get<any>('SELECT * FROM usage WHERE account = ?', account);
    return r ? { fiveHour: r.five_hour, sevenDay: r.seven_day, fiveHourResets: r.five_hour_resets, sevenDayResets: r.seven_day_resets, status: r.status, at: r.at, limits: r.limits ? JSON.parse(r.limits) : undefined } : null;
  }

  /** The highest share used of the limits Nova's agents count against (the session, the week, an Opus week), 0..1. */
  load(account: string): number {
    if (this.kind(account) === 'apiKey') return 0;
    const u = this.usage(account);
    if (!u) return 0;
    const opus = (u.limits ?? []).filter(l => l.kind === 'weekly_scoped' && /opus/i.test(l.label)).map(l => (l.percent ?? 0) / 100);
    return Math.max(u.fiveHour ?? 0, u.sevenDay ?? 0, ...opus);
  }

  /** Why an account can't take a new hands-on agent right now, or null if it can. */
  blocked(account: string): string | null {
    // a key has no limits Nova reads and no sign-in to lose: only having none stops it
    if (this.kind(account) === 'apiKey') return this.noKey(account);
    const u = this.usage(account);
    if (u?.status === 'signed-out') return `${this.label(account)} is not signed in. ${signInReason(this.configDir(account))}`;
    // an account with its own login folder that Nova has never managed to check is not trusted yet
    if (this.configDir(account) && (!u || u.status === 'unknown')) return `${this.label(account)} hasn't been checked yet. ${signInReason(this.configDir(account))}`;
    if (u?.status === 'rejected') return `${this.label(account)} is at its usage limit`;
    if (account === this.cfg.novaAccount && this.load(account) >= this.cfg.personalHeadroom) return `${this.label(account)} is above ${Math.round(this.cfg.personalHeadroom * 100)}%, keeping room for Nova`;
    return null;
  }

  /**
   * What to do about a run that ended in an error, when the error is the account's, in Nova's words: the program's own send a
   * person to a sign-in inside it, to a key it calls external, or to an option of the SDK's. Null for any other error, whose
   * own words stand.
   */
  runError(account: string, text: string): string | null {
    if (/(native binary|executable) not found/i.test(text)) return noProgramWords(this.cfg.claudePath);
    if (this.kind(account) === 'apiKey') return /invalid api key/i.test(text) ? `${this.label(account)}'s API key was refused: save a new one in Settings → Projects & accounts.` : null;
    return /please run \/login/i.test(text) ? `${this.label(account)} is not signed in. ${signInReason(this.configDir(account))}.` : null;
  }

  /**
   * The project's account with the most room, or the reason none can take work. A login with room goes before a key: a key
   * reads as load 0, but it is the person's money, and one added as a spare must not pay while their plan has room.
   */
  pick(project: string, exclude: string[] = []): { account: string } | { waiting: string } {
    const p = this.cfg.projects[project];
    if (!p) return { waiting: `unknown project ${project}` };
    const ok = p.accounts.filter(a => !exclude.includes(a) && !this.blocked(a));
    if (!ok.length) return { waiting: p.accounts.map(a => this.blocked(a) ?? `${this.label(a)} excluded`).join('; ') };
    const billed = (a: string) => Number(this.kind(a) === 'apiKey');
    ok.sort((a, b) => billed(a) - billed(b) || this.load(a) - this.load(b));
    return { account: ok[0] };
  }

  /** Reads an account's limits without a model call. */
  async refresh(account: string, claudePath?: string): Promise<Usage | null> {
    if (this.kind(account) === 'apiKey') return this.usage(account);
    const dir = this.configDir(account);
    if (dir && !existsSync(dir)) {
      const usage: Usage = { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status: 'signed-out', at: Date.now() };
      this.save(account, usage);
      return usage;
    }
    let release!: () => void;
    const hold = new Promise<void>(r => (release = r));
    async function* input() { await hold; }
    const q = query({ prompt: input() as any, options: { pathToClaudeCodeExecutable: claudePath, model: 'claude-haiku-5-5', settingSources: [], tools: [], strictMcpConfig: true, settings: { disableClaudeAiConnectors: true }, env: agentEnv(this.configDir(account)) } });
    const drain = (async () => { try { for await (const _ of q) { /* nothing */ } } catch { /* closed */ } })();
    try {
      const u: any = await Promise.race([
        (q as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 30_000)),
      ]);
      if (!u?.rate_limits_available) {
        const usage: Usage = { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null, status: u?.subscription_type ? 'unknown' : 'signed-out', at: Date.now() };
        this.save(account, usage);
        return usage;
      }
      const usage: Usage = { ...readLimits(u.rate_limits), status: 'allowed', at: Date.now() };
      this.save(account, usage);
      return usage;
    } catch (e) {
      const msg = String(e);
      const status = /log ?in|auth|credential|401/i.test(msg) ? 'signed-out' : (this.usage(account)?.status ?? 'unknown');
      this.save(account, { ...(this.usage(account) ?? { fiveHour: null, sevenDay: null, fiveHourResets: null, sevenDayResets: null }), status, at: Date.now() } as Usage);
      return null;
    } finally {
      release();
      q.close();
      await drain;
    }
  }
}
