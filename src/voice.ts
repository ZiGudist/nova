// Nova's voice: its lines read aloud, the owner's speech turned into their words, and live calls, through the one service they
// switched to: OpenAI (calls on GPT-Live-1) or ElevenLabs (calls through Nova's agent there). The keys live in
// secrets.json, saved from Settings, and stay on this Mac: a page or a phone asks Nova for a line's sound and gets only
// the sound. What is read is the line as the owner would read it, with code left out and every secret-looking value blanked
// first. Each clip is kept per service and voice, so playing it again costs nothing, and a daily cap on characters
// bounds the bill. On OpenAI the voices are two of its own that calls have too; on ElevenLabs, Nova's is an original one
// the owner made with Voice Design or picked from their library, and Nubla has one of its own. Each service keeps its key and
// voices whatever the switch says, and the switch moves only to a service that has all it needs. The OpenAI key is
// checked against GPT-Live-1 as it is saved.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { editConfig, OPENAI_VOICES } from './config.ts';
import type { Harness } from './harness.ts';
import { ownerName } from './owner.ts';
import { readSecrets, writeSecrets } from './secrets.ts';
import { HIDDEN, redact } from './steps.ts';

const API = 'https://api.elevenlabs.io';
const OPENAI = 'https://api.openai.com';
/** The model live calls run on, through OpenAI. */
export const LIVE_MODEL = 'gpt-live-1';
const OPENAI_KEY = /^sk-[A-Za-z0-9_-]{20,}$/;
/** What OpenAI last said of the saved key, kept for the Settings card. */
const CHECKED = 'voice-openai-check';
/** OpenAI's models for reading aloud and hearing. Its text-to-speech models retire on 6 Jan 2027 (gpt-realtime-2.1-mini replaces them). */
const TTS_MODEL = 'gpt-4o-mini-tts', STT_MODEL = 'gpt-transcribe';
const READ_STYLE = 'Read it as written, in a calm, warm, clear voice at a natural pace.';
/** Nubla, the owner's secretary, the quick one, reads a little brighter and brisker than Nova. */
const NUBLA_STYLE = 'Read it as written, in a bright, friendly, light voice at a brisk, natural pace.';
/**
 * The voice Nubla speaks in: its own, unless it is Nova's too, when another one takes its place (marin, or cedar when
 * Nova's is marin), so the owner can always tell the two apart.
 */
export const nublaVoiceOf = (v: { openaiVoice: string; nublaVoice: string }) => (v.nublaVoice !== v.openaiVoice ? v.nublaVoice : v.openaiVoice === 'marin' ? 'cedar' : 'marin');
/** What each of OpenAI's voices says when the owner tries it in Settings, as Nova and as Nubla. */
const SAMPLE_LINE = () => `Hello ${ownerName()}, I'm Nova. This is how I sound reading your updates aloud, and on our calls.`;
const NUBLA_SAMPLE_LINE = () => `Hi ${ownerName()}, I'm Nubla. This is how I sound when I answer you, and on our calls.`;
/** The longest a line is read aloud: past it, the voice says the rest is in the chat. */
export const SPOKEN_MAX = 2500;
/** The longest recording of the owner that is sent to be heard. */
export const HEARD_MAX = 10 * 1024 * 1024;
/** What each sample voice says, in Nova's own manner. */
const SAMPLE = () => `Good morning, ${ownerName()}. Two things need you: an approval for the deploy check, and the pull request for the parent report, which is green. Everything else is moving, and I'll tell you when it lands.`;
const ID = /^[A-Za-z0-9_-]{1,80}$/;
/** How long the list of the owner's ElevenLabs voices is kept before it is asked for again. */
const LIBRARY_MS = 60_000;

export class VoiceError extends Error {}
export type VoiceService = 'openai' | 'elevenlabs';
export const serviceName = (s: VoiceService) => (s === 'elevenlabs' ? 'ElevenLabs' : 'OpenAI');
/** Things in words, as a person lists them: "a, b and c". */
const inWords = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
/** One of the owner's ElevenLabs voices, as Settings lists them to pick from. */
export interface LibraryVoice { id: string; name: string; category: string; labels: Record<string, string> }

/** A request's body as it came, a recording of the owner's, up to what is heard at most. */
export function readAudio(req: IncomingMessage, limit = HEARD_MAX): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = []; let n = 0;
    req.on('data', (c: Buffer) => { n += c.length; if (n > limit) { reject(new VoiceError('That recording is too long: keep it under a few minutes.')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
/** An mp3 as the answer, or why there is none: a refusal the owner can act on is 409, anything else 500. */
export async function sendAudio(res: ServerResponse, make: () => Promise<Buffer> | Buffer, headers: Record<string, string> = {}) {
  try {
    const a = await make();
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store', 'content-length': String(a.length), ...headers });
    res.end(a);
  } catch (e) {
    res.writeHead(e instanceof VoiceError ? 409 : 500, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify({ error: String((e as Error)?.message ?? e) }));
  }
}

/** A line as it is read aloud: no code, no link addresses, no markdown marks, and no secret-looking value. */
export function spokenText(text: string): string {
  let s = String(text ?? '')
    .replace(/```[\s\S]*?(```|$)|~~~[\s\S]*?(~~~|$)/g, ' (code in the chat) ')
    // short inline code reads as words; longer is code
    .replace(/`([^`\n]{1,40})`/g, '$1').replace(/`[^`]*`/g, ' (code in the chat) ')
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^[ \t]{0,3}(#{1,6}|>|[-*+])[ \t]+/gm, '')
    .replace(/\*\*|__/g, '');
  s = redact(s).split(HIDDEN).join('a hidden value').replace(/\s+/g, ' ').trim();
  if (s.length <= SPOKEN_MAX) return s;
  const cut = s.slice(0, SPOKEN_MAX), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return `${end > SPOKEN_MAX / 2 ? cut.slice(0, end + 1) : cut} The rest is in the chat.`;
}

/** ElevenLabs' own words on why it refused, cut short. */
export async function reason(res: Response): Promise<string> {
  const t = await res.text().catch(() => '');
  try { const j = JSON.parse(t); const d = j.detail ?? j.error ?? j; return String(typeof d === 'string' ? d : d.message ?? JSON.stringify(d)).slice(0, 300); } catch { return t.slice(0, 300) || res.statusText; }
}
export const day = (at = Date.now()) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export class Voice {
  private h: Harness;
  /** How ElevenLabs is reached; tests replace it. */
  fetch: typeof fetch = (...a) => fetch(...a);
  constructor(h: Harness) { this.h = h; }

  key(): string | null {
    const v = readSecrets().elevenlabs;
    const k = typeof v === 'string' ? v : typeof v?.apiKey === 'string' ? v.apiKey : '';
    return k.trim() || null;
  }
  setKey(key: string | null) {
    const s = readSecrets();
    if (key?.trim()) s.elevenlabs = { apiKey: key.trim() }; else delete s.elevenlabs;
    writeSecrets(s);
    this.h.store.event('voice', key?.trim() ? 'ElevenLabs key saved' : 'ElevenLabs key removed');
    this.h.store.changed('voice');
  }
  openaiKey(): string | null {
    const v = readSecrets().openai;
    const k = typeof v === 'string' ? v : typeof v?.apiKey === 'string' ? v.apiKey : '';
    return k.trim() || null;
  }
  /** Saves the OpenAI key for live calls beside the ElevenLabs one, or with nothing removes it; a new key forgets the last check. */
  setOpenaiKey(key: string | null) {
    const k = key?.trim() ?? '';
    if (k && !OPENAI_KEY.test(k)) throw new VoiceError("That doesn't look like an OpenAI API key: it starts with sk- and has no spaces.");
    const s = readSecrets();
    if (k) s.openai = { apiKey: k }; else delete s.openai;
    writeSecrets(s);
    this.h.store.setKv(CHECKED, '');
    this.h.store.event('voice', k ? 'OpenAI key saved' : 'OpenAI key removed');
    this.h.store.changed('voice');
  }
  /** Asks OpenAI whether the saved key can use GPT-Live-1, and keeps the answer for the Settings card. */
  async checkOpenai(): Promise<{ ok: boolean; text: string; at: number }> {
    const k = this.openaiKey();
    if (!k) throw new VoiceError('Nova has no OpenAI key yet: save it in Settings → Voice.');
    let ok = false, text: string;
    try {
      const res = await this.fetch(`${OPENAI}/v1/models/${LIVE_MODEL}`, { headers: { authorization: `Bearer ${k}` }, signal: AbortSignal.timeout(20_000) });
      ok = res.ok;
      text = res.ok ? 'GPT-Live-1 is available on this key.'
        : res.status === 401 ? `OpenAI refused the key: ${await reason(res)}`
        : res.status === 403 || res.status === 404 ? `This key can't use GPT-Live-1: ${await reason(res)}`
        : `OpenAI answered ${res.status}: ${await reason(res)}`;
    } catch (e) {
      text = `Couldn't reach OpenAI: ${(e as Error).message}`;
    }
    const r = { ok, text, at: Date.now() };
    this.h.store.setKv(CHECKED, JSON.stringify(r));
    this.h.store.changed('voice');
    return r;
  }
  private checked(): { ok: boolean; text: string; at: number } | null {
    try { return JSON.parse(this.h.store.getKv(CHECKED) || 'null'); } catch { return null; }
  }
  /**
   * What the pages see: the service in use and whether it can read aloud and hear (`ready`), each service's key as
   * saved or not (never a key) with its voices, what each service still needs before the switch can move to it
   * (`services`), today's reading against the cap, and calls: the cap, whether the service in use can take one, and the
   * call that is on.
   */
  state() {
    const v = this.h.cfg.voice;
    const elevenlabs = { key: !!this.key(), voiceId: v.voiceId ?? null, voiceName: v.voiceName ?? null, nublaVoiceId: v.nublaVoiceId ?? null, nublaVoiceName: v.nublaVoiceName ?? null, model: v.model, agent: !!v.agentId };
    const openai = { key: !!this.openaiKey(), voice: v.openaiVoice, nublaVoice: v.nublaVoice, checked: this.checked() };
    const ready = v.provider === 'openai' ? { speak: openai.key, hear: openai.key } : { speak: elevenlabs.key && !!elevenlabs.voiceId, hear: elevenlabs.key };
    const services = { openai: this.readiness('openai'), elevenlabs: this.readiness('elevenlabs') };
    return { provider: v.provider, ready, dailyChars: v.dailyChars, usedToday: this.usedToday(), elevenlabs, openai, services, call: { dailyMinutes: v.call.dailyMinutes, ready: services[v.provider].ready, ...this.h.calls.state() } };
  }
  /**
   * What a service still needs before it can run all of Nova's voice, calls included, in words the owner can act on: OpenAI
   * its key; ElevenLabs its key, Nova's voice, and Nubla's own, apart from Nova's. Nova sets up its call agent there
   * itself, as the switch moves to it.
   */
  readiness(service: VoiceService): { ready: boolean; missing: string[] } {
    const v = this.h.cfg.voice, missing: string[] = [];
    if (service === 'openai') { if (!this.openaiKey()) missing.push('an OpenAI key'); }
    else {
      if (!this.key()) missing.push('an ElevenLabs key');
      if (!v.voiceId) missing.push("Nova's ElevenLabs voice");
      if (!v.nublaVoiceId) missing.push("Nubla's ElevenLabs voice");
      else if (v.nublaVoiceId === v.voiceId) missing.push("a voice for Nubla apart from Nova's");
    }
    return { ready: !missing.length, missing };
  }
  /** Why a service can't run Nova's voice yet, as one sentence, or null when it can. */
  notReady(service: VoiceService): string | null {
    const r = this.readiness(service);
    return r.ready ? null : `${serviceName(service)} isn't set up yet: it needs ${inWords(r.missing)}. Add ${r.missing.length > 1 ? 'them' : 'it'} in Settings → Voice.`;
  }

  /**
   * The one switch: reading aloud, hearing and calls all move to `to`, once it has all it needs (and, for ElevenLabs,
   * Nova's call agent there is set up); otherwise it says what is missing and everything stays as it was. While a call
   * is on, the call's own bar moves it instead, by handing the call over, so the switch here waits for it to end.
   */
  async setProvider(to: unknown, by: string) {
    if (to !== 'openai' && to !== 'elevenlabs') throw new VoiceError("Nova's voice runs on OpenAI or ElevenLabs.");
    const calls = this.h.calls, from = this.h.cfg.voice.provider;
    const busy = () => { if (calls.busy()) throw new VoiceError("A call is on: its bar's switch hands the call over to the other service."); };
    busy();
    if (to === from) return this.state();
    const missing = this.notReady(to);
    if (missing) throw new VoiceError(`${missing} Nova stays on ${serviceName(from)}.`);
    await calls.holdingCalls(async () => {
      if (to === 'elevenlabs') await calls.ensureAgent(this.key()!);
      busy();
      this.commitProvider(to, by);
    });
    return this.state();
  }
  /** Writes the service in use, after the switch or a call's hand-over checked it can take over. */
  commitProvider(to: VoiceService, by: string) {
    this.saveVoice({ provider: to });
    this.h.store.event('voice', `Nova's voice now runs on ${serviceName(to)} (${by})`);
    this.h.store.changed('voice');
  }
  /**
   * Writes some of the voice's settings to the config file, the rest of it as it was, and to the running config. A file
   * that can't take it (moved, or broken by hand) leaves the change in the running config only, and says so.
   */
  saveVoice(patch: Record<string, unknown>) {
    try {
      const cfg = editConfig(raw => { raw.voice = { ...(raw.voice ?? {}), ...patch }; });
      this.h.cfg.voice = cfg.voice;
    } catch (e) {
      Object.assign(this.h.cfg.voice, patch);
      this.h.store.event('voice', `couldn't write the voice settings to the config file (${(e as Error).message.slice(0, 120)}): they hold until Nova restarts`);
    }
  }
  private usedToday() { return Number(this.h.store.getKv(`voice-chars:${day()}`) ?? 0); }
  private dir(name: string) { const d = join(this.h.home, 'voice', name); mkdirSync(d, { recursive: true }); return d; }
  private need(): string {
    const k = this.key();
    if (!k) throw new VoiceError('Nova has no ElevenLabs key yet: save it in Settings → Voice.');
    return k;
  }
  private needOpenai(): string {
    const k = this.openaiKey();
    if (!k) throw new VoiceError('Nova has no OpenAI key yet: save it in Settings → Voice.');
    return k;
  }

  /** A chat line read aloud, as an mp3: any line but the owner's own, a line of Nubla's in Nubla's voice. */
  async speakChat(id: number): Promise<Buffer> {
    const c = this.h.store.get<{ who: string; text: string; persona: string | null }>('SELECT who, text, persona FROM chat WHERE id = ?', id);
    if (!c) throw new VoiceError(`There is no chat line #${id}.`);
    if (c.who === 'ziad') throw new VoiceError('Nova reads its own lines aloud, not yours.');
    return this.speak(spokenText(c.text), c.persona === 'nubla' ? { as: 'nubla' } : {});
  }

  /**
   * Text read aloud in Nova's voice, as an mp3: from what is kept when it was read before, else from the service in use
   * within the day's cap. `as: 'nubla'` reads it as Nubla, in Nubla's voice (and manner, on OpenAI); on ElevenLabs, in
   * Nova's voice until Nubla has one of its own. `openaiVoice` reads it in one of OpenAI's voices, and `elevenVoice` in
   * one of the owner's ElevenLabs voices, whichever service is in use (a voice to try).
   */
  async speak(text: string, o: { openaiVoice?: string; elevenVoice?: string; as?: 'nubla' } = {}): Promise<Buffer> {
    const v = this.h.cfg.voice, openai = !o.elevenVoice && (v.provider === 'openai' || !!o.openaiVoice);
    const nubla = o.as === 'nubla';
    const eleven = o.elevenVoice ?? (nubla ? v.nublaVoiceId ?? v.voiceId : v.voiceId);
    if (!openai && !eleven) throw new VoiceError('Nova has no voice yet: pick one in Settings → Voice.');
    const key = openai ? this.needOpenai() : this.need();
    if (!text.trim()) throw new VoiceError('There is nothing to read aloud in that line.');
    const voice = o.openaiVoice ?? (nubla ? nublaVoiceOf(v) : v.openaiVoice);
    // a sound is kept per service, voice, model and manner, so ElevenLabs' sounds kept before the switch are still found
    const tag = openai ? `openai\n${TTS_MODEL}\n${voice}${nubla ? '\nnubla' : ''}` : `${eleven}\n${v.model}`;
    const file = join(this.dir('cache'), `${createHash('sha256').update(`${tag}\n${text}`).digest('hex')}.mp3`);
    if (existsSync(file)) return readFileSync(file);
    const used = this.usedToday();
    if (used + text.length > v.dailyChars) throw new VoiceError(`Reading this would pass today's cap of ${v.dailyChars} characters (${used} used). It resets at midnight, or raise it in Settings → Voice.`);
    const res = openai
      ? await this.fetch(`${OPENAI}/v1/audio/speech`, {
        method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: TTS_MODEL, input: text, voice, instructions: nubla ? NUBLA_STYLE : READ_STYLE, response_format: 'mp3' }), signal: AbortSignal.timeout(60_000),
      })
      : await this.fetch(`${API}/v1/text-to-speech/${encodeURIComponent(eleven!)}?output_format=mp3_44100_128`, {
        method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: v.model }), signal: AbortSignal.timeout(60_000),
      });
    if (!res.ok) throw new VoiceError(`${openai ? 'OpenAI' : 'ElevenLabs'} didn't read it (${res.status}): ${await reason(res)}`);
    const audio = Buffer.from(await res.arrayBuffer());
    writeFileSync(file, audio);
    this.h.store.setKv(`voice-chars:${day()}`, String(this.usedToday() + text.length));
    this.h.store.event('voice', `read ${text.length} characters aloud`);
    return audio;
  }

  /** A voice the owner can try in Settings: the same sentence in each of OpenAI's voices that calls have too. */
  openaiSample(voice: string, as?: 'nubla'): Promise<Buffer> {
    if (!(OPENAI_VOICES as readonly string[]).includes(voice)) return Promise.reject(new VoiceError(`"${voice}" isn't one of the voices both reading aloud and calls can use.`));
    return as === 'nubla' ? this.speak(NUBLA_SAMPLE_LINE(), { openaiVoice: voice, as }) : this.speak(SAMPLE_LINE(), { openaiVoice: voice });
  }

  /**
   * The owner's ElevenLabs voices, to pick Nova's and Nubla's from in Settings: their own, the ones they saved, and ElevenLabs'
   * own, up to a hundred, kept a minute. Only their ids, names and plain labels; never a link to fetch.
   */
  async library(): Promise<LibraryVoice[]> {
    const key = this.need();
    if (this.lib && this.lib.key === key && Date.now() - this.lib.at < LIBRARY_MS) return this.lib.voices;
    const res = await this.fetch(`${API}/v2/voices?page_size=100&include_total_count=false`, { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new VoiceError(`ElevenLabs didn't list your voices (${res.status}): ${await reason(res)}`);
    const j: any = await res.json();
    const text = (x: unknown, n: number) => String(x ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
    const voices: LibraryVoice[] = (Array.isArray(j?.voices) ? j.voices : []).filter((x: any) => ID.test(String(x?.voice_id ?? ''))).map((x: any) => ({
      id: String(x.voice_id), name: text(x.name, 80) || String(x.voice_id), category: text(x.category, 20),
      labels: Object.fromEntries(Object.entries(x.labels && typeof x.labels === 'object' ? x.labels : {}).filter(([k, val]) => ['gender', 'age', 'accent', 'description', 'use_case', 'use case'].includes(k) && typeof val === 'string').map(([k, val]) => [k, text(val, 40)])),
    }));
    this.lib = { key, at: Date.now(), voices };
    return voices;
  }
  private lib: { key: string; at: number; voices: LibraryVoice[] } | null = null;
  /** One of the owner's ElevenLabs voices to try in Settings: the same sentence the OpenAI voices say, as Nova or as Nubla. */
  elevenSample(id: string, as?: 'nubla'): Promise<Buffer> {
    if (!ID.test(id)) return Promise.reject(new VoiceError("That isn't an ElevenLabs voice."));
    return this.speak(as === 'nubla' ? NUBLA_SAMPLE_LINE() : SAMPLE_LINE(), { elevenVoice: id });
  }

  /** The owner's recorded speech as their words, for the owner to look over before they send them. */
  async listen(audio: Buffer, type: string): Promise<string> {
    const openai = this.h.cfg.voice.provider === 'openai';
    const key = openai ? this.needOpenai() : this.need();
    if (audio.length < 1000) throw new VoiceError('That recording is too short to hear.');
    if (audio.length > HEARD_MAX) throw new VoiceError('That recording is too long: keep it under a few minutes.');
    const form = new FormData();
    form.append(openai ? 'model' : 'model_id', openai ? STT_MODEL : 'scribe_v2');
    form.append('file', new Blob([new Uint8Array(audio)], { type: type || 'application/octet-stream' }), `speech.${/mp4|m4a|aac/.test(type) ? 'm4a' : /ogg/.test(type) ? 'ogg' : /wav/.test(type) ? 'wav' : 'webm'}`);
    const res = await this.fetch(openai ? `${OPENAI}/v1/audio/transcriptions` : `${API}/v1/speech-to-text`, {
      method: 'POST', headers: openai ? { authorization: `Bearer ${key}` } : { 'xi-api-key': key }, body: form, signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) throw new VoiceError(`${openai ? 'OpenAI' : 'ElevenLabs'} couldn't hear it (${res.status}): ${await reason(res)}`);
    const j: any = await res.json();
    this.h.store.event('voice', `heard ${Math.round(audio.length / 1024)} KB of speech`);
    return String(j.text ?? '').trim();
  }

  /** Three sample voices from a description, kept so the owner can hear each and pick one. */
  async design(description: string): Promise<{ id: string; seconds: number }[]> {
    const d = description.replace(/\s+/g, ' ').trim();
    if (d.length < 20 || d.length > 1000) throw new VoiceError('Describe the voice in 20 to 1,000 characters.');
    const key = this.need();
    const res = await this.fetch(`${API}/v1/text-to-voice/design`, {
      method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ voice_description: d, text: SAMPLE(), model_id: 'eleven_multilingual_ttv_v2' }), signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new VoiceError(`ElevenLabs didn't make the samples (${res.status}): ${await reason(res)}`);
    const j: any = await res.json(), out: { id: string; seconds: number }[] = [];
    for (const p of j.previews ?? []) {
      if (!ID.test(String(p.generated_voice_id)) || typeof p.audio_base_64 !== 'string') continue;
      writeFileSync(join(this.dir('samples'), `${p.generated_voice_id}.mp3`), Buffer.from(p.audio_base_64, 'base64'));
      out.push({ id: p.generated_voice_id, seconds: Number(p.duration_secs) || 0 });
    }
    if (!out.length) throw new VoiceError('ElevenLabs made no samples; try another description.');
    this.h.store.setKv('voice-samples', JSON.stringify({ description: d, ids: out.map(o => o.id), at: Date.now() }));
    this.h.store.event('voice', `made ${out.length} sample voices`);
    return out;
  }
  /** One of the latest samples, as an mp3. */
  sample(id: string): Buffer {
    const s = JSON.parse(this.h.store.getKv('voice-samples') ?? '{}');
    const file = join(this.dir('samples'), `${id}.mp3`);
    if (!ID.test(id) || !s.ids?.includes(id) || !existsSync(file)) throw new VoiceError('That sample is not one of the latest; make new ones.');
    return readFileSync(file);
  }
  /** The owner's pick of the latest samples becomes Nova's voice: saved to their ElevenLabs voices, and its id to the config. */
  async pick(id: string, name: string): Promise<{ voiceId: string; voiceName: string }> {
    const s = JSON.parse(this.h.store.getKv('voice-samples') ?? '{}');
    if (!ID.test(id) || !s.ids?.includes(id)) throw new VoiceError('That sample is not one of the latest; make new ones.');
    const voiceName = name.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Nova';
    const key = this.need();
    const res = await this.fetch(`${API}/v1/text-to-voice`, {
      method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ voice_name: voiceName, voice_description: s.description, generated_voice_id: id }), signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new VoiceError(`ElevenLabs didn't save the voice (${res.status}): ${await reason(res)}`);
    const voiceId = String(((await res.json()) as any).voice_id ?? '');
    if (!ID.test(voiceId)) throw new VoiceError('ElevenLabs saved the voice but sent back no id for it.');
    const cfg = editConfig(raw => { raw.voice = { ...(raw.voice ?? {}), voiceId, voiceName }; });
    this.h.cfg.voice = cfg.voice;
    this.h.store.event('voice', `Nova's voice is now ${voiceName}`);
    this.h.store.changed('voice');
    return { voiceId, voiceName };
  }
}
