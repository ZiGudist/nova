import { mock, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';

// Second attack on ElevenLabs calls (job 41), on what the fix of the first one changed: what counts as the call's sound
// for the two-minute silence hang-up (his voice and the agent's answers, "to the end of its playing"), and the sound
// socket once Nova itself has said goodbye. ElevenLabs is the same stand-in eleven-attack.test.ts uses.
const home = mkdtempSync(join(tmpdir(), 'nova-eleven-attack2-'));
process.env.NOVA_HOME = home;
const raw = { novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {} };
const configFile = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configFile;
writeFileSync(configFile, JSON.stringify(raw, null, 2));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SILENCE_MS, STREAM_LIMITS } = await import('../src/call.ts');
const { WsConn } = await import('../src/ws.ts');
const { wantsToTalkTo } = await import('../src/talk.ts');

const SIGNED = 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_nova&conversation_signature=sig_attack2';

function setup() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-eleven-attack2-'));
  const cfg = { ...raw, voice: { provider: 'elevenlabs', voiceId: 'novaVoice01', nublaVoiceId: 'nublaVoice02', agentId: 'agent_nova', agentToolId: 'tool_ask' } };
  writeFileSync(configFile, JSON.stringify(cfg, null, 2));
  const h = new Harness(parseConfig(cfg), new Store(':memory:'));
  h.voice.setKey('xi_attack2_key_0123456789abcdef');
  const talk = { with: 'nubla' as 'nubla' | 'nova' };
  h.calls.nova = {
    talk,
    hear: async text => { talk.with = wantsToTalkTo(text) ?? talk.with; h.store.say('ziad', text, {}, 'call'); return null; },
    status: () => 'No job is running.',
  };
  h.calls.fetch = (async (url: string) => {
    const u = String(url);
    if (u.startsWith('https://api.elevenlabs.io/v1/convai/conversation/get-signed-url')) return Response.json({ signed_url: SIGNED });
    if (u.endsWith('/v1/convai/tools')) return Response.json({ id: 'tool_ask' });
    if (u.includes('/v1/convai/agents/')) return Response.json({ agent_id: 'agent_nova' });
    return new Response('not found', { status: 404 });
  }) as any;
  const convs: any[] = [];
  h.calls.connect = url => {
    const s: any = { url, sent: [] as any[], closed: false, readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
      send(d: string) {
        const e = JSON.parse(d);
        this.sent.push(e);
        if (e.type === 'conversation_initiation_client_data') queueMicrotask(() => s.onmessage?.({ data: JSON.stringify({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { conversation_id: 'conv_attack2', agent_output_audio_format: 'pcm_16000', user_input_audio_format: 'pcm_16000' } }) }));
      },
      close() { if (this.closed) return; this.closed = true; queueMicrotask(() => this.onclose?.()); } };
    convs.push(s);
    return s;
  };
  const page: any = {
    closed: null as null | { code: number }, onbinary: null, onclose: null, texts: [] as string[],
    sendText(t: string) { this.texts.push(t); }, sendBinary() {},
    close(code = 1000) { if (this.closed) return; this.closed = { code }; this.onclose?.(code, ''); },
  };
  const emit = (s: any, e: object) => s.onmessage({ data: JSON.stringify(e) });
  const events = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'call' ORDER BY id").map(e => e.text);
  return { h, convs, page, emit, events };
}

/** `seconds` of the agent's 16 kHz voice, as ElevenLabs streams it: faster than it plays, in 3-second chunks. */
function speak(emit: (s: any, e: object) => void, conv: any, seconds: number, text: string) {
  for (let s = 0; s < seconds; s += 3) emit(conv, { type: 'audio', audio_event: { audio_base_64: Buffer.alloc(3 * 32_000).toString('base64'), event_id: s } });
  emit(conv, { type: 'agent_response', agent_response_event: { agent_response: text } });
}

test('on ElevenLabs, a short answer he lets play out and then silence: the call hangs up two minutes after it (the control for the next test)', async () => {
  const { h, convs, page, emit, events } = setup();
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  try {
    const r: any = await h.calls.start('', 'dashboard');
    h.calls.attach(h.calls.claim(r.ticket, 'dashboard')!, page);
    const conv = convs[0];
    emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'Read me the release notes.' } });
    speak(emit, conv, 3, 'Here they are.');
    const quietFrom = Date.now() + 3_000;
    for (let s = 0; s < 400 && h.voice.state().call.live; s += 5) mock.timers.tick(5_000);
    assert.equal(h.voice.state().call.live, null);
    assert.match(events().at(-1)!, /two minutes of silence$/);
    // the call's check runs every 15 s: it hangs up within one check of two minutes after the answer stopped playing
    assert.ok(Date.now() - quietFrom <= SILENCE_MS + 20_000, `hung up ${Math.round((Date.now() - quietFrom) / 1000)} s after the last sound`);
  } finally {
    h.calls.end();
    mock.timers.reset();
  }
});

test('on ElevenLabs, a long answer he cuts off ("stop, that\'s enough") stops counting as sound once his words come: the silence hang-up comes two minutes after the short reply, not after where the flushed answer would have ended', async () => {
  const { h, convs, page, emit, events } = setup();
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  try {
    const r: any = await h.calls.start('', 'dashboard');
    h.calls.attach(h.calls.claim(r.ticket, 'dashboard')!, page);
    const conv = convs[0];
    // he asks for something long: the agent's whole answer (90 s of voice) streams to the page in a moment
    emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'Read me the release notes.' } });
    speak(emit, conv, 90, 'Here are the release notes, all of them.');
    // five seconds in he cuts it off: the page flushes what it hadn't played, and the agent says "OK" (a second)
    mock.timers.tick(5_000);
    emit(conv, { type: 'interruption', interruption_event: { event_id: 99 } });
    assert.ok(page.texts.some((t: string) => JSON.parse(t).type === 'flush'), 'the rest of the answer was flushed from his page');
    emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: "Stop, that's enough." } });
    speak(emit, conv, 1, 'OK.');
    // then he walks away: the last sound of the call is the agent's "OK", about a second after he cut it off. (An
    // interruption with no words heard after it, say a cough, still counts the flushed rest as sound: one answer at most.)
    const quietFrom = Date.now() + 3_000;
    for (let s = 0; s < 400 && h.voice.state().call.live; s += 5) mock.timers.tick(5_000);
    assert.equal(h.voice.state().call.live, null);
    assert.match(events().at(-1)!, /two minutes of silence$/);
    assert.ok(Date.now() - quietFrom <= SILENCE_MS + 20_000,
      `hung up ${Math.round((Date.now() - quietFrom) / 1000)} s after the call's last sound: the answer flushed from his page still counted as sound`);
  } finally {
    h.calls.end();
    mock.timers.reset();
  }
});

test("on ElevenLabs, a request that went to Nova, Nova's answer said, then the agent nagging a silent Owner every 10 s: the windows for answers to the tool and to Nova's line don't carry the call past two minutes", async () => {
  const { h, convs, page, emit, events } = setup();
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  try {
    const r: any = await h.calls.start('', 'dashboard');
    h.calls.attach(h.calls.claim(r.ticket, 'dashboard')!, page);
    const conv = convs[0];
    emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: "How's the build?" } });
    emit(conv, { type: 'client_tool_call', client_tool_call: { tool_name: 'ask_nova', tool_call_id: 'call_1', parameters: { request: "How's the build?" } } });
    await Promise.resolve();
    assert.ok(conv.sent.some((e: any) => e.type === 'client_tool_result' && e.tool_call_id === 'call_1'));
    speak(emit, conv, 3, "I've asked Nova.");
    // Nova takes a minute and a half: the call waits for it, as on OpenAI
    for (let s = 0; s < 90; s += 10) { mock.timers.tick(10_000); assert.ok(h.voice.state().call.live, 'the call hung up while Nova worked on his request'); }
    h.store.say('nova', 'The build is green.');
    mock.timers.tick(1_000);
    assert.ok(conv.sent.some((e: any) => e.type === 'user_message' && /The build is green/.test(e.text)), "Nova's answer went to the agent");
    speak(emit, conv, 3, 'The build is green.');
    const quietFrom = Date.now() + 3_000;
    // he has walked away; the agent asks if he's there every 10 s
    for (let s = 0; s < 400 && h.voice.state().call.live; s += 10) {
      mock.timers.tick(10_000);
      if (h.voice.state().call.live) speak(emit, conv, 3, 'Are you still there, Owner?');
    }
    assert.equal(h.voice.state().call.live, null);
    assert.match(events().at(-1)!, /two minutes of silence$/);
    assert.ok(Date.now() - quietFrom <= SILENCE_MS + 30_000, `hung up ${Math.round((Date.now() - quietFrom) / 1000)} s after Nova's answer finished playing`);
  } finally {
    h.calls.end();
    mock.timers.reset();
  }
});

/** A socket as WsConn sees it: what it was written, and its end. */
function fakeSocket() {
  const written: Buffer[] = [];
  const s = new Duplex({ read() {}, write(c, _e, cb) { written.push(Buffer.from(c)); cb(); } }) as Duplex & { written: Buffer[] };
  s.written = written;
  return s;
}
/** A frame as a browser sends it: masked, whole. */
function frame(op: number, payload: Buffer) {
  const n = payload.length, head = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 0xff]);
  const mask = Buffer.from([9, 8, 7, 6]), body = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
  return Buffer.concat([head, mask, body]);
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test("once Nova has said goodbye on the sound socket, the page's sound and pings go nowhere, and a page that keeps sending doesn't keep it open past its two seconds", async () => {
  const socket = fakeSocket();
  const ws = new WsConn(socket, STREAM_LIMITS);
  const got: Buffer[] = [];
  let closedAt = 0;
  ws.onbinary = d => got.push(d);
  ws.onclose = () => { closedAt = Date.now(); };
  socket.emit('data', frame(0x2, Buffer.alloc(640, 1)));
  assert.equal(got.length, 1);
  const started = Date.now();
  ws.close(1000, 'the call ended');
  const writtenAtClose = socket.written.length;
  // the page goes on sending sound and pings, well within its rate, and never says goodbye
  for (let i = 0; i < 30 && !closedAt; i++) {
    socket.emit('data', Buffer.concat([frame(0x2, Buffer.alloc(640, 2)), frame(0x9, Buffer.from('hi'))]));
    await sleep(100);
  }
  assert.equal(got.length, 1, 'sound after Nova said goodbye went on to the call');
  assert.equal(socket.written.length, writtenAtClose, 'Nova answered pings after it said goodbye');
  assert.ok(closedAt && closedAt - started < 2_600, `the socket was still open ${Date.now() - started} ms after Nova said goodbye`);
  socket.destroy();
});

test("once a page broke the socket's rules, its close frame isn't answered and a ping isn't either: nothing more is read", async () => {
  const socket = fakeSocket();
  const ws = new WsConn(socket, STREAM_LIMITS);
  let closedAt = 0;
  ws.onclose = () => { closedAt = Date.now(); };
  const started = Date.now();
  // an unknown kind of frame (0x3), then in the same piece of data a ping and a close
  socket.emit('data', Buffer.concat([frame(0x3, Buffer.from('x')), frame(0x9, Buffer.from('p')), frame(0x8, Buffer.from([0x03, 0xe8]))]));
  // Nova wrote only its own close (code 1002), nothing for the ping
  const closes = socket.written.filter(b => (b[0] & 0x0f) === 0x8), pongs = socket.written.filter(b => (b[0] & 0x0f) === 0xa);
  assert.equal(closes.length, 1);
  assert.equal(closes[0].readUInt16BE(2), 1002);
  assert.equal(pongs.length, 0);
  await sleep(400);
  assert.ok(closedAt && closedAt - started < 400);
  socket.destroy();
});
