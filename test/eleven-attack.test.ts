import { mock, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';

// Attacks on ElevenLabs calls (job 41), each where the change claims a rule holds: the silence hang-up on ElevenLabs,
// whose agent speaks up on its own when Owner says nothing, and the call's sound socket, which is to read nothing more
// once a page broke its rules. ElevenLabs is the same stand-in eleven-calls.test.ts uses.
const home = mkdtempSync(join(tmpdir(), 'nova-eleven-attack-'));
process.env.NOVA_HOME = home;
const raw = { novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {} };
const configFile = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configFile;
writeFileSync(configFile, JSON.stringify(raw, null, 2));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { SILENCE_MS, agentSpec, STREAM_LIMITS } = await import('../src/call.ts');
const { WsConn } = await import('../src/ws.ts');
const { wantsToTalkTo } = await import('../src/talk.ts');

const SIGNED = 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_nova&conversation_signature=sig_attack';

function setup() {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-eleven-attack-'));
  const cfg = { ...raw, voice: { provider: 'elevenlabs', voiceId: 'novaVoice01', nublaVoiceId: 'nublaVoice02', agentId: 'agent_nova', agentToolId: 'tool_ask' } };
  writeFileSync(configFile, JSON.stringify(cfg, null, 2));
  const h = new Harness(parseConfig(cfg), new Store(':memory:'));
  h.voice.setKey('xi_attack_key_0123456789abcdef');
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
        if (e.type === 'conversation_initiation_client_data') queueMicrotask(() => s.onmessage?.({ data: JSON.stringify({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { conversation_id: 'conv_attack', agent_output_audio_format: 'pcm_16000', user_input_audio_format: 'pcm_16000' } }) }));
      },
      close() { if (this.closed) return; this.closed = true; queueMicrotask(() => this.onclose?.()); } };
    convs.push(s);
    return s;
  };
  const page: any = {
    closed: null as null | { code: number }, onbinary: null, onclose: null,
    sendText() {}, sendBinary() {},
    close(code = 1000) { if (this.closed) return; this.closed = { code }; this.onclose?.(code, ''); },
  };
  const emit = (s: any, e: object) => s.onmessage({ data: JSON.stringify(e) });
  const events = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'call' ORDER BY id").map(e => e.text);
  return { h, convs, page, emit, events };
}

test('on the same clock, an ElevenLabs call where nobody speaks for two minutes hangs up (the control for the next test)', async () => {
  const { h, convs, page, emit, events } = setup();
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  try {
    const r: any = await h.calls.start('', 'dashboard');
    const t = h.calls.claim(r.ticket, 'dashboard');
    h.calls.attach(t!, page);
    emit(convs[0], { type: 'user_transcript', user_transcription_event: { user_transcript: 'Hi Nubla, just checking in.' } });
    for (let s = 0; s < (SILENCE_MS / 1000) + 60 && h.voice.state().call.live; s += 10) mock.timers.tick(10_000);
    assert.equal(h.voice.state().call.live, null);
    assert.match(events().at(-1)!, /two minutes of silence$/);
  } finally {
    h.calls.end();
    mock.timers.reset();
  }
});

test('BREAK: on ElevenLabs the agent speaking up on its own while Owner stays silent (its turn_timeout re-engagement, every 7 s by default) never stops the two-minute silence hang-up', async () => {
  const { h, convs, page, emit, events } = setup();
  // ElevenLabs could end the call itself after his silence, if the agent were set up for it
  const turn: any = (agentSpec() as any).conversation_config.turn;
  const elevenEndsIt = typeof turn?.silence_end_call_timeout === 'number' && turn.silence_end_call_timeout > 0 && turn.silence_end_call_timeout <= SILENCE_MS / 1000;
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  try {
    const r: any = await h.calls.start('', 'dashboard');
    const t = h.calls.claim(r.ticket, 'dashboard');
    assert.ok(t);
    h.calls.attach(t!, page);
    const conv = convs[0];
    // he says one thing, which the agent answers itself: nothing for Nova
    emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'Hi Nubla, just checking in.' } });
    emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'Hi Owner, all is quiet.' } });
    // then he walks away. ElevenLabs' agent re-engages after each turn_timeout of his silence: it speaks, he doesn't
    for (let s = 0; s < (SILENCE_MS / 1000) + 60; s += 10) {
      mock.timers.tick(10_000);
      if (!h.voice.state().call.live) break;
      emit(conv, { type: 'audio', audio_event: { audio_base_64: Buffer.alloc(3200).toString('base64'), event_id: s } });
      emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'Are you still there, Owner?' } });
    }
    if (elevenEndsIt) return;
    assert.equal(h.voice.state().call.live, null, `three minutes after he last spoke, with only the agent talking to itself, the call is still on (events: ${events().join(' | ')})`);
    assert.match(events().at(-1)!, /two minutes of silence$/);
  } finally {
    h.calls.end();
    mock.timers.reset();
  }
});

/** A socket as WsConn sees it: what it was written, and its end. */
function fakeSocket() {
  const s = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } }) as Duplex & { setNoDelay?: () => void };
  return s;
}
/** A frame as a browser sends it: masked, whole. */
function frame(op: number, payload: Buffer, masked = true) {
  const n = payload.length, head = n < 126 ? Buffer.from([0x80 | op, (masked ? 0x80 : 0) | n]) : Buffer.from([0x80 | op, (masked ? 0x80 : 0) | 126, n >> 8, n & 0xff]);
  if (!masked) return Buffer.concat([head, payload]);
  const mask = Buffer.from([1, 2, 3, 4]), body = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
  return Buffer.concat([head, mask, body]);
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test('BREAK: once a page broke the socket\'s rules (an unmasked frame), nothing more it sends reaches the call, and more broken frames don\'t keep the socket open', async () => {
  const socket = fakeSocket();
  const ws = new WsConn(socket, STREAM_LIMITS);
  const got: Buffer[] = [];
  let closedAt = 0;
  ws.onbinary = d => got.push(d);
  ws.onclose = () => { closedAt = Date.now(); };
  const sound = Buffer.alloc(1600, 5);
  socket.emit('data', frame(0x2, sound));
  assert.equal(got.length, 1, 'a well-formed frame of sound is taken');
  // an unmasked frame: the page broke the rules, and the socket is to read nothing more of it
  socket.emit('data', frame(0x2, sound, false));
  socket.emit('data', frame(0x2, sound));
  assert.equal(got.length, 1, 'sound sent after the page broke the rules still went on to the call');
  // a page sending a broken frame every 100 ms: it is let go within moments all the same
  const started = Date.now();
  for (let i = 0; i < 8 && !closedAt; i++) { socket.emit('data', Buffer.from([0x82, 0x01, 0x00])); await sleep(100); }
  assert.ok(closedAt && closedAt - started < 600, `the socket was still open ${Date.now() - started} ms after it broke the rules, kept alive by more broken frames`);
  socket.destroy();
});
