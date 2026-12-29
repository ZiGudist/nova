import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Nova's voice: its lines read aloud and Owner's speech heard, through ElevenLabs, whose key stays in secrets.json on the
// Mac. ElevenLabs is a stand-in here that records each request and answers as the API reference says it does.
const home = mkdtempSync(join(tmpdir(), 'nova-voice-'));
process.env.NOVA_HOME = home;
// the config Nova writes the picked voice to
const configFile = join(home, 'nova.config.json');
const raw = { novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {} };
writeFileSync(configFile, JSON.stringify(raw, null, 2));
process.env.NOVA_CONFIG = configFile;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { spokenText, SPOKEN_MAX, VoiceError } = await import('../src/voice.ts');

const MP3 = Buffer.from('ID3 fake mp3 bytes '.repeat(20));
interface Call { url: string; method: string; headers: Record<string, string>; body: any }
/** ElevenLabs as a stand-in: what each call sent, and an answer per path. */
function elevenlabs(h: InstanceType<typeof Harness>, answer: (c: Call) => Response | Promise<Response> = defaultAnswer) {
  const calls: Call[] = [];
  h.voice.fetch = (async (url: string, init: RequestInit) => {
    const body = init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : { name: (v as File).name, type: v.type, size: v.size }])) : init.body ? JSON.parse(String(init.body)) : null;
    const c = { url: String(url), method: init.method ?? 'GET', headers: Object.fromEntries(Object.entries(init.headers ?? {})), body };
    calls.push(c);
    return answer(c);
  }) as any;
  return calls;
}
function defaultAnswer(c: Call): Response {
  if (c.url.includes('/v1/text-to-speech/')) return new Response(MP3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  if (c.url.endsWith('/v1/speech-to-text')) return Response.json({ text: ' Start the parent report, please. ', language_code: 'eng', language_probability: 0.99, words: [] });
  if (c.url.endsWith('/v1/text-to-voice/design')) return Response.json({ text: c.body.text, previews: ['gv1', 'gv2', 'gv3'].map((id, i) => ({ generated_voice_id: id, audio_base_64: Buffer.from(`sample ${i}`).toString('base64'), media_type: 'audio/mpeg', duration_secs: 9.5 + i, language: 'en' })) });
  if (c.url.endsWith('/v1/text-to-voice')) return Response.json({ voice_id: 'voiceAbC123', name: c.body.voice_name });
  // OpenAI, for live calls: the model a saved key is checked against
  if (c.url === 'https://api.openai.com/v1/models/gpt-live-1') return Response.json({ id: 'gpt-live-1', object: 'model', owned_by: 'openai' });
  if (c.url === 'https://api.openai.com/v1/audio/speech') return new Response(MP3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  return new Response('not found', { status: 404 });
}
function harness(voice: Record<string, unknown> = {}) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-voice-'));
  return new Harness(parseConfig({ ...raw, voice }), new Store(':memory:'));
}

test('what is read aloud: no code, no link addresses, no markdown marks, no secret, and a long line cut at a sentence', () => {
  assert.equal(spokenText('**Done.** See [the PR](https://github.com/z/nova/pull/29) or https://example.com/x?a=1.'), 'Done. See the PR or a link');
  assert.equal(spokenText('Run `npm test` now:\n```sh\nnpm test -- --watch\n```\nThen tell me.'), 'Run npm test now: (code in the chat) Then tell me.');
  assert.equal(spokenText('# Brief\n- one\n- two\n> quoted'), 'Brief one two quoted');
  assert.equal(spokenText('The token is ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 and API_KEY=sk-live-1234567890abcdef.'), 'The token is a hidden value and API_KEY=a hidden value', 'the blanker takes a value to its end, full stop and all');
  const long = spokenText(`${'This sentence is part of a long reply. '.repeat(100)}`);
  assert.ok(long.length <= SPOKEN_MAX + 30 && long.endsWith('reply. The rest is in the chat.'), long.slice(-60));
});

test("the key: saved to secrets.json for Owner alone, never in what pages see; without it, or without a voice, nothing is read", async () => {
  const h = harness({ provider: 'elevenlabs' });
  assert.deepEqual({ ...h.voice.state(), usedToday: 0 }, {
    provider: 'elevenlabs', ready: { speak: false, hear: false }, dailyChars: 20000, usedToday: 0,
    elevenlabs: { key: false, voiceId: null, voiceName: null, nublaVoiceId: null, nublaVoiceName: null, model: 'eleven_flash_v2_5', agent: false }, openai: { key: false, voice: 'cedar', nublaVoice: 'marin', checked: null },
    services: { openai: { ready: false, missing: ['an OpenAI key'] }, elevenlabs: { ready: false, missing: ['an ElevenLabs key', "Nova's ElevenLabs voice", "Nubla's ElevenLabs voice"] } },
    call: { dailyMinutes: 60, ready: false, usedMinutes: 0, live: null },
  });
  await assert.rejects(h.voice.speak('Hello'), /no voice yet: pick one in Settings → Voice/);
  h.voice.setKey('  xi_test_key_123  ');
  const file = join(h.home, 'secrets.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).elevenlabs, { apiKey: 'xi_test_key_123' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual([h.voice.state().elevenlabs.key, h.voice.state().ready], [true, { speak: false, hear: true }], 'it hears; it speaks once a voice is picked');
  assert.ok(!JSON.stringify(h.voice.state()).includes('xi_test_key_123'), 'what pages see never holds the key');
  h.voice.setKey('');
  assert.equal(h.voice.state().elevenlabs.key, false);
  const v = harness({ voiceId: 'voiceAbC123' });
  await assert.rejects(v.voice.speak('Hello'), /no ElevenLabs key yet: save it in Settings → Voice/);
});

test("OpenAI for all: one key reads Nova's lines aloud in the voice calls use, and hears Owner", async () => {
  const h = harness({ provider: 'openai', dailyChars: 200 });
  const calls = elevenlabs(h, c => c.url === 'https://api.openai.com/v1/audio/speech'
    ? (c.headers.authorization === 'Bearer sk-proj-good0123456789abcdefXYZ' ? new Response(MP3, { status: 200, headers: { 'content-type': 'audio/mpeg' } }) : Response.json({ error: { message: 'Incorrect API key provided.' } }, { status: 401 }))
    : c.url === 'https://api.openai.com/v1/audio/transcriptions' ? Response.json({ text: ' Start the parent report, please. ', usage: { type: 'duration', seconds: 3 } })
    : new Response('not found', { status: 404 }));
  const line = h.store.say('nova', 'Two things need you: approval #12, and **#29** is green.');
  await assert.rejects(h.voice.speakChat(line), /no OpenAI key yet: save it in Settings → Voice/);
  assert.deepEqual(h.voice.state().ready, { speak: false, hear: false });
  h.voice.setOpenaiKey('sk-proj-good0123456789abcdefXYZ');
  assert.deepEqual(h.voice.state().ready, { speak: true, hear: true }, 'the key alone is enough: an OpenAI voice needs no designing');
  // read aloud: its text-to-speech model, in the voice calls use, kept once made, within the day's cap
  assert.deepEqual(await h.voice.speakChat(line), MP3);
  const read = calls.at(-1)!;
  assert.deepEqual([read.method, read.headers.authorization], ['POST', 'Bearer sk-proj-good0123456789abcdefXYZ']);
  assert.deepEqual([read.body.model, read.body.input, read.body.voice, read.body.response_format], ['gpt-4o-mini-tts', 'Two things need you: approval #12, and #29 is green.', 'cedar', 'mp3']);
  assert.deepEqual(await h.voice.speakChat(line), MP3);
  assert.equal(calls.length, 1, 'played again, it costs nothing');
  h.cfg.voice.openaiVoice = 'marin';
  await h.voice.speakChat(line);
  assert.deepEqual([calls.length, calls.at(-1)!.body.voice], [2, 'marin'], 'another voice is another sound, not the one kept');
  assert.equal(h.voice.state().usedToday, 104);
  await assert.rejects(h.voice.speakChat(h.store.say('nova', 'And one more thing about the parent report: its tests are slow, its fixtures are old, and its docs need work.')), /would pass today's cap of 200 characters \(104 used\)/);
  // a voice to try in Settings: the same sentence in each, kept like any other sound
  assert.deepEqual(await h.voice.openaiSample('ash'), MP3);
  assert.deepEqual([calls.at(-1)!.body.voice, calls.at(-1)!.body.input], ['ash', "Hello Owner, I'm Nova. This is how I sound reading your updates aloud, and on our calls."]);
  await assert.rejects(h.voice.openaiSample('fable'), /isn't one of the voices both reading aloud and calls can use/);
  // hearing: its transcription model, with the recording named for its type
  assert.equal(await h.voice.listen(Buffer.alloc(3000, 1), 'audio/webm;codecs=opus'), 'Start the parent report, please.');
  const heard = calls.at(-1)!;
  assert.deepEqual([heard.url, heard.headers.authorization, heard.body.model, heard.body.file.name, heard.body.file.type], ['https://api.openai.com/v1/audio/transcriptions', 'Bearer sk-proj-good0123456789abcdefXYZ', 'gpt-transcribe', 'speech.webm', 'audio/webm;codecs=opus']);
  // OpenAI's refusal says why
  h.voice.setOpenaiKey('sk-proj-wrong0123456789abcdef');
  await assert.rejects(h.voice.speakChat(h.store.say('nova', 'Done.')), /OpenAI didn't read it \(401\): Incorrect API key provided\./);
  assert.ok(!JSON.stringify(h.voice.state()).includes('sk-proj-'), 'what pages see never holds the key');
});

test("which service runs Nova's voice: OpenAI unless Owner picks ElevenLabs; a config from before keeps what it had", () => {
  const provider = (voice?: object) => parseConfig({ ...raw, ...(voice ? { voice } : {}) }).voice.provider;
  assert.equal(provider(), 'openai');
  assert.equal(provider({ provider: 'elevenlabs' }), 'elevenlabs');
  assert.equal(provider({ voiceId: 'voiceAbC123' }), 'elevenlabs', 'a voice picked before the switch existed keeps reading in it');
  assert.equal(provider({ voiceId: 'voiceAbC123', call: { engine: 'openai' } }), 'openai', "the calls' switch saved before it covered all of the voice");
  assert.equal(parseConfig({ ...raw, voice: { openaiVoice: 'ash' } }).voice.openaiVoice, 'ash');
  assert.throws(() => parseConfig({ ...raw, voice: { provider: 'twilio' } }), /provider/);
  assert.throws(() => parseConfig({ ...raw, voice: { openaiVoice: 'fable' } }), /openaiVoice/, 'only voices calls can use too');
});

test("the OpenAI key: kept for Owner alone beside the other, and checked against GPT-Live-1, which calls run on", async () => {
  const h = harness();
  const calls = elevenlabs(h, c => {
    if (c.url !== 'https://api.openai.com/v1/models/gpt-live-1') return new Response('not found', { status: 404 });
    if (c.headers.authorization === 'Bearer sk-proj-good0123456789abcdefXYZ') return Response.json({ id: 'gpt-live-1', object: 'model' });
    if (c.headers.authorization === 'Bearer sk-proj-nolive0123456789abcdef') return Response.json({ error: { message: 'The model `gpt-live-1` does not exist or you do not have access to it.', code: 'model_not_found' } }, { status: 404 });
    return Response.json({ error: { message: 'Incorrect API key provided: sk-proj-***XYZ.', code: 'invalid_api_key' } }, { status: 401 });
  });
  assert.throws(() => h.voice.setOpenaiKey('xi_an_elevenlabs_key'), /doesn't look like an OpenAI API key/);
  assert.throws(() => h.voice.setOpenaiKey('sk-proj with spaces 0123456789'), /doesn't look like an OpenAI API key/);
  h.voice.setKey('xi_test_key_123');
  h.voice.setOpenaiKey('  sk-proj-good0123456789abcdefXYZ  ');
  const file = join(h.home, 'secrets.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { elevenlabs: { apiKey: 'xi_test_key_123' }, openai: { apiKey: 'sk-proj-good0123456789abcdefXYZ' } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const good = await h.voice.checkOpenai();
  assert.deepEqual([calls.at(-1)!.method, calls.at(-1)!.url], ['GET', 'https://api.openai.com/v1/models/gpt-live-1']);
  assert.deepEqual([good.ok, good.text], [true, 'GPT-Live-1 is available on this key.']);
  assert.deepEqual(h.voice.state().openai, { key: true, voice: 'cedar', nublaVoice: 'marin', checked: good });
  assert.ok(!JSON.stringify(h.voice.state()).includes('sk-proj-good'), 'what pages see never holds the key');
  // the check says why a key can't be used: no access to the model, or a key OpenAI refuses
  h.voice.setOpenaiKey('sk-proj-nolive0123456789abcdef');
  assert.equal(h.voice.state().openai.checked, null, 'a new key forgets the old check');
  assert.deepEqual(await h.voice.checkOpenai().then(r => [r.ok, r.text]), [false, "This key can't use GPT-Live-1: The model `gpt-live-1` does not exist or you do not have access to it."]);
  h.voice.setOpenaiKey('sk-proj-wrong0123456789abcdef');
  assert.deepEqual(await h.voice.checkOpenai().then(r => [r.ok, r.text]), [false, 'OpenAI refused the key: Incorrect API key provided: sk-proj-***XYZ.']);
  h.voice.setOpenaiKey('');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { elevenlabs: { apiKey: 'xi_test_key_123' } }, 'removing it leaves the ElevenLabs key');
  assert.deepEqual([h.voice.state().openai.key, h.voice.state().openai.checked], [false, null]);
  await assert.rejects(h.voice.checkOpenai(), /no OpenAI key yet: save it in Settings → Voice/);
  // his cap on call minutes comes from the config
  assert.deepEqual(harness({ call: { dailyMinutes: 30 } }).voice.state().call, { dailyMinutes: 30, ready: false, usedMinutes: 0, live: null });
});

test("a line read aloud: Nova's line in its voice, once from ElevenLabs and then from what was kept, within the day's cap; never Owner's own", async () => {
  const h = harness({ voiceId: 'voiceAbC123', dailyChars: 80 });
  h.voice.setKey('xi_test_key_123');
  const calls = elevenlabs(h);
  const line = h.store.say('nova', 'Two things need you: approval #12, and **#29** is green.');
  const audio = await h.voice.speakChat(line);
  assert.deepEqual(audio, MP3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/voiceAbC123?output_format=mp3_44100_128');
  assert.deepEqual([calls[0].method, calls[0].headers['xi-api-key'], calls[0].body], ['POST', 'xi_test_key_123', { text: 'Two things need you: approval #12, and #29 is green.', model_id: 'eleven_flash_v2_5' }]);
  assert.deepEqual(await h.voice.speakChat(line), MP3);
  assert.equal(calls.length, 1, 'played again, it costs nothing');
  assert.equal(h.voice.state().usedToday, 52);
  // the cap stops the next one before it costs anything
  const longer = h.store.say('nova', 'And one more thing about the parent report and its tests.');
  await assert.rejects(h.voice.speakChat(longer), /would pass today's cap of 80 characters \(52 used\)/);
  assert.equal(calls.length, 1);
  await assert.rejects(h.voice.speakChat(h.store.say('ziad', 'go')), /reads its own lines aloud, not yours/);
  await assert.rejects(h.voice.speakChat(9999), /no chat line #9999/);
});

test("ElevenLabs' refusal says why; Owner's speech comes back as his words", async () => {
  const h = harness({ voiceId: 'voiceAbC123' });
  h.voice.setKey('xi_test_key_123');
  elevenlabs(h, () => Response.json({ detail: { status: 'quota_exceeded', message: 'This request exceeds your quota.' } }, { status: 401 }));
  await assert.rejects(h.voice.speak('Hello there'), (e: Error) => e instanceof VoiceError && /didn't read it \(401\): This request exceeds your quota\./.test(e.message));
  const calls = elevenlabs(h);
  const text = await h.voice.listen(Buffer.alloc(4000, 1), 'audio/mp4');
  assert.equal(text, 'Start the parent report, please.');
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/speech-to-text');
  assert.equal(calls[0].body.model_id, 'scribe_v2');
  assert.deepEqual(calls[0].body.file, { name: 'speech.m4a', type: 'audio/mp4', size: 4000 });
  await assert.rejects(h.voice.listen(Buffer.alloc(10), 'audio/webm'), /too short to hear/);
});

test("the voice: three samples from Owner's description, each to hear, and his pick saved to his voices and to the config", async () => {
  const h = harness();
  h.voice.setKey('xi_test_key_123');
  const calls = elevenlabs(h);
  await assert.rejects(h.voice.design('too short'), /20 to 1,000 characters/);
  const samples = await h.voice.design('A calm, warm, clear voice for a personal chief of staff.');
  assert.deepEqual(samples, [{ id: 'gv1', seconds: 9.5 }, { id: 'gv2', seconds: 10.5 }, { id: 'gv3', seconds: 11.5 }]);
  assert.deepEqual([calls[0].url, calls[0].body.voice_description, calls[0].body.model_id], ['https://api.elevenlabs.io/v1/text-to-voice/design', 'A calm, warm, clear voice for a personal chief of staff.', 'eleven_multilingual_ttv_v2']);
  assert.ok(calls[0].body.text.length >= 100 && calls[0].body.text.length <= 1000, 'a sample text within the limits');
  assert.equal(h.voice.sample('gv2').toString(), 'sample 1');
  assert.throws(() => h.voice.sample('gv9'), /not one of the latest/);
  assert.throws(() => h.voice.sample('../secrets'), /not one of the latest/);
  await assert.rejects(h.voice.pick('gv9', 'Nova'), /not one of the latest/);
  assert.deepEqual(await h.voice.pick('gv2', '  Nova  '), { voiceId: 'voiceAbC123', voiceName: 'Nova' });
  assert.deepEqual(calls.at(-1)!.body, { voice_name: 'Nova', voice_description: 'A calm, warm, clear voice for a personal chief of staff.', generated_voice_id: 'gv2' });
  assert.deepEqual([h.cfg.voice.voiceId, h.cfg.voice.voiceName], ['voiceAbC123', 'Nova']);
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')).voice, { voiceId: 'voiceAbC123', voiceName: 'Nova' }, 'and in the config file, the rest of it as it was');
});

test("the dashboard's voice routes: behind the token; the state without the key; a line's mp3; a recording heard", async () => {
  const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-voice-server-'));
  const h = new Harness(parseConfig({ ...raw, port, voice: { voiceId: 'voiceAbC123' } }), new Store(':memory:'));
  const server = startServer(h, { status: () => 'idle', thinking: false, live: null } as any, {} as any, port);
  await new Promise(r => server.once('listening', r));
  after(() => { server.close(); server.closeAllConnections(); });
  const token = loadToken(h.home), M = `http://127.0.0.1:${port}`;
  const as = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: { 'x-nova-token': token, ...(init.headers as any) } });
  elevenlabs(h);
  assert.equal((await fetch(M + '/api/voice')).status, 401);
  assert.equal((await as('/api/voice/key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'xi_route_key_456' }) })).status, 200);
  const st = await (await as('/api/state')).json();
  assert.deepEqual([st.voice.elevenlabs.key, st.voice.elevenlabs.voiceId, st.voice.ready], [true, 'voiceAbC123', { speak: true, hear: true }]);
  assert.ok(!JSON.stringify(st).includes('xi_route_key_456'));
  // the OpenAI key for live calls goes the same way, and is checked against GPT-Live-1 as it is saved
  assert.equal((await fetch(M + '/api/voice/openai-key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'sk-proj-route0123456789abcdef' }) })).status, 401);
  const saved = await (await as('/api/voice/openai-key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'sk-proj-route0123456789abcdef' }) })).json();
  assert.deepEqual([saved.openai.key, saved.openai.checked?.ok, saved.openai.checked?.text], [true, true, 'GPT-Live-1 is available on this key.']);
  const bad = await as('/api/voice/openai-key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'not a key' }) });
  assert.equal(bad.status, 409);
  assert.match((await bad.json()).error, /doesn't look like an OpenAI API key/);
  assert.ok(!JSON.stringify(await (await as('/api/state')).json()).includes('sk-proj-route'), 'what pages see never holds the key');
  // a voice to try in Settings plays through its own route, and only voices calls can use too
  const sample = await as('/api/voice/openai-sample/cedar');
  assert.equal(sample.headers.get('content-type'), 'audio/mpeg');
  assert.equal((await as('/api/voice/openai-sample/fable')).status, 409);
  const line = h.store.say('nova', 'Two things need you.');
  const r = await as(`/api/voice/chat/${line}`);
  assert.equal(r.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), MP3);
  const refused = await as(`/api/voice/chat/${h.store.say('ziad', 'go')}`);
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /not yours/);
  const heard = await as('/api/voice/listen', { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: Buffer.alloc(3000, 2) });
  assert.deepEqual(await heard.json(), { text: 'Start the parent report, please.' });
  // the dashboard's page may play what it fetched
  const page = await fetch(M + '/', { headers: { 'x-nova-token': token } });
  assert.match(page.headers.get('content-security-policy')!, /media-src 'self' blob:/);
});
