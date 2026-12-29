// The desk's guard (src/desk.ts), run by Claude Code before each of the desk's tool calls as a PreToolUse command hook:
// node deskguard.ts <desk folder>. SendMessage to the one session the desk was started for, at most its cap of times, is
// allowed; anything else is refused, whatever a message the desk received told it. It reads the call from stdin and the
// desk's rule from guard.json in its folder, keeps its count in sends.log there, and refuses when it can't read either.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface DeskRule { to: string; cap: number }

/** Whether a desk may make a call: a plain message to its one session while it is under its cap, and nothing else. */
export function deskDecision(rule: DeskRule, call: { tool_name?: string; tool_input?: Record<string, unknown> }, sent: number): { allow: boolean; reason: string } {
  if (call.tool_name !== 'SendMessage') return { allow: false, reason: `This desk only relays one message with SendMessage; ${call.tool_name ?? 'that tool'} is not for it.` };
  const input = call.tool_input ?? {};
  const names = [input.to, input.recipient].filter(x => x !== undefined).map(x => String(x).trim());
  if (!names.length || names.some(n => n !== rule.to)) return { allow: false, reason: `This desk sends only to "${rule.to}", never to ${names.length ? `"${names.find(n => n !== rule.to) ?? names[0]}"` : 'an unnamed session'}.` };
  if (input.type !== undefined && input.type !== 'message') return { allow: false, reason: `This desk sends one plain message, not a ${String(input.type)}.` };
  if (sent >= rule.cap) return { allow: false, reason: 'This desk has sent its message; it sends nothing more.' };
  return { allow: true, reason: `the desk's message to ${rule.to}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let d: { allow: boolean; reason: string };
  try {
    const dir = process.argv[2];
    const call = JSON.parse(readFileSync(0, 'utf8'));
    const rule = JSON.parse(readFileSync(join(dir, 'guard.json'), 'utf8')) as DeskRule;
    const log = join(dir, 'sends.log');
    const sent = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
    d = deskDecision(rule, call, sent);
    if (d.allow) appendFileSync(log, `${Date.now()}\n`);
  } catch (e) {
    d = { allow: false, reason: `The desk's guard could not read its rule, so it refuses: ${(e as Error).message}` };
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.allow ? 'allow' : 'deny', permissionDecisionReason: d.reason } }));
}
