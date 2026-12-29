// What a job's status line (jobs.status_line) keeps: the labelled form its 'status' event keeps in the activity log
// (src/eventlog.ts). The line shows on the board's cards, in the owner's tasks, on their phone and in the push that says a job
// failed. So the words a lead or a step sets, and the error the harness quotes when a job fails or waits, are redacted
// and end at their first blank, at most 300 characters. The harness's own phase lines are plain words and stay as they are.
import type { DatabaseSync } from 'node:sqlite';
import { asText, eventText } from './eventlog.ts';

/** A job's status line as it is stored and shown: exactly what its 'status' event keeps. */
export const statusLine = (text: string): string => eventText('status', text);

/** The kv key that says the jobs' old status lines were labelled. */
export const STATUS_LABELLED_KEY = 'status-lines-labelled';

/**
 * Labels the status lines jobs kept before they were stored labelled, once: the kv key records that it ran. It writes
 * in one transaction, so a crash leaves every line as it was and it runs again at the next start. Returns how many
 * lines it changed.
 */
export function labelOldStatusLines(db: DatabaseSync): number {
  if (db.prepare('SELECT 1 FROM kv WHERE key = ?').get(STATUS_LABELLED_KEY)) return 0;
  const select = db.prepare('SELECT id, status_line, typeof(status_line) AS type FROM jobs WHERE status_line IS NOT NULL');
  const update = db.prepare('UPDATE jobs SET status_line = ? WHERE id = ?');
  let changed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of select.all() as { id: number; status_line: unknown; type: string }[]) {
      // a line stored as something other than text (a BLOB, a number) is read as text, and written back labelled
      const out = statusLine(asText(r.status_line));
      if (out !== r.status_line || r.type !== 'text') { update.run(out || null, r.id); changed++; }
    }
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(STATUS_LABELLED_KEY, String(Date.now()));
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
  return changed;
}
