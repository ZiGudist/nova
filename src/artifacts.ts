// The owner's Claude artifacts, for Nova. Claude Code's Artifact tool carries a description of about 22k tokens, too much
// to keep in every Nova turn for an occasional read, so a short Haiku session makes the one call Nova asked for: its
// rules allow exactly that call (never a publish, upload, delete or pin), and the result is taken from the stream,
// never retyped by a model. An artifact belongs to one Claude organization, so a read tries Nova's own login first,
// then the owner's other logins. An API-key account has none of this: it needs a Claude login, and is never tried.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { agentEnv, needsLogin } from './accounts.ts';
import type { Harness } from './harness.ts';
import { NOVA } from './mailbox.ts';
import { ownerName } from './owner.ts';
import { stepLabel } from './steps.ts';

export type ArtifactCall = { action: 'read'; url: string; prompt?: string } | { action: 'list'; scope?: 'mine' | 'shared' | 'all'; limit?: number };

/** What one call brought back: the text the tool gave the model, and its structured result. */
export interface ArtifactAnswer { text: string; result: any }

export interface ArtifactPage {
  account: string; title: string; owned: boolean; bytes: number; text: string; textFile: string; htmlFile: string | null;
  /** Most of the page is script: what it shows is drawn when it runs (often from its own database), so its text is only the fixed part. */
  scripted: boolean;
}

/** A claude.ai artifact link, without its query or fragment; null for anything else. */
export function artifactLink(raw: unknown): string | null {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'claude.ai' || !/^\/(code\/)?artifact\/[\w-]+\/?$/.test(u.pathname)) return null;
  return `https://claude.ai${u.pathname.replace(/\/$/, '')}`;
}

const KEYS = { read: ['action', 'url', 'prompt'], list: ['action', 'scope', 'limit'] };

/** The one call the helper may make: the asked-for action, on the asked-for link. Keys starting with "__" are the CLI's own. */
export function allowedCall(want: ArtifactCall, tool: string, input: Record<string, unknown>): boolean {
  if (tool !== 'Artifact' || input.action !== want.action) return false;
  if (want.action === 'read' && input.url !== want.url) return false;
  return Object.keys(input).every(k => k.startsWith('__') || KEYS[want.action].includes(k));
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', mdash: '—', ndash: '–', hellip: '…', rarr: '→', larr: '←', harr: '↔', times: '×', bull: '•', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©' };
const entity = (m: string, e: string) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
  const hex = e[1] === 'x' || e[1] === 'X';
  try { return String.fromCodePoint(parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10)); } catch { return m; }
};

/** A page's readable text: no scripts, styles or drawings; each block on its own line; table cells split by "|". */
export function pageText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/t[dh]\s*>/gi, ' | ')
    .replace(/<\/?(p|div|section|article|header|footer|main|nav|aside|h[1-6]|ul|ol|li|tr|table|thead|tbody|pre|blockquote|figure|figcaption|details|summary|dl|dt|dd|title)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, entity)
    .split('\n').map(l => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim().replace(/^\|\s*|\s*\|$/g, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The file where the CLI saved a big page's HTML for the helper session. The path is taken only from the tool's own
 * header, never from the page after it, and only a file in the helper's own session folder counts: the page is
 * someone's content, and a path it names must never be read or removed.
 */
export function savedPage(h: Harness, account: string, text: string): string | null {
  const header = text.startsWith('[Artifact ') ? text.slice(0, text.indexOf(']') + 1) : '';
  const path = /full HTML saved to (\/\S+?\.html)(?=\s)/.exec(header)?.[1];
  if (!path) return null;
  const inside = relative(join(h.accounts.configDir(account) ?? join(homedir(), '.claude'), 'projects'), path);
  return /^[^/]*-artifacts-work\/[0-9a-f-]{36}\/tool-results\/artifact-[\w.-]+\.html$/.test(inside) && existsSync(path) ? path : null;
}

/** Makes one Artifact call on one of the owner's logins, in a Haiku session that may make exactly that call. */
export async function artifactCall(h: Harness, account: string, want: ArtifactCall): Promise<ArtifactAnswer> {
  // the test suite sets this: no test may ever start a real model on the owner's accounts
  if (process.env.NOVA_NO_AGENTS) throw new Error('agents are switched off here (NOVA_NO_AGENTS)');
  const cwd = join(h.home, 'artifacts', 'work');
  mkdirSync(cwd, { recursive: true });
  const allowed = (tool: string, input: Record<string, unknown>) => allowedCall(want, tool, input ?? {});
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90_000);
  const q = query({
    prompt: `Call the Artifact tool once with exactly this input: ${JSON.stringify(want)}. Then reply with the single word done.`,
    options: {
      pathToClaudeCodeExecutable: h.cfg.claudePath, model: 'claude-haiku-5-5', cwd, env: agentEnv(h.accounts.configDir(account)),
      settingSources: [], strictMcpConfig: true, tools: ['Artifact'], settings: { disableClaudeAiConnectors: true, autoMemoryEnabled: false },
      systemPrompt: 'You call one tool exactly as instructed and nothing else.', maxTurns: 3, abortController: abort,
      // no transcript holding the page is left behind; the CLI still saves a big page's HTML, which keep() takes
      persistSession: false,
      // the call holds Nova's question about the page: delivered as written, so an `@path` or a leading `/word` in it is
      // never a file the CLI attaches or a command it runs (as for every agent run in runtime.ts)
      verbatimPrompts: true,
      hooks: { PreToolUse: [{ hooks: [async (i: any) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allowed(i.tool_name, i.tool_input) ? 'allow' : 'deny', permissionDecisionReason: 'only the one artifact call Nova asked for' } })], timeout: 30 }] },
      // the Artifact tool asks before reading a page it can't trace to its owner: the same rule answers that
      canUseTool: async (tool: string, input: Record<string, unknown>) => allowed(tool, input) ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Not permitted.' },
    } as any,
  });
  let answer: ArtifactAnswer | null = null, refused = '';
  try {
    for await (const m of q as AsyncIterable<any>) {
      if (m.type === 'rate_limit_event') h.accounts.record(account, m.rate_limit_info);
      if (m.type === 'result') break;
      if (m.type !== 'user' || m.tool_use_result === undefined) continue;
      const c = m.message?.content?.[0];
      const text = typeof c?.content === 'string' ? c.content : Array.isArray(c?.content) ? c.content.map((x: any) => x.text ?? '').join('') : '';
      if (c?.is_error) { refused = text; continue; }
      answer = { text, result: m.tool_use_result };
      // the answer is in hand: stop before the model reads all of it again just to say "done"
      abort.abort();
      break;
    }
  } catch (e) {
    if (!answer && !abort.signal.aborted) throw e;
  } finally { clearTimeout(timer); }
  if (!answer) throw new Error(refused ? `the artifact call was refused: ${refused.slice(0, 300)}` : abort.signal.aborted ? 'the artifact reader timed out' : 'the artifact reader made no call');
  return answer;
}

export class Artifacts {
  private h: Harness;
  /** One call on one login; tests replace it. */
  call: (account: string, want: ArtifactCall) => Promise<ArtifactAnswer> = (account, want) => artifactCall(this.h, account, want);

  constructor(h: Harness) { this.h = h; }

  /** Nova's own login first, then the owner's other signed-in logins. */
  logins(): string[] {
    const { novaAccount, accounts } = this.h.cfg;
    return [novaAccount, ...Object.keys(accounts).filter(a => a !== novaAccount)].filter(a => accounts[a] && this.h.accounts.kind(a) !== 'apiKey' && this.h.accounts.usage(a)?.status !== 'signed-out');
  }

  /** Throws, in one line, when no login is left and an account runs on an API key: then nothing is started. */
  private needLogin(what: string) {
    const keyed = [this.h.cfg.novaAccount, ...Object.keys(this.h.cfg.accounts)].find(a => this.h.accounts.kind(a) === 'apiKey');
    if (keyed && !this.logins().length) throw new Error(needsLogin(what, this.h.accounts.label(keyed)));
  }

  /** Reads an artifact with the first login allowed to see it, and keeps the page in ~/.nova/artifacts. */
  async read(url: string, prompt?: string): Promise<ArtifactPage> {
    const link = artifactLink(url);
    if (!link) throw new Error(`${url} is not a Claude artifact link (claude.ai/artifact/… or claude.ai/code/artifact/…); read other pages with WebFetch`);
    this.needLogin('Reading a Claude artifact');
    const tried: string[] = [];
    for (const account of this.logins()) {
      const label = this.h.accounts.label(account);
      const a = await this.logged(account, { action: 'read', url: link, ...(prompt ? { prompt } : {}) }).catch((e: Error) => { tried.push(`${label}: ${e.message}`); return null; });
      if (!a) continue;
      const code = a.result?.read?.code;
      if (code === 200) return this.keep(account, link, a);
      if (code === 404 || code === 403) { tried.push(`${label}: not found or not shared with it`); continue; }
      // any other answer (the link is wrong, the service is down) is the same for every login
      throw new Error(a.text.slice(0, 600) || `the read failed (${code ?? 'no answer'})`);
    }
    throw new Error(`no login of Nova's can read ${link} (${tried.join('; ') || 'none is signed in'}). An artifact can be read by the Claude organization it belongs to, or one it was shared with: ${ownerName()} can share it with one of these logins from the artifact's Share menu.`);
  }

  /** The owner's artifacts on each signed-in login. */
  async list(scope: 'mine' | 'shared' | 'all' = 'all', limit = 25): Promise<string> {
    this.needLogin('Listing Claude artifacts');
    const parts = await Promise.all(this.logins().map(async account => {
      const label = this.h.accounts.label(account);
      try {
        const r = (await this.logged(account, { action: 'list', scope, limit })).result ?? {};
        const rows = (Array.isArray(r.artifacts) ? r.artifacts : []) as { title: string; url: string; rel?: string; updatedAt?: string }[];
        const lines = rows.map(x => `- ${x.title} — ${x.url}${x.rel === 'shared' ? ` (shared with ${ownerName()})` : ''}${x.updatedAt ? ` — ${String(x.updatedAt).slice(0, 10)}` : ''}`);
        return `${label} login${r.total > rows.length ? ` (${rows.length} of ${r.total})` : ''}:\n${lines.join('\n') || '- none'}`;
      } catch (e) { return `${label} login: couldn't list (${(e as Error).message})`; }
    }));
    return parts.join('\n\n') || 'No login is signed in.';
  }

  /** One call, shown in Activity like every other agent. */
  private async logged(account: string, want: ArtifactCall): Promise<ArtifactAnswer> {
    const ids = { agent: `${NOVA}/artifacts` };
    // the activity log names the link's host only: a published artifact's link lets anyone holding it read the page
    const what = want.action === 'read' ? `read ${stepLabel('WebFetch', { url: want.url })?.replace(/^Reading /, '') ?? 'a link'}` : `list (${want.scope ?? 'mine'})`;
    this.h.store.event('agent-start', `artifact reader on ${this.h.accounts.label(account)}: ${what}`, ids);
    const t0 = Date.now();
    try {
      const a = await this.call(account, want);
      const r = a.result?.read;
      this.h.store.event('agent-end', `${what}: ${r ? `${r.code} ${r.codeText ?? ''}${r.title ? ` · "${r.title}"` : ''}` : `${a.result?.artifacts?.length ?? 0} artifacts`} in ${((Date.now() - t0) / 1000).toFixed(1)} s`, ids);
      return a;
    } catch (e) {
      this.h.store.event('agent-error', `${what}: ${(e as Error).message}`, ids);
      throw e;
    }
  }

  /** Keeps the page: the full HTML when the tool saved it or gave it inline, and its text, which is what Nova reads. */
  private keep(account: string, link: string, a: ArtifactAnswer): ArtifactPage {
    const { read: r, artifactRead, owned } = a.result;
    const dir = join(this.h.home, 'artifacts');
    mkdirSync(dir, { recursive: true });
    const base = join(dir, `${artifactRead?.slug ?? link.split('/').pop()}${artifactRead?.ver ? `-${artifactRead.ver}` : ''}`.replace(/[^\w.-]+/g, '-'));
    let html: string | null = null;
    const saved = savedPage(this.h, account, a.text);
    if (saved) {
      html = readFileSync(saved, 'utf8');
      // the helper session's own folder, which held only this copy; Nova keeps its own
      rmSync(dirname(dirname(saved)), { recursive: true, force: true });
    } else if (owned) html = /<([a-z-]*artifact-html)>\n?([\s\S]*?)\n?<\/\1>/.exec(a.text)?.[2] ?? null;
    // someone else's artifact comes back as a summary, never as its page
    const text = html !== null ? pageText(html) : a.text.trim();
    const htmlFile = html !== null ? `${base}.html` : null;
    if (htmlFile) writeFileSync(htmlFile, html!);
    writeFileSync(`${base}.txt`, text);
    const script = html ? [...html.matchAll(/<script\b[\s\S]*?<\/script\s*>/gi)].reduce((n, m) => n + m[0].length, 0) : 0;
    return { account, title: r.title ?? link, owned: !!owned, bytes: r.bytes ?? html?.length ?? 0, text, textFile: `${base}.txt`, htmlFile, scripted: !!html && script > html.length / 2 };
  }
}
