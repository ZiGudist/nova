// The Nova browser bridge. Only Nova.app can host the browser (WebKit), so the app keeps a command stream open to the
// daemon: agents' browser commands go down it, the app runs each in the agent's own tab while the owner watches, and posts
// the result back. With no app connected a command fails at once with browser_host_unavailable instead of hanging.
import { randomUUID } from 'node:crypto';
import { ownerName } from './owner.ts';

export const BROWSER_ACTIONS = ['goto', 'snapshot', 'click', 'fill', 'type', 'select', 'keypress', 'scroll', 'hover', 'wait', 'screenshot', 'console', 'network', 'back', 'forward', 'reload', 'tab_list', 'tab_create', 'tab_switch', 'tab_close'] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

/** Roles that get the browser tool: the expert and the critic, who check a change in a running app. Never the scout or Nova itself. */
export const BROWSER_ROLES = new Set(['expert', 'critic']);

export interface TabInfo { id: string; owner: string; label: string; url: string; title: string; active: boolean }
export interface BrowserCommand { id: string; action: BrowserAction | 'open'; owner: string; label: string; [k: string]: unknown }
export interface BrowserResult { id?: unknown; ok?: unknown; data?: unknown; code?: unknown; message?: unknown; tabs?: unknown }

export class BrowserFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** Where commands go: the app's open stream. */
export interface BrowserHost { send(cmd: BrowserCommand): void; close(): void }

const UNAVAILABLE = () => `the Nova browser lives in Nova.app, which is not open right now. Say so in your report and carry on without it; ${ownerName()} can open the app.`;

/** Only web pages: never local files, scripts or other apps. */
export function browserUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  let u: URL;
  try { u = new URL(s); } catch { throw new BrowserFailure('browser_bad_url', `${s || 'that'} is not a full address; give it with http:// or https://`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BrowserFailure('browser_bad_url', `${u.protocol} addresses don't open in the Nova browser, only http and https pages`);
  return u.toString();
}

export class Browser {
  private host: BrowserHost | null = null;
  private pending = new Map<string, { resolve: (d: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** The app's tabs as of its last answer. */
  tabs: TabInfo[] = [];
  /** Told when the app connects or goes, so the dashboard can show it. */
  onChange: () => void = () => {};

  get available() { return this.host !== null; }

  /** The app opened its stream; a newer one replaces an older one. */
  attach(host: BrowserHost) {
    if (this.host && this.host !== host) { const old = this.host; this.host = null; this.fail(); try { old.close(); } catch { /* already gone */ } }
    this.host = host;
    this.onChange();
  }

  detach(host: BrowserHost) {
    if (this.host !== host) return;
    this.host = null;
    this.fail();
    this.onChange();
  }

  private fail() {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new BrowserFailure('browser_host_unavailable', 'Nova.app closed before it answered. ' + UNAVAILABLE())); this.pending.delete(id); }
  }

  /** Sends a command to the app and waits for its answer. */
  command(c: Omit<BrowserCommand, 'id'>, timeoutMs = 45_000): Promise<Record<string, unknown>> {
    const host = this.host;
    if (!host) return Promise.reject(new BrowserFailure('browser_host_unavailable', UNAVAILABLE()));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BrowserFailure('browser_timeout', `the browser didn't answer ${c.action} within ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try { host.send({ ...c, id } as BrowserCommand); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new BrowserFailure('browser_host_unavailable', UNAVAILABLE())); }
    });
  }

  /** The app's answer to a command. False when no command is waiting for it. */
  result(r: BrowserResult): boolean {
    if (Array.isArray(r.tabs)) this.tabs = r.tabs as TabInfo[];
    const p = this.pending.get(String(r.id));
    if (!p) return false;
    this.pending.delete(String(r.id));
    clearTimeout(p.timer);
    if (r.ok === true) p.resolve((r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>);
    else p.reject(new BrowserFailure(typeof r.code === 'string' ? r.code : 'browser_error', typeof r.message === 'string' ? r.message : 'it failed'));
    return true;
  }
}
