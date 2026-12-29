// A call's sound on ElevenLabs, for the dashboard and the phone alike. Nova itself is the agent's client: the page sends
// the owner's microphone to Nova over a socket on Nova's own listener, opened with the one-time ticket the call's start gave it,
// and plays the agent's voice that comes back on it. Nothing else goes either way: no key, no token, no words. Their
// microphone comes captured with the browser's echo cancelling and noise suppression on (NovaCallAudio.MIC), and the
// agent's voice plays through the same AudioContext their microphone is read in, so the agent's voice from the phone's own
// speaker isn't heard back as them. Loaded as the microphone's AudioWorklet, this same file only registers the processor
// that turns their sound into 16 kHz, 16-bit frames of 50 ms.
(() => {
'use strict';
const RATE = 16000, FRAME = 800;

// ---------- in the worklet: the owner's microphone, cut to 16 kHz ----------
if (typeof registerProcessor === 'function' && typeof AudioWorkletProcessor === 'function') {
  class NovaMic extends AudioWorkletProcessor {
    constructor() {
      super();
      // each frame of 16 kHz is the mean of the input samples it covers: a plain low-pass before the cut
      this.step = sampleRate / RATE; this.pos = 0; this.sum = 0; this.n = 0;
      this.buf = new Int16Array(FRAME); this.at = 0; this.muted = false;
      this.port.onmessage = e => { if (typeof e.data?.muted === 'boolean') this.muted = e.data.muted; };
    }
    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      if (!ch) return true;
      for (let i = 0; i < ch.length; i++) {
        this.sum += ch[i]; this.n++; this.pos++;
        if (this.pos < this.step) continue;
        this.pos -= this.step;
        const s = this.muted ? 0 : Math.max(-1, Math.min(1, this.sum / this.n));
        this.sum = 0; this.n = 0;
        this.buf[this.at++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.at === FRAME) { this.port.postMessage(this.buf.buffer, [this.buf.buffer]); this.buf = new Int16Array(FRAME); this.at = 0; }
      }
      return true;
    }
  }
  registerProcessor('nova-mic', NovaMic);
  return;
}

// ---------- on the page ----------
/** Where this file is, so it can load itself as the worklet: /app/call-audio.js on the Mac, /call-audio.js on the phone. */
const SELF = (document.currentScript && document.currentScript.src) || '/app/call-audio.js';
/** How the microphone is asked for on a call: the owner's voice, with the speaker's sound taken out of it. */
const MIC = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
/** How far ahead the agent's voice is queued, to ride out a late frame. */
const LEAD = 0.05;

/** The call's own sound, made in the owner's tap so it may play: the microphone is read in it and the agent's voice plays in it. */
function context() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try { const ctx = new AC({ latencyHint: 'interactive' }); void ctx.resume?.()?.catch?.(() => {}); return ctx; } catch { return null; }
}

/** The agent's 16-bit sound at `rate` as a buffer this context plays: at its own rate, or made up to the context's. */
function toBuffer(ctx, pcm, rate) {
  const n = pcm.length;
  try {
    const b = ctx.createBuffer(1, n, rate), ch = b.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = pcm[i] / 32768;
    return b;
  } catch {
    // a browser that takes no buffer at this rate: the sound made up to the context's own
    const k = ctx.sampleRate / rate, m = Math.max(1, Math.round(n * k)), b = ctx.createBuffer(1, m, ctx.sampleRate), ch = b.getChannelData(0);
    for (let i = 0; i < m; i++) { const x = i / k, j = Math.floor(x), f = x - j; ch[i] = ((pcm[j] ?? 0) * (1 - f) + (pcm[Math.min(j + 1, n - 1)] ?? 0) * f) / 32768; }
    return b;
  }
}

/**
 * Opens a call's sound on ElevenLabs with its ticket: the owner's microphone (`mic`, a stream they gave) read in `ctx` and sent to
 * Nova, the agent's voice played back in it. Resolves once Nova says the call can be heard, with the sound's controls;
 * fails when it can't be opened. `onEnd` hears that the sound closed after it was up, when the page didn't close it.
 */
async function connect({ ctx, mic, ticket, onEnd }) {
  if (!ctx || !ctx.audioWorklet || !window.AudioWorkletNode) throw new Error("This page can't carry a call's sound.");
  void ctx.resume?.()?.catch?.(() => {});
  ctx.__novaMic ??= ctx.audioWorklet.addModule(SELF);
  await ctx.__novaMic;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/voice/call/stream?ticket=${encodeURIComponent(ticket)}`);
  ws.binaryType = 'arraybuffer';
  const src = ctx.createMediaStreamSource(mic);
  const node = new AudioWorkletNode(ctx, 'nova-mic', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
  // the worklet runs only while it leads somewhere: to the speakers, silently
  const hush = ctx.createGain(); hush.gain.value = 0;
  src.connect(node); node.connect(hush); hush.connect(ctx.destination);
  // the agent's voice: in turn, through the same context, and as a stream for the page's meter
  const out = ctx.createGain(); out.connect(ctx.destination);
  const tap = ctx.createMediaStreamDestination ? ctx.createMediaStreamDestination() : null;
  if (tap) out.connect(tap);
  let rate = RATE, at = 0, joined = false, closed = false;
  const playing = new Set();
  const flush = () => { for (const s of playing) { try { s.stop(); } catch {} } playing.clear(); at = 0; };
  const play = data => {
    const pcm = new Int16Array(data, 0, data.byteLength >> 1);
    if (!pcm.length) return;
    const s = ctx.createBufferSource();
    s.buffer = toBuffer(ctx, pcm, rate);
    s.connect(out);
    const t = Math.max(ctx.currentTime + LEAD, at);
    s.start(t);
    at = t + s.buffer.duration;
    playing.add(s);
    s.onended = () => playing.delete(s);
  };
  node.port.onmessage = e => { if (joined && !closed && ws.readyState === 1) ws.send(e.data); };
  const sound = {
    stream: tap ? tap.stream : null,
    /** The owner's microphone, silent or not: muted, Nova gets silence, as a muted track sends. */
    setMuted(m) { node.port.postMessage({ muted: !!m }); },
    close() {
      if (closed) return;
      closed = true;
      flush();
      try { ws.close(1000); } catch {}
      for (const n of [src, node, hush, out]) { try { n.disconnect(); } catch {} }
    },
  };
  return new Promise((resolve, reject) => {
    const fail = why => { clearTimeout(timer); sound.close(); reject(new Error(why)); };
    const timer = setTimeout(() => fail("the call's sound didn't come up"), 15000);
    ws.onmessage = e => {
      if (typeof e.data !== 'string') { if (joined && !closed) play(e.data); return; }
      let m = null;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m?.type === 'joined' && !joined) { joined = true; rate = Number(m.rate) || RATE; clearTimeout(timer); resolve(sound); }
      else if (m?.type === 'flush') flush();
    };
    ws.onclose = () => {
      if (!joined) return fail("the call's sound didn't come up");
      if (closed) return;
      sound.close();
      onEnd?.();
    };
    ws.onerror = () => {};
  });
}

window.NovaCallAudio = { context, connect, MIC, RATE };
})();
