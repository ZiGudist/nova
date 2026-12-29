// Calls to one account's MCP server from plain code, with no agent and no model turn: Linear's reads and updates
// (src/linear.ts) and Nova's connector tool (Connectors.use, src/connectors.ts). Nova holds a Claude Code session on the
// account's own login with no prompt (its input is held open and never written), no tools, none of the owner's
// settings and no server but the one. Each call is an mcp_call control request, whose result Claude Code hands over as
// the server sent it, so a call costs no usage and needs no API key.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { agentEnv, needsLogin } from './accounts.ts';
import type { Harness } from './harness.ts';

/** One of a server's tools as a check lists it: what it does, in the server's words, and its marks. */
export interface ConnectorTool { name: string; readOnly: boolean; destructive: boolean; description?: string }
/** Tools a server leaves unmarked though they only read, so calling one needs no go-ahead: Linear's whoami, who is signed in. */
export const READS_UNMARKED = new Set(['whoami']);
/** The most of a tool's description a list keeps: with no argument schemas to go by, it is what says how to call it. */
const DESCRIPTION_MAX = 2000;
/** A server's tools as a check lists them: what only reads (marked so by its server, or a known read it leaves unmarked) and what changes something. */
export const listedTools = (tools: unknown): ConnectorTool[] => (Array.isArray(tools) ? tools : []).map((t: any) => {
  const description = lineOf(t?.description, DESCRIPTION_MAX);
  return { name: t.name, readOnly: t.annotations?.readOnly === true || READS_UNMARKED.has(t.name), destructive: t.annotations?.destructive === true, ...(description ? { description } : {}) };
});

/** The server a session loads: one account's, under the name it goes by in the session, with what Claude Code connects it by. */
export interface McpServer { account: string; server: string; key: string; config: Record<string, unknown> }
/** A held session on one account's server: its tools as the server marks them now, and a call to one of them. */
export interface McpSession {
  tools(): Promise<ConnectorTool[]>;
  /** One tool, by its name on the server (list_issues), with these arguments: its answer as data. */
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}
/** Why a session may not make a call, or null when it may. */
export type McpGate = (tool: string, args: Record<string, unknown>) => string | null;
/** A failure already worded for the owner and Nova: a refused call, a Claude program too old. */
export class McpSaid extends Error {}
/** A call the server didn't answer in time: one that changes something may have been made all the same. */
export class McpLate extends Error {}
/** How a session words what goes wrong: the service by name, what it is for, and the errors its caller tells apart. */
export interface McpWords {
  /** The service, as its failures name it: "Linear". */
  label: string;
  /** What the session is for, as a Claude program too old says it can't: "read Linear". */
  doing: string;
  said?: (why: string) => Error;
  late?: (why: string) => Error;
}

/** How long one call may take, Claude Code to start, and the server to connect. */
export const CALL_MS = 30_000;
const START_MS = 45_000, CONNECT_MS = 30_000;
/** What Claude Code says when it hands an mcp_call's result to a program as the server sent it, with no model's processing. */
const FOR_PROGRAMS = 'mcp_call_result_not_for_model_v1';
/** The most text one answer may hold. Claude Code's own limit for a result that isn't for a model is 10,485,760 characters. */
const ANSWER_MAX = 10_500_000;

export const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
/**
 * Text from a server on one line, as text: no control or direction marks, spaces collapsed, at most `max` characters
 * with "…" as the last when it was cut. Anything but a string is no text.
 */
export function lineOf(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const s = v.slice(0, max * 8 + 256).replace(/[‎‏‪-‮⁦-⁩﻿]/g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  // never half of a character that takes two
  const end = /[\ud800-\udbff]/.test(s[max - 2]) ? max - 2 : max - 1;
  return `${s.slice(0, end)}…`;
}

/** `p`, or a rejection with the signal's reason once it aborts. */
export function until<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    p.then(v => { signal.removeEventListener('abort', stop); resolve(v); }, e => { signal.removeEventListener('abort', stop); reject(e); });
  });
}
const sleep = (ms: number) => new Promise<void>(r => { const t = setTimeout(r, ms); t.unref?.(); });
/** `p`, or an error saying `what` once `ms` have passed. */
function within<T>(p: Promise<T>, ms: number, what: string, signal: AbortSignal): Promise<T> {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(new Error(what)), ms);
  t.unref?.();
  const stop = () => ac.abort(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  return until(p, ac.signal).finally(() => { clearTimeout(t); signal.removeEventListener('abort', stop); });
}
/** A tool's text, all its text blocks together, up to ANSWER_MAX characters. */
function textOf(o: Record<string, unknown> | null): string {
  let text = '';
  for (const b of Array.isArray(o?.content) ? o.content : []) {
    const block = obj(b);
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    text += block.text;
    if (text.length > ANSWER_MAX) throw new Error('its answer was too large to read');
  }
  return text;
}
/** A tool's answer as data: the JSON in its text, else its structured content, else its text. Too much text is refused. */
function answerOf(r: unknown): unknown {
  const o = obj(r), text = textOf(o);
  try { if (text) return JSON.parse(text); } catch { /* not JSON */ }
  return obj(o?.structuredContent) ?? text;
}

/**
 * A session on one account's server: Claude Code at the configured path, on the account's own login, with no prompt
 * (its input is held open and never written), no tools, none of the owner's settings, and no server but this one. Each
 * call is an mcp_call control request, whose result Claude Code hands over as the server sent it: no model turn runs.
 * A Claude Code that can't do that is refused. Closing it ends the process. `may` says which calls it makes. A call the
 * server answers as an error throws, with the server's words: it is never data.
 */
export async function openMcpSession(h: Harness, s: McpServer, signal: AbortSignal, may: McpGate, w: McpWords): Promise<McpSession> {
  if (process.env.NOVA_NO_AGENTS && !h.query) throw new Error('agents are switched off here (NOVA_NO_AGENTS)');
  const said = w.said ?? (m => new McpSaid(m)), late = w.late ?? (m => new McpLate(m));
  if (h.accounts.kind(s.account) === 'apiKey') throw said(needsLogin(w.label, h.accounts.label(s.account)));
  let release!: () => void;
  const hold = new Promise<void>(r => (release = r));
  async function* input() { await hold; }
  const qy: any = (h.query ?? query)({ prompt: input() as any, options: {
    pathToClaudeCodeExecutable: h.cfg.claudePath, model: 'claude-haiku-5-5', settingSources: [], tools: [], strictMcpConfig: true,
    mcpServers: { [s.key]: s.config },
    // claude.ai's connectors load only for one of them, and then only the one passed here
    settings: { disableClaudeAiConnectors: s.config.type !== 'claudeai-proxy', autoMemoryEnabled: false },
    env: agentEnv(h.accounts.configDir(s.account)),
  } as any });
  const drain = (async () => { try { for await (const _ of qy) { /* nothing is asked of it */ } } catch { /* closed */ } })();
  let closed = false;
  // the process ends at once, synchronously: a call given up on, or Nova stopping, leaves nothing running
  const end = () => {
    if (closed) return false;
    closed = true;
    signal.removeEventListener('abort', end);
    release();
    try { qy.close(); } catch { /* gone already */ }
    return true;
  };
  signal.addEventListener('abort', end, { once: true });
  const close = async () => { end(); await Promise.race([drain, sleep(5_000)]); };
  try {
    const init = await within(Promise.resolve(qy.initializationResult()), START_MS, `Claude Code did not start within ${START_MS / 1000} s`, signal);
    const caps = (init as any)?.capabilities;
    if (!Array.isArray(caps) || !caps.includes(FOR_PROGRAMS)) throw said(`The Claude program (${h.cfg.claudePath ?? 'claude'}) is too old to ${w.doing} without a model turn: update Claude Code.`);
  } catch (e) {
    await close();
    throw e;
  }
  return {
    async tools() {
      const end = Date.now() + CONNECT_MS;
      for (;;) {
        const all: unknown = await within(Promise.resolve(qy.mcpServerStatus()), CALL_MS, `Claude Code didn't say how ${w.label}'s server is`, signal);
        const st = (Array.isArray(all) ? all : []).map(obj).find(x => x?.name === s.key);
        if (st && st.status !== 'pending') {
          if (st.status !== 'connected') throw new Error(`its server is ${lineOf(st.status, 20)}${typeof st.error === 'string' ? `: ${st.error}` : ''}`);
          return listedTools(st.tools);
        }
        if (Date.now() > end) throw new Error(`its server did not connect within ${CONNECT_MS / 1000} s`);
        await until(sleep(500), signal);
      }
    },
    async call(tool, args) {
      const refused = may(tool, args ?? {});
      if (refused) throw said(refused);
      const ac = new AbortController(), t = setTimeout(() => ac.abort(late(`${tool} took over ${CALL_MS / 1000} s`)), CALL_MS);
      t.unref?.();
      const stop = () => ac.abort(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      try {
        const r = await until(qy.request({ subtype: 'mcp_call', tool: `mcp__${s.key}__${tool}`, arguments: args, result_not_for_model: true }, { signal: ac.signal }), ac.signal);
        const res = obj(obj(r)?.response);
        // the server's own error (an issue it can't find, a state it refuses): a failure in its words, never an answer
        if (res?.isError === true) throw new Error(lineOf(textOf(res), 500) || `${tool} failed, and ${w.label} didn't say why`);
        return answerOf(res);
      } finally {
        clearTimeout(t);
        signal.removeEventListener('abort', stop);
      }
    },
    close,
  };
}
