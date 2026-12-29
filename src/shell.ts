// Runs commands for the harness itself (git, checks, publishing). Agents never call this.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { withoutSecrets } from './sandbox.ts';

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; ms: number }

const LIMIT = 200_000;
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/**
 * Nova's own git never runs a repository's hooks. In a worktree they are agent-written code: a repository can point
 * core.hooksPath into itself (husky does), and git would run them for Nova's checkouts, merges and pushes.
 */
function withoutHooks(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  return { ...env, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: 'core.hooksPath', [`GIT_CONFIG_VALUE_${n}`]: '/dev/null' };
}

/**
 * PATH with Homebrew and per-user tool folders first. Not a login shell: macOS's /etc/zprofile puts
 * /usr/bin first, which swaps in Apple's git and its keychain helper, and that blocks on a keychain prompt.
 */
export function toolPath(base = process.env.PATH ?? ''): string {
  const h = homedir();
  const first = ['/opt/homebrew/bin', '/opt/homebrew/sbin', `${h}/.local/bin`, `${h}/Library/pnpm`, `${h}/.cargo/bin`, '/usr/local/bin'].filter(existsSync);
  const rest = base.split(':').filter(p => p && !first.includes(p));
  return [...first, ...rest, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter((p, i, all) => all.indexOf(p) === i).join(':');
}

/** Process groups started here, so a shutdown can stop them instead of leaving them running. */
const live = new Set<number>();
export function stopAll() {
  for (const pid of live) { try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ } }
  live.clear();
}

/**
 * Runs a command in zsh. With `sandbox`, a Seatbelt profile from checkProfile, the command is agent-written code: it
 * runs inside that profile and without Nova's keys in its environment, or not at all.
 */
export function run(command: string, cwd: string, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string; sandbox?: string; keepEnd?: boolean; limit?: number } = {}): Promise<RunResult> {
  const started = Date.now();
  return new Promise(resolvePromise => {
    const base = opts.env ?? process.env, boxed = opts.sandbox !== undefined;
    const env = { ...(boxed ? withoutSecrets(base) : withoutHooks(base)), PATH: toolPath(base.PATH), GIT_TERMINAL_PROMPT: '0' };
    if (boxed && !existsSync(SANDBOX_EXEC)) return resolvePromise({ code: -1, stdout: '', stderr: `Not run: ${SANDBOX_EXEC} is missing, and Nova runs agent-written code only inside it.`, timedOut: false, ms: 0 });
    const child = boxed
      ? spawn(SANDBOX_EXEC, ['-p', opts.sandbox!, '/bin/zsh', '-c', command], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn('/bin/zsh', ['-c', command], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (child.pid) live.add(child.pid);
    let stdout = '', stderr = '', timedOut = false;
    // past its limit a command keeps what it said first, or with keepEnd what it said last: a test run's verdict comes last
    const max = opts.limit ?? LIMIT;
    const keep = (had: string, d: Buffer) => (opts.keepEnd ? (had + d).slice(-max) : had.length < max ? had + d : had);
    child.stdout.on('data', d => { stdout = keep(stdout, d); });
    child.stderr.on('data', d => { stderr = keep(stderr, d); });
    if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, 'SIGKILL'); } catch {} }, opts.timeoutMs) : null;
    child.on('close', code => { if (child.pid) live.delete(child.pid); if (timer) clearTimeout(timer); resolvePromise({ code, stdout, stderr, timedOut, ms: Date.now() - started }); });
    child.on('error', e => { if (timer) clearTimeout(timer); resolvePromise({ code: -1, stdout, stderr: stderr + String(e), timedOut, ms: Date.now() - started }); });
  });
}

/** Single-quotes a value for the shell. */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function tail(s: string, n = 4000) { return s.length > n ? '…' + s.slice(-n) : s; }

export async function must(command: string, cwd: string, opts: { timeoutMs?: number } = {}): Promise<string> {
  const r = await run(command, cwd, { timeoutMs: opts.timeoutMs ?? 120_000 });
  if (r.code !== 0) throw new Error(`${command} failed (${r.code}): ${tail(r.stderr || r.stdout, 1500)}`);
  return r.stdout.trim();
}
