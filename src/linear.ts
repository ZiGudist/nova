// A context's tasks that are a Linear team's issues (an Engineering context's might be team ENG's, its `linear` in the config). Nova reads
// them through the Linear connector already signed in on one of the context's own accounts. It holds a Claude Code
// session there with no prompt and no tools, loads only Linear's server, and calls the connector's read tools directly
// with mcp_call control requests. No model turn runs, so a read costs no usage and needs no API key.
//
// Only the reads in LINEAR_READS are called, and only when the connector marks them as reads too. They run only for
// the context's own team, on the context's projects' accounts minus any of them must never use. Nothing a page, a
// phone, a model or an issue says picks the tool, the server, the account or an argument.
//
// What a read finds is kept as a copy in linear_issues: every open issue, and those that ended in the last two weeks,
// capped. Nova reads every five minutes, when the Tasks page opens on a copy over a minute old, and from its Refresh
// button (at most every 30 seconds), one read at a time. A failed read keeps the last copy and says why. The Tasks
// page, list_tasks and Nubla read the copy through src/tracker.ts.
//
// Nova changes issues the same way, on the owner's go-ahead (linear_update, src/tools.ts): plain code, no agent and no
// model turn, on the account a read of the same context would use. It moves issues to one of their team's states and
// adds a comment to them, and nothing else: only the calls in LINEAR_UPDATES, with only the arguments updateRefusal
// allows. Nothing is ever deleted or archived. The copy is read again after each change.
import { needsLogin } from './accounts.ts';
import type { Config } from './config.ts';
import { CALL_MS, lineOf, obj, openMcpSession, until, type ConnectorTool, type McpGate, type McpServer, type McpSession } from './mcpcall.ts';
import type { ConnectorRow } from './db.ts';
import type { Harness } from './harness.ts';
import { redact } from './steps.ts';
import { byPlace, ENDED, ENDED_SHOWN_MS, taskContexts, today, type TaskContext, type TaskStatus } from './tracker.ts';

/** The Linear tools a read may call, by their names on Linear's server. All are reads, and the list is fixed here. */
export const LINEAR_READS: ReadonlySet<string> = new Set(['whoami', 'get_user', 'list_teams', 'list_issue_statuses', 'list_issues']);
/**
 * The changes linear_update makes, by their names on Linear's server: save_issue, given only an issue's key and a state's
 * id, moves the issue to that state; save_comment, given only an issue's key and the text, adds a new comment to it.
 * Linear marks save_issue as destructive, as it can change much more than a state: its arguments are fixed in code
 * (updateRefusal), so its marks don't decide here. Nothing on this list deletes or archives anything.
 */
export const LINEAR_CHANGES: ReadonlySet<string> = new Set(['save_issue', 'save_comment']);
/** Every Linear tool linear_update may call: list_teams and list_issue_statuses, to find the state's id, and the changes. */
export const LINEAR_UPDATES: ReadonlySet<string> = new Set(['list_teams', 'list_issue_statuses', ...LINEAR_CHANGES]);
/** A Linear issue's key, like ENG-99: its team's key, as the config writes one, and its number. */
export const ISSUE_KEY = /^[A-Z][A-Z0-9]{1,6}-\d{1,7}$/;
/** The most issues one update changes, and the longest comment it adds. */
export const UPDATE_MAX = 10, COMMENT_MAX = 4000;
/** How often Nova reads while it runs. */
export const EVERY_MS = 5 * 60_000;
/** A copy older than this is read again when the Tasks page opens. */
export const STALE_MS = 60_000;
/** Refresh reads at most this often, from the Mac or a phone. Tasks opening waits as long after any read. */
export const PRESS_MS = 30_000;
/** How long a whole read may take, and a whole update. One call in either may take CALL_MS (src/mcpcall.ts). */
const READ_MS = 120_000, UPDATE_MS = 120_000;
/** Issues asked for in one page, the pages one read makes at most, and the issues a copy keeps. */
const PAGE = 100, MAX_PAGES = 40, MAX_ISSUES = 1000;
/**
 * Of those pages, the most the team's own read may use, so some are always left to read the owner's own issues apart
 * when the team's overflow the copy; and the most of the owner's kept past the copy's limit, their open ones first. Anyone
 * on the team can file issues, or assign the owner theirs and end them: a flood of either can't push the owner's open
 * work out of All.
 */
const TEAM_PAGES = 25, MINE_MAX = 500;
/**
 * The most characters of a team's issues the pages carry with each state, to the Mac and the phone: anyone on the team
 * can file issues, and a thousand long ones can't swell every push. The owner's own go first, so All never loses them.
 */
const PAGE_MAX = 200_000;
const TITLE_MAX = 200, DESCRIPTION_MAX = 2000, LABELS_MAX = 10, LABEL_MAX = 30, NAME_MAX = 60, PROJECT_MAX = 80, STATE_MAX = 40, URL_MAX = 500, ID_MAX = 100;
/** The order states are read in: work under way first, so a team with more issues than a copy keeps loses its oldest work last. */
const READ_ORDER: Record<TaskStatus, number> = { in_progress: 0, in_review: 1, testing: 2, todo: 3, backlog: 4, done: 5, cancelled: 6 };

/** One of a Linear team's issues, as a read keeps it. */
export interface LinearIssue {
  key: string; title: string; description: string | null;
  /** Linear's own name for its state ("QA", "Triage"), the state's type, and the status it maps to. */
  state: string; stateType: string | null; status: TaskStatus;
  priority: number; due: string | null; labels: string[];
  assignee: string | null; assigneeId: string | null;
  /** Assigned to the Linear user the connector is signed in as, the owner: by the assignee's id, never by a name or email. */
  mine: boolean;
  project: string | null;
  /** Its page on Linear, only ever https://linear.app/…; null for anything else. */
  url: string | null;
  updatedAt: number | null;
  /** When it was completed or cancelled. */
  endedAt: number | null;
}
/** An issue as a row on the Tasks page shows it. No description: the page has no use for it. */
export interface LinearIssueView {
  key: string; title: string; status: TaskStatus; state: string; priority: number; due: string | null; late: boolean; labels: string[];
  assignee: string | null; mine: boolean; project: string | null; url: string | null; endedAt: number | null;
}
/** A context's copy of its team's issues, with where its reading stands, for the page. */
export interface LinearCopy {
  team: string;
  /** When the copy was read: null before the first read that worked. */
  at: number | null;
  /** When the last read ended, and why it failed (redacted) when it did. */
  tried: number | null; error: string | null;
  /** A read is under way. */
  running: boolean;
  /** The account the copy was read on, and the Linear user signed in there. */
  account: string | null; accountLabel: string | null; me: string | null;
  /** Linear held more issues than a copy keeps: only the first ones Nova read are here. */
  more: boolean;
  /** How many issues the copy holds, and how many of them a state push doesn't carry (carried()). */
  kept: number; left: number;
  /** Every open issue, and those that ended in the last two weeks, in a list's order. */
  issues: LinearIssueView[];
}
/** The server a read loads: Linear's, on one account, under the name it goes by in the session, with only its type and address. */
export type LinearServer = McpServer;
/** A held session on one account's Linear server: its tools as the server marks them now, and a call to one of them. */
export type LinearSession = McpSession;
/** Why a session may not make a call, or null when it may: what a read session allows (the default), or an update's. */
export type LinearGate = McpGate;

/** What linear_update asks of one team's issues: each moved to a state, by its name in Linear, a comment added to each, or both. */
export interface LinearChange { keys: string[]; state?: string | null; comment?: string | null }
/**
 * What became of one issue: moved, commented on, and why not when it wasn't. `unsure`: Linear didn't answer in time, or
 * not readably, so the change may have been made all the same.
 */
export interface LinearDone { key: string; moved: boolean; commented: boolean; why: string | null; unsure: boolean }
/** An update: the account it ran on, the state's name as Linear has it (when it moved any), and each issue's outcome. */
export interface LinearUpdate { account: string; state: string | null; issues: LinearDone[] }

/** Why a read or an update failed, in words for the owner's page and Nova: already said the way they should read it. */
class LinearError extends Error {}
/** A call Linear didn't answer in time: one that changes something may have been made all the same. */
class LinearTimeout extends Error {}

// ---------- reading Linear's text ----------

const own = (o: Record<string, unknown> | null, k: string): unknown => (o && Object.hasOwn(o, k) ? o[k] : undefined);
// text on one line, as every read keeps it (src/mcpcall.ts), for the tools that quote Linear
export { lineOf };
/** An issue's link: only to Linear's own site, over https, with no user, password or port in it. Anything else is no link. */
export function linearUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > URL_MAX) return null;
  let u: URL;
  try { u = new URL(v); } catch { return null; }
  return u.protocol === 'https:' && u.hostname === 'linear.app' && !u.port && !u.username && !u.password ? u.href : null;
}
const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
/**
 * The status a Linear state maps to, by its type: triage and backlog are Backlog, unstarted Todo, started In Progress
 * (In Review when its name says review, Ready for Testing when it says testing, QA, UAT or verifying), completed Done
 * and canceled Cancelled. A state with no type is read by its name, as the tracker reads one; any other name waits as
 * Todo.
 */
export function stateStatus(type: unknown, name: unknown): TaskStatus {
  const t = norm(type), n = norm(name), review = /\breview/.test(n), testing = /\b(?:test|qa\b|uat\b|verif)/.test(n);
  if (t === 'triage' || t === 'backlog') return 'backlog';
  if (t === 'unstarted') return 'todo';
  if (t === 'started') return review ? 'in_review' : testing ? 'testing' : 'in_progress';
  if (t === 'completed') return 'done';
  if (t === 'canceled' || t === 'cancelled') return 'cancelled';
  if (n === 'backlog' || n === 'triage' || n === 'icebox') return 'backlog';
  if (review) return 'in_review';
  if (testing) return 'testing';
  if (n === 'in progress' || n === 'started') return 'in_progress';
  if (n === 'done' || n === 'completed') return 'done';
  if (n === 'canceled' || n === 'cancelled' || n === 'duplicate') return 'cancelled';
  return 'todo';
}
const PRIORITY_NAMES: Record<string, number> = { none: 0, 'no priority': 0, urgent: 1, high: 2, medium: 3, low: 4 };
/** Linear's priority, 0 to 4 as the tracker's: from its number, its { value }, or its name. Anything else is none. */
function priorityOf(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? PRIORITY_NAMES[norm(v)] : own(obj(v), 'value');
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 4 ? n : 0;
}
/** A due day (2026-11-05, or the day a date-time starts with) that is a real day; anything else is none. */
function dueOf(v: unknown): string | null {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(v) : null;
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const timeOf = (v: unknown) => { const t = typeof v === 'string' && v.length < 64 ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
const idOf = (v: unknown) => (typeof v === 'string' && v && v.length <= ID_MAX ? v : null);
/** A name, from a string or an object that has one (its full name first). */
const nameOf = (v: unknown) => (typeof v === 'string' ? v : own(obj(v), 'name') ?? own(obj(v), 'displayName') ?? own(obj(v), 'email'));

/** The keys a list sits under in an answer, and a list's own `nodes`. */
const LIST_KEYS = ['issues', 'teams', 'statuses', 'issueStatuses', 'states', 'nodes', 'items', 'results', 'data'];
/** The list an answer holds: the answer itself, or the list under one of its keys; null when it holds none. */
function listIn(d: unknown): unknown[] | null {
  if (Array.isArray(d)) return d;
  const o = obj(d);
  for (const k of LIST_KEYS) {
    const v = own(o, k);
    if (Array.isArray(v)) return v;
    const n = own(obj(v), 'nodes');
    if (Array.isArray(n)) return n;
  }
  return null;
}
/** The cursor of the page after this one, when the answer says there is one: never the one just sent. */
function nextCursor(d: unknown, sent: string | undefined): string | null {
  const o = obj(d), pi = obj(own(o, 'pageInfo'));
  let c: unknown = null;
  if (pi) c = own(pi, 'hasNextPage') === false ? null : own(pi, 'endCursor') ?? own(pi, 'nextCursor');
  else if (o && own(o, 'hasNextPage') !== false && own(o, 'hasMore') !== false) c = own(o, 'nextCursor') ?? own(o, 'endCursor') ?? own(o, 'cursor');
  return typeof c === 'string' && c && c.length <= 500 && c !== sent ? c : null;
}
/**
 * Who the connector is signed in as: their Linear id, which alone makes an issue theirs, and their name for the page.
 * An answer with no id leaves it null: then no issue is theirs, and the read goes on.
 */
interface Person { id: string | null; label: string | null }
function personOf(d: unknown): Person {
  const o = obj(d);
  const p = obj(own(o, 'user')) ?? obj(own(o, 'viewer')) ?? obj(own(o, 'me')) ?? o;
  return { id: idOf(own(p, 'id')), label: lineOf(nameOf(p), NAME_MAX) || null };
}
/** A team's state, as list_issue_statuses gives it. */
interface State { id: string | null; name: string; type: string | null; status: TaskStatus }
function stateOf(v: unknown): State | null {
  const o = obj(v), name = lineOf(own(o, 'name'), STATE_MAX);
  if (!o || !name) return null;
  const type = typeof o.type === 'string' ? o.type.toLowerCase().slice(0, 20) : null;
  return { id: idOf(own(o, 'id')), name, type, status: stateStatus(type, name) };
}
/** A team's states in list_issue_statuses' answer, at most 50. */
const statesIn = (list: unknown[]): State[] => list.map(stateOf).filter((s): s is State => !!s).slice(0, 50);
/**
 * The team Linear is asked about for a context's key, from list_teams' answer: its id, or the key itself when Linear's
 * teams carry no keys (Linear finds the team by its key). A list with keys but not this one has no such team.
 */
function teamOf(answer: unknown, key: string, where: string): string {
  const teams = listIn(answer);
  if (!teams) throw new LinearError(`Linear on ${where} answered list_teams with something that isn't a list of teams.`);
  const keyed = teams.map(obj).filter((t): t is Record<string, unknown> => typeof own(t, 'key') === 'string');
  if (!keyed.length) return key;
  const t = keyed.find(x => (x.key as string).toUpperCase() === key);
  if (!t) throw new LinearError(`Linear on ${where} has no team ${key}.`);
  return idOf(t.id) ?? key;
}
/**
 * The state a name picks among a team's: the one whose name it is, case and spacing aside. No such state, or more than
 * one, is refused with the team's state names, quoted as Linear has them: they are Linear's text, data.
 */
function pickState(states: State[], wanted: string, team: string): State & { id: string } {
  const w = wanted.replace(/\s+/g, ' ').trim().toLowerCase();
  const same = states.filter(s => s.name.toLowerCase() === w);
  const all = states.length ? ` Its states in Linear: ${states.map(s => JSON.stringify(s.name)).join(', ')}.` : ' Linear listed no states for it.';
  if (!same.length) throw new LinearError(`${team} has no state called ${JSON.stringify(lineOf(wanted, STATE_MAX))} in Linear.${all}`);
  if (same.length > 1) throw new LinearError(`${team} has ${same.length} states called ${JSON.stringify(same[0].name)} in Linear, so Nova can't tell which one is meant.${all}`);
  const s = same[0];
  if (!s.id) throw new LinearError(`Linear didn't give ${team}'s state ${JSON.stringify(s.name)} an id, so Nova can't move issues to it.`);
  return s as State & { id: string };
}

// ---------- which account, which server, which tools ----------

/**
 * The accounts a context's Linear issues may be read on: its projects' accounts, in their order, minus any account one
 * of them must never use: two work accounts, say, never Personal.
 */
export function linearAccounts(cfg: Pick<Config, 'projects' | 'accounts'>, context: string): string[] {
  const ps = Object.values(cfg.projects).filter(p => p.context === context);
  const never = new Set(ps.flatMap(p => p.neverAccounts ?? []));
  return [...new Set(ps.flatMap(p => p.accounts))].filter(a => !never.has(a) && Object.hasOwn(cfg.accounts, a));
}
/**
 * Linear's own MCP server as a row of Connectors holds it: claude.ai's Linear connector, or an account's own HTTP server
 * at https://mcp.linear.app. Only its type and address (and claude.ai's id for it) go to Claude Code: never headers, a
 * command or anything else a row may hold. `why` says what it is instead.
 */
function linearServerOf(row: ConnectorRow): { config: Record<string, unknown> } | { why: string } {
  let c: Record<string, unknown> | null = null;
  try { c = obj(JSON.parse(row.config ?? 'null')); } catch { /* none */ }
  const type = typeof c?.type === 'string' ? lineOf(c.type, 20) : 'unknown', url = typeof c?.url === 'string' ? lineOf(c.url, URL_MAX) : null;
  if (!['claudeai-proxy', 'http', 'sse'].includes(type) || !url) return { why: url ?? `a ${type} server` };
  let u: URL | null = null;
  try { u = new URL(url); } catch { /* not an address */ }
  if (!u || u.protocol !== 'https:' || u.hostname !== 'mcp.linear.app' || u.port || u.username || u.password) return { why: url };
  return { config: type === 'claudeai-proxy' ? { type, url, ...(idOf(c?.id) ? { id: c!.id } : {}) } : { type, url } };
}
/** The name a server goes by in the session: an account's own keeps its name, so its saved sign-in applies; claude.ai's is plain linear. */
const sessionKey = (server: string) => (/^[A-Za-z0-9_-]{1,64}$/.test(server) ? server : 'linear');
/** A Connectors row's tools as it lists them, each with its marks. */
function storedTools(row: ConnectorRow): ConnectorTool[] {
  let v: unknown = [];
  try { v = JSON.parse(row.tools); } catch { /* none */ }
  return (Array.isArray(v) ? v : []).map(obj).filter((t): t is Record<string, unknown> => !!t && typeof t.name === 'string')
    .map(t => ({ name: t.name as string, readOnly: t.readOnly === true, destructive: t.destructive === true }));
}
/**
 * The server a context's Linear is read and changed on: the first of its accounts (linearAccounts) whose Linear is
 * connected, as Connectors last checked, and is Linear's own. With none, it says what to sign in where. `doing` words the
 * refusals for a read or a change.
 */
export function linearServer(h: Harness, c: TaskContext & { linear: string }, doing: 'read' | 'change' = 'read'): LinearServer & { stored: ConnectorTool[] } {
  const all = linearAccounts(h.cfg, c.context), label = (a: string) => h.accounts.label(a);
  // Linear is a connector, which needs a Claude login: an API-key account is never tried
  const accounts = all.filter(a => h.accounts.kind(a) !== 'apiKey');
  if (all.length && !accounts.length) throw new LinearError(needsLogin('Linear', label(all[0])));
  if (!accounts.length) {
    throw new LinearError(Object.values(h.cfg.projects).some(p => p.context === c.context)
      ? `${c.label}'s projects leave no account they may all use, so Nova has none to ${doing} Linear on.`
      : `${c.label} has no projects, so no account of its own to ${doing} Linear on: add its project in Settings → Projects.`);
  }
  let refused: string | null = null;
  const not: [string, string][] = [];
  for (const a of accounts) {
    const rows = h.store.all<ConnectorRow>("SELECT * FROM connector_status WHERE account = ? AND service = 'linear' ORDER BY server", a);
    const on = rows.filter(r => r.status === 'connected');
    for (const r of on) {
      const s = linearServerOf(r);
      if ('why' in s) { refused ??= `Linear on ${label(a)} isn't Linear's own server (${s.why}), so Nova doesn't ${doing === 'read' ? 'read it' : 'change anything through it'}.`; continue; }
      return { account: a, server: r.server, key: sessionKey(r.server), config: s.config, stored: storedTools(r) };
    }
    if (on.length) continue;
    const st = rows[0]?.status;
    not.push([a, !st ? "isn't connected" : st === 'needs-auth' ? 'needs signing in' : st === 'failed' ? 'failed to connect' : st === 'disabled' ? 'is switched off' : `is ${lineOf(st, 20)}`]);
  }
  if (refused) throw new LinearError(refused);
  // "isn't connected on Work A or Work B", "needs signing in on Work A, and isn't connected on Work B"
  const groups: [string, string[]][] = [];
  for (const [a, phrase] of not) { const g = groups.find(x => x[0] === phrase); if (g) g[1].push(label(a)); else groups.push([phrase, [label(a)]]); }
  throw new LinearError(`Linear ${groups.map(([phrase, names]) => `${phrase} on ${names.join(' or ')}`).join(', and ')}, ${c.label}'s accounts: sign in to Linear on ${label(accounts[0])}, in Settings → Connectors.`);
}
/**
 * Why a read may not call `tool`, or null when it may: it must be one of LINEAR_READS, listed as a read when Connectors
 * last checked the account, and marked as a read by the server now. A tool marked destructive is a change, whatever
 * else it says.
 */
export function readRefusal(tool: string, stored: ConnectorTool[], live: ConnectorTool[], where: string): string | null {
  if (!LINEAR_READS.has(tool)) return `${tool} isn't one of the Linear reads Nova makes.`;
  const was = stored.find(t => t.name === tool);
  if (!was || !was.readOnly || was.destructive) return `Linear on ${where} has no ${tool} that only reads, as Connectors last checked: check it again there.`;
  const now = live.find(t => t.name === tool);
  if (!now) return `Linear on ${where} has no ${tool} now, so Nova doesn't call it.`;
  if (!now.readOnly || now.destructive) return `Linear on ${where} marks ${tool} as a change, so Nova doesn't call it: it only reads.`;
  return null;
}
/**
 * Why an update may not call the change `tool`, or null when it may: it must be one of LINEAR_CHANGES, and the account's
 * Linear must have it, as Connectors last checked and now. Its marks don't decide: its arguments are fixed in code.
 */
export function changeRefusal(tool: string, stored: ConnectorTool[], live: ConnectorTool[], where: string): string | null {
  if (!LINEAR_CHANGES.has(tool)) return `${tool} isn't one of the Linear changes Nova makes.`;
  if (!stored.some(t => t.name === tool)) return `Linear on ${where} has no ${tool}, as Connectors last checked: check it again there.`;
  if (!live.some(t => t.name === tool)) return `Linear on ${where} has no ${tool} now, so Nova doesn't call it.`;
  return null;
}
/**
 * An update session's gate: why it may not make this call, or null when it may. Only LINEAR_UPDATES, each with exactly
 * its arguments: list_teams none; list_issue_statuses the team; save_issue an issue's key and a state's id, so it moves
 * the issue and changes nothing else; save_comment an issue's key and the text, so it adds a new comment, never editing
 * or answering another (no id, no parentId).
 */
export function updateRefusal(tool: string, args: Record<string, unknown>): string | null {
  if (!LINEAR_UPDATES.has(tool)) return `${tool} isn't one of the Linear calls linear_update makes.`;
  const has = Object.keys(args ?? {}).sort().join(',');
  const text = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max;
  const key = (v: unknown) => typeof v === 'string' && ISSUE_KEY.test(v);
  switch (tool) {
    case 'list_teams': return has === '' ? null : 'list_teams is called with nothing here.';
    case 'list_issue_statuses': return has === 'team' && text(args.team, ID_MAX) ? null : "list_issue_statuses is called with the team alone here.";
    case 'save_issue': return has === 'id,state' && key(args.id) && text(args.state, ID_MAX) ? null : "save_issue is called with an issue's key and a state's id alone: it changes nothing else.";
    case 'save_comment': return has === 'body,issueId' && key(args.issueId) && text(args.body, COMMENT_MAX) ? null : "save_comment is called with an issue's key and the comment alone: it adds a new comment, and edits or answers none.";
  }
  return `${tool} isn't one of the Linear calls linear_update makes.`;
}
/** A read session's gate: only LINEAR_READS. */
const readGate: LinearGate = tool => (LINEAR_READS.has(tool) ? null : `${tool} isn't one of the Linear reads Nova makes.`);

// ---------- the session ----------

const LINEAR_WORDS = { label: 'Linear', doing: 'read Linear', said: (m: string) => new LinearError(m), late: (m: string) => new LinearTimeout(m) };
/**
 * A session on one account's Linear server, as src/mcpcall.ts holds one: no prompt, no tools, none of the owner's
 * settings and no server but Linear's, and no model turn. `may` says which calls it makes: the reads alone unless an
 * update passes its own gate (updateRefusal). A call the server answers as an error throws, with the server's words.
 */
export function openLinearSession(h: Harness, s: LinearServer, signal: AbortSignal, may: LinearGate = readGate): Promise<LinearSession> {
  return openMcpSession(h, s, signal, may, LINEAR_WORDS);
}

// ---------- the reads, and the copy ----------

interface LinearRow {
  context: string; key: string; title: string; description: string | null; state: string; state_type: string | null; status: TaskStatus;
  priority: number; due: string | null; labels: string; assignee: string | null; assignee_id: string | null; mine: number; project: string | null;
  url: string | null; updated_at: number | null; ended_at: number | null;
}
/** Where a context's reading stands, kept in kv under linear:<context>. */
interface ReadState { at: number | null; tried: number | null; error: string | null; account: string | null; me: string | null; more: boolean }
const NO_READ: ReadState = { at: null, tried: null, error: null, account: null, me: null, more: false };
/** What one read found. */
interface Read { issues: LinearIssue[]; account: string; me: string | null; more: boolean }

/**
 * A copy as each state push carries it, to the Mac and the phone: at most PAGE_MAX characters of issues, the owner's own first
 * and then the rest in a list's order, with how many were left out. The copy itself, which list_tasks reads, stays whole.
 */
export function carried(copy: LinearCopy): LinearCopy {
  const keep = new Set<string>();
  let size = 0;
  for (const i of [...copy.issues.filter(x => x.mine), ...copy.issues.filter(x => !x.mine)]) {
    const n = JSON.stringify(i).length + 1;
    if (size + n > PAGE_MAX) break;
    size += n;
    keep.add(i.key);
  }
  if (keep.size === copy.issues.length) return copy;
  const issues = copy.issues.filter(i => keep.has(i.key));
  return { ...copy, issues, left: copy.issues.length - issues.length };
}

/** Why a read is given up on when Nova stops. */
const STOPPING = 'Nova is stopping';
/** A failure as one line for the page and Nova: redacted, at most 300 characters. */
const said = (s: string) => lineOf(redact(s), 300);

export class LinearSync {
  private h: Harness;
  private running: Promise<void> | null = null;
  /** The read under way and its session: stopping Nova ends them at once. */
  private reading: AbortController | null = null;
  private session: LinearSession | null = null;
  private lastStart = 0;
  private first: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** A change was made while a read was under way, which may have read before it: one more read follows that one. */
  private again = false;
  /** The updates under way: stopping Nova gives them up, and ends their sessions at once. */
  private updating = new Set<AbortController>();
  /** How a session on an account's Linear is opened, a read's or with an update's gate; tests put a stand-in here. */
  open: (s: LinearServer, signal: AbortSignal, may?: LinearGate) => Promise<LinearSession>;
  /** How long one read, or one update, may take in all; tests shorten them. */
  readMs = READ_MS;
  updateMs = UPDATE_MS;
  constructor(h: Harness) {
    this.h = h;
    this.open = (s, signal, may) => openLinearSession(h, s, signal, may);
  }

  /** The contexts whose tasks are a Linear team's issues. */
  contexts(): (TaskContext & { linear: string })[] { return taskContexts(this.h.cfg).filter((c): c is TaskContext & { linear: string } => !!c.linear); }

  /** Reads a minute after Nova starts, once Connectors has checked the accounts (connectors.ts), then every five minutes. */
  start() {
    this.stop();
    if (process.env.NOVA_NO_AGENTS) return;
    this.first = setTimeout(() => void this.sync(), 60_000);
    this.first.unref?.();
    this.timer = setInterval(() => void this.sync(), EVERY_MS);
    this.timer.unref?.();
  }
  /** No more reads; one under way is given up on, and its session closed now, as are updates under way: Nova exits right after. */
  stop() {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = this.timer = null;
    this.again = false;
    this.reading?.abort(new Error(STOPPING));
    void this.session?.close().catch(() => {});
    for (const ac of this.updating) ac.abort(new Error(STOPPING));
  }

  /**
   * After a change Nova made in Linear: the copy is read again now, so the Tasks page shows it, or right after the read
   * under way, which may have read the issue before it changed. Only one more read waits, however many changes come.
   */
  afterChange() {
    if (this.running) { this.again = true; return; }
    void this.begin(Date.now());
  }

  /** Reads every Linear context's issues now, unless a read is under way: then that one is shared. */
  sync(): Promise<void> { return this.begin(Date.now()); }

  /**
   * What the page asks for: a read when Tasks opens on a copy over a minute old ('open'), or Refresh ('press'). Either
   * waits PRESS_MS after any read started; a press told to wait hears how long. While a read is under way, it is shared.
   */
  ask(why: 'open' | 'press', now = Date.now()): { started: boolean; running: boolean; wait?: number } {
    if (!this.contexts().length) return { started: false, running: false };
    if (this.running) return { started: false, running: true };
    const gap = now - this.lastStart;
    if (why === 'open') {
      const fresh = this.contexts().every(c => { const at = this.state(c.context).at; return at != null && now - at < STALE_MS; });
      if (fresh || gap < PRESS_MS) return { started: false, running: false };
    } else if (gap < PRESS_MS) return { started: false, running: false, wait: Math.ceil((PRESS_MS - gap) / 1000) };
    void this.begin(now);
    return { started: true, running: true };
  }

  /** Starts a read, claimed before anything is awaited, so a second ask meanwhile shares it. */
  private begin(at: number): Promise<void> {
    if (this.running) return this.running;
    if (!this.contexts().length) return Promise.resolve();
    this.lastStart = at;
    let done!: () => void;
    this.running = new Promise<void>(r => (done = r));
    const running = this.running;
    this.h.store.changed('tracker');
    // a failure past each team's own (one recording it, say) is logged, never left to stop Nova
    void this.readAll().catch(e => { try { this.h.store.event('warning', said(`Reading Linear failed: ${String((e as Error)?.message ?? e)}`)); } catch { /* nothing more to do */ } }).finally(() => {
      this.running = null;
      done();
      this.h.store.changed('tracker');
      // a change made while it read: once more, so the copy holds it
      if (this.again) { this.again = false; void this.begin(Date.now()); }
    });
    return running;
  }

  private async readAll() {
    for (const c of this.contexts()) {
      const ac = new AbortController(), t = setTimeout(() => ac.abort(new Error('the read took too long')), this.readMs);
      t.unref?.();
      this.reading = ac;
      try {
        const r = await this.read(c, ac.signal);
        this.save(c.context, r.issues);
        const now = Date.now();
        this.setState(c.context, { at: now, tried: now, error: null, account: r.account, me: r.me, more: r.more });
      } catch (e) {
        const why = e instanceof LinearError ? e.message : `Linear failed: ${String((e as Error)?.message ?? e)}`;
        this.setState(c.context, { ...this.state(c.context), tried: Date.now(), error: said(why) });
      } finally {
        clearTimeout(t);
        this.reading = null;
      }
    }
  }

  /** One read of a context's team: who is signed in, the team, its states, then each state's issues page by page. */
  private async read(c: TaskContext & { linear: string }, signal: AbortSignal): Promise<Read> {
    const srv = linearServer(this.h, c), where = this.h.accounts.label(srv.account), stored = srv.stored;
    // who "me" is: whoami, or get_user's "me" where the account's Linear has no whoami
    const storedRead = (t: string) => !readRefusal(t, stored, stored, where);
    const meTool = storedRead('whoami') || !storedRead('get_user') ? 'whoami' : 'get_user';
    const needs = [meTool, 'list_teams', 'list_issue_statuses', 'list_issues'];
    for (const t of needs) { const why = readRefusal(t, stored, stored, where); if (why) throw new LinearError(why); }
    const { config, key, account, server } = srv;
    const opening = this.open({ account, server, key, config }, signal);
    let session: LinearSession;
    try { session = await until(opening, signal); } catch (e) {
      // a session that opens after the read gave up is closed at once
      opening.then(x => x.close(), () => {});
      throw this.why(e, where, signal);
    }
    this.session = session;
    try {
      const live = await until(session.tools(), signal);
      for (const t of needs) { const why = readRefusal(t, stored, live, where); if (why) throw new LinearError(why); }
      const call = (tool: string, args: Record<string, unknown>) => {
        const why = readRefusal(tool, stored, live, where);
        if (why) return Promise.reject(new LinearError(why));
        return until(session.call(tool, args), signal);
      };
      const me = personOf(await call(meTool, meTool === 'get_user' ? { query: 'me' } : {}));
      const team = teamOf(await call('list_teams', {}), c.linear, where);
      const states = statesIn(listIn(await call('list_issue_statuses', { team })) ?? []);
      const byId = new Map(states.filter(s => s.id).map(s => [s.id!, s])), byName = new Map(states.map(s => [norm(s.name), s]));
      const now = Date.now(), since = now - ENDED_SHOWN_MS, sinceIso = new Date(since).toISOString();
      const kept = new Map<string, LinearIssue>();
      let pages = 0, more = false, reached = 0;
      // each state's issues, work under way first; a team whose states can't be read is read whole
      const order: (State | null)[] = states.length ? [...states].sort((a, b) => READ_ORDER[a.status] - READ_ORDER[b.status]) : [null];
      read: for (const [n, st] of order.entries()) {
        reached = n + 1;
        let cursor: string | undefined;
        for (;;) {
          if (pages >= TEAM_PAGES) { more = true; break read; }
          const ended = !!st && ENDED.has(st.status);
          const args: Record<string, unknown> = { team, ...(st ? { state: st.id ?? st.name } : {}), limit: PAGE, includeArchived: false, orderBy: 'updatedAt', ...(ended ? { updatedAt: sinceIso } : {}), ...(cursor ? { cursor } : {}) };
          const data = await call('list_issues', args);
          pages++;
          const list = listIn(data);
          if (!list) throw new LinearError(`Linear on ${where} answered list_issues with something that isn't a list of issues.`);
          for (const raw of list.slice(0, PAGE * 3)) {
            const i = this.issueOf(raw, c.linear, byId, byName, me);
            // an ended issue shows for two weeks after it ended
            if (!i || (ENDED.has(i.status) && (i.endedAt ?? i.updatedAt ?? now) < since)) continue;
            const had = kept.get(i.key);
            if (had) { if ((i.updatedAt ?? 0) > (had.updatedAt ?? 0)) kept.set(i.key, i); continue; }
            if (kept.size >= MAX_ISSUES) { more = true; break read; }
            kept.set(i.key, i);
          }
          const next = nextCursor(data, cursor);
          if (kept.size >= MAX_ISSUES && (next || n < order.length - 1)) { more = true; break read; }
          if (!next || !list.length) break;
          cursor = next;
        }
      }
      // the team's issues overflowed the copy: the owner's own are read apart, so no flood pushes their open work out of
      // All. First the open states the team's read didn't reach, a page of each by state as it reads them; then all of the
      // owner's by who they are assigned to, newest first, in the pages left. Their open ones are kept first, then ended ones.
      // With no Linear id for the owner, nothing read could be theirs, so none of this is read.
      if (more && me.id) {
        const ownIssues = new Map<string, LinearIssue>();
        const take = (data: unknown) => {
          const list = listIn(data);
          if (!list) throw new LinearError(`Linear on ${where} answered list_issues with something that isn't a list of issues.`);
          for (const raw of list.slice(0, PAGE * 3)) {
            const i = this.issueOf(raw, c.linear, byId, byName, me);
            if (i?.mine && !kept.has(i.key) && !ownIssues.has(i.key) && !(ENDED.has(i.status) && (i.endedAt ?? i.updatedAt ?? now) < since)) ownIssues.set(i.key, i);
          }
          return list;
        };
        for (const st of order.slice(reached)) {
          if (!st || ENDED.has(st.status) || pages >= MAX_PAGES) continue;
          take(await call('list_issues', { team, state: st.id ?? st.name, limit: PAGE, includeArchived: false, orderBy: 'updatedAt' }));
          pages++;
        }
        const open = () => { let n = 0; for (const i of ownIssues.values()) if (!ENDED.has(i.status)) n++; return n; };
        let cursor: string | undefined;
        while (pages < MAX_PAGES && open() < MINE_MAX) {
          const data = await call('list_issues', { team, assignee: me.id, limit: PAGE, includeArchived: false, orderBy: 'updatedAt', ...(cursor ? { cursor } : {}) });
          pages++;
          const list = take(data);
          const next = nextCursor(data, cursor);
          if (!next || !list.length) break;
          cursor = next;
        }
        for (const i of [...ownIssues.values()].sort((a, b) => Number(ENDED.has(a.status)) - Number(ENDED.has(b.status))).slice(0, MINE_MAX)) kept.set(i.key, i);
      }
      return { issues: [...kept.values()], account, me: me.label, more };
    } catch (e) {
      throw this.why(e, where, signal);
    } finally {
      this.session = null;
      await session.close().catch(() => {});
    }
  }

  /**
   * A read's or an update's failure in words: Nova's own as they are; one that ran out of time, or needs signing in, said
   * plainly; the rest quoted, as Linear or Claude Code said it. An update's come before it changed anything.
   */
  private why(e: unknown, where: string, signal: AbortSignal, doing: 'read' | 'change' = 'read'): LinearError {
    const stopping = signal.aborted && (signal.reason as Error)?.message === STOPPING;
    if (signal.aborted && doing === 'change') return new LinearError(stopping ? 'Nova stopped before it changed anything in Linear.' : `Linear on ${where} took too long to answer, so Nova changed nothing.`);
    if (signal.aborted) return new LinearError(stopping ? 'Nova stopped while it read Linear: it reads again once it is back.' : `Linear on ${where} took too long to answer, so Nova stopped reading.`);
    if (e instanceof LinearError) return e;
    const msg = String((e as Error)?.message ?? e);
    if (/requires authentication|mcp_authenticate|needs-auth|\b401\b|unauthori[sz]ed/i.test(msg)) return new LinearError(`Linear needs signing in again on ${where}: sign in to Linear there, in Settings → Connectors.`);
    return new LinearError(`Linear on ${where} failed: ${msg}`);
  }

  /**
   * Changes a context's team's issues, on the owner's go-ahead (linear_update): each moved to one state, a comment added
   * to each, or both. It runs on the account a read of the context would use, in a session that makes only the calls
   * updateRefusal allows: list_teams and list_issue_statuses to find the state's id (only when there is a state), then for
   * each issue save_issue with its key and that id, then save_comment with its key and the comment. An issue that didn't
   * move gets no comment. Until the first change it throws, saying why, with nothing changed; from then on each issue's
   * outcome is its own, reported and never thrown. After any change the copy is read again.
   */
  async update(c: TaskContext & { linear: string }, change: LinearChange): Promise<LinearUpdate> {
    const keys = [...new Set(change.keys)];
    const state = change.state?.replace(/\s+/g, ' ').trim() || null, comment = change.comment?.trim() || null;
    if (!keys.length || keys.length > UPDATE_MAX || keys.some(k => !ISSUE_KEY.test(k) || !k.startsWith(`${c.linear}-`))) throw new LinearError(`Nova changes 1 to ${UPDATE_MAX} of ${c.linear}'s issues at a time, by their keys like ${c.linear}-99.`);
    if (!state && !comment) throw new LinearError('Nothing to change: give a state to move them to, a comment to add, or both.');
    if (comment && comment.length > COMMENT_MAX) throw new LinearError(`Keep the comment to ${COMMENT_MAX} characters; this one has ${comment.length}.`);
    const srv = linearServer(this.h, c, 'change'), where = this.h.accounts.label(srv.account), stored = srv.stored;
    // the calls it needs, checked as Connectors last saw the account before anything opens, and again on the server once it does
    const reads = state ? ['list_teams', 'list_issue_statuses'] : [], changes = [...(state ? ['save_issue'] : []), ...(comment ? ['save_comment'] : [])];
    const refusal = (live: ConnectorTool[]) => [...reads.map(t => readRefusal(t, stored, live, where)), ...changes.map(t => changeRefusal(t, stored, live, where))].find(Boolean) ?? null;
    const early = refusal(stored);
    if (early) throw new LinearError(early);
    const ac = new AbortController(), t = setTimeout(() => ac.abort(new Error('the update took too long')), this.updateMs);
    t.unref?.();
    this.updating.add(ac);
    const signal = ac.signal, { config, key, account, server } = srv;
    const out: LinearDone[] = keys.map(k => ({ key: k, moved: false, commented: false, why: null, unsure: false }));
    let to: (State & { id: string }) | null = null;
    try {
      const opening = this.open({ account, server, key, config }, signal, updateRefusal);
      let session: LinearSession;
      try { session = await until(opening, signal); } catch (e) {
        // a session that opens after the update gave up is closed at once
        opening.then(x => x.close(), () => {});
        throw this.why(e, where, signal, 'change');
      }
      // every call through the update's own gate too, whatever session the stand-in or Claude Code gives
      const call = (tool: string, args: Record<string, unknown>) => {
        const why = updateRefusal(tool, args);
        return why ? Promise.reject(new LinearError(why)) : until(session.call(tool, args), signal);
      };
      try {
        try {
          const live = await until(session.tools(), signal);
          const now = refusal(live);
          if (now) throw new LinearError(now);
          if (state) {
            const team = teamOf(await call('list_teams', {}), c.linear, where);
            const list = listIn(await call('list_issue_statuses', { team }));
            if (!list) throw new LinearError(`Linear on ${where} answered list_issue_statuses with something that isn't a list of states.`);
            to = pickState(statesIn(list), state, c.linear);
          }
        } catch (e) { throw this.why(e, where, signal, 'change'); }
        // from here on, each issue's outcome is its own
        for (const o of out) {
          if (signal.aborted) { o.why = `not tried: ${this.stopped(signal)}`; continue; }
          if (to) {
            const r = await this.attempt(() => call('save_issue', { id: o.key, state: to!.id }), signal, where);
            if (r) {
              o.unsure = r.unsure;
              o.why = r.unsure
                ? `${r.why}, so it may or may not have moved to ${to.name}${comment ? ', and no comment was added' : ''}: the Tasks page shows which after Nova's next read`
                : `not moved${comment ? ' or commented on' : ''}: ${r.why}`;
              continue;
            }
            o.moved = true;
          }
          if (comment) {
            const r = await this.attempt(() => call('save_comment', { issueId: o.key, body: comment }), signal, where);
            if (r) { o.unsure = r.unsure; o.why = r.unsure ? `${r.why}, so the comment may or may not have been added: look at the issue in Linear` : `not commented on: ${r.why}`; continue; }
            o.commented = true;
          }
        }
      } finally {
        await session.close().catch(() => {});
      }
    } finally {
      clearTimeout(t);
      this.updating.delete(ac);
    }
    if (out.some(o => o.moved || o.commented || o.unsure)) this.afterChange();
    return { account, state: to?.name ?? null, issues: out };
  }

  /** Why an update stopped before it was done: Nova stopping, or its time running out. */
  private stopped(signal: AbortSignal): string {
    return (signal.reason as Error)?.message === STOPPING ? 'Nova stopped' : 'the update ran out of time';
  }

  /**
   * One change, and why it isn't known to be made when it isn't: null when Linear answered it as done. A call refused
   * before it went out, or one Linear answered with an error, wasn't made; one Linear didn't answer in time, or not
   * readably, may have been (`unsure`).
   */
  private async attempt(change: () => Promise<unknown>, signal: AbortSignal, where: string): Promise<{ why: string; unsure: boolean } | null> {
    try {
      const answer = await change();
      return answer === '' || answer == null ? { why: 'Linear gave no readable answer', unsure: true } : null;
    } catch (e) {
      if (signal.aborted) return { why: `Linear hadn't answered when ${this.stopped(signal)}`, unsure: true };
      if (e instanceof LinearTimeout) return { why: `Linear didn't answer within ${CALL_MS / 1000} s`, unsure: true };
      if (e instanceof LinearError) return { why: e.message.replace(/\.$/, ''), unsure: false };
      const msg = String((e as Error)?.message ?? e);
      if (/requires authentication|mcp_authenticate|needs-auth|\b401\b|unauthori[sz]ed/i.test(msg)) return { why: `Linear needs signing in again on ${where}: sign in to Linear there, in Settings → Connectors`, unsure: false };
      return { why: `Linear said: ${said(msg).replace(/\.$/, '')}`, unsure: false };
    }
  }

  /**
   * One issue from Linear's answer, as the copy keeps it: its own team's, with a key that is one, and its text made safe.
   * Linear's MCP server gives the key (ENG-330) as the issue's `id`, with its own id as `uuid`; Linear's API calls the key
   * `identifier`. Whichever field holds it, only a key of the team's shape counts, so a uuid in `id` is never taken for one.
   */
  private issueOf(raw: unknown, team: string, byId: Map<string, State>, byName: Map<string, State>, me: Person): LinearIssue | null {
    const r = obj(raw), isKey = (v: unknown): v is string => typeof v === 'string' && new RegExp(`^${team}-\\d{1,7}$`).test(v);
    const key = [own(r, 'identifier'), own(r, 'key'), own(r, 'id')].find(isKey);
    if (!r || !key) return null;
    const st = own(r, 'state') ?? own(r, 'status'), so = obj(st);
    const stName = typeof st === 'string' ? st : own(so, 'name');
    const known = byId.get(idOf(own(so, 'id')) ?? idOf(own(r, 'stateId')) ?? '') ?? (typeof stName === 'string' ? byName.get(norm(stName)) : undefined);
    const type = known?.type ?? (typeof own(so, 'type') === 'string' ? norm(own(so, 'type')) : null) ?? [own(r, 'statusType'), own(r, 'stateType')].map(t => (typeof t === 'string' ? norm(t) : null)).find(t => !!t) ?? null;
    const state = lineOf(stName, STATE_MAX) || known?.name || 'Unknown';
    const labelsRaw = own(r, 'labels'), labelList = Array.isArray(labelsRaw) ? labelsRaw : listIn(labelsRaw) ?? [];
    const labels: string[] = [];
    for (const l of labelList.slice(0, 100)) {
      const t = lineOf(nameOf(l), LABEL_MAX);
      if (t && !labels.some(x => x.toLowerCase() === t.toLowerCase())) labels.push(t);
      if (labels.length >= LABELS_MAX) break;
    }
    const a = own(r, 'assignee'), assignee = lineOf(nameOf(a), NAME_MAX) || null;
    const assigneeId = idOf(own(r, 'assigneeId')) ?? idOf(own(obj(a), 'id'));
    // the owner's only when Linear gives the assignee's id and it is the signed-in user's: a name, display name or email
    // is Linear's text, and a teammate can have the owner's
    const mine = !!assigneeId && assigneeId === me.id;
    return {
      key, title: lineOf(own(r, 'title'), TITLE_MAX) || key, description: lineOf(own(r, 'description'), DESCRIPTION_MAX) || null,
      state, stateType: type, status: stateStatus(type, state), priority: priorityOf(own(r, 'priority')), due: dueOf(own(r, 'dueDate') ?? own(r, 'due')), labels,
      assignee, assigneeId, mine, project: lineOf(nameOf(own(r, 'project')), PROJECT_MAX) || null, url: linearUrl(own(r, 'url')),
      updatedAt: timeOf(own(r, 'updatedAt')), endedAt: timeOf(own(r, 'completedAt')) ?? timeOf(own(r, 'canceledAt')) ?? timeOf(own(r, 'cancelledAt')),
    };
  }

  /** The copy of a context's issues, replaced whole in one transaction. */
  private save(context: string, issues: LinearIssue[]) {
    const db = this.h.store.db;
    const insert = db.prepare('INSERT OR REPLACE INTO linear_issues (context, key, title, description, state, state_type, status, priority, due, labels, assignee, assignee_id, mine, project, url, updated_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM linear_issues WHERE context = ?').run(context);
      for (const i of issues) insert.run(context, i.key, i.title, i.description, i.state, i.stateType, i.status, i.priority, i.due, JSON.stringify(i.labels), i.assignee, i.assigneeId, i.mine ? 1 : 0, i.project, i.url, i.updatedAt, i.endedAt);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw e;
    }
  }

  private state(context: string): ReadState {
    try { return { ...NO_READ, ...JSON.parse(this.h.store.getKv(`linear:${context}`) ?? '{}') }; } catch { return { ...NO_READ }; }
  }
  private setState(context: string, s: ReadState) { this.h.store.setKv(`linear:${context}`, JSON.stringify(s)); }

  /**
   * A context's issues as the copy holds them: its own team's only, ended ones for two weeks after they ended. Each row
   * is made safe again as it is read, as when it was saved, so the table holds no trust of its own.
   */
  issues(c: TaskContext): LinearIssue[] {
    if (!c.linear) return [];
    const since = Date.now() - ENDED_SHOWN_MS, team = new RegExp(`^${c.linear}-\\d{1,7}$`);
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return this.h.store.all<LinearRow>('SELECT * FROM linear_issues WHERE context = ? LIMIT ?', c.context, MAX_ISSUES * 2).filter(r => typeof r.key === 'string' && team.test(r.key)).map((r): LinearIssue => {
      let labels: unknown = [];
      try { labels = JSON.parse(String(r.labels)); } catch { /* none */ }
      const state = lineOf(r.state, STATE_MAX) || 'Unknown', type = typeof r.state_type === 'string' ? norm(r.state_type) : null;
      return {
        key: r.key, title: lineOf(r.title, TITLE_MAX) || r.key, description: lineOf(r.description, DESCRIPTION_MAX) || null, state, stateType: type,
        status: Object.hasOwn(READ_ORDER, r.status) ? r.status : stateStatus(type, state), priority: priorityOf(r.priority), due: dueOf(r.due),
        labels: (Array.isArray(labels) ? labels : []).slice(0, LABELS_MAX).map(l => lineOf(l, LABEL_MAX)).filter(Boolean),
        // a row with no assignee id is no one's own, as when it was read: a copy kept before that rule may say otherwise
        assignee: lineOf(r.assignee, NAME_MAX) || null, assigneeId: idOf(r.assignee_id), mine: r.mine === 1 && idOf(r.assignee_id) !== null, project: lineOf(r.project, PROJECT_MAX) || null,
        url: linearUrl(r.url), updatedAt: num(r.updated_at), endedAt: num(r.ended_at),
      };
    }).filter(i => !ENDED.has(i.status) || (i.endedAt ?? i.updatedAt ?? Date.now()) >= since).sort(byPlace);
  }

  /** A context's copy as the Tasks page draws it, with where its reading stands. */
  view(c: TaskContext): LinearCopy {
    const s = this.state(c.context), day = today();
    const issues: LinearIssueView[] = this.issues(c).map(i => ({
      key: i.key, title: i.title, status: i.status, state: i.state, priority: i.priority, due: i.due, late: !!i.due && !ENDED.has(i.status) && i.due < day,
      labels: i.labels, assignee: i.assignee, mine: i.mine, project: i.project, url: i.url, endedAt: i.endedAt,
    }));
    return {
      team: c.linear ?? '', at: s.at, tried: s.tried, error: s.error, running: !!this.running, account: s.account, accountLabel: s.account ? this.h.accounts.label(s.account) : null,
      me: s.me, more: s.more, kept: issues.length, left: 0, issues,
    };
  }
}
