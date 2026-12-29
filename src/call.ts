// Live calls: the owner talks with Nova out loud, both ways, on the service their voice runs on: OpenAI's GPT-Live-1 or
// ElevenLabs' agents. Either way the keys stay on this Mac. On OpenAI the page hands Nova its WebRTC offer; Nova starts
// the session, gives the page OpenAI's answer, and joins the session's side channel. On ElevenLabs Nova itself is the
// agent's client: the page streams its microphone to Nova over a socket it opens with a one-time ticket, and plays the
// agent's voice that comes back on it. What the owner asks for goes to Nova as their words said on a call, and Nova's lines are
// spoken back as they come, through the same filter as reading aloud. Asking for Nova, or for Nubla again, switches who
// the call is with as soon as the call has heard them say it, and the call's bar moves the call to the other service:
// both hand the call over to a new session, the old one ending once the new one is up. A call can't approve, merge,
// start or stop anything: those stay buttons on their screen. One call at a time, from the Mac or one of their phones,
// within a cap on minutes a day, 30 minutes a call, and a hang-up after two minutes of silence, however often it goes
// over. A call started from a phone is that phone's: no other phone can end, join or take it over, and cutting the phone
// off ends it.
import { STE100_SPOKEN } from './ste.ts';
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Harness } from './harness.ts';
import { ownerName } from './owner.ts';
import { wantsToTalkTo } from './talk.ts';
import { day, LIVE_MODEL, nublaVoiceOf, reason, serviceName, spokenText, VoiceError, type VoiceService } from './voice.ts';
import { acceptWebSocket, refuseUpgrade, type WsConn, type WsLimits } from './ws.ts';

const OPENAI = 'https://api.openai.com';
const ELEVENLABS = 'https://api.elevenlabs.io';
/** The model that turns the moment the call hands over into an ask_nova call with the owner's request in words. */
const BACKEND_MODEL = 'gpt-5.6-terra';
export const CALL_MAX_MINUTES = 30;
export const SILENCE_MS = 2 * 60_000;
/** The most a commentary append may hold is 500 tokens: a piece of Nova's line stays well under it. */
const PIECE = 1600;
export const SDP_MAX = 100_000;
/** How recent a line of the owner's on the call is for the one taking it over to pick up from. */
const JUST_SAID_MS = 3 * 60_000;
/** How long a page has to open its call's sound with the ticket it was given: once, on its own listener. */
export const TICKET_MS = 10_000;
/** How long a session taking a call over has to join before the call stays where it was. */
export const JOIN_MS = 20_000;
/** How long ElevenLabs has to start a conversation. */
const EL_START_MS = 15_000;
/** A call's sound on ElevenLabs, both ways: 16 kHz, 16-bit, one channel. */
export const EL_RATE = 16_000;
/**
 * What a page may send on its call's sound: 16 kHz sound is 32,000 bytes a second, which the page sends in 20 frames.
 * Half again as much, with two seconds of burst, and frames of at most 16 KB; and something at least every 15 s.
 */
export const STREAM_LIMITS: WsLimits = { maxFrame: 16_384, maxMessage: 16_384, bytesPerSec: 48_000, framesPerSec: 60, burstSec: 2, idleMs: 15_000 };
/**
 * A line of Nova's that comes back from ElevenLabs' agent (passed on with ask_nova, or heard as if the owner said it) does
 * so while the agent is still on it: before it has said it, or as it says it. So words that repeat a line are taken as
 * the line coming back only until the line has been said and has played out on their page, and this long after: their own
 * answer to it comes later, and goes on, whatever words it shares with the line.
 */
export const ECHO_MARGIN_MS = 2_000;
/** How long a line given to the agent may go unsaid before the next one goes anyway. */
const RELAY_WAIT_MS = 12_000;
/** How long the agent may take to answer the owner before Nova's next line goes anyway. */
const REPLY_WAIT_MS = 10_000;
/**
 * How long after the owner's words, a line of Nova's or the answer to its tool the agent's speech counts as the call's sound:
 * its answer. What it says by itself to a silent owner ("are you still there?", after its turn timeout) doesn't, so the
 * hang-up after two minutes of silence holds.
 */
const ANSWER_MS = 15_000;
/** What Nova keeps of the agent it last set up on ElevenLabs, to know when the code asks for another. */
const AGENT_KV = 'voice-eleven-agent';
const ID = /^[A-Za-z0-9_-]{1,80}$/;

/** The side channel as a call uses it: a WebSocket, or a stand-in in tests. */
export interface Side { send(data: string): void; close(): void; onmessage: ((e: { data: unknown }) => void) | null; onclose: (() => void) | null; onerror: ((e: unknown) => void) | null; onopen?: (() => void) | null; readyState?: number }
/**
 * What a call needs of Nova: to hear the owner's words said on the call, its status for the voice to start from, and who they
 * talk with: Nubla, their secretary, first, or Nova, their CTO, once they summon it. A call is with that one, in its voice.
 */
export interface CallNova { hear(text: string, opts: { via: 'call' }): Promise<string | null>; status(): string; talk?: { with: 'nubla' | 'nova' } }

const RULES = `- Talk with them naturally, warmly and briefly, in the language they speak.
${STE100_SPOKEN}
- When an answer comes to you, tell them the gist in your own words, briefly. Never make up results or what was done.
- You can't approve, merge, start, stop or cancel anything, or send anything anywhere. If they ask for one, it goes on their screen for them to press.
- Keep it short: this is a call, not a report. The details are in the chat.`;
/** Who the call is with, and what it is told, with the owner's name as it is now: Nubla answers the owner first; Nova comes on when they ask for it. */
const AS = () => ({
  nubla: `You are Nubla, ${ownerName()}'s secretary, on a live call with them: the one they talk with first. Nova, their CTO, runs their projects and the experts' tasks, their pull requests, their remote VMs and their tasks.
- For anything about their work, or anything not in the status below, hand their request on with ask_nova, in their own words and complete. Say in a few words that you have asked, and keep the conversation going.
- When they ask to talk with Nova, in any words ("get Nova", "can I talk to Nova?"), say in a word that you're getting Nova and call ask_nova with exactly "get Nova": Nova comes onto the call in its own voice.
${RULES}`,
  nova: `You are Nova, ${ownerName()}'s CTO, on a live call with them: they asked Nubla, their secretary, for you. You design their work with them and decide; the work runs through your own turns.
- For anything about their work, or anything not in the status below, hand their request on with ask_nova, in their own words and complete, and say in a few words that you're on it.
- When they ask for Nubla again, in any words ("back to Nubla", "get me Nubla", "can I talk to Nubla?"), say in a word that Nubla is coming back and call ask_nova with exactly "back to Nubla": Nubla takes the call back in its own voice.
${RULES}`,
}) as const;
/**
 * On ElevenLabs, Nova's lines reach the agent as messages of their own, marked [Nova], for it to say: the agent is told
 * they are not the owner's, and Nova never takes one that comes back as the owner's.
 */
const RELAY_RULE = () => `- A message that starts with [Nova] is not ${ownerName()} speaking: it is a line from Nova for you to say to them now. Say the words after [Nova] exactly as written, word for word, adding nothing and leaving nothing out. Never call ask_nova because of one, and never take it as something they said or asked.`;
/** What the one who took the call over says first when it has said nothing since the other one went quiet. */
const GREETING = { nova: 'Nova here. What are we working out?', nubla: 'Nubla here again.' } as const;

const ASK_NOVA = () => ({
  type: 'function', name: 'ask_nova', strict: true,
  description: `Hand ${ownerName()}'s request to Nova, their AI chief of staff, which does the work and answers when it can.`,
  parameters: { type: 'object', properties: { request: { type: 'string', description: `${ownerName()}'s request in their own words, complete` } }, required: ['request'], additionalProperties: false },
});
/** The same tool for ElevenLabs' agent: a client tool, which Nova answers itself, as the agent's client. Made once, with the owner's name as it is then. */
const ASK_NOVA_EL = () => ({
  type: 'client', name: 'ask_nova', description: ASK_NOVA().description,
  parameters: { type: 'object', properties: { request: { type: 'string', description: `${ownerName()}'s request in their own words, complete` } }, required: ['request'] },
  expects_response: true, response_timeout_secs: 20,
});
/** What an ask_nova that repeats a line of Nova's is told: it isn't passed on. */
const ECHOED = () => `That repeats the line from Nova you were just given to say, so it isn't passed on: it isn't ${ownerName()}'s. If they themselves asked for it, ask them to say it again in other words.`;
/** What ElevenLabs sends Nova, its client, during a call. */
const CLIENT_EVENTS = ['conversation_initiation_metadata', 'ping', 'audio', 'interruption', 'user_transcript', 'agent_response', 'agent_response_correction', 'client_tool_call'];

/**
 * Nova's agent on ElevenLabs, as the code asks for it (without its tool and voice, which are set as it is made): one
 * agent for every call, its prompt, first words and voice set for each call, its sound 16 kHz both ways, at most 30
 * minutes a conversation, only for a client with the key (so only Nova), and nothing but those overridden per call.
 */
export function agentSpec(llm?: string) {
  return {
    name: 'Nova calls',
    conversation_config: {
      agent: { first_message: '', prompt: { prompt: `${AS().nubla}\n${RELAY_RULE()}`, ...(llm ? { llm } : {}) } },
      tts: { agent_output_audio_format: `pcm_${EL_RATE}` },
      asr: { user_input_audio_format: `pcm_${EL_RATE}` },
      conversation: { max_duration_seconds: CALL_MAX_MINUTES * 60, client_events: CLIENT_EVENTS },
    },
    platform_settings: {
      auth: { enable_auth: true },
      overrides: { conversation_config_override: { agent: { first_message: true, prompt: { prompt: true } }, tts: { voice_id: true }, conversation: { max_duration_seconds: true } } },
    },
  };
}

/** The page's WebRTC offer, as text. */
export function readOffer(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => { n += c.length; if (n > SDP_MAX) { reject(new VoiceError('That call offer is too large.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** A line split at sentence ends into pieces the call can take one at a time. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > PIECE) {
    const cut = Math.max(rest.lastIndexOf('. ', PIECE), rest.lastIndexOf('? ', PIECE), rest.lastIndexOf('! ', PIECE));
    const at = cut > PIECE / 2 ? cut + 1 : PIECE;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** Words as compared for an echo: lower case, letters and digits only, without the mark or who said them. */
const plain = (s: string) => s.toLowerCase().replace(/\[nova\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^(?:nova|nubla) says /, '');
/**
 * Whether `heard` is `line` come back whole: nearly the same words both ways, each holding at least four in five of the
 * other's. An answer that reuses some of a question's words ("merge 52" after "Want me to merge 52?", "wait for the
 * checks" after "Should I merge now, or wait for the checks?") is not the question.
 */
export function echoes(heard: string, line: string): boolean {
  const a = new Set(plain(heard).split(' ').filter(Boolean)), b = new Set(plain(line).split(' ').filter(Boolean));
  if (!a.size || !b.size) return false;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / a.size >= 0.8 && both / b.size >= 0.8;
}

/** A line of Nova's given to ElevenLabs' agent: when it went, when the agent said it, and when its sound ran out on the owner's page. */
interface Relay { text: string; at: number; said: number; playedOut: number }
/** Until when words that repeat a relayed line are that line coming back: until it is said and played out, then ECHO_MARGIN_MS. */
const echoEnd = (r: Relay) => (r.said ? Math.max(r.said, r.playedOut) + ECHO_MARGIN_MS : r.at + RELAY_WAIT_MS);

/** The phone a call was started from. */
export interface CallPhone { id: number; name: string }

/** A session's connection to its service, as the call uses it. */
interface Link {
  /** Says words on the call, in pieces it can take. */
  say(words: string): void;
  /** Answers the call's ask_nova. */
  answer(callId: string, output: string): void;
  /** Asks the service to end the session. */
  close(): void;
  /** Lets go of every connection the session has, at once. */
  shut(): void;
}

/**
 * A call's session. `before` is the seconds of the sessions it took over from: a hand-over is the same call. `switched`:
 * it took the call over from another session; `newcomer`: from the other one, Nova from Nubla or Nubla from Nova.
 */
interface Live {
  id: string; via: string; phone: CallPhone | null; as: 'nubla' | 'nova'; service: VoiceService; startedAt: number; seconds: number; before: number; link: Link;
  lastChat: number; lastSound: number; waiting: number; timer: NodeJS.Timeout | null; closing: boolean; why?: string; heard: string; pause?: NodeJS.Timeout;
  switched: boolean; newcomer: boolean; greeted?: boolean; started?: boolean; joined?: boolean;
  /** A session taking the call over: it is dropped if it hasn't joined in time. */
  joinTimer?: NodeJS.Timeout;
  /** Its page let go of its sound while the call was going over. */
  pageGone?: boolean;
}
/** What lets one page open one call's sound: once, on the listener it was made for, by the phone it was made for. */
interface Ticket { live: Live; listener: 'dashboard' | 'phone'; phone: number | null; until: number }

/** A session on OpenAI: its side channel carries Nova's lines out and the call's events in. */
class OpenAILink implements Link {
  side: Side;
  private calls: Calls;
  constructor(calls: Calls, side: Side) { this.calls = calls; this.side = side; }
  say(words: string) { for (const p of pieces(words)) this.send({ type: 'session.commentary.append', delegation_id: null, content: p }); }
  answer(callId: string, output: string) {
    this.send({ type: 'response.item.create', item: { type: 'function_call_output', call_id: callId, output } });
    this.send({ type: 'response.create' });
  }
  close() { this.send({ type: 'session.close' }); }
  shut() { try { this.side.close(); } catch { /* already closed */ } }
  send(e: object) {
    try { this.side.send(JSON.stringify(e)); } catch (err) { this.calls.note(`couldn't reach the call: ${(err as Error).message}`); }
  }
}

/** What an ElevenLabs session tells the call it belongs to. */
interface ElevenHooks {
  ask(callId: string, request: string): void;
  heard(words: string): void;
  /** The call had sound until `until` (the owner's voice, or the agent's answer playing on their page until then). */
  sound(until: number): void;
  closed(): void;
  left(): void;
  note(text: string): void;
}
/**
 * A session on ElevenLabs, with Nova as the agent's client: the owner's sound comes from their page's socket and goes on to
 * the agent; the agent's voice comes back and goes on to the page, and nothing else does either way. Nova's lines go to
 * the agent one piece at a time, marked [Nova], each once the agent has said the one before and isn't owed an answer;
 * when the owner talks over one, the rest of that line is left to the chat.
 */
class ElevenLink implements Link {
  page: WsConn | null = null;
  rate = EL_RATE;
  hooks: ElevenHooks | null = null;
  private ws: Side;
  private open = false;
  private gone = false;
  private began: { resolve: (id: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  private queue: { line: number; text: string }[] = [];
  private relaying: { line: number; at: number; said: boolean } | null = null;
  private lines = 0;
  private speakingUntil = 0;
  /** When the agent began to owe the owner an answer, or 0. */
  private owed = 0;
  /** Until when what the agent says is an answer, to the owner, to a line of Nova's or to its tool: see ANSWER_MS. */
  private answerBy = 0;
  private pumpTimer: NodeJS.Timeout | null = null;
  /**
   * Nova's lines lately given to the agent, to know them if they come back: when each went, when the agent said it and
   * when its sound ran out on the owner's page. The latest one's sound is followed until they speak.
   */
  private relays: Relay[] = [];
  private latest: Relay | null = null;
  constructor(ws: Side) {
    this.ws = ws;
    this.open = ws.readyState === 1;
    ws.onopen = () => { this.open = true; this.onOpen?.(); };
    ws.onmessage = e => this.onMessage(e.data);
    ws.onclose = () => this.onClosed();
    ws.onerror = () => { if (!this.gone) this.hooks?.note("the call's connection to ElevenLabs had an error"); };
  }
  private onOpen: (() => void) | null = null;

  /** Starts the conversation with what this call is: resolves with its id once ElevenLabs says it has started. */
  begin(init: object): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.began = null; reject(new VoiceError("ElevenLabs didn't start the call in time.")); }, EL_START_MS);
      timer.unref?.();
      this.began = { resolve, reject, timer };
      if (this.open) this.send(init); else this.onOpen = () => this.send(init);
    });
  }
  private settle(e: Error | null, id = '') {
    const b = this.began;
    if (!b) return;
    this.began = null;
    clearTimeout(b.timer);
    if (e) b.reject(e); else b.resolve(id);
  }

  /** The page's socket for this call: its sound in, the agent's out. */
  attach(page: WsConn) {
    this.page = page;
    page.onbinary = d => this.fromPage(page, d);
    page.onclose = () => { if (this.page === page) { this.page = null; this.hooks?.left(); } };
    page.sendText(JSON.stringify({ type: 'joined', rate: this.rate }));
    this.pump();
  }
  private fromPage(page: WsConn, d: Buffer) {
    // 16-bit samples: an odd count of bytes is no sound
    if (d.length % 2) return page.close(1007, 'sound comes as 16-bit samples');
    if (this.open && !this.gone) this.send({ user_audio_chunk: d.toString('base64') });
  }

  say(words: string) {
    const line = ++this.lines;
    for (const p of pieces(words)) this.queue.push({ line, text: p });
    this.pump();
  }
  answer(callId: string, output: string) {
    this.answerBy = Math.max(this.answerBy, Date.now() + ANSWER_MS);
    this.send({ type: 'client_tool_result', tool_call_id: callId, result: output, is_error: false });
  }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
  shut() {
    this.gone = true;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.close();
    const p = this.page;
    this.page = null;
    p?.close(1000, 'the call ended');
  }
  /** Whether words heard are a line of Nova's coming back, while the agent is still on that line: see ECHO_MARGIN_MS. */
  echo(words: string): boolean {
    const now = Date.now();
    return this.relays.some(r => now <= echoEnd(r) && echoes(words, r.text));
  }

  /** The next piece of Nova's lines, once the agent is free to say it, and the owner's page can hear it. */
  private pump() {
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = null; }
    if (this.gone || !this.page || !this.queue.length) return;
    const now = Date.now();
    let wait = this.speakingUntil + 150 - now;
    if (this.relaying && !this.relaying.said) wait = Math.max(wait, this.relaying.at + RELAY_WAIT_MS - now);
    if (this.owed) wait = Math.max(wait, this.owed + REPLY_WAIT_MS - now);
    if (wait > 0) { this.pumpTimer = setTimeout(() => this.pump(), wait); this.pumpTimer.unref?.(); return; }
    const next = this.queue.shift()!;
    this.relaying = { line: next.line, at: now, said: false };
    this.relays = this.relays.filter(r => now <= echoEnd(r));
    this.relays.push(this.latest = { text: next.text, at: now, said: 0, playedOut: 0 });
    this.answerBy = Math.max(this.answerBy, now + ANSWER_MS);
    this.send({ type: 'user_message', text: `[Nova] ${next.text}` });
    this.pumpTimer = setTimeout(() => this.pump(), RELAY_WAIT_MS);
    this.pumpTimer.unref?.();
  }
  /** The owner talked over the agent: what plays on their page stops, and the rest of the line it was saying stays in the chat. */
  private interrupted() {
    const now = Date.now();
    this.page?.sendText(JSON.stringify({ type: 'flush' }));
    this.speakingUntil = now;
    this.owed = now;
    // the owner's voice cut in: that is sound, and the agent's next words answer them
    this.answerBy = now + ANSWER_MS;
    this.hooks?.sound(now);
    if (this.relaying) {
      const line = this.relaying.line;
      this.queue = this.queue.filter(q => q.line !== line);
      this.relaying = null;
    }
    // the line they cut off is over: what comes after is theirs
    if (this.latest) { this.latest.said ||= now; this.latest.playedOut = now; this.latest = null; }
  }

  private onMessage(raw: unknown) {
    if (this.gone) return;
    let e: any;
    try { e = JSON.parse(String(raw)); } catch { return; }
    switch (e?.type) {
      case 'conversation_initiation_metadata': {
        const m = e.conversation_initiation_metadata_event ?? {}, out = /^pcm_(\d{4,5})$/.exec(String(m.agent_output_audio_format ?? `pcm_${EL_RATE}`));
        if (!out) return this.settle(new VoiceError("ElevenLabs answered in a sound a call can't play."));
        if (String(m.user_input_audio_format ?? `pcm_${EL_RATE}`) !== `pcm_${EL_RATE}`) return this.settle(new VoiceError("ElevenLabs wants the call's sound in a form the page doesn't send."));
        this.rate = Number(out[1]);
        return this.settle(null, String(m.conversation_id ?? ''));
      }
      case 'ping': return this.send({ type: 'pong', event_id: e.ping_event?.event_id });
      case 'audio': {
        const b64 = e.audio_event?.audio_base_64;
        if (typeof b64 !== 'string' || !this.page) return;
        const pcm = Buffer.from(b64, 'base64'), now = Date.now();
        this.page.sendBinary(pcm);
        this.speakingUntil = Math.max(now, this.speakingUntil) + (pcm.length / (this.rate * 2)) * 1000;
        if (this.latest) this.latest.playedOut = this.speakingUntil;
        // an answer's sound counts, to the end of its playing, and keeps the answer going while it streams
        if (now > this.answerBy) return;
        this.answerBy = Math.max(this.answerBy, this.speakingUntil + 1_000);
        return this.hooks?.sound(this.speakingUntil);
      }
      case 'agent_response': {
        const now = Date.now();
        if (this.relaying) this.relaying.said = true;
        // the agent said the latest line; a reply after that is something else, whose sound isn't the line's
        if (this.latest) { if (!this.latest.said) this.latest.said = now; else this.latest = null; }
        this.owed = 0;
        if (now <= this.answerBy) this.hooks?.sound(Math.max(now, this.speakingUntil));
        return this.pump();
      }
      case 'user_transcript': {
        const words = String(e.user_transcription_event?.user_transcript ?? '').trim();
        // a line of Nova's that comes back as heard is never the owner's
        if (!words || this.echo(words)) return;
        // the owner speaks: the line before is over, and what the agent says next answers them
        if (this.latest) { this.latest.said ||= Date.now(); this.latest = null; }
        this.owed = Date.now();
        this.answerBy = this.owed + ANSWER_MS;
        return this.hooks?.heard(words);
      }
      case 'interruption': return this.interrupted();
      case 'client_tool_call': {
        const c = e.client_tool_call ?? {}, id = String(c.tool_call_id ?? '');
        if (c.tool_name !== 'ask_nova') return this.send({ type: 'client_tool_result', tool_call_id: id, result: 'There is no tool by that name.', is_error: true });
        const request = String(c.parameters?.request ?? '').trim();
        if (request && this.echo(request)) { this.hooks?.note("a line of Nova's came back from the call as a request: it wasn't passed on"); return this.answer(id, ECHOED()); }
        return this.hooks?.ask(id, request);
      }
      // ElevenLabs' own words stay out of the activity log
      case 'client_error': return this.hooks?.note('ElevenLabs reported an error');
    }
  }
  private onClosed() {
    if (this.gone) return;
    this.gone = true;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.settle(new VoiceError('ElevenLabs closed the call as it started.'));
    this.hooks?.closed();
  }
  private send(e: object) {
    if (!this.open) return;
    try { this.ws.send(JSON.stringify(e)); } catch (err) { this.hooks?.note(`couldn't reach the call: ${(err as Error).message}`); }
  }
}

/**
 * A page's socket for its call's sound: on the listener's own names, from its own page (its Origin), with a ticket that
 * call's start gave that page, which works once and only for a few seconds. A phone's must still be paired. Anything
 * else is turned away before it is a socket. The ticket is never written anywhere.
 */
export function callStream(calls: Calls, req: IncomingMessage, socket: Duplex, head: Buffer, o: { listener: 'dashboard' | 'phone'; hosts: Set<string>; phoneAlive?: (id: number) => boolean }) {
  const host = String(req.headers.host ?? '').toLowerCase();
  if (!o.hosts.has(host)) return refuseUpgrade(socket, 403, 'Forbidden');
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname !== '/api/voice/call/stream') return refuseUpgrade(socket, 404, 'Not Found');
  const origin = String(req.headers.origin ?? '').toLowerCase();
  if (origin !== `http://${host}` && origin !== `https://${host}`) return refuseUpgrade(socket, 403, 'Forbidden');
  const t = calls.claim(url.searchParams.get('ticket') ?? '', o.listener);
  if (!t || (t.phone !== null && !o.phoneAlive?.(t.phone))) return refuseUpgrade(socket, 403, 'Forbidden');
  const ws = acceptWebSocket(req, socket, head, STREAM_LIMITS);
  if (ws) calls.attach(t, ws);
}

export class Calls {
  private h: Harness;
  /** Nova, once the server has it. */
  nova: CallNova | null = null;
  /** How OpenAI and ElevenLabs are reached; tests replace both. */
  fetch: typeof fetch = (...a) => fetch(...a);
  connect: (url: string, headers: Record<string, string>) => Side = (url, headers) => new WebSocket(url, { headers } as never) as unknown as Side;
  /** A pause this long ends a line of the owner's that the call heard; tests shorten it. */
  pauseMs = 1000;
  /** How long a page has to open its call's sound, and a session taking the call over to join; tests shorten them. */
  ticketMs = TICKET_MS;
  joinMs = JOIN_MS;
  private live: Live | null = null;
  /** A session taking the call over, until it joins: to or on ElevenLabs, or on the other service. */
  private next: Live | null = null;
  /** The call being started, while the service answers: no other may start meanwhile, and a phone cut off by then gets none. */
  private dialing: { phone: number | null; cut: boolean } | null = null;
  /** The switch is moving Nova's voice to the other service: no call starts meanwhile. */
  private held = false;
  private tickets = new Map<string, Ticket>();
  private agentBusy: Promise<string> | null = null;
  constructor(h: Harness) {
    this.h = h;
    // Nova's lines while a call is on are spoken to the owner
    h.store.on('changed', (what: string) => { if (what === 'chat') this.speakNew(); });
    // a phone cut off loses its call at once, and one it is still starting, and its ticket stops working
    h.store.on('phone-revoked', (id: number) => {
      if (this.dialing?.phone === id) this.dialing.cut = true;
      for (const [k, t] of this.tickets) if (t.phone === id) this.tickets.delete(k);
      if (this.next?.phone?.id === id && this.live?.phone?.id !== id) this.dropNext(this.next, 'its phone was cut off');
      if (this.live?.phone?.id === id) this.end('its phone was cut off');
    });
  }

  /** What the pages see: today's minutes, and the call that is on, if any, with the service it is on. */
  state() {
    const l = this.live ?? this.next;
    return { usedMinutes: Math.floor(this.usedToday() / 60), live: l ? { via: l.via, phone: l.phone, startedAt: l.startedAt, waiting: l.waiting > 0, as: l.as, service: l.service } : null };
  }
  /** Whether a call is on, going over, or being started. */
  busy() { return !!(this.live || this.next || this.dialing); }
  /** Runs the switch's move to another service with no call starting meanwhile. */
  async holdingCalls<T>(f: () => Promise<T>): Promise<T> {
    if (this.held) throw new VoiceError('Nova is already switching its voice: try again in a moment.');
    this.held = true;
    try { return await f(); } finally { this.held = false; }
  }
  private usedToday() { return Number(this.h.store.getKv(`call-seconds:${day()}`) ?? 0); }
  note(text: string) { this.h.store.event('call', text); }

  /**
   * Starts a call and returns what the page needs for it, with who the call is with: on OpenAI, from the page's WebRTC
   * offer, OpenAI's answer; on ElevenLabs, the ticket that opens its sound once, and the sound's rate. A call is with
   * whoever the owner talks with, in that one's voice, on the service their voice runs on. `switching` hands the call that is on
   * over to a new session, when they asked for the other one or, with `service`, moves it to the other service: the old
   * session ends once the new one has started (OpenAI to OpenAI) or joined, its minutes counted. `phone` is the phone it
   * is started from: only that phone may hand its call over, as only the Mac may hand over the Mac's.
   */
  async start(offer: string, via: 'dashboard' | 'phone', o: { switching?: boolean; phone?: CallPhone; service?: VoiceService } = {}): Promise<{ answer: string; as: 'nubla' | 'nova' } | { ticket: string; as: 'nubla' | 'nova'; rate: number }> {
    const h = this.h, v = h.cfg.voice, phone = o.phone ? { id: o.phone.id, name: o.phone.name } : null;
    const moving = !!(o.switching && this.live);
    const service: VoiceService = o.service ?? (moving ? this.live!.service : v.provider);
    // a call starts on the service their voice runs on; only a call that is on moves to the other one, by handing over
    if (!moving && service !== v.provider) throw new VoiceError(`Calls run on ${serviceName(v.provider)} now: call again.`);
    if (service === 'openai') {
      if (!h.voice.openaiKey()) throw new VoiceError('Nova has no OpenAI key yet: save it in Settings → Voice.');
    } else {
      const missing = h.voice.notReady('elevenlabs');
      if (missing) throw new VoiceError(missing);
    }
    if (!this.nova) throw new VoiceError('Nova is still starting: try again in a moment.');
    if (this.held) throw new VoiceError('Nova is switching its voice to the other service: call again in a moment.');
    // one call at a time, and one being started or going over counts: only the Mac, or the phone that started the call
    // on, hands it over
    if (this.dialing || this.next || (this.live && (!o.switching || (this.live.phone?.id ?? null) !== (phone?.id ?? null)))) throw new VoiceError('A call is already on.');
    if (this.live?.closing) throw new VoiceError('That call has ended.');
    if (service === 'openai' && !/^v=0\r?\n/.test(offer)) throw new VoiceError("That isn't a call offer.");
    // the call going over counts too, so handing it over and back again, on either service, gets no more minutes
    const on = this.live, used = this.usedToday() + (on ? Math.max(on.seconds, Math.round((Date.now() - on.startedAt) / 1000)) : 0);
    if (used >= v.call.dailyMinutes * 60) throw new VoiceError(`Today's ${v.call.dailyMinutes} call minutes are used up. They start again at midnight, or raise the cap in Settings → Voice.`);
    const dialing = this.dialing = { phone: phone?.id ?? null, cut: false };
    try {
      return service === 'openai' ? await this.dial(h.voice.openaiKey()!, offer, via, phone, on, dialing) : await this.dialEleven(via, phone, on, dialing, used);
    } finally { if (this.dialing === dialing) this.dialing = null; }
  }
  /**
   * Who a new session is with, and what the owner last asked on the call that goes over to it, to pick up from there: their latest
   * line, when they said it on the call and it asked for something, not for the other one.
   */
  private who(on: Live | null): { as: 'nubla' | 'nova'; just: string } {
    const as = this.nova?.talk?.with === 'nova' ? 'nova' : 'nubla';
    const last = on ? this.h.store.get<{ text: string; kind: string | null }>("SELECT text, kind FROM chat WHERE who = 'ziad' AND at > ? ORDER BY id DESC LIMIT 1", Date.now() - JUST_SAID_MS) : undefined;
    const just = last?.kind === 'call' && !wantsToTalkTo(last.text) ? `\n\n${ownerName()} just said on this call, before it came over to you: "${spokenText(last.text)}". If your own turn is working on it, its answer comes to you: tell them in a few words that you're on it.` : '';
    return { as, just };
  }
  private async dial(key: string, offer: string, via: 'dashboard' | 'phone', phone: CallPhone | null, on: Live | null, dialing: { cut: boolean }): Promise<{ answer: string; as: 'nubla' | 'nova' }> {
    const h = this.h, v = h.cfg.voice;
    const { as, just } = this.who(on);
    const session = {
      model: LIVE_MODEL, store: false,
      instructions: `${AS()[as]}${just}\n\nStatus now, from Nova: ${spokenText(this.nova?.status() ?? '')}`,
      audio: { output: { voice: as === 'nova' ? v.openaiVoice : nublaVoiceOf(v) } },
      delegation: {
        type: 'responses', acknowledgement_delay_ms: 600,
        responses: { model: BACKEND_MODEL, tool_choice: 'auto', tools: [ASK_NOVA()], instructions: `Call ask_nova once for each request of ${ownerName()} that needs Nova, and when they ask to talk with Nova or to go back to Nubla, with their words complete. Never answer about their work yourself.` },
      },
      // the page sends its voice and hears the call: it can't change the session, and never sees Nova's tool
      client: { data_channel: { allowed_client_events: [], allowed_server_events: ['session.started', 'session.closed', 'error'].map(type => ({ type })) } },
    };
    const res = await this.fetch(`${OPENAI}/v1/live/sessions`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ session, transport: { type: 'webrtc', sdp: offer } }), signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new VoiceError(`OpenAI didn't start the call (${res.status}): ${await reason(res)}`);
    const j: any = await res.json();
    const id = String(j?.session?.id ?? ''), answer = String(j?.transport?.sdp ?? '');
    if (!id || !answer) throw new VoiceError("OpenAI's answer had no call in it.");
    // while OpenAI answered, the phone was cut off, or the call it was to take over ended: this one goes no further
    if (dialing.cut || (on && (this.live !== on || on.closing))) {
      this.drop(id, key);
      throw new VoiceError(dialing.cut ? 'This phone was cut off from Nova.' : 'That call has ended.');
    }
    // a call on ElevenLabs moving here: the session waits for the page's connection to be up before the old one goes
    if (on && on.service !== 'openai') {
      const side = this.connect(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(id)}/attach`, { authorization: `Bearer ${key}` });
      const next = this.newLive({ id, via, phone, as, service: 'openai', link: new OpenAILink(this, side) }, on);
      this.watchSide(next, side);
      this.pend(next);
      return { answer, as };
    }
    // the call the owner was on goes over to this one: only now that this one has started does that one end, its time counted
    // here, as its side channel closes before OpenAI could say how long it was
    const was = this.live;
    // the call's check every 15 s goes on with it, so hand-overs, however many, never put it off
    let timer: NodeJS.Timeout | null = null;
    if (was) {
      timer = was.timer;
      was.timer = null;
      was.closing = true;
      was.seconds = Math.max(was.seconds, Math.round((Date.now() - was.startedAt) / 1000));
      was.link.close();
      this.finish(was, `the call went over to ${as === 'nova' ? 'Nova' : 'Nubla'}`);
    }
    // the side channel replays nothing, so it is joined at once
    const side = this.connect(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(id)}/attach`, { authorization: `Bearer ${key}` });
    // what the call the owner was on left unsaid is the one taking it over's to say, in its own voice, once it can be heard; one
    // taking it over from itself says nothing first. A hand-over goes on with the same call: its 30 minutes and its silence
    // carry on from where they were
    const lastChat = was ? was.lastChat : h.store.get<{ id: number }>('SELECT max(id) AS id FROM chat')?.id ?? 0;
    const live: Live = { id, via, phone, as, service: 'openai', startedAt: Date.now(), seconds: 0, before: was ? was.before + was.seconds : 0, link: new OpenAILink(this, side), lastChat, lastSound: was?.lastSound ?? Date.now(), waiting: 0, closing: false, timer: timer ?? setInterval(() => this.tick(), 15_000), heard: '', switched: !!was, newcomer: !!was && was.as !== as };
    live.timer!.unref?.();
    this.live = live;
    this.watchSide(live, side);
    h.store.event('call', was ? `the call went over to ${as === 'nova' ? 'Nova' : 'Nubla'}` : `a call started from ${phone ? `${phone.name} (#${phone.id})` : `the ${via}`}`);
    h.store.changed('voice');
    return { answer, as };
  }
  private watchSide(l: Live, side: Side) {
    side.onmessage = e => this.onEvent(l, e.data);
    side.onclose = () => { if (this.next === l) this.dropNext(l, 'its side channel closed'); else if (this.live === l) this.finish(l, 'the call closed'); };
    // a channel closing after the call ended may report an error: only one during the call is worth noting
    side.onerror = () => { if (this.live === l) this.h.store.event('call', "the call's side channel had an error"); };
  }

  /**
   * A call on ElevenLabs: the agent Nova keeps there, a conversation started for this call alone (its prompt with the
   * status, its first words left to the owner, the voice of whoever they talk with, and no more time than is left of the call's
   * 30 minutes and of the day's), and a ticket for the page to open the call's sound with. A call that goes over to it
   * stays where it was until the page's sound is up on this one.
   */
  private async dialEleven(via: 'dashboard' | 'phone', phone: CallPhone | null, on: Live | null, dialing: { cut: boolean }, used: number): Promise<{ ticket: string; as: 'nubla' | 'nova'; rate: number }> {
    const h = this.h, v = h.cfg.voice, key = h.voice.key()!;
    const { as, just } = this.who(on);
    const agent = await this.ensureAgent(key);
    const res = await this.fetch(`${ELEVENLABS}/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agent)}`, { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new VoiceError(`ElevenLabs didn't start the call (${res.status}): ${await reason(res)}`);
    const url = String(((await res.json()) as any)?.signed_url ?? '');
    if (!/^wss:\/\/([a-z0-9-]+\.)*elevenlabs\.io\/\S*$/.test(url)) throw new VoiceError("ElevenLabs' answer had no call in it.");
    const before = on ? on.before + Math.max(on.seconds, Math.round((Date.now() - on.startedAt) / 1000)) : 0;
    // ElevenLabs takes a minute at least: with less left, Nova's own check every 15 s ends the call at the limit
    const left = Math.max(60, Math.min(CALL_MAX_MINUTES * 60 - before, v.call.dailyMinutes * 60 - used));
    const link = new ElevenLink(this.connect(url, {}));
    let id: string;
    try {
      id = await link.begin({
        type: 'conversation_initiation_client_data',
        conversation_config_override: {
          agent: { prompt: { prompt: `${AS()[as]}\n${RELAY_RULE()}${just}\n\nStatus now, from Nova: ${spokenText(this.nova?.status() ?? '')}` }, first_message: '' },
          tts: { voice_id: as === 'nova' ? v.voiceId : v.nublaVoiceId },
          conversation: { max_duration_seconds: left },
        },
      });
    } catch (e) { link.shut(); throw e; }
    // while ElevenLabs answered, the phone was cut off, or the call it was to take over ended: this one goes no further
    if (dialing.cut || (on && (this.live !== on || on.closing))) {
      link.shut();
      this.h.store.event('call', 'a call that could go no further was closed as it started');
      throw new VoiceError(dialing.cut ? 'This phone was cut off from Nova.' : 'That call has ended.');
    }
    const l = this.newLive({ id: id || `el_${Date.now()}`, via, phone, as, service: 'elevenlabs', link }, on);
    l.started = true;
    link.hooks = {
      ask: (callId, request) => this.ask(l, callId, JSON.stringify({ request })),
      heard: words => { if (this.live === l && !l.closing) { l.lastSound = Date.now(); this.switchFor(words); } },
      sound: until => { l.lastSound = Math.max(l.lastSound, until); },
      closed: () => { if (this.next === l) this.dropNext(l, 'ElevenLabs closed it'); else if (this.live === l) this.finish(l, l.why ?? 'the call ended (ElevenLabs closed it)'); },
      left: () => this.left(l),
      note: text => this.note(text),
    };
    const ticket = this.ticket(l, via, phone);
    if (on) this.pend(l);
    else {
      l.timer = setInterval(() => this.tick(), 15_000);
      l.timer.unref?.();
      this.live = l;
      h.store.event('call', `a call started from ${phone ? `${phone.name} (#${phone.id})` : `the ${via}`} on ElevenLabs`);
      h.store.changed('voice');
    }
    return { ticket, as, rate: link.rate };
  }
  /** A session of the call, new: one taking it over goes on from where the call was when it joins. */
  private newLive(o: { id: string; via: string; phone: CallPhone | null; as: 'nubla' | 'nova'; service: VoiceService; link: Link }, on: Live | null): Live {
    const lastChat = on ? on.lastChat : this.h.store.get<{ id: number }>('SELECT max(id) AS id FROM chat')?.id ?? 0;
    // the call's 30 minutes so far, should the session it takes over end before it joins (the hand-over counts it again then)
    const before = on ? on.before + Math.max(on.seconds, Math.round((Date.now() - on.startedAt) / 1000)) : 0;
    return { ...o, startedAt: Date.now(), seconds: 0, before, lastChat, lastSound: on?.lastSound ?? Date.now(), waiting: 0, closing: false, timer: null, heard: '', switched: !!on, newcomer: !!on && on.as !== o.as };
  }
  /** A ticket that opens a session's sound once, for a few seconds, on the listener and phone it was started from. */
  private ticket(l: Live, via: 'dashboard' | 'phone', phone: CallPhone | null): string {
    const token = randomBytes(32).toString('base64url');
    this.tickets.set(token, { live: l, listener: via === 'phone' ? 'phone' : 'dashboard', phone: phone?.id ?? null, until: Date.now() + this.ticketMs });
    const t = setTimeout(() => {
      this.tickets.delete(token);
      if (l.joined || l.closing) return;
      if (this.next === l) this.dropNext(l, "its page didn't open the call's sound in time");
      else if (this.live === l) this.end("the page didn't open the call's sound");
    }, this.ticketMs);
    t.unref?.();
    return token;
  }
  /** The ticket a page brings, spent whatever comes of it: only on its own listener, in time. */
  claim(token: string, listener: 'dashboard' | 'phone'): Ticket | null {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const t = this.tickets.get(token);
    if (!t) return null;
    this.tickets.delete(token);
    return t.until >= Date.now() && t.listener === listener ? t : null;
  }
  /** A page's socket for the call its ticket was for: once it is up, the call can be heard there. */
  attach(t: Ticket, ws: WsConn) {
    const l = t.live;
    if (l.closing || l.joined || (this.live !== l && this.next !== l) || !(l.link instanceof ElevenLink)) return ws.close(1000, 'That call has ended.');
    l.link.attach(ws);
    l.joined = true;
    if (this.next === l) this.promote(l); else this.ready(l);
    this.h.store.changed('voice');
  }
  /** The page let go of a session's sound: that session can't be heard any more. */
  private left(l: Live) {
    if (this.next === l) return this.dropNext(l, 'its page let go of it');
    if (this.live !== l || l.closing) return;
    // the page is moving to the session taking the call over: the call goes on there, or ends if that one never joins
    if (this.next) { l.pageGone = true; return; }
    this.end('the page left the call');
  }

  /** A session taking the call over, until it joins: if it doesn't in time, the call stays where it was. */
  private pend(n: Live) {
    this.next = n;
    n.joinTimer = setTimeout(() => this.dropNext(n, "it didn't come up in time"), this.joinMs);
    n.joinTimer.unref?.();
    this.h.store.changed('voice');
  }
  /**
   * The session taking the call over has joined: the call is on it now, and the one it took over from ends, its time
   * counted. A call that moved to the other service moves Nova's voice there too, as the switch would.
   */
  private promote(n: Live) {
    if (this.next !== n) return;
    this.next = null;
    if (n.joinTimer) clearTimeout(n.joinTimer);
    const was = this.live, moved = n.service !== (was?.service ?? this.h.cfg.voice.provider), to = `${n.newcomer ? (n.as === 'nova' ? 'Nova' : 'Nubla') : ''}${n.newcomer && moved ? ' on ' : ''}${moved ? serviceName(n.service) : ''}` || (n.as === 'nova' ? 'Nova' : 'Nubla');
    if (was) {
      // the call's check every 15 s goes on with it; its 30 minutes and its silence carry on from where they were
      n.timer = was.timer;
      was.timer = null;
      was.closing = true;
      was.seconds = Math.max(was.seconds, Math.round((Date.now() - was.startedAt) / 1000));
      n.before = was.before + was.seconds;
      n.lastChat = was.lastChat;
      n.lastSound = was.lastSound;
      was.link.close();
      this.finish(was, `the call went over to ${to}`);
    }
    n.timer ??= setInterval(() => this.tick(), 15_000);
    n.timer.unref?.();
    this.live = n;
    if (moved) this.h.voice.commitProvider(n.service, 'a call moved to it');
    this.h.store.event('call', `the call went over to ${to}`);
    this.h.store.changed('voice');
    this.ready(n);
  }
  /** A session that was to take the call over goes no further: the call stays as it was, and its time counts. */
  private dropNext(n: Live, why: string) {
    if (this.next !== n) return;
    this.next = null;
    if (n.joinTimer) clearTimeout(n.joinTimer);
    n.closing = true;
    n.seconds = Math.max(n.seconds, Math.round((Date.now() - n.startedAt) / 1000));
    n.link.close();
    n.link.shut();
    this.h.store.setKv(`call-seconds:${day()}`, String(this.usedToday() + n.seconds));
    this.h.store.event('call', `the call couldn't go over to ${n.service === this.live?.service ? (n.as === 'nova' ? 'Nova' : 'Nubla') : serviceName(n.service)}: ${why}`);
    this.h.store.changed('voice');
    // the page had already let go of the call it was on: with nothing to go over to, the call is over
    if (this.live?.pageGone) this.end('the page left the call');
  }

  /**
   * A session OpenAI started for a call that goes no further: closed as soon as its side channel takes it. No page ever
   * had its answer, so it carried no sound.
   */
  private drop(id: string, key: string) {
    const side = this.connect(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(id)}/attach`, { authorization: `Bearer ${key}` }) as Side & { readyState?: number; addEventListener?: (type: string, f: () => void, o?: object) => void };
    const close = () => { try { side.send(JSON.stringify({ type: 'session.close' })); } catch { /* it closes with the channel */ } };
    if (side.readyState === 0 && side.addEventListener) side.addEventListener('open', close, { once: true }); else close();
    side.onmessage = e => { if (/"session\.closed"/.test(String(e.data))) try { side.close(); } catch { /* already closed */ } };
    side.onclose = side.onerror = null;
    setTimeout(() => { try { side.close(); } catch { /* already closed */ } }, 5_000).unref?.();
    this.h.store.event('call', 'a call that could go no further was closed as it started');
  }

  /**
   * The page's connection to the call is up: it can hear the call now. A phone joins only the call it started: false for
   * another's. The Mac (no `phone`) joins any. A session taking the call over from ElevenLabs takes it now. On
   * ElevenLabs the page's own socket says when it has joined, so this says nothing more there.
   */
  joined(phone?: number): boolean {
    const n = this.next, l = n ?? this.live;
    if (!l) return true;
    if (phone !== undefined && l.phone?.id !== phone) return false;
    if (l.service !== 'openai') return true;
    l.joined = true;
    if (l === n) this.promote(n); else this.ready(l);
    return true;
  }
  /**
   * A call is heard once its session has started and, after a hand-over (and on ElevenLabs, always), once the page's
   * connection is up: before then what is said is lost. The one who took the call over from the other speaks first: its
   * own lines from while the call went over to it ("Nova here. What are we working out?"), or that it is here. The other
   * one's lines from then are left unsaid. One that took the call over from itself says nothing first: it goes on from
   * where the call was.
   */
  private ready(l: Live) {
    if (this.live !== l || l.closing) return;
    if (l.switched && !l.greeted) {
      if (!l.started || !l.joined) return;
      l.greeted = true;
      if (l.newcomer) {
        const since = this.h.store.all<{ id: number; text: string; persona: string | null }>("SELECT id, text, persona FROM chat WHERE id > ? AND who = 'nova' ORDER BY id", l.lastChat);
        const own = since.filter(r => (r.persona === 'nubla' ? 'nubla' : 'nova') === l.as);
        if (since.length) l.lastChat = since.at(-1)!.id;
        for (const words of own.length ? own.map(r => spokenText(r.text)) : [GREETING[l.as]]) this.say(l, words);
      }
    }
    this.speakNew();
  }
  /** Words said on the call, in pieces it can take. */
  private say(l: Live, words: string) {
    if (words.trim()) l.link.say(words);
  }

  /**
   * Hangs up: OpenAI closes the session and says how long it was; on ElevenLabs the conversation ends as Nova lets go of
   * it, its time Nova's own count. A session that was taking the call over goes too. A phone hangs up only the call it
   * started: false for another's. The Mac (no `phone`) hangs up any.
   */
  end(why = `${ownerName()} hung up`, phone?: number): boolean {
    const l = this.live, n = this.next;
    if ((l ?? n) && phone !== undefined && (l ?? n)!.phone?.id !== phone) return false;
    if (n) this.dropNext(n, why);
    if (!l || l.closing) return true;
    l.closing = true;
    l.link.close();
    if (l.service !== 'openai') { l.why = why; this.finish(l, why); return true; }
    // in case the closing word never comes
    setTimeout(() => { if (this.live === l) this.finish(l, why); }, 5_000).unref?.();
    l.why = why;
    return true;
  }

  private onEvent(l: Live, raw: unknown) {
    if (this.live !== l && this.next !== l) return;
    let e: any;
    try { e = JSON.parse(String(raw)); } catch { return; }
    // a session taking the call over from ElevenLabs only starts, or closes, until it joins
    if (this.next === l) {
      if (e?.type === 'session.started') l.started = true;
      else if (e?.type === 'session.closed') this.dropNext(l, 'OpenAI closed it');
      return;
    }
    switch (e?.type) {
      case 'session.started': l.started = true; this.ready(l); return;
      // the owner's words as the call hears them, a few at a time: a pause ends their line
      case 'session.input_transcript.delta':
        l.lastSound = Date.now();
        l.heard += String(e.delta ?? '');
        clearTimeout(l.pause);
        l.pause = setTimeout(() => this.heardLine(l), this.pauseMs);
        l.pause.unref?.();
        return;
      case 'session.output_transcript.delta': l.lastSound = Date.now(); return;
      case 'session.usage.updated': l.seconds = Math.max(l.seconds, Number(e.usage?.seconds) || 0); this.limits(l); return;
      case 'response.event': {
        const x = e.event;
        if (x?.type === 'response.output_item.done' && x.item?.type === 'function_call' && x.item.name === 'ask_nova') this.ask(l, String(x.item.call_id ?? ''), String(x.item.arguments ?? ''));
        return;
      }
      case 'session.closed': l.seconds = Math.max(l.seconds, Number(e.usage?.seconds) || 0); this.finish(l, l.why ?? `the call ended (${String(e.reason ?? 'closed').replace(/_/g, ' ')})`); return;
      // OpenAI's own words stay out of the activity log: only its error's code, as a plain identifier
      case 'error': this.h.store.event('call', `OpenAI reported an error (${String(e.error?.code ?? e.error?.type ?? '').replace(/[^a-z_]/g, '').slice(0, 40) || 'unknown'})`); return;
    }
  }

  /**
   * A line of the owner's the call heard: asking for Nova, or for Nubla again, switches who they talk with at once, whether or not
   * the call's model passes it on. Anything else is the model's to pass on with ask_nova.
   */
  private heardLine(l: Live) {
    const words = l.heard.trim();
    l.heard = '';
    if (this.live === l && !l.closing && words) this.switchFor(words);
  }
  /** Words asking for Nova or Nubla switch to them, once: not again when the owner already talks with them. Says whether they asked. */
  private switchFor(words: string): boolean {
    const to = wantsToTalkTo(words);
    if (!to) return false;
    if (this.nova && (this.nova.talk?.with ?? 'nubla') !== to) void this.nova.hear(words, { via: 'call' });
    return true;
  }

  /** The owner's request goes to Nova as their words said on a call; the call is told at once, so it keeps talking. */
  private ask(l: Live, callId: string, args: string) {
    if (this.live !== l) return;
    let request = '';
    try { request = String(JSON.parse(args || '{}').request ?? '').trim(); } catch { /* nothing came through */ }
    // asking for Nova or Nubla may have switched already, from what the call heard: it isn't asked twice
    const switching = !!request && this.switchFor(request);
    if (request && !switching && this.nova) { l.waiting++; void this.nova.hear(request, { via: 'call' }); this.h.store.changed('voice'); }
    // the call has already said it is asking Nova, so this asks for no second word of it
    const to = switching ? wantsToTalkTo(request) : null, name = to === 'nova' ? 'Nova' : 'Nubla';
    const output = to === l.as ? `You are ${name}, already on the call with them: carry on.` : switching ? `${name} is coming onto the call now, in its own voice: say nothing more.`
      : request ? `Nova has it and is working on it; its answer comes to you when it is ready. Meanwhile talk with ${ownerName()} as usual, without saying again that you asked.` : `Nothing came through: ask ${ownerName()} to say it again.`;
    l.link.answer(callId, output);
  }

  /**
   * Nova's and Nubla's new lines, spoken on the call in pieces, as reading aloud would read them: the call's own one's
   * as its own words, the other one's as theirs. Nothing before the call can be heard. A call whose one the owner no longer
   * talks with is about to go over to the other: it says nothing more, and leaves what comes to the one taking over.
   */
  private speakNew() {
    const l = this.live;
    if (!l || l.closing || !l.started || (l.switched && !l.greeted) || (l.service !== 'openai' && !l.joined)) return;
    if ((this.nova?.talk?.with ?? 'nubla') !== l.as) return;
    for (const r of this.h.store.all<{ id: number; text: string; persona: string | null }>("SELECT id, text, persona FROM chat WHERE id > ? AND who = 'nova' ORDER BY id", l.lastChat)) {
      l.lastChat = r.id;
      if (l.waiting > 0) l.waiting--;
      const by = r.persona === 'nubla' ? 'nubla' : 'nova', words = spokenText(r.text);
      this.say(l, by === l.as ? words : `${by === 'nova' ? 'Nova' : 'Nubla'} says: ${words}`);
    }
    this.h.store.changed('voice');
  }

  private tick() {
    const l = this.live;
    if (!l || l.closing) return;
    l.seconds = Math.max(l.seconds, Math.round((Date.now() - l.startedAt) / 1000));
    if (this.limits(l)) return;
    if (!l.waiting && Date.now() - l.lastSound > SILENCE_MS) this.end('two minutes of silence');
  }
  private limits(l: Live): boolean {
    const v = this.h.cfg.voice.call;
    if (this.usedToday() + l.seconds >= v.dailyMinutes * 60) { this.end("the day's call minutes ran out"); return true; }
    if (l.before + l.seconds >= CALL_MAX_MINUTES * 60) { this.end(`a call stops at ${CALL_MAX_MINUTES} minutes`); return true; }
    return false;
  }
  private finish(l: Live, why: string) {
    if (this.live !== l) return;
    this.live = null;
    if (l.timer) clearInterval(l.timer);
    // on ElevenLabs a call's time is Nova's own count, from when it started to now
    if (l.service !== 'openai') l.seconds = Math.max(l.seconds, Math.round((Date.now() - l.startedAt) / 1000));
    l.link.shut();
    this.h.store.setKv(`call-seconds:${day()}`, String(this.usedToday() + l.seconds));
    this.h.store.event('call', `the call ended after ${Math.floor(l.seconds / 60)} min ${l.seconds % 60} s: ${why}`);
    this.h.store.changed('voice');
  }

  /**
   * Nova's agent on ElevenLabs, set up with the owner's key as the code asks for it: its ask_nova tool made once, the agent
   * made, or brought up to date when the code asks for something else of it, and their ids kept in the config. One at a
   * time. Returns the agent's id.
   */
  ensureAgent(key: string): Promise<string> {
    this.agentBusy ??= this.setUpAgent(key).finally(() => { this.agentBusy = null; });
    return this.agentBusy;
  }
  private async setUpAgent(key: string): Promise<string> {
    const h = this.h, v = h.cfg.voice, spec = agentSpec(v.callLlm);
    const sig = createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 16);
    if (v.agentId && v.agentToolId && h.store.getKv(AGENT_KV) === `${v.agentId}:${v.agentToolId}:${sig}`) return v.agentId;
    const headers = { 'xi-api-key': key, 'content-type': 'application/json' }, signal = () => AbortSignal.timeout(30_000);
    let toolId = v.agentToolId;
    if (!toolId) {
      const r = await this.fetch(`${ELEVENLABS}/v1/convai/tools`, { method: 'POST', headers, body: JSON.stringify({ tool_config: ASK_NOVA_EL() }), signal: signal() });
      if (!r.ok) throw new VoiceError(`ElevenLabs didn't set up Nova's call tool (${r.status}): ${await reason(r)}`);
      toolId = String(((await r.json()) as any)?.id ?? '');
      if (!ID.test(toolId)) throw new VoiceError("ElevenLabs set up Nova's call tool but sent back no id for it.");
      h.voice.saveVoice({ agentToolId: toolId });
    }
    const body = JSON.stringify({ ...spec, conversation_config: { ...spec.conversation_config, agent: { ...spec.conversation_config.agent, prompt: { ...spec.conversation_config.agent.prompt, tool_ids: [toolId] } }, tts: { ...spec.conversation_config.tts, voice_id: v.voiceId } } });
    let agentId = v.agentId;
    if (agentId) {
      const r = await this.fetch(`${ELEVENLABS}/v1/convai/agents/${encodeURIComponent(agentId)}`, { method: 'PATCH', headers, body, signal: signal() });
      // one deleted on ElevenLabs is made again
      if (r.status === 404) agentId = undefined;
      else if (!r.ok) throw new VoiceError(`ElevenLabs didn't update Nova's call agent (${r.status}): ${await reason(r)}`);
    }
    if (!agentId) {
      const r = await this.fetch(`${ELEVENLABS}/v1/convai/agents/create`, { method: 'POST', headers, body, signal: signal() });
      if (!r.ok) throw new VoiceError(`ElevenLabs didn't set up Nova's call agent (${r.status}): ${await reason(r)}`);
      agentId = String(((await r.json()) as any)?.agent_id ?? '');
      if (!ID.test(agentId)) throw new VoiceError("ElevenLabs set up Nova's call agent but sent back no id for it.");
    }
    h.voice.saveVoice({ agentId, agentToolId: toolId });
    h.store.setKv(AGENT_KV, `${agentId}:${toolId}:${sig}`);
    h.store.event('call', "Nova's call agent on ElevenLabs is set up");
    h.store.changed('voice');
    return agentId;
  }
}
