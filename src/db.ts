// Nova's state: one SQLite file. Every table is small; the dashboard reads it all.
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { asText, EVENT_LINE_MAX, eventLine, eventText, labelOldEvents } from './eventlog.ts';
import { labelOldStatusLines } from './statusline.ts';
import { clean, parseSteps, type Step } from './steps.ts';

/**
 * The database's format. Nova only ever adds tables and columns to it, so an older Nova reads a newer database: a
 * rollback can go back to any kept release. Raise this when a change would make the database unreadable for an older
 * Nova (a column renamed or dropped, a table rebuilt): a rollback to a release that knows a lower format is refused.
 */
export const DB_FORMAT = 1;

export interface Brief {
  goal: string;
  why?: string;
  done_when: string[];
  checks?: string[];
  out_of_scope?: string[];
  ask_if?: string[];
}

export interface JobRow {
  id: number; project: string; account: string; lead: string; title: string; brief: string;
  /** 'expert': an expert's task; 'coordinator': a lead's job (src/coordinator.ts); the others are team mode's, from before its cut. */
  kind: 'team' | 'quick' | 'answer' | 'expert' | 'coordinator'; status: string; phase: string; branch: string | null; worktree: string | null;
  fix_rounds: number; review_rounds: number; signoff_rounds: number; pr_url: string | null; result: string | null;
  review: string | null; created_at: number; updated_at: number;
  /** The objective the owner started that this job works on, and the repository and branch it started from. */
  objective_id: number | null; repo: string | null; base: string | null;
  /** For a job that continues an open pull request: its number, its branch, and the commit the job started from. */
  pr_number: number | null; pr_head: string | null; head_start: string | null;
  /** What the job is doing now, in one line: the harness writes it at every phase change, its steps at their checkpoints. */
  status_line: string | null;
  /** 1 when the owner asked for its pull request to open as a draft; a job of an objective follows its objective's instead. */
  pr_draft: number | null;
  /** 1 for a practice run (src/practice.ts): work redone on a copy of the past, which no one else sees and nothing publishes. */
  practice: number | null;
  /** The key of the lead's slice this expert's task does (src/coordinator.ts): one job per key and objective. */
  slice: string | null;
}
/** A lead's plan, as it submitted it (src/coordinator.ts): a row never changes but its decision, and Nova approves its exact text. */
export interface PlanRow {
  id: number; at: number; objective_id: number; job_id: number; body: string; hash: string;
  status: 'proposed' | 'approved' | 'changes' | 'superseded'; approved_hash: string | null; decided_at: number | null; decided_by: string | null; words: string | null;
}
/** What a chat message is about: its project and the task in it (a job, an objective or a pull request), and the account where it matters. */
export interface About { project?: string | null; jobId?: number | null; objectiveId?: number | null; pr?: number | null; account?: string | null }
/**
 * The owner's standing order to merge one pull request once its checks pass: at the commit it was on when they asked,
 * with only the checks they allowed to fail. Plain code carries it out; a failed check, new commits or a conflict end it.
 */
export interface OrderRow {
  id: number; at: number; project: string; repo: string; pr: number; title: string | null; head: string; allowed: string; words: string;
  request_mail: number | null; status: 'waiting' | 'merging' | 'merged' | 'cancelled' | 'failed'; reason: string | null; decided_at: number | null;
  /**
   * An automatic order's (src/auto.ts): the job whose judged commit it pins, and 1 when the hold it waits on shows its pull
   * request on the owner's ready card (any hold but its notice's wait and running checks). While it waits, `reason` is that hold.
   */
  job_id: number | null; hold_card: number | null;
}
/** A check the git watcher found failing for a reason outside the code (a used-up quota, say). It isn't counted while it keeps failing with the same message. */
export interface NoiseRow { project: string; name: string; detail: string | null; reason: string; at: number; by: string }
/** A comment the git watcher drafted for someone else's pull request; it goes out only when the owner posts it. */
export interface DraftRow {
  id: number; at: number; project: string; repo: string; pr: number; author: string | null; title: string | null;
  body: string; why: string | null; status: 'waiting' | 'posted' | 'discarded'; decided_at: number | null; url: string | null;
}
export interface ObjectiveRow {
  id: number; at: number; project: string; repo: string | null; base: string; account: string; lead: string;
  title: string; objective: string; why: string | null; done_when: string;
  /** merged and closed: its pull request merged, or closed without merging, so its work is finished. */
  status: 'waiting' | 'started' | 'cancelled' | 'stopped' | 'merged' | 'closed';
  starts_at: number | null; decided_at: number | null; decided_by: string | null; mail_id: number | null;
  /** An open pull request of the owner's that this objective continues on its own branch. */
  pr: number | null;
  /** The plan Nova and the owner agreed before it was handed over: what its expert works within. */
  design: string | null;
  /** 1 when Nova marked the work risky (security, logins, the sandbox, money, deleting data). */
  risky: number | null;
  /** The files and folders Nova expects the work to change, as a JSON list. */
  files: string | null;
  /** What Nova checked in the code itself before proposing, and the commit its base was at then. */
  findings: string | null; findings_sha: string | null;
  /** Started work the owner stopped: when, and their reason. Its jobs were cancelled then. */
  stopped_at: number | null; stopped_why: string | null;
  /** When it ended: dropped, stopped, or its pull request merged or closed. */
  finished_at: number | null;
  /** 1 when the owner asked for its pull requests to open as drafts, 0 when they asked for normal ones again. Only they mark one ready. */
  pr_draft: number | null;
  /** 1 for Nova's own check on itself (src/improve.ts): started by Nova, on its own repository, merged by itself unless it changes safety code. */
  self: number | null;
  /** A practice run's ticket, as JSON (src/practice.ts PracticeSpec): the merged pull request it redoes, and where it starts. */
  practice: string | null;
  /** What the work will do, in Nova's words for the owner's phone when it starts by itself (the countdown). */
  notice: string | null;
  /** 1 when a lead runs it, in slices (src/coordinator.ts). Its `lead` is Nova's all the same, as every objective's since team mode. */
  coordinated: number | null;
  /** The objective of the same project whose owner's word it carries, when Nova proposed it to go on with that one (src/auto.ts). */
  continues: number | null;
}
/** One practice run's result (src/practice.ts): the merged pull request it redid, the grader's verdict, and what it took. */
export interface PracticeRow {
  id: number; at: number; kind: 'eval' | 'practice'; run_id: number | null; release: string | null; project: string; pr: number; title: string;
  objective_id: number | null; job_id: number | null;
  verdict: 'solved' | 'partly' | 'missed' | null; score: number | null; why: string | null; lesson: string | null; nova_fault: number | null;
  overlap: number | null; checks_passed: number | null; minutes: number | null; cost: number | null; finished_at: number | null;
}
/** One weekly evaluation: the release it measured, how many tickets it redoes, and its score against the last one's. */
export interface EvalRunRow {
  id: number; at: number; release: string | null; status: 'running' | 'done' | 'stopped'; total: number;
  score: number | null; prev_score: number | null; note: string | null; finished_at: number | null;
}
/** A decision Nova puts to the owner as buttons under its reply: the first option is its recommendation when `recommended`. */
/** Buttons under a chat line. `approval`: they answer that approval, and plain code decides it from their answer. */
export interface Choices { question: string; options: { label: string; description?: string }[]; recommended: boolean; approval?: number; /** answered by words said on a live call: one press may still answer it */ aloud?: boolean }
/**
 * Something the owner asked Nova for, recorded when Nova hands it over: new work (an objective), a GitHub request to a
 * project's git watcher, or a look-up. Its state is read live from what it points at; `words` is null when Nova raised it.
 */
/**
 * A task Nova sent to a session on one of the remote VMs through a desk (src/desk.ts): starting, then sent once the desk's
 * SendMessage went, answered once a reply came, and done on its FINAL: reply; or failed, timed out, or stopped by a restart.
 */
export interface VmTaskRow {
  id: number; at: number; session: string; task: string; read_only: number; account: string;
  status: 'starting' | 'sent' | 'answered' | 'done' | 'failed' | 'timeout' | 'stopped';
  desk_id: string; desk_name: string; task_id: number | null; replies: number; last_at: number | null; result: string | null; finished_at: number | null;
}
export interface TaskRow {
  id: number; at: number; project: string | null; kind: 'work' | 'github' | 'lookup' | 'errand' | 'vm'; title: string; words: string | null; chat_id: number | null;
  objective_id: number | null; pr: number | null; mail_id: number | null; done_at: number | null; outcome: string | null;
  /** An errand with connectors that carries it out. */
  errand_id: number | null;
}
/** One MCP server an account's sessions can reach, as its last check found it. Account 'nova' holds Nova's own (AWS, OpenRouter). */
export interface ConnectorRow {
  account: string; server: string; service: string; status: string; config: string | null; tools: string; error: string | null; at: number;
}
/** A task an errand agent did with connectors, before Nova used them itself: kept, so old tasks still show what became of them. */
export interface ErrandRow {
  id: number; at: number; task: string; services: string; project: string | null; account: string; status: 'running' | 'waiting' | 'done' | 'failed';
  session_id: string | null; approval_id: number | null; task_id: number | null; result: string | null; finished_at: number | null;
  /** What the owner said go ahead to, in plain words: the errand may make these changes. Null: it only reads. */
  changes: string | null;
}
export interface StepRow {
  id: number; job_id: number; key: string; title: string; role: string; brief: string; depends_on: string;
  status: string; account: string | null; session_id: string | null; worktree: string | null; branch: string | null;
  report: string | null; next_message: string | null; attempts: number; created_at: number; updated_at: number;
  /** The files or folders it changes, as a JSON list; null when its lead didn't say. */
  owns: string | null;
}
export interface MailRow {
  id: number; at: number; from_addr: string; to_addr: string; project: string | null; job_id: number | null;
  kind: string; subject: string; body: string; files: string | null; via: string; read_at: number | null;
  /** The objective it is about: given, or that of its job. Its thread shows it. */
  objective_id: number | null;
  /**
   * Who handed it over, when that isn't its sender: an expert's question or report that the harness delivers to Nova,
   * or the owner's words that Nova passes on to an expert. The Map draws its line from them, and the thread names them.
   */
  handed_by: string | null;
}
export interface ApprovalRow {
  id: number; at: number; job_id: number | null; step_id: number | null; agent: string; tool: string; input: string;
  key: string; summary: string; reason: string; status: string; decided_at: number | null; used: number;
}
/**
 * How the owner works, as Nova noted it: a rule they stated (`words` are their message, `chat_id` its line), or a habit
 * Nova saw in their choices (`words` are the evidence). Active ones go into Nova's turns and the experts' notes; `project` null
 * holds everywhere.
 */
export interface WayRow {
  id: number; at: number; kind: 'rule' | 'habit'; text: string; project: string | null; words: string; chat_id: number | null; active: number; updated_at: number;
  /** The context it holds for, all of whose projects follow it; with neither this nor a project it holds everywhere. */
  context: string | null;
}
/**
 * What one agent is doing, as its runs show it: Nova, a task's step, a watcher, an errand (and an old lead's or reviewer's row). Kept by
 * runtime.ts from what each run says (start, its lines, its tool calls, its steps, its end) and by the harness when a
 * step waits on someone. `stale` is written only after a restart cut a run off; the read side adds stale and idle by
 * time. `line` and `tool` hold only labelled forms (src/steps.ts), never a run's raw text or a tool's input. Rows kept
 * from before that are labelled once at start-up (labelOldAgentStates).
 */
export interface AgentStateRow {
  address: string; project: string | null; job_id: number | null; step_id: number | null; role: string;
  state: 'working' | 'needs-you' | 'done' | 'failed' | 'stale'; line: string | null; tool: string | null; updated_at: number;
  /** When its latest run started: its steps are that run's, and they stay readable after it ends. */
  since: number | null;
}
/** An agent's state as the pages get it: its run's latest few steps, oldest first, and how many the run has. */
export type AgentStateView = AgentStateRow & { steps: Step[]; step_count: number };
/** How many of a run's latest steps each agent's state carries; the whole list is a route of its own. */
export const LATEST_STEPS = 5;
/**
 * agent_state's columns apart from its steps, which are read only where they are wanted, and its run id, which only
 * the store reads: a number no other run has had, so each run writes only to the row it started (see agentStart).
 */
const AGENT_COLUMNS = 'address, project, job_id, step_id, role, state, line, tool, updated_at, since';
/**
 * How many of the latest replies with steps carry them in the Mac's and the phone's state. An older reply carries only
 * its counts, and its fold fetches the steps from GET /api/chat/<id>/steps when it opens.
 */
export const CHAT_STEPS_LATEST = 20;
/** A line of the chat with the owner, as stored: `steps` is a reply's steps as JSON, `choices` its buttons as JSON. */
export interface ChatRow {
  id: number; at: number; who: string; text: string; project: string | null; job_id: number | null; objective_id: number | null; pr: number | null;
  account: string | null; kind: string | null; choices: string | null; chosen: string | null; steps: string | null; worked_ms: number | null;
  /** 'nubla' for a line Nubla said, the owner's secretary; null for Nova's and everyone else's. */
  persona: string | null;
  /** Its stream: null for the main chat, 'o<id>' for an objective's thread; `headline` 1 when it shows in the main chat too. */
  stream: string | null; headline: number | null;
}
/**
 * A chat line as the states send it. `steps` is null for a line without steps and for an older reply's (see
 * CHAT_STEPS_LATEST); `step_count` (tool steps) and `thought_count` are on every line, counted as the fold counts them.
 */
export type ChatLine = Omit<ChatRow, 'steps'> & { steps: Step[] | null; step_count: number; thought_count: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY, project TEXT NOT NULL, account TEXT NOT NULL, lead TEXT NOT NULL, title TEXT NOT NULL,
  brief TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'plan',
  branch TEXT, worktree TEXT, fix_rounds INTEGER NOT NULL DEFAULT 0, review_rounds INTEGER NOT NULL DEFAULT 0,
  signoff_rounds INTEGER NOT NULL DEFAULT 0, pr_url TEXT, result TEXT, review TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS steps (
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL, role TEXT NOT NULL,
  brief TEXT NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, account TEXT, session_id TEXT,
  worktree TEXT, branch TEXT, report TEXT, next_message TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(job_id, key));
CREATE TABLE IF NOT EXISTS board (
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, at INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS project_board (
  id INTEGER PRIMARY KEY, project TEXT NOT NULL, at INTEGER NOT NULL, author TEXT NOT NULL, job_id INTEGER, kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS project_board_project ON project_board(project, id);
CREATE TABLE IF NOT EXISTS mail (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, project TEXT, job_id INTEGER,
  kind TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, files TEXT, via TEXT NOT NULL, read_at INTEGER);
CREATE INDEX IF NOT EXISTS mail_to ON mail(to_addr, read_at);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, job_id INTEGER, step_id INTEGER, agent TEXT NOT NULL, tool TEXT NOT NULL,
  input TEXT NOT NULL, key TEXT NOT NULL, summary TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL,
  decided_at INTEGER, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions (address TEXT PRIMARY KEY, role TEXT NOT NULL, project TEXT, account TEXT, session_id TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS usage (account TEXT PRIMARY KEY, five_hour REAL, seven_day REAL, five_hour_resets INTEGER, seven_day_resets INTEGER, status TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, job_id INTEGER, step_id INTEGER, agent TEXT, kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_job ON events(job_id);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS watch_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS automations (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, prompt TEXT NOT NULL, times TEXT NOT NULL, tz TEXT NOT NULL,
  output TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_slot INTEGER);
CREATE TABLE IF NOT EXISTS automation_runs (
  id INTEGER PRIMARY KEY, automation_id INTEGER NOT NULL, at INTEGER NOT NULL, slot INTEGER, trigger TEXT NOT NULL, status TEXT NOT NULL,
  finished_at INTEGER, session_id TEXT, error TEXT, card_count INTEGER NOT NULL DEFAULT 0, cost REAL, note TEXT);
CREATE TABLE IF NOT EXISTS news_cards (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, automation_id INTEGER NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
  summary TEXT NOT NULL, body TEXT NOT NULL, why TEXT, links TEXT NOT NULL, source TEXT, url TEXT, published TEXT,
  saved INTEGER NOT NULL DEFAULT 0, read_at INTEGER, archived_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS news_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS merge_orders (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, project TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, title TEXT, head TEXT NOT NULL,
  allowed TEXT NOT NULL, words TEXT NOT NULL, request_mail INTEGER, status TEXT NOT NULL, reason TEXT, decided_at INTEGER);
CREATE TABLE IF NOT EXISTS check_noise (
  project TEXT NOT NULL, name TEXT NOT NULL, detail TEXT, reason TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, PRIMARY KEY (project, name));
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, project TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, author TEXT,
  title TEXT, body TEXT NOT NULL, why TEXT, status TEXT NOT NULL, decided_at INTEGER, url TEXT);
CREATE TABLE IF NOT EXISTS objectives (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, project TEXT NOT NULL, repo TEXT, base TEXT NOT NULL, account TEXT NOT NULL,
  lead TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, why TEXT, done_when TEXT NOT NULL, status TEXT NOT NULL,
  starts_at INTEGER, decided_at INTEGER, decided_by TEXT, mail_id INTEGER);
CREATE TABLE IF NOT EXISTS connector_status (
  account TEXT NOT NULL, server TEXT NOT NULL, service TEXT NOT NULL, status TEXT NOT NULL, config TEXT, tools TEXT NOT NULL, error TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (account, server));
CREATE TABLE IF NOT EXISTS errands (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, task TEXT NOT NULL, services TEXT NOT NULL, project TEXT, account TEXT NOT NULL, status TEXT NOT NULL,
  session_id TEXT, approval_id INTEGER, task_id INTEGER, result TEXT, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS practice_runs (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, run_id INTEGER, release TEXT, project TEXT NOT NULL, pr INTEGER NOT NULL, title TEXT NOT NULL,
  objective_id INTEGER, job_id INTEGER, verdict TEXT, score REAL, why TEXT, lesson TEXT, nova_fault INTEGER, overlap REAL, checks_passed INTEGER,
  minutes REAL, cost REAL, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS eval_runs (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, release TEXT, status TEXT NOT NULL, total INTEGER NOT NULL, score REAL, prev_score REAL, note TEXT, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS vm_tasks (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, session TEXT NOT NULL, task TEXT NOT NULL, read_only INTEGER NOT NULL, account TEXT NOT NULL,
  status TEXT NOT NULL, desk_id TEXT NOT NULL, desk_name TEXT NOT NULL, task_id INTEGER, replies INTEGER NOT NULL DEFAULT 0, last_at INTEGER,
  result TEXT, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, project TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, words TEXT, chat_id INTEGER,
  objective_id INTEGER, pr INTEGER, mail_id INTEGER, done_at INTEGER, outcome TEXT);
CREATE TABLE IF NOT EXISTS tracker (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, context TEXT NOT NULL, project TEXT, title TEXT NOT NULL, notes TEXT, status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0, due TEXT, labels TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER,
  added_by TEXT NOT NULL, chat_id INTEGER, said_on_call INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS linear_issues (
  context TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL, description TEXT, state TEXT NOT NULL, state_type TEXT, status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0, due TEXT, labels TEXT NOT NULL DEFAULT '[]', assignee TEXT, assignee_id TEXT, mine INTEGER NOT NULL DEFAULT 0,
  project TEXT, url TEXT, updated_at INTEGER, ended_at INTEGER, PRIMARY KEY (context, key));
CREATE TABLE IF NOT EXISTS phones (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, paired_at INTEGER NOT NULL, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS push_subs (
  phone_id INTEGER PRIMARY KEY, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ways (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, project TEXT, words TEXT NOT NULL, chat_id INTEGER, active INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, address TEXT NOT NULL, role TEXT NOT NULL, job_id INTEGER, step_id INTEGER, account TEXT,
  minutes REAL NOT NULL, cost_usd REAL, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, turns INTEGER, outcome TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_at ON runs(at);
CREATE TABLE IF NOT EXISTS agent_state (
  address TEXT PRIMARY KEY, project TEXT, job_id INTEGER, step_id INTEGER, role TEXT NOT NULL, state TEXT NOT NULL, line TEXT, tool TEXT, updated_at INTEGER NOT NULL,
  since INTEGER, steps TEXT, run INTEGER);
CREATE TABLE IF NOT EXISTS news_applies (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, source_key TEXT NOT NULL, card_ids TEXT NOT NULL DEFAULT '[]', run_id INTEGER,
  url TEXT, text_hash TEXT, title TEXT NOT NULL, chars INTEGER, status TEXT NOT NULL, error TEXT, note TEXT, session_id TEXT, cost REAL,
  idea_count INTEGER NOT NULL DEFAULT 0, flagged_count INTEGER NOT NULL DEFAULT 0, by TEXT, finished_at INTEGER);
CREATE INDEX IF NOT EXISTS news_applies_key ON news_applies(source_key);
CREATE TABLE IF NOT EXISTS news_ideas (
  id INTEGER PRIMARY KEY, apply_id INTEGER NOT NULL, at INTEGER NOT NULL, project TEXT, title TEXT NOT NULL, objective TEXT NOT NULL, why TEXT,
  design TEXT, done_when TEXT NOT NULL, card_id INTEGER, quote TEXT, touches TEXT NOT NULL DEFAULT '{"areas":[],"files":[]}', flags TEXT NOT NULL DEFAULT '[]',
  flagged INTEGER NOT NULL DEFAULT 0, injection INTEGER NOT NULL DEFAULT 0, injection_why TEXT, key TEXT NOT NULL, same_as INTEGER, status TEXT NOT NULL,
  objective_id INTEGER, decided_at INTEGER, decided_by TEXT);
CREATE INDEX IF NOT EXISTS news_ideas_apply ON news_ideas(apply_id);
CREATE INDEX IF NOT EXISTS news_ideas_key ON news_ideas(key);
CREATE INDEX IF NOT EXISTS news_ideas_objective ON news_ideas(objective_id);
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, objective_id INTEGER NOT NULL, job_id INTEGER NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL,
  status TEXT NOT NULL, approved_hash TEXT, decided_at INTEGER, decided_by TEXT, words TEXT);
CREATE INDEX IF NOT EXISTS plans_job ON plans(job_id);
`;

/** Columns added after the first release, for databases made before them. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ['steps', 'owns', 'TEXT'], ['runs', 'session_id', 'TEXT'], ['runs', 'session_cost_usd', 'REAL'],
  // what a run thought at, what it wrote into the prompt cache, and how long its first words took: Nova's quick and full
  // turns are measured on these
  ['runs', 'effort', 'TEXT'], ['runs', 'cache_write_tokens', 'INTEGER'], ['runs', 'first_text_ms', 'INTEGER'],
  // who of the two said a line of Nova's: 'nubla', the owner's secretary, in a quick turn; empty for Nova, their CTO
  ['chat', 'persona', 'TEXT'],
  // what the owner said go ahead to for an errand, in plain words: without it the errand only reads
  ['errands', 'changes', 'TEXT'],
  ['jobs', 'objective_id', 'INTEGER'], ['jobs', 'repo', 'TEXT'], ['jobs', 'base', 'TEXT'],
  ['jobs', 'pr_number', 'INTEGER'], ['jobs', 'pr_head', 'TEXT'], ['jobs', 'head_start', 'TEXT'], ['objectives', 'pr', 'INTEGER'],
  ['usage', 'limits', 'TEXT'], ['ways', 'context', 'TEXT'],
  ['chat', 'project', 'TEXT'], ['chat', 'job_id', 'INTEGER'], ['chat', 'objective_id', 'INTEGER'], ['chat', 'pr', 'INTEGER'], ['chat', 'account', 'TEXT'],
  ['chat', 'choices', 'TEXT'], ['chat', 'chosen', 'TEXT'], ['tasks', 'errand_id', 'INTEGER'],
  ['objectives', 'design', 'TEXT'], ['objectives', 'stopped_at', 'INTEGER'], ['objectives', 'stopped_why', 'TEXT'],
  // a reply's steps (JSON) and how long Nova worked on it
  ['chat', 'steps', 'TEXT'], ['chat', 'worked_ms', 'INTEGER'],
  ['jobs', 'status_line', 'TEXT'],
  ['chat', 'kind', 'TEXT'], ['mail', 'objective_id', 'INTEGER'], ['objectives', 'finished_at', 'INTEGER'],
  // who handed a mail over when that isn't its sender (an expert, for the harness's mail to Nova): the Map draws from them
  ['mail', 'handed_by', 'TEXT'],
  ['news_applies', 'dismissed', 'TEXT'], ['news_ideas', 'size', 'TEXT'],
  // Nova's mark on an objective whose work was risky, from when a risky task was attacked before its review; kept, unread
  ['objectives', 'risky', 'INTEGER'],
  // the files and folders Nova expects an objective's work to change (JSON): checked against other work when its task starts
  ['objectives', 'files', 'TEXT'], ['objectives', 'findings', 'TEXT'], ['objectives', 'findings_sha', 'TEXT'],
  // when an agent's run started, and its steps (JSON, at most MAX_STEPS)
  ['agent_state', 'since', 'INTEGER'], ['agent_state', 'steps', 'TEXT'],
  // which run the row is: only that run's writes land on it
  ['agent_state', 'run', 'INTEGER'],
  // the owner's draft order: the pull request opens as a draft (`gh pr create --draft`), and only they mark it ready. Not
  // the drafts table, which holds the watcher's drafted comments
  ['objectives', 'pr_draft', 'INTEGER'], ['jobs', 'pr_draft', 'INTEGER'],
  // which stream a chat line is in: null for the main chat, 'o<id>' for an objective's thread only; `headline` 1 when a
  // thread's line shows in the main chat too (a start, a stop, a pull request, a failure, what waits on the owner)
  ['chat', 'stream', 'TEXT'], ['chat', 'headline', 'INTEGER'],
  // Nova's own check on itself (src/improve.ts)
  ['objectives', 'self', 'INTEGER'],
  // a practice run (src/practice.ts): its ticket on the objective, its mark on the job
  ['objectives', 'practice', 'TEXT'], ['jobs', 'practice', 'INTEGER'],
  // what the owner's phone says when an objective starts by itself
  ['objectives', 'notice', 'TEXT'],
  // the lead (src/coordinator.ts): an objective it runs, and the slice each of its experts' tasks does
  ['objectives', 'coordinated', 'INTEGER'], ['jobs', 'slice', 'TEXT'],
  // auto mode (src/auto.ts): the objective whose owner's word an objective carries, the job whose judged commit an
  // automatic order pins, and whether the hold it waits on shows its pull request on the owner's ready card
  ['objectives', 'continues', 'INTEGER'], ['merge_orders', 'job_id', 'INTEGER'], ['merge_orders', 'hold_card', 'INTEGER'],
];

/** The kv key holding the main chat's cut point: the last chat line when the owner last cleared it. The main view shows only lines after it. */
export const CLEARED_KEY = 'chat-cleared-at';
/** An objective's stream, as chat.stream holds it. */
export const streamKey = (objectiveId: number) => `o${objectiveId}`;
/** Where a line goes, when its writer says: its stream (null: the main chat) and whether it is a headline in the main chat too. */
export interface Route { stream?: string | null; headline?: boolean }
/** The lines the main chat shows: its own, and the threads' headlines. */
export const MAIN_LINES = '(stream IS NULL OR headline = 1)';

/** The kv key that says agent_state's old rows were labelled. */
export const AGENT_STATES_LABELLED_KEY = 'agent-states-labelled';

/**
 * Labels the rows agent_state kept before it held only labelled forms, once: the kv key records that it ran. Those rows
 * kept an agent's raw latest text as its line (a said line, a report's summary, an error) and a raw summary of its last
 * call (a command, a path, a URL) as its tool. A line becomes what the runtime keeps of a report's or an error's line:
 * redacted, ended at its first blank, at most 300 characters (EVENT_LINE_MAX, the runtime's END_LINE_MAX), or NULL when
 * nothing is left. A BLOB or a number is read as text and written back as text. Every tool becomes NULL: a summary can't
 * be turned back into a label. It writes in one transaction, so a crash leaves every row as it was and it runs again at
 * the next start. Returns how many rows it changed.
 */
export function labelOldAgentStates(db: DatabaseSync): number {
  if (db.prepare('SELECT 1 FROM kv WHERE key = ?').get(AGENT_STATES_LABELLED_KEY)) return 0;
  const select = db.prepare('SELECT rowid AS id, line, tool FROM agent_state');
  const update = db.prepare('UPDATE agent_state SET line = ?, tool = NULL WHERE rowid = ?');
  let changed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of select.all() as { id: number; line: unknown; tool: unknown }[]) {
      // a line whose label can't be made is blanked, never kept as it was
      let line: string | null;
      try { line = clean(asText(r.line), EVENT_LINE_MAX) || null; } catch { line = null; }
      if (line !== r.line || r.tool !== null) { update.run(line, r.id); changed++; }
    }
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(AGENT_STATES_LABELLED_KEY, String(Date.now()));
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
  return changed;
}

/** A step as agent_state keeps it: its time, its kind and its label, nothing else the object carried. */
const stepJson = (s: Step): Step => ({ at: Number(s.at) || 0, kind: s.kind === 'thought' ? 'thought' : 'step', label: String(s.label ?? '') });

/** Indexes on columns the migrations above add, so they come after them. */
const INDEXES = `
CREATE INDEX IF NOT EXISTS chat_objective ON chat(objective_id);
CREATE INDEX IF NOT EXISTS chat_job ON chat(job_id);
CREATE INDEX IF NOT EXISTS chat_stream ON chat(stream);
CREATE INDEX IF NOT EXISTS mail_objective ON mail(objective_id);
CREATE INDEX IF NOT EXISTS mail_job ON mail(job_id);
CREATE INDEX IF NOT EXISTS jobs_objective ON jobs(objective_id);
CREATE INDEX IF NOT EXISTS steps_job ON steps(job_id);
CREATE INDEX IF NOT EXISTS board_job ON board(job_id);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_slice ON jobs(objective_id, slice) WHERE slice IS NOT NULL;
`;

export class Store extends EventEmitter {
  readonly db: DatabaseSync;
  constructor(path: string) {
    super();
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    for (const [table, column, type] of ADDED_COLUMNS) {
      if (!this.all<{ name: string }>(`PRAGMA table_info(${table})`).some(c => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    // runs recorded before conversations' totals were kept carry a total as their cost: theirs is unknown
    this.db.exec('UPDATE runs SET cost_usd = NULL WHERE session_cost_usd IS NULL AND cost_usd IS NOT NULL');
    this.db.exec(INDEXES);
    // the activity log's rows from before it kept only labelled forms are labelled once (src/eventlog.ts), the jobs'
    // status lines from before they were stored labelled (src/statusline.ts), and the agents' live lines and tools from
    // before agent_state held only labelled forms (labelOldAgentStates). None can stop Nova starting: one that fails
    // leaves its rows as they were and its kv key unset, so it runs again at the next start
    this.relabel("the activity log's old rows", labelOldEvents);
    this.relabel("the jobs' old status lines", labelOldStatusLines);
    this.relabel("the agents' old live lines", labelOldAgentStates);
  }
  private relabel(what: string, label: (db: DatabaseSync) => number) {
    try {
      label(this.db);
    } catch (e) {
      const line = `${what} could not be relabelled, so it runs again at the next start: ${eventLine(String(e))}`;
      try { this.event('warning', line); } catch { console.error(`nova: ${line}`); }
    }
  }
  changed(what: string) { this.emit('changed', what); }

  all<T>(sql: string, ...args: (string | number | null)[]): T[] { return this.db.prepare(sql).all(...args) as T[]; }
  get<T>(sql: string, ...args: (string | number | null)[]): T | undefined { return this.db.prepare(sql).get(...args) as T | undefined; }
  run(sql: string, ...args: (string | number | null)[]) { return this.db.prepare(sql).run(...args); }

  // ---- jobs and steps ----
  createJob(j: { project: string; account: string; lead: string; title: string; brief: Brief; kind: JobRow['kind']; objectiveId?: number; repo?: string | null; base?: string; pr?: { number: number; head: string; headOid: string }; slice?: string }): number {
    const now = Date.now();
    const r = this.run('INSERT INTO jobs (project, account, lead, title, brief, kind, status, objective_id, repo, base, pr_number, pr_head, head_start, slice, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      j.project, j.account, j.lead, j.title, JSON.stringify(j.brief), j.kind, 'running', j.objectiveId ?? null, j.repo ?? null, j.base ?? null, j.pr?.number ?? null, j.pr?.head ?? null, j.pr?.headOid ?? null, j.slice ?? null, now, now);
    this.changed('jobs');
    return Number(r.lastInsertRowid);
  }
  job(id: number) { return this.get<JobRow>('SELECT * FROM jobs WHERE id = ?', id); }
  /** Changes a job. A new phase or status is announced ('job-moved'), so the job's status line follows every one. */
  updateJob(id: number, fields: Partial<JobRow>) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const before = 'phase' in fields || 'status' in fields ? this.job(id) : undefined;
    this.run(`UPDATE jobs SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map(k => (fields as Record<string, string | number | null>)[k]), Date.now(), id);
    this.changed('jobs');
    const after = before && this.job(id);
    if (after && (after.phase !== before.phase || after.status !== before.status)) this.emit('job-moved', after, before);
  }
  addStep(jobId: number, s: { key: string; title: string; role: string; brief: string; depends_on?: string[]; owns?: string[] }) {
    const now = Date.now();
    const r = this.run('INSERT INTO steps (job_id, key, title, role, brief, depends_on, owns, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      jobId, s.key, s.title, s.role, s.brief, JSON.stringify(s.depends_on ?? []), s.owns?.length ? JSON.stringify(s.owns) : null, 'pending', now, now);
    this.changed('steps');
    this.emit('step-moved', this.step(Number(r.lastInsertRowid)));
  }
  steps(jobId: number) { return this.all<StepRow>('SELECT * FROM steps WHERE job_id = ? ORDER BY id', jobId); }
  step(id: number) { return this.get<StepRow>('SELECT * FROM steps WHERE id = ?', id); }
  /** Changes a step. A new status is announced ('step-moved'), as a job's phase is. */
  updateStep(id: number, fields: Partial<StepRow>) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const before = 'status' in fields ? this.step(id) : undefined;
    this.run(`UPDATE steps SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map(k => (fields as Record<string, string | number | null>)[k]), Date.now(), id);
    this.changed('steps');
    const after = before && this.step(id);
    if (after && after.status !== before.status) this.emit('step-moved', after, before);
  }

  // ---- board ----
  post(jobId: number, author: string, kind: string, text: string) {
    this.run('INSERT INTO board (job_id, at, author, kind, text) VALUES (?,?,?,?,?)', jobId, Date.now(), author, kind, text);
    this.changed('board');
  }
  board(jobId: number) { return this.all<{ id: number; at: number; author: string; kind: string; text: string }>('SELECT * FROM board WHERE job_id = ? ORDER BY id', jobId); }
  /** One project's board, beside each task's own: decisions its experts post for the others to build on. */
  postProject(project: string, author: string, jobId: number | null, kind: string, text: string) {
    this.run('INSERT INTO project_board (project, at, author, job_id, kind, text) VALUES (?,?,?,?,?,?)', project, Date.now(), author, jobId, kind, text);
    this.changed('board');
  }
  /** Its latest posts, oldest first. */
  projectBoard(project: string, limit = 30) {
    return this.all<{ id: number; at: number; author: string; job_id: number | null; kind: string; text: string }>('SELECT * FROM (SELECT * FROM project_board WHERE project = ? ORDER BY id DESC LIMIT ?) ORDER BY id', project, limit);
  }

  // ---- activity log ----
  /**
   * Adds a row to the activity log. A kind that can carry what an agent wrote ('say', an end, an error, a status line…)
   * keeps only its labelled form (src/eventlog.ts), whoever adds it; 'tool' and 'denied' come labelled from the call.
   */
  event(kind: string, text: string, ids: { job?: number | null; step?: number | null; agent?: string | null } = {}) {
    this.run('INSERT INTO events (at, job_id, step_id, agent, kind, text) VALUES (?,?,?,?,?,?)', Date.now(), ids.job ?? null, ids.step ?? null, ids.agent ?? null, kind, eventText(kind, String(text ?? '')).slice(0, 4000));
    this.changed('events');
  }

  // ---- chat with the owner ----
  /**
   * Adds a line to the chat, with what it is about when the caller knows, and returns its id. 'watcher' is a project's git
   * watcher answering the owner, or acting on their standing order. A line about a job is about that job's objective too.
   * `kind` says what sort of line it is, where that matters: 'reply' (Nova answering a turn the owner started), 'brief',
   * 'thread' (the owner, in an objective's thread, to its expert). `work` is how Nova got to a reply: its steps (none is null)
   * and how long it worked, written with the line so the reply never shows without them.
   */
  say(who: 'ziad' | 'nova' | 'system' | 'watcher', text: string, about: About = {}, kind: string | null = null, work?: { steps: Step[]; workedMs: number }, persona: 'nubla' | null = null, route: Route = {}): number {
    let objective = about.objectiveId ?? (about.jobId ? this.job(about.jobId)?.objective_id : null) ?? null;
    // a line about one of an objective's pull requests (the watcher updating it, say) is about that objective
    if (objective === null && about.pr && about.project && (who === 'system' || who === 'watcher')) objective = this.objectiveOfPr(about.project, about.pr);
    // where it goes is decided here, as it is written: news about an objective (plain code's, a watcher's) is its
    // thread's, and a line saying work waits for the owner's OK is a headline too; Nova's and the owner's own lines are the
    // main chat's unless their writer says which thread they are in
    const stream = route.stream !== undefined ? route.stream : objective !== null && (who === 'system' || who === 'watcher') ? streamKey(objective) : null;
    const headline = stream !== null && (route.headline ?? kind === 'wait') ? 1 : null;
    const r = this.run('INSERT INTO chat (at, who, text, project, job_id, objective_id, pr, account, kind, steps, worked_ms, persona, stream, headline) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      Date.now(), who, text, about.project ?? null, about.jobId ?? null, objective, about.pr ?? null, about.account ?? null, kind,
      work?.steps.length ? JSON.stringify(work.steps) : null, work ? Math.max(0, Math.round(work.workedMs)) : null, who === 'nova' ? persona : null, stream, headline);
    this.changed('chat');
    return Number(r.lastInsertRowid);
  }
  /** The objective whose job opened, or continues, this pull request on this project; null when none does. */
  objectiveOfPr(project: string, pr: number): number | null {
    return this.get<{ id: number }>(`SELECT objective_id AS id FROM jobs WHERE project = ? AND objective_id IS NOT NULL AND (pr_number = ? OR pr_url LIKE '%/pull/' || ?) ORDER BY id DESC LIMIT 1`, project, pr, String(pr))?.id
      ?? this.get<{ id: number }>('SELECT id FROM objectives WHERE project = ? AND pr = ? ORDER BY id DESC LIMIT 1', project, pr)?.id ?? null;
  }
  /** The main chat's cut point: the last line when the owner last cleared it, 0 if they never have. */
  clearedAt(): number { return Number(this.getKv(CLEARED_KEY) ?? 0); }
  /**
   * The latest `limit` chat lines, oldest first, as the states send them: each with how many steps and thoughts it has
   * and how long Nova worked, and only the latest `withSteps` lines that have steps with the steps themselves. `main`:
   * the main chat's view only, its own lines and the threads' headlines since the owner last cleared it, with the
   * questions still waiting for them from before (Needs you answers them), so a Clear hides nothing they have to answer.
   */
  chatLines(limit = 200, withSteps = CHAT_STEPS_LATEST, main = false): ChatLine[] {
    let carried = 0;
    const rows = main
      ? this.all<ChatRow>(`SELECT * FROM chat WHERE ${MAIN_LINES} AND (id > ? OR (who = 'nova' AND choices IS NOT NULL AND chosen IS NULL AND at > ?)) ORDER BY id DESC LIMIT ?`, this.clearedAt(), Date.now() - 24 * 3600_000, limit)
      : this.all<ChatRow>('SELECT * FROM chat ORDER BY id DESC LIMIT ?', limit);
    return rows.map(c => {
      const steps = parseSteps(c.steps) ?? [];
      // as the folds count them: a tool call is a step, a line of thinking isn't
      const step_count = steps.filter(s => s.kind === 'step').length;
      const carry = steps.length > 0 && carried++ < withSteps;
      return { ...c, steps: carry ? steps : null, step_count, thought_count: steps.length - step_count, worked_ms: c.worked_ms ?? null };
    }).reverse();
  }
  /** One chat line's steps, all of them (none is an empty list), or null when there is no such line. */
  chatSteps(id: number): { id: number; steps: Step[] } | null {
    const r = this.get<{ steps: string | null }>('SELECT steps FROM chat WHERE id = ?', id);
    return r ? { id, steps: parseSteps(r.steps) ?? [] } : null;
  }
  /** Gives lines that don't know what they are about yet (the owner's, once Nova's answer does) a context. */
  setAbout(ids: number[], about: About) {
    if (!ids.length || !about.project) return;
    const objective = about.objectiveId ?? (about.jobId ? this.job(about.jobId)?.objective_id : null) ?? null;
    for (const id of ids) this.run('UPDATE chat SET project = ?, job_id = ?, objective_id = ?, pr = ?, account = ? WHERE id = ? AND project IS NULL', about.project, about.jobId ?? null, objective, about.pr ?? null, about.account ?? null, id);
    this.changed('chat');
  }
  /** Puts buttons for a decision under one of Nova's lines. */
  setChoices(id: number, choices: Choices) { this.run('UPDATE chat SET choices = ? WHERE id = ?', JSON.stringify(choices), id); this.changed('chat'); }
  /**
   * The owner's answer to a line's buttons: an option's label or their own words. Each question is answered once; null if it
   * was already. An answer said on a live call (`aloud`) may be misheard, so it is kept with `aloud` and their one press
   * on the buttons afterwards still answers it, in its place.
   */
  choose(id: number, answer: string, aloud = false): Choices | null {
    const row = this.get<{ choices: string | null; chosen: string | null }>('SELECT choices, chosen FROM chat WHERE id = ?', id);
    if (!row?.choices) return null;
    const c = JSON.parse(row.choices) as Choices;
    if (row.chosen !== null && (aloud || !c.aloud)) return null;
    const { aloud: _, ...kept } = c;
    const r = this.run('UPDATE chat SET chosen = ?, choices = ? WHERE id = ? AND chosen IS ? AND choices = ?', answer, JSON.stringify(aloud ? { ...kept, aloud: true } : kept), id, row.chosen, row.choices);
    if (!r.changes) return null;
    this.changed('chat');
    return kept;
  }

  // ---- what the owner asked for ----
  addTask(t: Pick<TaskRow, 'project' | 'kind' | 'title'> & Partial<Pick<TaskRow, 'words' | 'chat_id' | 'objective_id' | 'pr' | 'mail_id' | 'errand_id'>>): number {
    const r = this.run('INSERT INTO tasks (at, project, kind, title, words, chat_id, objective_id, pr, mail_id, errand_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
      Date.now(), t.project, t.kind, t.title, t.words ?? null, t.chat_id ?? null, t.objective_id ?? null, t.pr ?? null, t.mail_id ?? null, t.errand_id ?? null);
    this.changed('tasks');
    return Number(r.lastInsertRowid);
  }
  // ---- tasks on remote VMs, sent through a desk ----
  addVmTask(v: Pick<VmTaskRow, 'session' | 'task' | 'account' | 'desk_id'> & { readOnly: boolean; taskId?: number | null; desk_name?: string }): VmTaskRow {
    const r = this.run('INSERT INTO vm_tasks (at, session, task, read_only, account, status, desk_id, desk_name, task_id) VALUES (?,?,?,?,?,?,?,?,?)',
      Date.now(), v.session, v.task, v.readOnly ? 1 : 0, v.account, 'starting', v.desk_id, '', v.taskId ?? null);
    const id = Number(r.lastInsertRowid);
    // the desk's name, as the session on the VM sees it and replies to it: its own, as Remote Control lists every desk
    // ever started, and the same for every task on one connection
    this.run('UPDATE vm_tasks SET desk_name = ? WHERE id = ?', v.desk_name ?? `Nova desk ${id}-${v.desk_id.slice(0, 4)}`, id);
    this.changed('vm');
    return this.vmTask(id)!;
  }
  vmTask(id: number) { return this.get<VmTaskRow>('SELECT * FROM vm_tasks WHERE id = ?', id); }
  updateVmTask(id: number, f: Partial<Pick<VmTaskRow, 'status' | 'replies' | 'last_at' | 'result' | 'finished_at' | 'task_id'>>) {
    const keys = Object.keys(f) as (keyof typeof f)[];
    if (!keys.length) return;
    this.run(`UPDATE vm_tasks SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map(k => (f[k] ?? null) as string | number | null), id);
    this.changed('vm');
  }
  /** A task with nothing else to follow (a look-up) is finished: answered, or failed. */
  finishTask(id: number, outcome: string) { this.run('UPDATE tasks SET done_at = ?, outcome = ? WHERE id = ? AND done_at IS NULL', Date.now(), outcome, id); this.changed('tasks'); }

  // ---- how the owner works ----
  addWay(w: Pick<WayRow, 'kind' | 'text' | 'project' | 'words' | 'chat_id'> & { context?: string | null }): number {
    const now = Date.now();
    const r = this.run('INSERT INTO ways (at, kind, text, project, context, words, chat_id, active, updated_at) VALUES (?,?,?,?,?,?,?,1,?)', now, w.kind, w.text, w.project, w.context ?? null, w.words, w.chat_id, now);
    this.changed('ways');
    return Number(r.lastInsertRowid);
  }
  way(id: number) { return this.get<WayRow>('SELECT * FROM ways WHERE id = ?', id); }
  /** Newest first; only the ones in force with `active`. */
  ways(active = false) { return this.all<WayRow>(`SELECT * FROM ways ${active ? 'WHERE active = 1' : ''} ORDER BY id DESC`); }
  updateWay(id: number, f: Partial<Pick<WayRow, 'text' | 'active'>>) {
    if (f.text !== undefined) this.run('UPDATE ways SET text = ?, updated_at = ? WHERE id = ?', f.text, Date.now(), id);
    if (f.active !== undefined) this.run('UPDATE ways SET active = ?, updated_at = ? WHERE id = ?', f.active ? 1 : 0, Date.now(), id);
    this.changed('ways');
  }
  deleteWay(id: number): boolean { const gone = Number(this.run('DELETE FROM ways WHERE id = ?', id).changes) > 0; this.changed('ways'); return gone; }

  // ---- what each agent is doing now ----
  /**
   * A new run of an agent, which takes its row over: working since `since`, with none of the last run's line, tool or
   * steps, and a run id no run has had (a counter kept in kv, so not even across restarts). Returns that id. Only
   * writes that carry it land on the row from then on, so when two runs share an address (Nova's look-ups, which it
   * doesn't wait for), the row is the newest one's: the older one's lines, steps and end are dropped, even when both
   * started in the same millisecond.
   */
  agentStart(address: string, fields: Pick<AgentStateRow, 'project' | 'job_id' | 'step_id' | 'role' | 'since'>): number {
    const run = Number(this.get<{ value: string }>("INSERT INTO kv (key, value) VALUES ('agent-run', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value")!.value);
    this.run(`INSERT INTO agent_state (address, project, job_id, step_id, role, state, line, tool, updated_at, since, steps, run) VALUES (?,?,?,?,?,'working',NULL,NULL,?,?,'[]',?)
      ON CONFLICT(address) DO UPDATE SET project = excluded.project, job_id = excluded.job_id, step_id = excluded.step_id, role = excluded.role, state = 'working', line = NULL, tool = NULL,
        updated_at = excluded.updated_at, since = excluded.since, steps = '[]', run = excluded.run`,
    address, fields.project, fields.job_id, fields.step_id, fields.role, Date.now(), fields.since, run);
    this.changed('agents');
    return run;
  }
  /**
   * Records what an agent's run just showed. Fields left out keep what they were; every call is fresh evidence. With
   * `run`, it lands only while the row is that run's (agentStart), and says whether it did. Without, it always lands and
   * the row stays its run's: the harness's own word, such as a step left waiting on someone.
   */
  agentState(address: string, fields: Partial<Omit<AgentStateRow, 'address' | 'updated_at' | 'since'>>, run?: number): boolean {
    const was = this.get<AgentStateRow & { run: number | null }>(`SELECT ${AGENT_COLUMNS}, run FROM agent_state WHERE address = ?`, address);
    if (run !== undefined && was?.run !== run) return false;
    const { project, job_id, step_id, role, state, line, tool } = { project: null, job_id: null, step_id: null, role: 'agent', state: 'working', line: null, tool: null, ...was, ...fields };
    const r = this.run(`INSERT INTO agent_state (address, project, job_id, step_id, role, state, line, tool, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(address) DO UPDATE SET project = excluded.project, job_id = excluded.job_id, step_id = excluded.step_id, role = excluded.role, state = excluded.state, line = excluded.line, tool = excluded.tool, updated_at = excluded.updated_at
      ${run !== undefined ? 'WHERE agent_state.run = ?' : ''}`,
    address, project, job_id, step_id, role, state, line, tool, Date.now(), ...(run !== undefined ? [run] : []));
    if (!Number(r.changes)) return false;
    this.changed('agents');
    return true;
  }
  /**
   * Adds a step to the end of run `run`'s list, while the row is still that run's and holds fewer than `max`. False
   * when it wasn't kept: the list is full, or another run has taken the row over (or there is no row).
   */
  agentStep(address: string, run: number, step: Step, max: number): boolean {
    const r = this.run(`UPDATE agent_state SET steps = json_insert(COALESCE(steps, '[]'), '$[#]', json(?)), updated_at = ? WHERE address = ? AND run = ? AND COALESCE(json_array_length(steps), 0) < ?`,
      JSON.stringify(stepJson(step)), Date.now(), address, run, max);
    if (!Number(r.changes)) return false;
    this.changed('agents');
    return true;
  }
  /** One agent's whole list of steps, from its latest run (going on or ended), and when that run started. */
  agentSteps(address: string): { since: number | null; steps: Step[] } | null {
    const r = this.get<{ since: number | null; steps: string | null }>('SELECT since, steps FROM agent_state WHERE address = ?', address);
    return r ? { since: r.since, steps: parseSteps(r.steps) ?? [] } : null;
  }
  /** A sign of life from run `run` with nothing new to show (a long tool still running): only the time moves, and nothing redraws. */
  agentAlive(address: string, run: number) { this.run("UPDATE agent_state SET updated_at = ? WHERE address = ? AND run = ? AND state = 'working'", Date.now(), address, run); }
  /** Every agent's state, newest first, with only its run's latest LATEST_STEPS steps (read in SQLite) and their count. */
  agentStates(): AgentStateView[] {
    return this.all<AgentStateRow & { step_count: number; latest: string }>(`SELECT ${AGENT_COLUMNS}, COALESCE(json_array_length(steps), 0) AS step_count,
        (SELECT json_group_array(json(value) ORDER BY key) FROM (SELECT key, value FROM json_each(agent_state.steps) ORDER BY key DESC LIMIT ?)) AS latest
      FROM agent_state ORDER BY updated_at DESC`, LATEST_STEPS)
      .map(({ latest, ...r }) => ({ ...r, steps: parseSteps(latest) ?? [] }));
  }

  // ---- sessions ----
  /** One agent run, as it ended: minutes, spend, tokens, turns and how it came out. */
  recordRun(r: { address: string; role: string; jobId: number | null; stepId: number | null; account: string; startedAt: number; costUsd: number; turns: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; outcome: string; sessionId: string | null; resumedFrom: string | null; effort?: string | null; cacheWriteTokens?: number | null; firstTextMs?: number | null }): number | null {
    // the SDK reports a resumed or forked conversation's running total: this run's own cost is what it added to the total
    // it went on from, unknown (null) when that total was never recorded
    const before = r.resumedFrom ? this.get<{ total: number | null }>('SELECT session_cost_usd AS total FROM runs WHERE session_id = ? ORDER BY id DESC LIMIT 1', r.resumedFrom)?.total ?? null : 0;
    const own = before === null ? null : Math.max(0, r.costUsd - before);
    this.run('INSERT INTO runs (at, address, role, job_id, step_id, account, minutes, cost_usd, input_tokens, output_tokens, cache_read_tokens, turns, outcome, session_id, session_cost_usd, effort, cache_write_tokens, first_text_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      Date.now(), r.address, r.role, r.jobId, r.stepId, r.account, (Date.now() - r.startedAt) / 60_000, own, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.turns, r.outcome, r.sessionId, r.costUsd, r.effort ?? null, r.cacheWriteTokens ?? null, r.firstTextMs ?? null);
    return own;
  }
  /** Per role since a time: how many runs, their minutes (median and slow end), spend, tokens and outcomes. */
  runSummary(since: number) {
    const rows = this.all<{ role: string; minutes: number; cost_usd: number | null; input_tokens: number | null; output_tokens: number | null; outcome: string }>('SELECT role, minutes, cost_usd, input_tokens, output_tokens, outcome FROM runs WHERE at >= ? ORDER BY role, minutes', since);
    const by = new Map<string, typeof rows>();
    for (const x of rows) by.set(x.role, [...(by.get(x.role) ?? []), x]);
    const at = (xs: number[], q: number) => xs.length ? xs[Math.min(xs.length - 1, Math.floor(q * xs.length))] : 0;
    return [...by].map(([role, xs]) => {
      const m = xs.map(x => x.minutes);
      const outcomes: Record<string, number> = {};
      for (const x of xs) outcomes[x.outcome] = (outcomes[x.outcome] ?? 0) + 1;
      return { role, runs: xs.length, medianMinutes: at(m, 0.5), p90Minutes: at(m, 0.9), totalMinutes: m.reduce((a, b) => a + b, 0), costUsd: xs.reduce((a, x) => a + (x.cost_usd ?? 0), 0), inputTokens: xs.reduce((a, x) => a + (x.input_tokens ?? 0), 0), outputTokens: xs.reduce((a, x) => a + (x.output_tokens ?? 0), 0), outcomes };
    }).sort((a, b) => b.totalMinutes - a.totalMinutes);
  }

  sessionId(address: string) { return this.get<{ session_id: string | null }>('SELECT session_id FROM sessions WHERE address = ?', address)?.session_id ?? null; }
  saveSession(address: string, role: string, project: string | null, account: string | null, sessionId: string | null) {
    this.run('INSERT INTO sessions (address, role, project, account, session_id, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(address) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at',
      address, role, project, account, sessionId, Date.now());
  }

  // ---- kv ----
  getKv(key: string) { return this.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key)?.value; }
  setKv(key: string, value: string) { this.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value); }
}
