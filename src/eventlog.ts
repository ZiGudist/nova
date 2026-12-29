// What the activity log (the events table, shown on Activity) keeps of what agents wrote: labelled forms only, by the
// same labeller as the live steps (src/steps.ts). A line an agent said is its first sentence; a tool call is its step's
// label; a blocked call is its label and the kind of thing it was stopped as, never the command, path or address it
// quoted; a final answer, an error, a status line, a reason, a title or a check's command is redacted and ends at its
// first blank. Full transcripts stay in Claude Code's own session files. Mail and board posts are not part of the event
// log and stay as they are.
import type { DatabaseSync } from 'node:sqlite';
import { clean, HIDDEN, THOUGHT_MAX, thoughtLine } from './steps.ts';
import { ownerName } from './owner.ts';

/** The longest an event's line gets, as a report's or an error's line in an agent's live state. */
export const EVENT_LINE_MAX = 300;
/** How much of an event's text is read at all: a little more than it can show. A said line's start is read first. */
const LINE_READ = EVENT_LINE_MAX + 20, SAY_READ = THOUGHT_MAX + 30, SAY_FIRST = 64;

/** Events that are an agent's own words: its first sentence is kept. */
const SAID = 'say';
/**
 * Events whose text can carry what an agent wrote, what a tool was given or what came back from outside: a final answer
 * or an error (agent-end, agent-error, lead-error, watch-error, job-failed), a gate that broke (gate-error: a reviewer's
 * or a lead's final text when it gave no verdict), a status line, an artifact's address (agent-start), an errand's task,
 * a job's or an objective's title, a reason for stopping an objective or not counting a check, a reported check's
 * command, an approved gh call that failed to run (github-error), Apply to Nova's old rows: a newsletter source's title
 * and the analyst's failure text (news), and an apply that threw (news-error), a change Nova made in Linear, whose
 * state's name and failures are Linear's text (linear), and a connector call of Nova's, whose tool and fields are the
 * connector's and Nova's words (connector), why a gate sent work back to its expert, which names files its branch
 * changed (sent-back), what a check said had failed when it passed the next time, which quotes the check's output
 * (flaky), Nova's checks on itself, which name the files a check changed and quote git's or GitHub's
 * errors (improve), and its practice and evaluations, which quote the same (practice), and auto mode's holds and orders,
 * which name a pull request's files, check names and logins and quote git's or GitHub's errors (auto). Every row of these is redacted
 * and ends at its first blank,
 * Nova's own rows among them: theirs are plain words, which stay as they were.
 */
export const LINE_KINDS: ReadonlySet<string> = new Set([
  'agent-start', 'agent-end', 'agent-error', 'lead-error', 'watch-error', 'job-failed', 'gate-error', 'job-planned', 'status', 'errand', 'objective', 'check-noise', 'check',
  'github-error', 'news', 'news-error', 'linear', 'connector', 'sent-back', 'flaky', 'improve', 'practice', 'auto',
]);

/**
 * Nova's github tool's rows (src/github.ts): that gh ran a read, or ran the call the owner approved as #N for an agent. Never
 * gh's arguments, which the agent wrote (a body, a field, an endpoint): the approval keeps the exact call, for the owner.
 */
export const GITHUB = 'github';
export const GH_READ = 'ran a read';
/** "ran #N for <address>", and anything after it, as rows before this kept them ("…: gh issue comment 12 --body …"). */
const GH_RAN = /^ran #(\d{1,12}) for ([^\s:]{1,200})/;
/** How much of a github row its label reads: "ran #N for " and an address of at most 200 characters fit. */
const GH_ROW_READ = 240;
/** A github row as the activity log keeps it: "ran a read", or "ran #N for <address>" with the address redacted. */
export function githubLine(text: string): string {
  const m = GH_RAN.exec(text);
  if (!m) return GH_READ;
  const who = clean(m[2], 120);
  return who ? `ran #${m[1]} for ${who}` : `ran #${m[1]}`;
}

/** Setup's events: Nova's own lines, and the errors of a setup that failed. */
export const SETUP = 'setup';
/**
 * Nova's lines for a setup that failed, each followed by ": " and the error it caught. The error carries what the
 * worktree's own install scripts printed, and agents can change those, so it is redacted and ends at its first blank.
 * Every other setup line is Nova's own (a configured command and where it ran, an exit code, folders) and stays as it is.
 */
export const SETUP_FAILED = {
  verify: 're-setup before verify failed',
  review: 'review copy setup failed',
  clone: "cloning the job worktree's dependencies failed, so setup runs instead",
} as const;
const SETUP_FAILURES: readonly string[] = Object.values(SETUP_FAILED);
/** Kinds labelled where they are made, from the call's name and input: Store.event takes their text as it is. */
export const CALL_KINDS: ReadonlySet<string> = new Set(['tool', 'denied']);

/**
 * The start of a text, at most `n` characters, for a label that shows less than that. It is cut at a space, never
 * inside a word, so never inside a secret, and ends in "…" when anything was cut off. A start with no space in it at
 * all (one long key or blob) keeps none of it. The rules that blank a value read it from its start, so a cut at a
 * space can only leave a value they would have blanked anyway, or blank more.
 */
export function startOf(text: string, n: number): string {
  if (text.length <= n) return text;
  let i = n;
  while (i > 0 && !/\s/.test(text[i])) i--;
  return `${text.slice(0, i).trimEnd()}…`;
}

/**
 * A line an agent said, as the activity log keeps it: its first sentence, redacted (thoughtLine); "•••" when none shows.
 * Most first sentences are short, so its first SAY_FIRST characters are labelled first. A sentence that ends there with
 * nothing blanked in it is the one a longer read finds too: the text before it, and the rules' view of it, are the same.
 */
export function saidLine(text: string): string {
  if (text.length > SAY_FIRST) {
    const first = thoughtLine(startOf(text, SAY_FIRST));
    if (first && /[.!?]$/.test(first) && !first.includes(HIDDEN)) return first;
  }
  return thoughtLine(startOf(text, SAY_READ)) ?? HIDDEN;
}

/** Any other text an agent wrote or a tool was given, as the activity log keeps it: one line, redacted, ended at its first blank. */
export const eventLine = (text: string) => clean(startOf(text, LINE_READ), EVENT_LINE_MAX);

/** A setup line: a failure's error redacted after Nova's own words for it; any other line as it is. */
function setupLine(text: string): string {
  const what = SETUP_FAILURES.find(p => text.startsWith(`${p}: `));
  if (!what) return text;
  const error = eventLine(text.slice(what.length + 2));
  return error ? `${what}: ${error}` : what;
}

/** What Store.event keeps of a text of this kind: labelled for the kinds above, as it is for Nova's own. */
export function eventText(kind: string, text: string): string {
  if (kind === SAID) return text.trim() ? saidLine(text) : '';
  if (LINE_KINDS.has(kind)) return eventLine(text);
  if (kind === SETUP) return setupLine(text);
  if (kind === GITHUB) return githubLine(text);
  return text;
}

/** Where a reason quotes what it is about: after ": " ("web request that changes something: <url>") or " (". */
const QUOTES = /:(?=\s|$)| \(/;
/** The Ops workflow's reasons start with the call itself ("ops.sh staging shell: …", src/policy.ts opsDecision). */
const OPS_CALL = /^ops\.sh(?:\s|:|$)/;
export const OPS_KIND = 'an ops.sh call';

/**
 * A policy's reason as the activity log keeps it: the kind of thing the call was stopped as, never the command line,
 * address or word the reason quotes. Reasons quote them after ": " or " (" ("publishing a package: <command>", "web
 * request that changes something: <url>", "could not read the command (<word> …)"), so the reason ends there; a web
 * address anywhere else ends it at that word. An Ops reason starts with the call's own words (its environment and
 * operation), so it keeps only that it was an ops.sh call. What is left can name a path, so it is redacted and ends at
 * its first blank.
 */
export function reasonLine(reason: string): string {
  const start = startOf(reason, LINE_READ);
  if (OPS_CALL.test(start)) return OPS_KIND;
  let end = start.search(QUOTES);
  const url = start.indexOf('://');
  if (url >= 0) {
    let i = url;
    while (i > 0 && !/\s/.test(start[i - 1])) i--;
    end = end < 0 ? i : Math.min(end, i);
  }
  return eventLine((end < 0 ? start : start.slice(0, end)).trimEnd());
}

/** The words the runtime gives an agent when its call waits for the owner, by whatever name they had then: the approval's number and what it is. */
const ASKED = /^Needs \p{L}[\p{L}\p{M} .'’-]{0,39}'s approval \(#(\d+)\): /u;
const ASKED_END = '. It has NOT run.';

/**
 * A blocked call as the activity log keeps it: its label, the approval it waits on if it asked for one, and the reason's
 * kind ("Running a command — Needs <owner>'s approval (#3): web request that changes something"). The approval itself keeps
 * the exact call, for the owner; the log never does.
 */
export function deniedLine(label: string, reason: string, approval: number | null = null): string {
  const why = reasonLine(reason);
  const asked = approval === null ? '' : `Needs ${ownerName()}'s approval (#${approval})`;
  const said = asked && why ? `${asked}: ${why}` : asked || why;
  return said ? `${label} — ${said}` : label;
}

/**
 * A tool's name as an old row kept it before its summary: a letter or "_", then letters, digits, "_" and "-" only, at
 * most 80 of them ("Bash", "mcp__nova__send_mail"). Never ":", "/" or "=", which a command, path or key would bring
 * along, and nothing the labeller would blank, so a key that happens to look like a name is not one.
 */
const TOOL_NAME = /^[A-Za-z_][\w-]{0,79}$/, TOOL_READ = 81;
const toolName = (s: string) => (TOOL_NAME.test(s) && clean(s, 80) === s ? s : 'a tool');

/**
 * An old row's text, labelled: a tool call keeps only its tool's name ("Bash", never the command after it); a denied
 * call keeps its tool's name, the approval it waited on and the reason's kind ("Bash — Needs <owner>'s approval (#3): web
 * request that changes something"), never the command, path or address. Old denied rows read "<tool>: <command or path>
 * — <reason>", and only the reason comes after the last " — ": a command with " — " in it leaves less of the reason,
 * never part of itself.
 */
export function relabelled(kind: string, text: string): string {
  if (kind === 'tool') return toolName(text.slice(0, TOOL_READ).split(/\s/, 1)[0]);
  if (kind === 'denied') {
    const name = toolName(text.slice(0, TOOL_READ).split(':', 1)[0]);
    const dash = text.lastIndexOf(' — ');
    if (dash < 0) return name;
    let reason = text.slice(dash + 3), approval: number | null = null;
    const asked = ASKED.exec(reason);
    if (asked) {
      approval = Number(asked[1]);
      reason = reason.slice(asked[0].length);
      const end = reason.indexOf(ASKED_END);
      if (end >= 0) reason = reason.slice(0, end);
    }
    return deniedLine(name, reason, approval);
  }
  return eventText(kind, text);
}

/** An old row's text as a string, whatever SQLite kept: a BLOB is read as UTF-8, a number as its digits, NULL as nothing. */
export function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return '';
}

/** What an old row keeps when its label can't be made: nothing it said. */
const blank = (kind: string) => (kind === 'tool' || kind === 'denied' ? 'a tool' : '');

/** How much of an old row's text its label reads: a tool's name, a said line's or another line's start; all of a denied row's. */
function readFor(kind: string): number | null {
  if (kind === 'tool') return TOOL_READ;
  if (kind === SAID) return SAY_READ;
  if (LINE_KINDS.has(kind)) return LINE_READ;
  // a failed setup's words, ": ", then its error's start; a line of Nova's own that is cut here reads the same, so it
  // is never written
  if (kind === SETUP) return Math.max(...SETUP_FAILURES.map(p => p.length)) + 2 + LINE_READ;
  if (kind === GITHUB) return GH_ROW_READ;
  return null;
}

/** The kv key that says the activity log's old rows were labelled. */
export const LABELLED_KEY = 'events-labelled';

/**
 * Labels the activity log's rows written before it kept only labelled forms, once: the kv key records that it ran.
 * It reads only the start of each row's text that its label can use, and writes in one transaction, so a crash leaves
 * every row as it was and it runs again at the next start. A row that isn't text (a BLOB, a number, NULL) is read as
 * text and stored labelled; a row whose label can't be made is blanked, never kept as it was. Returns how many rows it
 * changed; the Store catches what it throws, so Nova starts either way.
 */
export function labelOldEvents(db: DatabaseSync): number {
  if (db.prepare('SELECT 1 FROM kv WHERE key = ?').get(LABELLED_KEY)) return 0;
  const kinds = [SAID, SETUP, GITHUB, ...CALL_KINDS, ...LINE_KINDS];
  // substr counts characters, so a start this long has at least one more UTF-16 unit than its label reads: a text cut
  // here is labelled exactly as the whole of it would be, and its label always differs from it
  const start = `CASE kind ${kinds.filter(readFor).map(k => `WHEN '${k}' THEN substr(text, 1, ${readFor(k)! + 1})`).join(' ')} ELSE text END`;
  const select = db.prepare(`SELECT id, kind, ${start} AS text, typeof(text) AS type FROM events WHERE kind IN (${kinds.map(() => '?').join(',')})`);
  const update = db.prepare('UPDATE events SET text = ? WHERE id = ?');
  let changed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of select.all(...kinds) as { id: number; kind: string; text: unknown; type: string }[]) {
      let out: string;
      try { out = relabelled(r.kind, asText(r.text)); } catch { out = blank(r.kind); }
      // a value stored as something other than text is written back as text, even when its label reads the same
      if (out !== r.text || r.type !== 'text') { update.run(out, r.id); changed++; }
    }
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(LABELLED_KEY, String(Date.now()));
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
  return changed;
}
