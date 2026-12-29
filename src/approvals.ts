// Approvals: a command the rules turned into a question for the owner. Only the owner decides,
// on the dashboard, the CLI, or in their own words to Nova. An approval lets that exact
// command run once, for that agent.
import type { ApprovalRow, Store } from './db.ts';
import { ghCommandLine, GITHUB_TOOL } from './github.ts';

/** JSON with its keys in order, so the same call always reads the same. */
const stable = (v: unknown): string => Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v) ?? 'null';

export function approvalKey(tool: string, input: Record<string, unknown>): string {
  if (tool === 'Bash') return `Bash:${String(input.command ?? '').trim()}`;
  // a connector call is approved with exactly what it sends: one Slack message never lets another through
  if (tool.startsWith('mcp__')) return `${tool}:${stable(input)}`;
  const p = input.file_path ?? input.path ?? '';
  return `${tool}:${String(p)}`;
}

/**
 * The exact call an approval lets run once, for the owner to read in full: a command, newlines and heredocs included; a
 * GitHub write as the gh command line Nova runs; or everything a tool would be sent.
 */
export function exactCall(a: Pick<ApprovalRow, 'tool' | 'input'>): string {
  const input = JSON.parse(a.input);
  return a.tool === 'Bash' ? String(input.command ?? '') : a.tool === GITHUB_TOOL ? ghCommandLine(input) : JSON.stringify(input, null, 2);
}

export class Approvals {
  private store: Store;
  constructor(store: Store) { this.store = store; }

  pending() { return this.store.all<ApprovalRow>("SELECT * FROM approvals WHERE status = 'pending' ORDER BY id"); }
  get(id: number) { return this.store.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id); }

  /** If this exact call was approved for this agent and not used yet, uses it up and returns true. */
  consumeGrant(agent: string, key: string): boolean {
    const row = this.store.get<ApprovalRow>("SELECT * FROM approvals WHERE agent = ? AND key = ? AND status = 'approved' AND used = 0 ORDER BY id LIMIT 1", agent, key);
    if (!row) return false;
    this.store.run('UPDATE approvals SET used = 1 WHERE id = ?', row.id);
    this.store.changed('approvals');
    return true;
  }

  /** Records a request, reusing a pending one for the same call. `summary` is what the card shows, when the caller knows it better (a gh command line, in full). */
  request(a: { agent: string; tool: string; input: Record<string, unknown>; reason: string; jobId?: number | null; stepId?: number | null; summary?: string }): ApprovalRow {
    const key = approvalKey(a.tool, a.input);
    const existing = this.store.get<ApprovalRow>("SELECT * FROM approvals WHERE agent = ? AND key = ? AND status = 'pending'", a.agent, key);
    if (existing) return existing;
    const summary = a.summary !== undefined ? a.summary
      : a.tool === 'Bash' ? String(a.input.command ?? '').trim().slice(0, 400)
      : a.tool.startsWith('mcp__') ? `${a.tool.split('__').slice(1).join(' · ')} ${JSON.stringify(a.input)}`.slice(0, 600)
      : `${a.tool} ${String(a.input.file_path ?? a.input.path ?? '')}`;
    const r = this.store.run('INSERT INTO approvals (at, job_id, step_id, agent, tool, input, key, summary, reason, status) VALUES (?,?,?,?,?,?,?,?,?,?)',
      Date.now(), a.jobId ?? null, a.stepId ?? null, a.agent, a.tool, JSON.stringify(a.input), key, summary, a.reason, 'pending');
    this.store.changed('approvals');
    const row = this.get(Number(r.lastInsertRowid))!;
    this.store.emit('approval', row);
    return row;
  }

  decide(id: number, approve: boolean): ApprovalRow | null {
    const row = this.get(id);
    if (!row || row.status !== 'pending') return null;
    this.store.run('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?', approve ? 'approved' : 'rejected', Date.now(), id);
    this.store.changed('approvals');
    const updated = this.get(id)!;
    this.store.emit('approval-decided', updated);
    return updated;
  }
}
