// The owner's own terminals, one per account: a real shell on this Mac that uses that account's Claude login, for
// installing skills and plugins, or anything else they type. They run as the owner, outside Nova's agent rules, and live
// as long as the daemon does: the page can leave and come back to the same shell and its output. What runs here passes
// through Nova and stays in its scrollback, so no word or button leads a person to sign in to Claude here: src/signin.ts.
import { accessSync, chmodSync, constants, existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import pty, { type IPty } from 'node-pty';
import type { AuthKind } from './accounts.ts';
import type { Config } from './config.ts';

/** How much of a terminal's output is kept for a page that opens it later. */
export const SCROLLBACK = 200_000;
const SHELL = process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/zsh';
// what takes the place of an account's own login in `claude`, as src/sandbox.ts names them for agents
const LOGIN_TAKERS = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/;

export interface TerminalInfo {
  account: string; label: string; configDir: string | null;
  running: boolean; pid: number | null; startedAt: number | null;
  /** The program in the foreground, when it isn't the shell itself: something is running. */
  busy: string | null;
}

/**
 * The owner's environment, as a login shell would see it, with the account's login folder. Unlike an agent's, their
 * tokens stay: this is their shell. Nova's own settings and a parent Claude session's markers don't leak in, and on a login
 * account (what any call that doesn't say is) nor does what would take the place of its login, so `claude` here bills no key
 * by accident. A key saved in Settings goes into no terminal.
 */
export function terminalEnv(account: string, configDir: string | undefined, base: NodeJS.ProcessEnv = process.env, auth: AuthKind = 'login'): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || /^(NOVA_.*|CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT)$/.test(k) || (auth === 'login' && LOGIN_TAKERS.test(k))) continue;
    env[k] = v;
  }
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  env.NOVA_TERMINAL_ACCOUNT = account;
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

/** npm leaves node-pty's helper without its execute bit when install scripts don't run; spawning fails without it. */
export function ensureSpawnHelper() {
  const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  for (const p of [join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'), join(root, 'build', 'Release', 'spawn-helper')]) {
    if (!existsSync(p)) continue;
    try { accessSync(p, constants.X_OK); } catch { chmodSync(p, 0o755); }
  }
}

interface Live { proc: IPty; out: string; startedAt: number }

export class Terminals extends EventEmitter {
  private cfg: Config;
  private live = new Map<string, Live>();
  constructor(cfg: Config) { super(); this.cfg = cfg; }

  private check(account: string) { if (!this.cfg.accounts[account]) throw new Error(`no account ${account}`); }

  info(account: string): TerminalInfo {
    this.check(account);
    const t = this.live.get(account);
    const fg = t ? t.proc.process : null;
    return {
      account, label: this.cfg.accounts[account].label, configDir: this.cfg.accounts[account].configDir ?? null,
      running: !!t, pid: t?.proc.pid ?? null, startedAt: t?.startedAt ?? null,
      busy: fg && basename(fg).replace(/^-/, '') !== basename(SHELL) ? fg : null,
    };
  }
  list(): TerminalInfo[] { return Object.keys(this.cfg.accounts).map(a => this.info(a)); }
  /** Something is running in one of the terminals, which quitting Nova would cut off. */
  busy(): string[] { return this.list().filter(t => t.busy).map(t => `${t.busy} in the ${t.label} terminal`); }

  /** The account's shell, started if it isn't running, and the output so far. */
  open(account: string, cols = 100, rows = 30): { info: TerminalInfo; output: string } {
    this.check(account);
    if (!this.live.has(account)) this.spawn(account, cols, rows);
    else this.resize(account, cols, rows);
    return { info: this.info(account), output: this.live.get(account)!.out };
  }

  private spawn(account: string, cols: number, rows: number) {
    ensureSpawnHelper();
    const proc = pty.spawn(SHELL, ['-il'], { name: 'xterm-256color', cols: clamp(cols, 20, 400), rows: clamp(rows, 5, 200), cwd: homedir(), env: terminalEnv(account, this.cfg.accounts[account].configDir, process.env, this.cfg.accounts[account].auth) });
    const t: Live = { proc, out: '', startedAt: Date.now() };
    this.live.set(account, t);
    proc.onData(d => {
      t.out += d;
      if (t.out.length > SCROLLBACK) t.out = t.out.slice(t.out.length - SCROLLBACK);
      this.emit('data', account, d);
    });
    proc.onExit(({ exitCode }) => {
      if (this.live.get(account) === t) this.live.delete(account);
      this.emit('exit', account, exitCode);
    });
  }

  write(account: string, data: string) {
    const t = this.live.get(account);
    if (!t) throw new Error(`the ${this.cfg.accounts[account]?.label ?? account} terminal isn't running`);
    t.proc.write(data);
  }
  resize(account: string, cols: number, rows: number) {
    this.live.get(account)?.proc.resize(clamp(cols, 20, 400), clamp(rows, 5, 200));
  }
  close(account: string) {
    const t = this.live.get(account);
    if (!t) return;
    this.live.delete(account);
    t.proc.kill();
  }
  stopAll() { for (const a of [...this.live.keys()]) this.close(a); }
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(n) || lo)));
