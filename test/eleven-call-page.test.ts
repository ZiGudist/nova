// Calls on ElevenLabs on the screens: the shared call-audio.js (his microphone cut to 16 kHz in a worklet, sent over
// Nova's socket, and the agent's voice played back through the same AudioContext), the dashboard's dock calling on
// ElevenLabs and moving a call between the two services with no gap, Settings' pickers of his ElevenLabs voices, and the
// same dock on the phone, which runs the dashboard itself. The pages' own scripts run in a VM on a small document, with
// the server, the microphone, the sound and the socket as stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, fire, settle } from './page-dom.ts';

const ANSWER = 'v=0\r\no=- 99 2 IN IP4 0.0.0.0\r\ns=answer\r\n';
const OFFER = 'v=0\r\no=- 46117 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
const TICKET = (n: number) => String(n).repeat(43).slice(0, 43);
const file = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');

/** The sound a page has: contexts, the worklet, sources and buffers, and the sockets it opened, all recorded. */
function soundWorld() {
  const w = { contexts: [] as any[], sockets: [] as any[], nodes: [] as any[], modules: [] as string[], tracks: [] as any[], mics: [] as any[], pcs: [] as any[] };
  class AudioContext {
    sampleRate = 48000; currentTime = 1; state = 'running'; destination = { kind: 'speakers' }; closed = false; sources: any[] = []; played: any[] = []; buffers: any[] = [];
    audioWorklet = { addModule: async (url: string) => { w.modules.push(url); } };
    constructor() { w.contexts.push(this); }
    resume() { return Promise.resolve(); } close() { this.closed = true; return Promise.resolve(); }
    createMediaStreamSource(stream: any) { const n = { stream, ctx: this, connect() {}, disconnect() {} }; this.sources.push(n); return n; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 0, connect() {}, getFloatTimeDomainData(b: Float32Array) { b.fill(0); } }; }
    createMediaStreamDestination() { return { stream: { id: 'agent-voice' } }; }
    createBuffer(_ch: number, n: number, rate: number) { const data = new Float32Array(n); const b = { duration: n / rate, rate, getChannelData: () => data }; this.buffers.push(b); return b; }
    createBufferSource() { const ctx = this; const s: any = { buffer: null, stopped: false, connect() {}, start(t: number) { s.at = t; ctx.played.push(s); }, stop() { s.stopped = true; }, onended: null }; return s; }
  }
  class AudioWorkletNode {
    ctx: any; name: string; port = { posted: [] as any[], onmessage: null as any, postMessage(m: any) { this.posted.push(m); } };
    constructor(ctx: any, name: string) { this.ctx = ctx; this.name = name; w.nodes.push(this); }
    connect() {} disconnect() {}
  }
  class WebSocket {
    url: string; readyState = 0; binaryType = 'blob'; sent: any[] = []; closedWith: number | null = null;
    onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
    constructor(url: string) { this.url = url; w.sockets.push(this); }
    send(d: any) { this.sent.push(d); }
    close(code = 1000) { if (this.closedWith !== null) return; this.closedWith = code; this.readyState = 3; }
    /** Nova's side: the socket is up and the call can be heard. */
    joined(rate = 16000) { this.readyState = 1; this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ type: 'joined', rate }) }); }
    says(e: object) { this.onmessage?.({ data: JSON.stringify(e) }); }
    sound(bytes: number) { this.onmessage?.({ data: new ArrayBuffer(bytes) }); }
    /** Nova's side closes it. */
    gone() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }
  class RTCPeerConnection {
    added: any[] = []; local: any = null; remote: any = null; closed = false; ontrack: any = null; onconnectionstatechange: any = null; connectionState = 'new';
    constructor() { w.pcs.push(this); }
    addTrack(t: any) { this.added.push(t); } createDataChannel() { return {}; }
    async createOffer() { return { type: 'offer', sdp: OFFER }; } async setLocalDescription(d: any) { this.local = d; } async setRemoteDescription(d: any) { this.remote = d; } close() { this.closed = true; }
    up() { this.connectionState = 'connected'; this.onconnectionstatechange?.(); }
  }
  const navigator = { mediaDevices: { getUserMedia: async (c: any) => { w.mics.push(c); const t = { enabled: true, stopped: false, stop() { this.stopped = true; } }; w.tracks.push(t); return { id: 'mic', getTracks: () => [t], getAudioTracks: () => [t] }; } } };
  return { w, apis: { AudioContext, AudioWorkletNode, WebSocket, RTCPeerConnection, navigator, Audio: class { autoplay = false; srcObject: any = null; async play() {} pause() {} } } };
}

test("the microphone's worklet: his sound cut to 16 kHz, each sample the mean of those it covers, in frames of 50 ms; muted, silence", () => {
  const posted: { buf: ArrayBuffer; transfer: unknown }[] = [];
  let Proc: any = null;
  const scope: Record<string, any> = {
    sampleRate: 48000,
    AudioWorkletProcessor: class { port = { onmessage: null as any, postMessage(buf: ArrayBuffer, transfer: unknown) { posted.push({ buf, transfer }); } }; },
    registerProcessor: (name: string, c: any) => { assert.equal(name, 'nova-mic'); Proc = c; },
  };
  createContext(scope);
  runInContext(file('app/call-audio.js'), scope, { filename: 'call-audio.js' });
  assert.ok(Proc, 'loaded as a worklet, the file registers its processor');
  assert.equal(scope.NovaCallAudio, undefined, 'and nothing of the page');
  const p = new Proc();
  // 50 ms at 48 kHz: three samples to each of 800 at 16 kHz, here 0.25, 0.5 and 0.75, whose mean is 0.5
  const block = new Float32Array(120);
  for (let i = 0; i < block.length; i++) block[i] = [0.25, 0.5, 0.75][i % 3];
  for (let i = 0; i < 20; i++) assert.equal(p.process([[block]]), true);
  assert.equal(posted.length, 1);
  const frame = new Int16Array(posted[0].buf);
  assert.equal(frame.length, 800);
  assert.ok(frame.every(x => x === 16383), String(frame.slice(0, 4)));
  assert.ok(Array.isArray(posted[0].transfer) && (posted[0].transfer as unknown[])[0] === posted[0].buf, 'handed over, not copied');
  // muted: frames still go, of silence, as a muted microphone's track sends
  p.port.onmessage({ data: { muted: true } });
  for (let i = 0; i < 20; i++) p.process([[block]]);
  assert.ok(new Int16Array(posted[1].buf).every(x => x === 0));
  // no input yet: nothing, and it keeps running
  assert.equal(p.process([[]]), true);
});

/** The dashboard's scripts in a VM, with call-audio.js before dock.js as the page loads them, and a call bar with its switch. */
function dashboard(answer: (path: string, o: any) => any) {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const [id, tag] of [['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['msgs', 'div'], ['toasts', 'div'], ['saveBar', 'div'], ['saveMsg', 'div'], ['paneGeneral', 'div']] as const) { const e = doc.createElement(tag); e.id = id; doc.body.append(e); }
  const bar = doc.createElement('div'); bar.id = 'callBar'; bar.hidden = true;
  bar.append(doc.createElement('b'));
  for (const [cls, tag] of [['state', 'span'], ['time', 'span']] as const) { const e = doc.createElement(tag); e.className = cls; bar.append(e); }
  for (const act of ['service', 'mute', 'end']) { const b = doc.createElement('button'); b.dataset.act = act; bar.append(b); }
  doc.body.append(bar);
  const { w, apis } = soundWorld();
  const requests: { path: string; method: string; headers: any; body: any }[] = [];
  const storage = new Map<string, string>();
  const sandbox: Record<string, any> = {
    document: Object.assign(doc, { currentScript: null }), console, performance, setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 0,
    location: { search: '', pathname: '/', hash: '', protocol: 'http:', host: '127.0.0.1:4747' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    URL: { createObjectURL: () => 'blob:sound', revokeObjectURL() {} },
    fetch: async (path: string, o: any = {}) => {
      requests.push({ path, method: o.method ?? 'GET', headers: o.headers ?? {}, body: o.body });
      const a = answer(path, o) ?? {};
      return { ok: a.status ? a.status < 300 : true, status: a.status ?? 200, statusText: 'x', headers: { get: (k: string) => (k === 'x-call-as' ? a.as ?? 'nubla' : null) }, text: async () => a.sdp ?? ANSWER, json: async () => a.json ?? {}, blob: async () => ({ size: 9 }) };
    },
    ...apis,
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(file(f), sandbox, { filename: f });
  load('app/core.js'); load('app/rich.js'); load('app/model.js');
  runInContext(`'use strict'; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() {} function linkChips() { return null; }`, sandbox);
  load('app/call-audio.js'); load('app/dock.js'); load('app/settings.js');
  const run = (code: string) => runInContext(code, sandbox);
  return { doc, bar, w, requests, sandbox, run };
}
const voiceState = (o: { provider?: string; live?: object | null; elevenReady?: boolean } = {}) => ({
  provider: o.provider ?? 'elevenlabs', ready: { speak: true, hear: true }, dailyChars: 20000, usedToday: 0,
  elevenlabs: { key: true, voiceId: 'novaVoice01', voiceName: 'Nova', nublaVoiceId: 'nublaVoice02', nublaVoiceName: 'Nubla', model: 'eleven_flash_v2_5', agent: true }, openai: { key: true, voice: 'cedar', nublaVoice: 'marin', checked: null },
  services: { openai: { ready: true, missing: [] }, elevenlabs: o.elevenReady === false ? { ready: false, missing: ["Nubla's ElevenLabs voice"] } : { ready: true, missing: [] } },
  call: { dailyMinutes: 60, ready: true, usedMinutes: 0, live: o.live ?? null },
});

test("the dock on ElevenLabs: his microphone with the speaker's sound taken out, Nova's ticket, the call's sound over Nova's socket and the agent's voice through the same AudioContext; mute and hang up", async () => {
  let refuse = false;
  const p = dashboard((path, o) => {
    if (path === '/api/voice/call?service=elevenlabs') return refuse ? { status: 409, json: { error: "ElevenLabs isn't set up yet: it needs Nubla's ElevenLabs voice." } } : { status: 201, json: { service: 'elevenlabs', as: 'nubla', ticket: TICKET(7), rate: 16000 } };
    return {};
  });
  const { w, bar, run, requests, doc } = p;
  run(`S = { voice: ${JSON.stringify(voiceState({ elevenReady: false }))}, talk: { with: 'nubla', turn: null } }; renderCall()`);
  assert.equal(doc.getElementById('callBtn')!.hidden, true, 'ElevenLabs not set up: no Call button');
  run(`S = { voice: ${JSON.stringify(voiceState())}, talk: { with: 'nubla', turn: null } }; renderCall()`);
  assert.equal(doc.getElementById('callBtn')!.hidden, false, 'set up: calls on ElevenLabs');
  const started = run('startCall()');
  await settle();
  // his microphone, with echo cancelling and noise suppression on; the call's own context made in his tap
  assert.deepEqual(JSON.parse(JSON.stringify(w.mics)), [{ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }]);
  const post = requests.find(r => r.path === '/api/voice/call?service=elevenlabs')!;
  assert.deepEqual([post.method, post.headers['x-nova-token'], post.headers['content-type'], post.body], ['POST', 'dash-token', 'application/json', '{}']);
  // the socket on Nova's own listener, with the ticket and nothing else
  const ws = w.sockets[0];
  assert.equal(ws.url, `ws://127.0.0.1:4747/api/voice/call/stream?ticket=${TICKET(7)}`);
  assert.equal(ws.binaryType, 'arraybuffer');
  const ctx = w.nodes[0].ctx;
  assert.deepEqual(w.modules, ['/app/call-audio.js'], 'the worklet is this same file');
  assert.equal(w.nodes[0].name, 'nova-mic');
  assert.ok(ctx.sources.some((x: any) => x.stream.id === 'mic'), 'his microphone goes into the worklet, in the call\'s own context');
  // nothing of his goes out before Nova says the call is up
  w.nodes[0].port.onmessage({ data: new ArrayBuffer(1600) });
  assert.deepEqual(ws.sent, []);
  ws.joined();
  await started; await settle();
  assert.deepEqual([run('call.service'), run('call.as'), bar.hidden], ['elevenlabs', 'nubla', false]);
  w.nodes[0].port.onmessage({ data: new ArrayBuffer(1600) });
  assert.equal(ws.sent.length, 1, 'his sound goes now, as it comes');
  // the agent's voice: played in turn through the same context his microphone is read in
  ws.sound(3200);
  ws.sound(3200);
  assert.equal(ctx.played.length, 2);
  assert.ok(ctx.played.every((s: any) => s.buffer.rate === 16000));
  assert.ok(Math.abs(ctx.played[1].at - ctx.played[0].at - 0.1) < 1e-9, 'the second after the first, 100 ms on');
  assert.ok(w.contexts.filter(c => c.played.length).every(c => c === ctx), 'one context for both');
  // he talks over it: what plays stops at once
  ws.says({ type: 'flush' });
  assert.ok(ctx.played.every((s: any) => s.stopped));
  // the bar: the service it is on, and the switch to the other
  run('renderCall()');
  assert.equal(bar.querySelector('[data-act="service"]')!.textContent, 'On ElevenLabs · Switch to OpenAI');
  assert.equal(bar.querySelector('[data-act="service"]')!.hidden, false);
  // mute: his track, and the worklet sends silence
  run('muteCall()');
  assert.deepEqual([w.tracks[0].enabled, JSON.parse(JSON.stringify(w.nodes[0].port.posted.at(-1)))], [false, { muted: true }]);
  // hang up: the socket closes, the microphone and the context go, and Nova hears it
  run('endCall()'); await settle();
  assert.deepEqual([ws.closedWith, w.tracks[0].stopped, ctx.closed, requests.at(-1)!.path], [1000, true, true, '/api/voice/call/end']);
  // Nova's side ending the call ends it here too
  const again = run('startCall()'); await settle();
  w.sockets[1].joined(); await again; await settle();
  w.sockets[1].gone();
  assert.equal(run('call'), null);
  // a call ElevenLabs can't take says why, and leaves nothing open
  refuse = true;
  await run('startCall()'); await settle();
  assert.equal(run('call'), null);
  assert.match(doc.getElementById('toasts')!.textContent, /Couldn't start the call.*it needs Nubla's ElevenLabs voice/);
  assert.ok(w.tracks.every((t: any) => t.stopped));
});

test("the call bar's switch moves a call between the services with no gap: the old connection goes only once the new one is up and Nova has it, his microphone kept; one that can't move stays", async () => {
  let moveRefused = false;
  const p = dashboard(path => {
    if (path === '/api/voice/call' || path === '/api/voice/call?switch=1') return { status: 201, as: 'nubla', sdp: ANSWER };
    if (path === '/api/voice/call?service=elevenlabs&switch=1') return moveRefused ? { status: 409, json: { error: "Today's 60 call minutes are used up." } } : { status: 201, json: { service: 'elevenlabs', as: 'nubla', ticket: TICKET(8), rate: 16000 } };
    return {};
  });
  const { w, bar, run, requests, doc } = p;
  run(`S = { voice: ${JSON.stringify(voiceState({ provider: 'openai' }))}, talk: { with: 'nubla', turn: null } }; renderCall()`);
  await run('startCall()'); await settle();
  const pc = w.pcs[0];
  assert.deepEqual([run('call.service'), run('call.pc') === pc], ['openai', true]);
  pc.up(); await settle();
  run(`S.voice.call.live = { via: 'dashboard', as: 'nubla', service: 'openai', waiting: false }; renderCall()`);
  const sw = bar.querySelector('[data-act="service"]')!;
  assert.equal(sw.textContent, 'On OpenAI · Switch to ElevenLabs');
  // the bar's buttons are wired as boot.js wires them: the switch too
  assert.match(file('app/boot.js'), /else if \(a === 'service'\) switchService\(\);/);
  run(`$('callBar').onclick = e => { if (e.target.dataset.act === 'service') switchService(); }`);
  // to ElevenLabs: Nova's ticket for the move, the new socket; OpenAI's connection stays until the new one is up
  click(sw); await settle();
  assert.equal(requests.at(-1)!.path, '/api/voice/call?service=elevenlabs&switch=1');
  assert.equal(sw.textContent, 'Moving…');
  const ws = w.sockets[0];
  assert.deepEqual([pc.closed, run('call.service')], [false, 'openai'], 'still on OpenAI meanwhile');
  ws.joined(); await settle();
  assert.deepEqual([pc.closed, run('call.service'), run('call.el') !== null, run('call.pc')], [true, 'elevenlabs', true, null]);
  assert.deepEqual([w.mics.length, w.tracks.some((t: any) => t.stopped)], [1, false], 'his microphone kept: none new asked for, none stopped');
  assert.equal(sw.textContent, 'On ElevenLabs · Switch to OpenAI');
  // back to OpenAI: the new connection's offer, and ElevenLabs' socket stays until it is up and Nova has the call on it
  click(sw); await settle();
  const pc2 = w.pcs[1];
  assert.equal(requests.filter(r => r.path === '/api/voice/call?switch=1').length, 1);
  assert.deepEqual([pc2.remote?.sdp, ws.closedWith, run('call.service')], [ANSWER, null, 'elevenlabs'], 'still on ElevenLabs meanwhile');
  pc2.up(); await settle();
  assert.equal(requests.filter(r => r.path === '/api/voice/call/joined').length, 2, 'Nova hears the new connection is up, before the old one goes');
  assert.deepEqual([ws.closedWith, run('call.service'), run('call.pc') === pc2], [1000, 'openai', true]);
  // a move that can't happen leaves the call where it was, says why, and closes what it opened
  moveRefused = true;
  click(sw); await settle(); await settle();
  assert.deepEqual([run('call.service'), pc2.closed, w.sockets.length], ['openai', false, 1]);
  assert.match(doc.getElementById('toasts')!.textContent, /Couldn't move the call to ElevenLabs.*used up/);
  // off a call, the switch moves Nova's voice through the server, which checks the other service first
  run('endCall()'); await settle();
  run('switchService()'); await settle();
  assert.deepEqual([requests.at(-1)!.path, JSON.parse(requests.at(-1)!.body)], ['/api/voice/provider', { provider: 'elevenlabs' }]);
});

test("Settings' voice card on ElevenLabs: Nova's and Nubla's voices picked from his library, each with a sample; the pick waits for Save, and Nubla's apart from Nova's", async () => {
  const library = [
    { id: 'novaVoice01', name: 'Nova', category: 'generated', labels: {} },
    { id: 'nublaVoice02', name: 'Aria', category: 'premade', labels: { gender: 'female', accent: 'american' } },
    { id: 'roger03', name: 'Roger', category: 'premade', labels: { gender: 'male' } },
  ];
  const p = dashboard(path => (path === '/api/voice/elevenlabs/voices' ? { json: { voices: library } } : path.includes('/sample') ? {} : {}));
  const { run, requests, doc } = p;
  run(`S = { voice: ${JSON.stringify(voiceState())} }; SET = { config: { voice: {} }, home: '/x' }; draft = { voice: {}, accounts: {}, projects: {} }; drawPane = () => {}; playSample = async path => { fetch(path) }`);
  run('voiceCard()'); await settle();
  assert.equal(requests.filter(r => r.path === '/api/voice/elevenlabs/voices').length, 1, 'his voices, read once');
  const card = run('voiceCard()') as El;
  const select = (label: string) => card.querySelectorAll('select').find(s => s.getAttribute('aria-label') === label)!;
  const nova = select("Nova's ElevenLabs voice"), nubla = select("Nubla's ElevenLabs voice");
  assert.deepEqual(nova.querySelectorAll('option').map(o => [o.value, o.textContent]), [['', 'Pick one of your voices'], ['novaVoice01', 'Nova · designed'], ['nublaVoice02', 'Aria · female, american'], ['roger03', 'Roger · male']]);
  assert.deepEqual([nova.value, nubla.value], ['novaVoice01', 'nublaVoice02']);
  // a sample of each, Nubla's said as Nubla
  click(nubla.parentNode!.querySelectorAll('button').find(b => b.textContent.includes('Play'))!); await settle();
  assert.equal(requests.at(-1)!.path, '/api/voice/elevenlabs/voices/nublaVoice02/sample?as=nubla');
  // a pick waits for Save, like OpenAI's
  doc.getElementById('saveBar')!.hidden = true;
  nubla.value = 'roger03'; fire(nubla, 'change');
  assert.deepEqual(JSON.parse(JSON.stringify(run('[draft.voice.nublaVoiceId, draft.voice.nublaVoiceName]'))), ['roger03', 'Roger']);
  assert.equal(doc.getElementById('saveBar')!.hidden, false);
  click(nova.parentNode!.querySelectorAll('button').find(b => b.textContent.includes('Play'))!); await settle();
  assert.equal(requests.at(-1)!.path, '/api/voice/elevenlabs/voices/novaVoice01/sample');
  // the same voice for both: the card says Nubla needs its own
  run(`draft.voice.nublaVoiceId = 'novaVoice01'`);
  assert.match((run('voiceCard()') as El).textContent, /Pick a voice for Nubla apart from Nova's/);
  // the switch says what the other service still needs
  run(`S = { voice: ${JSON.stringify(voiceState({ provider: 'openai', elevenReady: false }))} }`);
  assert.match((run('voiceCard()') as El).textContent, /ElevenLabs needs Nubla's ElevenLabs voice before you can switch to it/);
});

/**
 * The phone runs the dashboard itself (the phone listener serves web/index.html with no main token, marked as the
 * phone's): the same scripts as dashboard() above, in phone mode, on the Mac's tailnet name over https, with this
 * phone's own token kept from its pairing.
 */
function phoneDashboard(answer: (path: string, o: any) => any) {
  const doc = new Doc();
  for (const [name, content] of [['nova-token', ''], ['nova-where', 'phone']]) { const m = doc.createElement('meta'); m.setAttribute('name', name); m.content = content; doc.documentElement.prepend(m); }
  for (const [id, tag] of [['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['msgs', 'div'], ['toasts', 'div']] as const) { const e = doc.createElement(tag); e.id = id; doc.body.append(e); }
  const bar = doc.createElement('div'); bar.id = 'callBar'; bar.hidden = true;
  bar.append(doc.createElement('b'));
  for (const [cls, tag] of [['state', 'span'], ['time', 'span']] as const) { const e = doc.createElement(tag); e.className = cls; bar.append(e); }
  for (const act of ['service', 'mute', 'end']) { const b = doc.createElement('button'); b.dataset.act = act; bar.append(b); }
  doc.body.append(bar);
  const { w, apis } = soundWorld();
  const requests: { path: string; method: string; headers: any; body: any }[] = [];
  const sandbox: Record<string, any> = {
    document: Object.assign(doc, { currentScript: { src: 'https://mac.tail1234.ts.net/app/call-audio.js' } }), console, performance, setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 0,
    location: { search: '', pathname: '/', hash: '', protocol: 'https:', host: 'mac.tail1234.ts.net' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: (k: string) => (k === 'nova-phone-token' ? 'phone-token' : null), setItem() {}, removeItem() {} },
    URL: { createObjectURL: () => 'blob:sound', revokeObjectURL() {} },
    fetch: async (path: string, o: any = {}) => {
      requests.push({ path, method: o.method ?? 'GET', headers: JSON.parse(JSON.stringify(o.headers ?? {})), body: o.body });
      const a = answer(path, o) ?? {};
      return { ok: a.status ? a.status < 300 : true, status: a.status ?? 200, statusText: 'x', headers: { get: (k: string) => (k === 'x-call-as' ? a.as ?? 'nubla' : null) }, text: async () => a.sdp ?? ANSWER, json: async () => a.json ?? {}, blob: async () => ({ size: 9 }) };
    },
    ...apis,
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(file(f), sandbox, { filename: f });
  load('app/core.js'); load('app/rich.js'); load('app/model.js');
  runInContext(`'use strict'; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() {} function linkChips() { return null; }`, sandbox);
  load('app/call-audio.js'); load('app/dock.js');
  return { doc, bar, w, requests, run: (code: string) => runInContext(code, sandbox) };
}

test("on the phone the dashboard's own dock calls on ElevenLabs: the phone's token on every call request, the shared sound with a ticket over wss on the Mac's name, and the bar's switch to OpenAI", async () => {
  const p = phoneDashboard(path => {
    if (path === '/api/voice/call?service=elevenlabs') return { status: 201, json: { service: 'elevenlabs', as: 'nubla', ticket: TICKET(9), rate: 16000 } };
    if (path === '/api/voice/call?switch=1') return { status: 201, as: 'nubla', sdp: ANSWER };
    return {};
  });
  const { w, bar, run, requests, doc } = p;
  run(`S = { voice: ${JSON.stringify(voiceState())}, talk: { with: 'nubla', turn: null }, phone: { id: 1, name: 'iPhone' }, call: { ready: true, mine: false, as: null, provider: 'elevenlabs' } }; renderCall()`);
  assert.equal(doc.getElementById('callBtn')!.hidden, false);
  const started = run('startCall()'); await settle();
  const post = requests.find(r => r.path === '/api/voice/call?service=elevenlabs')!;
  assert.deepEqual([post.headers.authorization, post.headers['content-type'], 'x-nova-token' in post.headers], ['Bearer phone-token', 'application/json', false], "the phone's own token, never a main one");
  assert.deepEqual(JSON.parse(JSON.stringify(w.mics)), [{ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }]);
  assert.equal(w.sockets[0].url, `wss://mac.tail1234.ts.net/api/voice/call/stream?ticket=${TICKET(9)}`, "over https, the phone's socket is wss, on the Mac's own name, with the ticket and no token");
  assert.deepEqual(w.modules, ['https://mac.tail1234.ts.net/app/call-audio.js'], 'the worklet is the file the phone loaded');
  w.sockets[0].joined(); await started; await settle();
  run(`S.voice.call.live = { via: 'phone', phone: { id: 1, name: 'iPhone' }, as: 'nubla', service: 'elevenlabs', waiting: false }; renderCall()`);
  const sw = bar.querySelector('[data-act="service"]')!;
  assert.deepEqual([bar.hidden, sw.textContent], [false, 'On ElevenLabs · Switch to OpenAI']);
  // the switch moves it to OpenAI, the socket kept until the new connection is up and Nova has it
  run(`$('callBar').onclick = e => { if (e.target.dataset.act === 'service') switchService(); }`);
  click(sw); await settle();
  assert.equal(w.pcs.length, 1);
  assert.equal(w.sockets[0].closedWith, null);
  const offer = requests.find(r => r.path === '/api/voice/call?switch=1')!;
  assert.deepEqual([offer.headers.authorization, offer.headers['content-type']], ['Bearer phone-token', 'application/sdp']);
  w.pcs[0].up(); await settle(); await settle();
  assert.equal(w.sockets[0].closedWith, 1000);
  assert.equal(run('call.service'), 'openai');
  // the phone listener takes only JSON writes: the joined and the hang-up go as JSON, on the phone's token
  run('endCall()'); await settle();
  for (const path of ['/api/voice/call/joined', '/api/voice/call/end']) {
    const r = requests.find(x => x.path === path)!;
    assert.deepEqual([r.headers.authorization, r.headers['content-type']], ['Bearer phone-token', 'application/json'], path);
  }
  assert.equal(bar.hidden, true);
  assert.ok(w.tracks.every((t: any) => t.stopped));
});
