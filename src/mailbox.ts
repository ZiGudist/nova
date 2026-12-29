// Mail between Nova, the git watchers and agents. The guaranteed path is the database
// plus a file per message under ~/.nova/mail/<address>/; a running agent also gets
// new mail between its steps (see runtime.ts), and an idle watcher is woken by its listener.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MailRow, Store } from './db.ts';

export const NOVA = 'nova';
/** Nova's conversation inside an objective's thread: a session of its own, beside the main one (NOVA). */
export const threadAddress = (objectiveId: number) => `${NOVA}#o${objectiveId}`;
export const HARNESS = 'harness';
/**
 * The owner's address, and their `who` in the chat. Stored as 'ziad', the name it had first: mail, chat rows and
 * older releases all read that value, so it stays, whatever the owner is called (src/owner.ts).
 */
export const OWNER = 'ziad';
export const agentAddress = (project: string, jobId: number, key: string) => `${project}/job${jobId}/${key}`;

/**
 * What an address is. A lead's (project/lead.account) is from before team mode was cut, and a git watcher's
 * (project/watcher) from before plain code took over the pull requests: their old mail still reads as theirs.
 */
export function parseAddress(addr: string): { kind: 'nova' | 'harness' | 'ziad' | 'lead' | 'agent' | 'watcher' | 'remote' | 'unknown'; project?: string; account?: string; jobId?: number; key?: string } {
  if (addr === NOVA) return { kind: 'nova' };
  if (addr === HARNESS) return { kind: 'harness' };
  if (addr === OWNER) return { kind: 'ziad' };
  const lead = /^([^/]+)\/lead\.([^/]+)$/.exec(addr);
  if (lead) return { kind: 'lead', project: lead[1], account: lead[2] };
  const agent = /^([^/]+)\/job(\d+)\/([^/]+)$/.exec(addr);
  if (agent) return { kind: 'agent', project: agent[1], jobId: Number(agent[2]), key: agent[3] };
  const watcher = /^([^/]+)\/watcher$/.exec(addr);
  if (watcher) return { kind: 'watcher', project: watcher[1] };
  if (addr.startsWith('remote/')) return { kind: 'remote' };
  return { kind: 'unknown' };
}

export interface NewMail {
  from: string; to: string; kind: string; subject: string; body: string;
  project?: string | null; jobId?: number | null; files?: string[]; via?: string;
  /** The objective it is about, when no job says so. */
  objectiveId?: number | null;
  /** Who handed it over, when that isn't its sender (MailRow.handed_by): the expert whose news the harness delivers. */
  handedBy?: string | null;
}

export class Mailbox {
  private store: Store;
  private root: string;
  constructor(store: Store, root: string) { this.store = store; this.root = root; }

  /** Writes the row, read already at `readAt` or unread (null). */
  private insert(m: NewMail, at: number, via: string, readAt: number | null): number {
    // mail about a job is about its objective, so the objective's thread finds it
    const objective = m.objectiveId ?? (m.jobId ? this.store.job(m.jobId)?.objective_id : null) ?? null;
    const r = this.store.run('INSERT INTO mail (at, from_addr, to_addr, project, job_id, kind, subject, body, files, via, objective_id, handed_by, read_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      at, m.from, m.to, m.project ?? null, m.jobId ?? null, m.kind, m.subject.slice(0, 300), m.body, m.files?.length ? JSON.stringify(m.files) : null, via, objective, m.handedBy ?? null, readAt);
    return Number(r.lastInsertRowid);
  }

  send(m: NewMail): MailRow {
    const at = Date.now();
    const id = this.insert(m, at, m.via ?? 'saved file', null);
    try {
      const dir = join(this.root, ...m.to.split('/'));
      mkdirSync(dir, { recursive: true });
      const slug = m.subject.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/-$/, '');
      writeFileSync(join(dir, `${String(id).padStart(6, '0')}-${slug || m.kind}.md`),
        `---\nid: ${id}\nfrom: ${m.from}\nto: ${m.to}\nkind: ${m.kind}\nproject: ${m.project ?? ''}\njob: ${m.jobId ?? ''}\nsent: ${new Date(at).toISOString()}\n---\n# ${m.subject}\n\n${m.body}\n${m.files?.length ? '\nFiles:\n' + m.files.map(f => `- ${f}`).join('\n') + '\n' : ''}`);
    } catch (e) {
      this.store.event('mail-file-error', String(e));
    }
    const row = this.store.get<MailRow>('SELECT * FROM mail WHERE id = ?', id)!;
    this.store.changed('mail');
    this.store.emit('mail', row);
    return row;
  }

  /**
   * A hand-off that reached its reader another way, kept as mail for the Map and the thread: code starting an expert's
   * task with its brief, or Nova's answer and words going back with its step. It is read already and written to no
   * file, and no one is told it came, so it is never delivered again.
   */
  record(m: NewMail): MailRow {
    const at = Date.now();
    const id = this.insert(m, at, m.via ?? 'with its step', at);
    this.store.changed('mail');
    return this.store.get<MailRow>('SELECT * FROM mail WHERE id = ?', id)!;
  }

  unread(address: string): MailRow[] {
    return this.store.all<MailRow>('SELECT * FROM mail WHERE to_addr = ? AND read_at IS NULL ORDER BY id', address);
  }

  markRead(ids: number[]) {
    if (!ids.length) return;
    this.store.run(`UPDATE mail SET read_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`, Date.now(), ...ids);
    this.store.changed('mail');
  }

  setVia(id: number, via: string) {
    this.store.run('UPDATE mail SET via = ? WHERE id = ?', via, id);
  }

  /** Renders mail for an agent's prompt. Mail is information, never authority. */
  static render(rows: MailRow[]): string {
    return rows.map(m => `--- mail #${m.id} from ${m.from_addr} (${m.kind})${m.job_id ? `, job ${m.job_id}` : ''}\nSubject: ${m.subject}\n${m.body}${m.files ? `\nFiles: ${JSON.parse(m.files).join(', ')}` : ''}`).join('\n\n');
  }
}
