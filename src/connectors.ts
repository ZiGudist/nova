// Connectors: the outside services Nova uses for the owner, like Linear, Slack, Sentry or Gmail. Most belong to a
// Claude account (its claude.ai connectors, and the MCP servers in its own .claude.json), each signed in on that
// account, so Nova only checks whether they are connected there. AWS (a CLI profile) and OpenRouter (a key in
// secrets.json) are Nova's own: they are kept and checked, but Nova calls neither (AWS_OFF, OPENROUTER_OFF). The owner
// switches on the ones Nova may use, and Nova uses them itself, with its connector tool (use()): plain code calls the
// connector's own tools on an account where it is connected (src/mcpcall.ts), with no agent and no model turn. A read
// runs at once. A change runs only on the owner's word in that turn, each one a line in their chat; one the server marks
// as able to delete or overwrite, only on their yes to Nova's question. An API-key account has none of this: a connector
// needs a Claude login, so it is never checked or tried, and with no login to use Nova says so and starts nothing.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentEnv, needsLogin } from './accounts.ts';
import { novaHome } from './config.ts';
import type { ConnectorRow } from './db.ts';
import type { Harness } from './harness.ts';
import { CALL_MS, lineOf, listedTools, McpLate, McpSaid, obj, openMcpSession, type ConnectorTool, type McpServer, type McpSession } from './mcpcall.ts';
import { ownerName } from './owner.ts';
import { readSecrets, writeSecrets } from './secrets.ts';
import { q, run, tail } from './shell.ts';
import { redact } from './steps.ts';

export { listedTools, READS_UNMARKED, type ConnectorTool } from './mcpcall.ts';
/** One server as a check found it. */
export interface Probed { server: string; service: string; status: string; config: Record<string, unknown> | null; tools: ConnectorTool[]; error: string | null }
/**
 * The owner's go-ahead to a change, as Nova's tool found it in their words in this turn: the message, and whether it is
 * their yes to a question of Nova's. `refused` says why their words aren't one; null: Nova gave none.
 */
export type GoAhead = { by: number; yes: boolean } | { refused: string } | null;
/** One use of a connector: its tools, or one of them called with these arguments, for a project or for none. */
export interface ConnectorUse { service: string; project?: string | null; tool?: string | null; args?: Record<string, unknown>; go?: GoAhead }
/** What a use found: where it ran, and the tools listed, or the tool called and what it answered. */
export interface ConnectorAnswer { label: string; account: string; where: string; tools: ConnectorTool[]; tool: ConnectorTool | null; answer?: unknown }

/** The fields of a change that say what it touches, in the order they are looked for. */
const CHANGE_FIELDS = ['id', 'identifier', 'issueId', 'issue', 'title', 'name', 'state', 'stateId', 'status', 'assignee', 'channel', 'to', 'subject', 'text', 'body', 'message', 'comment'];
/** A change Nova makes through a connector, as a line in the owner's chat: the tool in words and up to three fields it touches, redacted and short. */
export function changeLine(tool: string, input: Record<string, unknown>): string {
  const name = (tool.split('__')[2] ?? tool).replace(/_/g, ' ');
  const parts = CHANGE_FIELDS.filter(k => typeof input?.[k] === 'string' || typeof input?.[k] === 'number').slice(0, 3)
    .map(k => `${k} ${redact(String(input[k])).replace(/\s+/g, ' ').trim().slice(0, 60)}`);
  return `${name}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

/** Nova's own connectors, kept under the account name 'nova'. */
export const NOVA_HELD = ['aws', 'openrouter'];
/** AWS is a profile for the AWS CLI, which ran in an errand's shell; errands are gone, and Nova itself has no shell. */
export const AWS_OFF = "Nova doesn't use AWS itself: it is a profile for the AWS CLI, and Nova has no shell; its profile is kept, and checked, for a Nova-run cloud tool.";
/** OpenRouter's key went to errands, in their environment; errands are gone, and Nova calls no model through it. */
export const OPENROUTER_OFF = "Nova doesn't use OpenRouter itself: its key went to errand agents, which are gone, and it is kept for whatever uses it next.";
/** GitHub, connected or not, is Nova's github tool's: merging goes only through merge_when_green, on the owner's word. */
export const GITHUB_OWN = "GitHub is your github tool's, whatever Connectors shows: reads run at once, writes wait for the owner's approval, and merging is merge_when_green.";
const LABELS: Record<string, string> = {
  linear: 'Linear', slack: 'Slack', sentry: 'Sentry', gmail: 'Gmail', 'google-calendar': 'Google Calendar', 'google-drive': 'Google Drive',
  notion: 'Notion', 'microsoft-365': 'Microsoft 365', indeed: 'Indeed', heygen: 'HeyGen', aws: 'AWS', openrouter: 'OpenRouter', github: 'GitHub',
};
export const serviceOf = (server: string) => server.replace(/^claude\.ai\s+/i, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
export const serviceLabel = (service: string) => LABELS[service] ?? service.replace(/(^|-)([a-z])/g, (_, d, c) => (d ? ' ' : '') + c.toUpperCase());
/** The name a server goes by in a session; an account's own server keeps its name, so its saved sign-in still applies. */
const sessionKey = (server: string, service: string) => /^[A-Za-z0-9_-]+$/.test(server) ? server : service.replace(/-/g, '_');
// Claude's own docs server comes with every account; it isn't something the owner connects
const SKIP = new Set(['claude-docs']);


/**
 * Every MCP server one account's sessions can reach, signed in or not, with its tools; no model call. Its claude.ai
 * connectors come from Claude itself; its own HTTP servers are read from its .claude.json and passed in, so neither
 * the owner's hooks nor their plugins load. Servers that run as local programs are left out: agents never get those.
 */
export async function probeAccount(h: Harness, account: string): Promise<Probed[]> {
  if (process.env.NOVA_NO_AGENTS) throw new Error('agents are switched off here (NOVA_NO_AGENTS)');
  const dir = h.accounts.configDir(account);
  let own: Record<string, any> = {};
  try { own = JSON.parse(readFileSync(join(dir ?? homedir(), '.claude.json'), 'utf8')).mcpServers ?? {}; } catch { /* none */ }
  const mcpServers = Object.fromEntries(Object.entries(own).filter(([, v]) => v?.type === 'http' || v?.type === 'sse'));
  let release!: () => void;
  const hold = new Promise<void>(r => (release = r));
  async function* input() { await hold; }
  const qy = query({ prompt: input() as any, options: { pathToClaudeCodeExecutable: h.cfg.claudePath, model: 'claude-haiku-5-5', settingSources: [], tools: [], strictMcpConfig: false, mcpServers, settings: { disableClaudeAiConnectors: false, autoMemoryEnabled: false }, env: agentEnv(dir) } as any });
  const drain = (async () => { try { for await (const _ of qy) { /* nothing */ } } catch { /* closed */ } })();
  try {
    let st: any[] = [];
    // remote servers take a few seconds to answer
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 2_000));
      st = await (qy as any).mcpServerStatus();
      if (st.length && !st.some(s => s.status === 'pending')) break;
    }
    return st.filter(s => s.source !== 'plugin' && s.config?.type !== 'stdio' && s.config?.type !== 'sdk' && !SKIP.has(serviceOf(s.name))).map(s => ({
      server: s.name, service: serviceOf(s.name), status: s.status, config: s.config ?? null, error: s.error ?? null,
      tools: listedTools(s.tools),
    }));
  } finally {
    release();
    qy.close();
    await drain;
  }
}

export class Connectors {
  private h: Harness;
  private probing = new Map<string, Promise<Probed[]>>();
  private timer: NodeJS.Timeout | null = null;
  /** The uses under way: stopping Nova gives them up, and ends their sessions at once. */
  private using = new Set<AbortController>();
  /** How an account is checked, and how a session on one of its servers is opened; tests replace them. */
  probe: (account: string) => Promise<Probed[]>;
  open: (s: McpServer, label: string, signal: AbortSignal) => Promise<McpSession>;
  constructor(h: Harness) {
    this.h = h;
    this.probe = a => probeAccount(h, a);
    // use() judges every call itself, by the tool's marks and the owner's go-ahead, before the session makes it
    this.open = (s, label, signal) => openMcpSession(h, s, signal, () => null, { label, doing: `use ${label}` });
  }

  rows(account?: string) {
    return account ? this.h.store.all<ConnectorRow>('SELECT * FROM connector_status WHERE account = ? ORDER BY service', account)
      : this.h.store.all<ConnectorRow>('SELECT * FROM connector_status ORDER BY service, account');
  }
  enabled() { return new Set(this.h.cfg.connectors?.enabled ?? []); }

  start() {
    this.stop();
    if (process.env.NOVA_NO_AGENTS) return;
    // a first look shortly after start, then every half hour; a use that finds a connector nowhere looks again first
    const first = setTimeout(() => void this.refresh().catch(() => {}), 20_000); first.unref?.();
    this.timer = setInterval(() => void this.refresh().catch(() => {}), 30 * 60_000); this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const ac of this.using) ac.abort(new McpSaid(`Nova stopped before ${ownerName()}'s connector answered.`));
  }

  /** Checks every account and Nova's own connectors, or one account. Checks already under way are shared. */
  async refresh(account?: string): Promise<void> {
    const accounts = account ? [account] : [...Object.keys(this.h.cfg.accounts), 'nova'];
    await Promise.all(accounts.map(a => this.check(a).catch(e => { this.h.store.event('connectors', `${a}: could not check: ${String((e as Error).message ?? e).slice(0, 300)}`); return []; })));
  }

  private check(account: string): Promise<Probed[]> {
    const going = this.probing.get(account);
    if (going) return going;
    // an API-key account has no claude.ai connectors to check: nothing starts, and a row from before it took a key is cleared
    const p = (account === 'nova' ? this.checkOwn() : this.h.accounts.kind(account) === 'apiKey' ? Promise.resolve([]) : this.probe(account)).then(found => {
      this.h.store.run('DELETE FROM connector_status WHERE account = ?', account);
      for (const s of found) this.h.store.run('INSERT OR REPLACE INTO connector_status (account, server, service, status, config, tools, error, at) VALUES (?,?,?,?,?,?,?,?)',
        account, s.server, s.service, s.status, s.config ? JSON.stringify(s.config) : null, JSON.stringify(s.tools), s.error, Date.now());
      this.h.store.changed('connectors');
      return found;
    }).finally(() => this.probing.delete(account));
    this.probing.set(account, p);
    return p;
  }

  // ---------- Nova's own: AWS and OpenRouter ----------

  private async checkOwn(): Promise<Probed[]> {
    const out: Probed[] = [];
    const profile = this.h.cfg.connectors?.awsProfile;
    if (profile) {
      const r = await run(`aws sts get-caller-identity --profile ${q(profile)} --output json`, novaHome(), { timeoutMs: 30_000 });
      let arn: string | null = null; try { arn = JSON.parse(r.stdout).Arn ?? null; } catch { /* below */ }
      const err = tail((r.stderr || r.stdout).trim(), 300);
      out.push({ server: 'aws', service: 'aws', config: { profile }, tools: [],
        status: r.code === 0 ? 'connected' : /expired|sso|login|token/i.test(err) ? 'needs-auth' : 'failed',
        error: r.code === 0 ? (arn ? `signed in as ${arn}` : null) : err || 'the AWS CLI did not answer' });
    }
    const key = readSecrets().openrouter?.apiKey;
    if (key) {
      let status = 'failed', error: string | null = null;
      try {
        const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
        if (res.ok) { status = 'connected'; const d: any = (await res.json().catch(() => ({})))?.data; error = d?.label ? `key "${d.label}"` : null; }
        else error = res.status === 401 ? 'OpenRouter refused the key' : `OpenRouter answered ${res.status}`;
      } catch (e) { error = `OpenRouter did not answer: ${String((e as Error).message ?? e)}`; }
      out.push({ server: 'openrouter', service: 'openrouter', config: null, tools: [], status, error });
    }
    return out;
  }

  setOpenRouterKey(key: string | null) {
    const s = readSecrets();
    if (key) s.openrouter = { apiKey: key }; else delete s.openrouter;
    writeSecrets(s);
    this.h.store.event('connectors', key ? 'OpenRouter key saved' : 'OpenRouter key removed');
    return this.refresh('nova');
  }
  hasOpenRouterKey() { return !!readSecrets().openrouter?.apiKey; }

  // ---------- what the page and Nova see ----------

  /** Every service any account (or Nova itself) has, with where it stands on each account. */
  view() {
    const rows = this.rows(), on = this.enabled();
    const services = [...new Set([...rows.map(r => r.service), ...NOVA_HELD, ...on])].sort((a, b) => Number(on.has(b)) - Number(on.has(a)) || serviceLabel(a).localeCompare(serviceLabel(b)));
    return {
      services: services.map(service => ({
        service, label: serviceLabel(service), enabled: on.has(service), own: NOVA_HELD.includes(service),
        where: rows.filter(r => r.service === service).map(r => {
          const tools: ConnectorTool[] = JSON.parse(r.tools);
          return { account: r.account, accountLabel: r.account === 'nova' ? 'Nova' : this.h.accounts.label(r.account), server: r.server, status: r.status, error: r.error, at: r.at,
            reads: tools.filter(t => t.readOnly).length, changes: tools.filter(t => !t.readOnly).length };
        }),
      })),
      accounts: Object.keys(this.h.cfg.accounts).map(a => ({ account: a, label: this.h.accounts.label(a), checkedAt: this.rows(a)[0]?.at ?? null, ...(this.h.accounts.kind(a) === 'apiKey' ? { auth: 'apiKey' as const } : {}) })),
      awsProfile: this.h.cfg.connectors?.awsProfile ?? null,
      awsOff: AWS_OFF,
      openRouterOff: OPENROUTER_OFF,
      openRouterKey: this.hasOpenRouterKey(),
      checking: [...this.probing.keys()],
    };
  }

  /** One line per switched-on service for Nova's context: where it is connected, as last checked. */
  summary(): string {
    const on = [...this.enabled()];
    if (!on.length) return `No connectors are switched on; ${ownerName()} switches them on in Connectors.`;
    return `Connectors ${ownerName()} switched on, which you use yourself with \`connector\`: ${on.map(s => {
      if (s === 'aws') return `aws (${AWS_OFF.replace(/\.$/, '')})`;
      if (s === 'openrouter') return `openrouter (${OPENROUTER_OFF.replace(/\.$/, '')})`;
      if (s === 'github') return `github (${GITHUB_OWN.replace(/\.$/, '')})`;
      const rows = this.rows().filter(r => r.service === s);
      const ok = rows.filter(r => r.status === 'connected').map(r => r.account === 'nova' ? 'Nova' : this.h.accounts.label(r.account));
      const not = rows.filter(r => r.status !== 'connected').map(r => `${r.status} on ${r.account === 'nova' ? 'Nova' : this.h.accounts.label(r.account)}`);
      return `${s} (${serviceLabel(s)}: ${ok.length ? `connected on ${ok.join(', ')}` : 'not connected anywhere'}${not.length ? `; ${not.join(', ')}` : ''})`;
    }).join('; ')}.`;
  }

  // ---------- Nova's use ----------

  /** Accounts a use may run on: the project's own (never one it must not use), else Nova's first. */
  private candidates(project: string | null): string[] {
    if (project) { const p = this.h.project(project); return p.accounts.filter(a => !p.neverAccounts.includes(a)); }
    return [this.h.cfg.novaAccount, ...Object.keys(this.h.cfg.accounts).filter(a => a !== this.h.cfg.novaAccount)];
  }
  /** A service's servers connected on these accounts as last checked, in the accounts' order, each with what Claude Code connects it by. */
  private connected(service: string, accounts: string[]): (ConnectorRow & { cfg: Record<string, unknown> })[] {
    return accounts.flatMap(a => this.rows(a).filter(r => r.service === service && r.status === 'connected').flatMap(r => {
      let cfg: Record<string, unknown> | null = null;
      try { cfg = obj(JSON.parse(r.config ?? 'null')); } catch { /* none */ }
      return cfg ? [{ ...r, cfg }] : [];
    }));
  }

  /**
   * One use of a connector, for Nova: its tools, or one call to one of them, on the first account it may use where the
   * service is connected. With no tool it lists them. A read runs at once; a change only with the owner's go-ahead in this
   * turn (`go`), and one the server marks as able to delete or overwrite only when that go-ahead is their yes to Nova's
   * question. Each change is a line in the owner's chat and a row in the activity log. A call is never made twice. Throws,
   * in words for Nova, when it can't.
   */
  async use(c: ConnectorUse): Promise<ConnectorAnswer> {
    const service = c.service.trim().toLowerCase(), label = serviceLabel(service), project = c.project ?? null;
    if (!service) throw new McpSaid('Name the connector, as your context lists it: linear, slack, sentry…');
    if (service === 'github') throw new McpSaid(GITHUB_OWN);
    if (service === 'aws') throw new McpSaid(AWS_OFF);
    if (service === 'openrouter') throw new McpSaid(OPENROUTER_OFF);
    if (!this.enabled().has(service)) throw new McpSaid(`${label} isn't switched on for Nova: ${ownerName()} switches connectors on in Connectors.`);
    const may = this.candidates(project);
    if (!may.length) throw new McpSaid(`${project} has no account Nova may use, so none to use ${label} on.`);
    // a connector needs a Claude login: an API-key account is never tried, and nothing starts when there is only that
    const order = may.filter(a => this.h.accounts.kind(a) !== 'apiKey');
    if (!order.length) throw new McpSaid(needsLogin(label, this.h.accounts.label(may[0])));
    // as last checked; when it is connected nowhere, the accounts are checked again first, as one just signed in shows only then
    let rows = this.connected(service, order);
    if (!rows.length) { await Promise.all(order.map(a => this.check(a).catch(() => []))); rows = this.connected(service, order); }
    if (!rows.length) {
      const where = order.map(a => `${this.h.accounts.label(a)}: ${this.rows(a).find(r => r.service === service)?.status ?? 'not added'}`).join(', ');
      throw new McpSaid(`${label} isn't connected on any account Nova may use${project ? ` for ${project}` : ''} (${where}). ${ownerName()} signs in from Connectors.`);
    }
    const ac = new AbortController();
    this.using.add(ac);
    try {
      // the first account whose server answers now; past that, nothing is tried again on another
      const failed: string[] = [];
      for (const r of rows) {
        const where = this.h.accounts.label(r.account);
        let session: McpSession | null = null, tools: ConnectorTool[];
        try {
          session = await this.open({ account: r.account, server: r.server, key: sessionKey(r.server, service), config: r.cfg }, label, ac.signal);
          tools = await session.tools();
        } catch (e) {
          await session?.close();
          if (ac.signal.aborted) throw ac.signal.reason;
          failed.push(`${where}: ${lineOf(String((e as Error)?.message ?? e), 300)}`);
          continue;
        }
        try {
          const found = { label, account: r.account, where, tools };
          if (!c.tool?.trim()) return { ...found, tool: null };
          return { ...found, ...(await this.call(found, session, c)) };
        } finally { await session.close(); }
      }
      throw new McpSaid(`${label} didn't answer on ${failed.join('; ')}. ${ownerName()} can check it again in Connectors.`);
    } finally { this.using.delete(ac); }
  }

  /** The call itself, once a session answers: the tool by its name there, judged by its marks and the go-ahead, made once. */
  private async call(at: Omit<ConnectorAnswer, 'tool'>, session: McpSession, c: ConnectorUse): Promise<Pick<ConnectorAnswer, 'tool' | 'answer'>> {
    const { label, where } = at, name = c.tool!.trim().split('__').at(-1)!, args = obj(c.args) ?? {};
    const t = at.tools.find(x => x.name === name);
    if (!t) throw new McpSaid(`${label} on ${where} has no tool called ${JSON.stringify(lineOf(name, 80))}: list its tools, and call one by its name there.`);
    const go = c.go ?? null, ask = `ask ${ownerName()} in one line exactly what it will change, with offer_choices (Go ahead / No), and call again with their answer as owner_said. Nothing changed in ${label}.`;
    if (!t.readOnly && (!go || 'refused' in go)) throw new McpSaid(`${go && 'refused' in go ? `${go.refused} ` : ''}${t.name} changes something in ${label}, so it runs only on ${ownerName()}'s word in this turn: ${ask}`);
    if (!t.readOnly && t.destructive && !(go as { yes: boolean }).yes) throw new McpSaid(`${label} marks ${t.name} as able to delete or overwrite, so it runs only on ${ownerName()}'s yes to your question: ${ask}`);
    const by = go && 'by' in go ? `, on ${ownerName()}'s message ${go.by}` : '', line = changeLine(t.name, args);
    let answer: unknown;
    try { answer = await session.call(t.name, args); } catch (e) {
      if (!t.readOnly && e instanceof McpLate) {
        this.h.store.say('system', `Asked ${label} to ${line}, and it didn't answer in time: it may have made the change all the same.`, c.project ? { project: c.project } : {});
        this.h.store.event('connector', `${label}: ${line}: no answer within ${CALL_MS / 1000} s (on ${where}${by})`);
        throw new McpSaid(`${label} didn't answer ${t.name} within ${CALL_MS / 1000} s, so the change may have been made all the same: check before you try it again, and tell ${ownerName()}.`);
      }
      throw e instanceof McpSaid ? e : new Error(`${label} on ${where} refused ${t.name}: ${lineOf(String((e as Error)?.message ?? e), 500)}`);
    }
    // each change a line in the owner's chat and a row in the activity log; a read only a row, with no arguments
    if (!t.readOnly) this.h.store.say('system', `Changed in ${label}: ${line}`, c.project ? { project: c.project } : {});
    this.h.store.event('connector', t.readOnly ? `${label}: read ${t.name} (on ${where})` : `${label}: ${line} (on ${where}${by})`);
    return { tool: t, answer };
  }
}
