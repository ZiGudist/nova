import { mock, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Live calls on ElevenLabs, and the one switch between ElevenLabs and OpenAI. ElevenLabs is a stand-in here, answering
// as its API reference says: the agent's tool and the agent Nova sets up, the signed URL a conversation starts from, and
// the conversation's own socket, with Nova as the agent's client. The page's socket for the call's sound is a stand-in
// too (eleven-stream.test.ts has the real one). OpenAI is the stand-in calls.test.ts has, for moving a call between the
// two. Nova is a stand-in that records what it hears.
const home = mkdtempSync(join(tmpdir(), 'nova-eleven-'));
process.env.NOVA_HOME = home;
const raw = { novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {} };
const configFile = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configFile;
writeFileSync(configFile, JSON.stringify(raw, null, 2));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Settings } = await import('../src/settings.ts');
const { CALL_MAX_MINUTES, ECHO_MARGIN_MS, SILENCE_MS, echoes } = await import('../src/call.ts');
const { wantsToTalkTo } = await import('../src/talk.ts');
const { day } = await import('../src/voice.ts');

const EL_KEY = 'xi_eleven_calls_key_0123456789abcdef';
const OA_KEY = 'sk-proj-elevencalls0123456789abcdefXYZ';
const SIGNED = 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_nova&conversation_signature=sig_secret_123';
const OFFER = 'v=0\r\no=- 46117 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
const ANSWER = 'v=0\r\no=- 99 2 IN IP4 0.0.0.0\r\ns=answer\r\n';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };

/** A page's socket for the call's sound, as Nova's side sees it: what it was sent, and its close. */
function pageSocket() {
  const p: any = {
    texts: [] as any[], sound: [] as Buffer[], closed: null as null | { code: number; why: string }, onbinary: null, onclose: null,
    sendText(t: string) { this.texts.push(JSON.parse(t)); },
    sendBinary(b: Buffer) { this.sound.push(Buffer.from(b)); },
    close(code = 1000, why = '') { if (this.closed) return; this.closed = { code, why }; this.onclose?.(code, why); },
  };
  return p;
}

interface Req { url: string; method: string; headers: Record<string, string>; body: any }
function setup(voice: Record<string, unknown> = {}, o: { config?: object } = {}) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-eleven-'));
  const cfg = { ...raw, ...o.config, voice: { provider: 'elevenlabs', voiceId: 'novaVoice01', voiceName: 'Nova', nublaVoiceId: 'nublaVoice02', nublaVoiceName: 'Nubla', ...voice } };
  writeFileSync(configFile, JSON.stringify(cfg, null, 2));
  const h = new Harness(parseConfig(cfg), new Store(':memory:'));
  h.voice.setKey(EL_KEY);
  h.voice.setOpenaiKey(OA_KEY);
  const heard: { text: string; via: string }[] = [];
  const talk = { with: 'nubla' as 'nubla' | 'nova' };
  h.calls.nova = {
    talk,
    hear: async (text, opts) => { heard.push({ text, via: opts.via }); talk.with = wantsToTalkTo(text) ?? talk.with; h.store.say('ziad', text, {}, 'call'); return null; },
    status: () => 'No job is running. Two pull requests wait for you.',
  };
  const requests: Req[] = [];
  const answers: Record<string, (r: Req) => Response> = {};
  h.calls.fetch = (async (url: string, init: any = {}) => {
    const r: Req = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(String(init.body)) : null };
    requests.push(r);
    for (const [k, f] of Object.entries(answers)) if (r.url.includes(k)) return f(r);
    if (r.url === 'https://api.elevenlabs.io/v1/convai/tools') return Response.json({ id: 'tool_ask', tool_config: r.body.tool_config });
    if (r.url === 'https://api.elevenlabs.io/v1/convai/agents/create') return Response.json({ agent_id: 'agent_nova' });
    if (r.url.startsWith('https://api.elevenlabs.io/v1/convai/agents/')) return Response.json({ agent_id: 'agent_nova' });
    if (r.url.startsWith('https://api.elevenlabs.io/v1/convai/conversation/get-signed-url')) return Response.json({ signed_url: SIGNED });
    if (r.url === 'https://api.openai.com/v1/live/sessions') return Response.json({ session: { id: 'live_123' }, transport: { type: 'webrtc', sdp: ANSWER } }, { status: 201 });
    return new Response('not found', { status: 404 });
  }) as any;
  // the conversations ElevenLabs started, and OpenAI's side channels
  const convs: any[] = [], sides: any[] = [];
  const metadata = { conversation_id: 'conv_1', agent_output_audio_format: 'pcm_16000', user_input_audio_format: 'pcm_16000' };
  h.calls.connect = (url, headers) => {
    const s: any = { url, headers, sent: [] as any[], closed: false, readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
      send(d: string) {
        const e = JSON.parse(d);
        this.sent.push(e);
        // ElevenLabs says the conversation started once it has what this call is
        if (e.type === 'conversation_initiation_client_data' && s.answers !== false) queueMicrotask(() => s.onmessage?.({ data: JSON.stringify({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: metadata }) }));
      },
      close() { if (this.closed) return; this.closed = true; queueMicrotask(() => this.onclose?.()); } };
    if (url.startsWith('wss://api.openai.com/')) {
      s.readyState = 1;
      sides.push(s);
      queueMicrotask(() => s.onmessage?.({ data: JSON.stringify({ type: 'session.started', session: { id: 'live_123' } }) }));
    } else {
      convs.push(s);
      queueMicrotask(() => { s.readyState = 1; s.onopen?.(); });
    }
    return s;
  };
  const emit = (s: any, e: object) => s.onmessage({ data: JSON.stringify(e) });
  /** The page opens the call's sound with its ticket, on its own listener. */
  const openSound = (ticket: string, listener: 'dashboard' | 'phone' = 'dashboard') => {
    const t = h.calls.claim(ticket, listener);
    assert.ok(t, 'the ticket opens the call');
    const p = pageSocket();
    h.calls.attach(t!, p);
    return p;
  };
  const relayed = (s: any) => s.sent.filter((e: any) => e.type === 'user_message').map((e: any) => e.text);
  const events = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'call' ORDER BY id").map(e => e.text);
  return { h, heard, talk, requests, answers, convs, sides, emit, openSound, relayed, events };
}
const isTicket = (x: unknown) => typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x);

test("a call on ElevenLabs: Nova sets up its agent with the key that stays here, starts a conversation in Nubla's own voice, and gives the page only a one-time ticket", async () => {
  const { h, requests, convs, events } = setup();
  const r: any = await h.calls.start('', 'dashboard');
  assert.equal(r.as, 'nubla', 'a call is with Nubla, his secretary, first');
  assert.equal(r.rate, 16000);
  assert.ok(isTicket(r.ticket));
  // the agent's ask_nova tool, then the agent, both with the key, once
  const [tool, agent, signed] = requests;
  assert.deepEqual([tool.method, tool.url, tool.headers['xi-api-key']], ['POST', 'https://api.elevenlabs.io/v1/convai/tools', EL_KEY]);
  assert.deepEqual(tool.body.tool_config, {
    type: 'client', name: 'ask_nova', description: "Hand Owner's request to Nova, their AI chief of staff, which does the work and answers when it can.",
    parameters: { type: 'object', properties: { request: { type: 'string', description: "Owner's request in their own words, complete" } }, required: ['request'] }, expects_response: true, response_timeout_secs: 20,
  });
  assert.deepEqual([agent.method, agent.url, agent.headers['xi-api-key']], ['POST', 'https://api.elevenlabs.io/v1/convai/agents/create', EL_KEY]);
  const c = agent.body.conversation_config;
  assert.deepEqual(c.agent.prompt.tool_ids, ['tool_ask']);
  assert.match(c.agent.prompt.prompt, /^You are Nubla/);
  assert.deepEqual([c.tts.voice_id, c.tts.agent_output_audio_format, c.asr.user_input_audio_format, c.conversation.max_duration_seconds], ['novaVoice01', 'pcm_16000', 'pcm_16000', CALL_MAX_MINUTES * 60]);
  assert.deepEqual(agent.body.platform_settings.auth, { enable_auth: true }, 'only a client with the key starts its conversations: Nova');
  assert.deepEqual(agent.body.platform_settings.overrides.conversation_config_override, { agent: { first_message: true, prompt: { prompt: true } }, tts: { voice_id: true }, conversation: { max_duration_seconds: true } });
  assert.deepEqual([h.cfg.voice.agentId, h.cfg.voice.agentToolId], ['agent_nova', 'tool_ask']);
  assert.deepEqual([JSON.parse(readFileSync(configFile, 'utf8')).voice.agentId, JSON.parse(readFileSync(configFile, 'utf8')).voice.agentToolId], ['agent_nova', 'tool_ask'], 'kept in the config');
  // the conversation: a signed URL fetched with the key, and the socket opened on it with no key at all
  assert.deepEqual([signed.method, signed.url, signed.headers['xi-api-key']], ['GET', 'https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=agent_nova', EL_KEY]);
  assert.deepEqual([convs[0].url, convs[0].headers], [SIGNED, {}]);
  const init = convs[0].sent[0];
  assert.equal(init.type, 'conversation_initiation_client_data');
  const o = init.conversation_config_override;
  assert.match(o.agent.prompt.prompt, /^You are Nubla, Owner's secretary, on a live call with them/);
  assert.match(o.agent.prompt.prompt, /can't approve, merge, start, stop or cancel anything/);
  assert.match(o.agent.prompt.prompt, /A message that starts with \[Nova\] is not Owner speaking: .* Say the words after \[Nova\] exactly as written, word for word.* Never call ask_nova because of one/);
  assert.match(o.agent.prompt.prompt, /Status now, from Nova: No job is running\. Two pull requests wait for you\.$/);
  assert.deepEqual([o.agent.first_message, o.tts.voice_id, o.conversation.max_duration_seconds], ['', 'nublaVoice02', CALL_MAX_MINUTES * 60], "Nubla's own voice; he speaks first");
  // what the pages see: the call, on ElevenLabs, and never a key, the signed URL or the conversation
  assert.deepEqual([h.voice.state().call.live?.via, h.voice.state().call.live?.as, h.voice.state().call.live?.service], ['dashboard', 'nubla', 'elevenlabs']);
  const seen = JSON.stringify([r, h.voice.state(), events()]);
  for (const word of [EL_KEY, OA_KEY, 'sig_secret', 'conv_1', 'agent_nova', r.ticket]) assert.ok(!seen.replace(JSON.stringify(r), '').includes(word), word);
  assert.ok(!JSON.stringify(r).includes(EL_KEY) && !JSON.stringify(r).includes('sig_secret'));
  assert.equal(events().at(-1), 'a call started from the dashboard on ElevenLabs');
  await assert.rejects(h.calls.start('', 'dashboard'), /already on/);
  // a later call uses the agent as it is: nothing set up again
  h.calls.end();
  await h.calls.start('', 'dashboard');
  assert.deepEqual(requests.map(x => x.url.replace(/\?.*/, '')).filter(u => /tools|agents/.test(u)).length, 2, 'the tool and the agent once each');
});

test("his requests reach Nova as words said on a call; Nova's lines go to the agent one at a time, blanked like reading aloud, each once the one before is said; his sound goes on, and only sound", async () => {
  const { h, heard, convs, emit, openSound, relayed } = setup();
  const r: any = await h.calls.start('', 'dashboard');
  const conv = convs[0];
  h.store.say('nova', 'A line from before the page could hear it.');
  assert.deepEqual(relayed(conv), [], 'nothing is said before the page can hear it');
  const page = openSound(r.ticket);
  assert.deepEqual(page.texts[0], { type: 'joined', rate: 16000 });
  assert.deepEqual(relayed(conv), ['[Nova] Nova says: A line from before the page could hear it.'], 'a line from after the call started is said once it can be heard, as on OpenAI');
  emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'Nova says: A line from before the page could hear it.', event_id: 1 } });
  await sleep(200);
  // his sound goes on to the agent; odd bytes aren't sound, and close the page's socket
  page.onbinary(Buffer.alloc(1600, 7));
  assert.deepEqual(conv.sent.at(-1), { user_audio_chunk: Buffer.alloc(1600, 7).toString('base64') });
  // ElevenLabs keeps the conversation alive: Nova answers its ping
  emit(conv, { type: 'ping', ping_event: { event_id: 7, ping_ms: 30 } });
  assert.deepEqual(conv.sent.at(-1), { type: 'pong', event_id: 7 });
  // the agent hands his request on: it reaches Nova as his words said on a call, and the agent is answered at once
  emit(conv, { type: 'client_tool_call', client_tool_call: { tool_name: 'ask_nova', tool_call_id: 'tc_1', parameters: { request: 'What is running on orbit?' }, event_id: 3, expects_response: true } });
  assert.deepEqual(heard, [{ text: 'What is running on orbit?', via: 'call' }]);
  const result = conv.sent.at(-1);
  assert.deepEqual([result.type, result.tool_call_id, result.is_error], ['client_tool_result', 'tc_1', false]);
  assert.match(result.result, /without saying again that you asked/);
  assert.equal(h.voice.state().call.live?.waiting, true);
  // Nova's answer goes to the agent to say, word for word, blanked as reading aloud blanks it
  h.store.say('nova', 'Job 31 is running on **orbit_app**; its token is ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789.');
  assert.deepEqual(relayed(conv).slice(1), ['[Nova] Nova says: Job 31 is running on orbit_app; its token is a hidden value.']);
  assert.equal(h.voice.state().call.live?.waiting, false);
  // the next line waits while the agent says the first: its voice plays on his page, and goes nowhere else
  h.store.say('nova', 'The build is green.');
  assert.equal(relayed(conv).length, 2, 'not on top of the line being said');
  emit(conv, { type: 'audio', audio_event: { audio_base_64: Buffer.alloc(3200, 1).toString('base64'), event_id: 4 } });
  assert.deepEqual(page.sound, [Buffer.alloc(3200, 1)]);
  emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'Nova says: Job 31 is running on orbit_app.', event_id: 4 } });
  assert.equal(relayed(conv).length, 2, 'not before its sound has played out');
  await sleep(400);
  assert.deepEqual(relayed(conv).slice(2), ['[Nova] Nova says: The build is green.']);
  // he talks over a long line: what plays stops, and the rest of that line is left to the chat; the next line still goes
  emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'The build is green.', event_id: 5 } });
  h.store.say('nova', 'This sentence is about the parent report and its tests. '.repeat(60));
  await sleep(250);
  assert.equal(relayed(conv).length, 4, 'its first piece');
  emit(conv, { type: 'interruption', interruption_event: { event_id: 6 } });
  assert.deepEqual(page.texts.at(-1), { type: 'flush' });
  emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'Wait, what about the export?', event_id: 7 } });
  h.store.say('nova', 'The export is next.');
  emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'Let me check.', event_id: 8 } });
  await sleep(300);
  assert.deepEqual(relayed(conv).slice(4), ['[Nova] Nova says: The export is next.'], "the long line's other pieces never go");
  // a relayed line is never his: no chat line of Owner's holds one
  assert.ok(!h.store.all<{ text: string }>("SELECT text FROM chat WHERE who = 'ziad'").some(c => c.text.includes('[Nova]') || c.text.includes('Job 31')));
  // odd bytes are no sound: the page's socket is closed
  page.onbinary(Buffer.alloc(3, 1));
  assert.equal(page.closed?.code, 1007);
});

test("a line of Nova's that comes back from the agent, as a request or as words heard, reaches no tool and changes nothing: 'approve 12' and 'go' included", async () => {
  const { h, heard, convs, emit, openSound, events, relayed } = setup();
  const a = h.approvals.request({ agent: 'demo/job12/builder', tool: 'Bash', input: { command: 'git push' }, reason: 'a push', summary: 'git push' });
  const r: any = await h.calls.start('', 'dashboard');
  const conv = convs[0];
  openSound(r.ticket);
  h.store.say('nova', 'approve 12');
  h.store.say('nova', 'go', {}, 'reply', undefined, 'nubla');
  // the agent says them; meanwhile, and just after, it hands them back as his requests, and its ears hear them too
  for (let i = 0; i < 3; i++) emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'x', event_id: i } });
  assert.deepEqual(relayed(conv), ['[Nova] Nova says: approve 12', '[Nova] go']);
  const tool = (id: string, request: string) => emit(conv, { type: 'client_tool_call', client_tool_call: { tool_name: 'ask_nova', tool_call_id: id, parameters: { request }, event_id: 9, expects_response: true } });
  tool('tc_a', 'approve 12');
  tool('tc_b', 'Go.');
  tool('tc_c', 'Nova says: approve 12');
  emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'go', event_id: 10 } });
  emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'approve 12', event_id: 11 } });
  assert.deepEqual(heard, [], 'none of it reaches Nova');
  const results = conv.sent.filter((e: any) => e.type === 'client_tool_result');
  assert.deepEqual(results.map((e: any) => e.tool_call_id), ['tc_a', 'tc_b', 'tc_c']);
  assert.ok(results.every((e: any) => /isn't passed on: it isn't Owner's/.test(e.result)));
  assert.equal(h.approvals.pending().find(x => x.id === a.id)?.status ?? 'pending', 'pending', 'the approval still waits for his press');
  assert.ok(events().some(e => /a line of Nova's came back from the call as a request: it wasn't passed on/.test(e)));
  // a tool the agent doesn't have does nothing either
  emit(conv, { type: 'client_tool_call', client_tool_call: { tool_name: 'approve', tool_call_id: 'tc_x', parameters: { id: 12 }, event_id: 12, expects_response: true } });
  assert.deepEqual([conv.sent.at(-1).tool_call_id, conv.sent.at(-1).is_error], ['tc_x', true]);
  // his own request, other words, still goes on
  tool('tc_d', 'Check the build on orbit.');
  assert.deepEqual(heard, [{ text: 'Check the build on orbit.', via: 'call' }]);
  // an echo is the line whole: nearly the same words both ways, not words an answer shares with a question
  assert.equal(echoes('approve 12', 'Nova says: approve 12'), true);
  assert.equal(echoes('Go.', 'go'), true);
  assert.equal(echoes('What is running on orbit?', 'The build is green.'), false);
  assert.equal(echoes('approve 12 and 13', 'approve 12'), false, 'more than the line is not the line');
  const question = 'Should I open the pull request for the export now, or wait for the checks to finish?';
  for (const [answer, line] of [['Open the pull request for the export now.', question], ['Wait for the checks to finish.', question], ['Merge 52', 'Pull request 52 is green. Want me to merge 52?'], ['Yes, start the export job', 'Shall I start the export job?']]) {
    assert.equal(echoes(answer, line), false, `"${answer}" answers "${line}"`);
  }
});

test("his answer to a question of Nova's goes on to Nova and is his voice, whatever words it shares with the question; only the line itself, while the agent is still on it, is an echo", async () => {
  const { h, heard, convs, emit, openSound, relayed } = setup();
  const r: any = await h.calls.start('', 'dashboard');
  const conv = convs[0], live = () => (h.calls as any).live;
  openSound(r.ticket);
  const tool = (id: string, request: string) => emit(conv, { type: 'client_tool_call', client_tool_call: { tool_name: 'ask_nova', tool_call_id: id, parameters: { request }, event_id: 9, expects_response: true } });
  const result = (id: string) => conv.sent.find((e: any) => e.type === 'client_tool_result' && e.tool_call_id === id)?.result;
  /** A question of Nubla's, on Nubla's call: the agent is given it, says it, and its sound plays out on his page. */
  const asks = async (question: string) => {
    const n = relayed(conv).length;
    h.store.say('nova', question, {}, 'reply', undefined, 'nubla');
    for (let i = 0; i < 100 && relayed(conv).length === n; i++) await sleep(20);
    assert.equal(relayed(conv).at(-1), `[Nova] ${question}`);
    emit(conv, { type: 'audio', audio_event: { audio_base_64: Buffer.alloc(3200).toString('base64'), event_id: 1 } });
    emit(conv, { type: 'agent_response', agent_response_event: { agent_response: question, event_id: 1 } });
  };
  /** He answers at once, and the agent hands his answer on: it reaches Nova, and is his voice. */
  const answers = (id: string, words: string) => {
    live().lastSound = Date.now() - 100_000;
    emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: words, event_id: 2 } });
    assert.ok(live().lastSound >= Date.now() - 1_000, `"${words}" is his voice`);
    tool(id, words);
    assert.deepEqual(heard.at(-1), { text: words, via: 'call' }, `"${words}" reaches Nova`);
    assert.match(result(id), /Nova has it and is working on it/);
    // the agent answers him; the next question goes once it has
    emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'On it.', event_id: 3 } });
  };
  const question = 'Should I open the pull request for the export now, or wait for the checks to finish?';
  await asks(question);
  answers('tc_1', 'Open the pull request for the export now.');
  await asks(question);
  answers('tc_2', 'Wait for the checks to finish.');
  await asks('Pull request 52 is green. Want me to merge 52?');
  answers('tc_3', 'Merge 52');
  await asks('Shall I start the export job?');
  answers('tc_4', 'Yes, start the export job');
  assert.equal(heard.length, 4);
  // the line itself, handed back while the agent is still on it: that is the line, not him
  await asks('Merge 52?');
  tool('tc_5', 'Merge 52?');
  emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'merge 52', event_id: 4 } });
  assert.match(result('tc_5'), /isn't passed on: it isn't Owner's/);
  assert.equal(heard.length, 4);
  // the same words from him once the line has played out and a moment passed: his answer, which goes on
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    mock.timers.tick(ECHO_MARGIN_MS + 1_000);
    tool('tc_6', 'Merge 52.');
    assert.deepEqual(heard.at(-1), { text: 'Merge 52.', via: 'call' });
    assert.match(result('tc_6'), /Nova has it and is working on it/);
  } finally { mock.timers.reset(); }
});

test('"get Nova" and "back to Nubla" on ElevenLabs: a new conversation in the other voice; the old one ends only once the page\'s sound is up on the new one, which says it is there', async () => {
  const { h, heard, talk, convs, emit, openSound, relayed, events } = setup();
  const r1: any = await h.calls.start('', 'dashboard');
  const p1 = openSound(r1.ticket);
  (h.calls as any).live.startedAt -= 40_000;
  // he asks Nubla for Nova: heard once, and Nova is who he talks with
  emit(convs[0], { type: 'user_transcript', user_transcription_event: { user_transcript: 'Nubla, get Nova please', event_id: 1 } });
  emit(convs[0], { type: 'user_transcript', user_transcription_event: { user_transcript: 'Plan the export with me.', event_id: 2 } });
  emit(convs[0], { type: 'client_tool_call', client_tool_call: { tool_name: 'ask_nova', tool_call_id: 'tc_1', parameters: { request: 'Plan the export with me.' }, event_id: 3, expects_response: true } });
  assert.deepEqual([heard.map(x => x.text), talk.with], [['Nubla, get Nova please', 'Plan the export with me.'], 'nova'], 'the switch heard once, and his request handed on');
  h.store.say('nova', 'Getting Nova.', {}, 'reply', undefined, 'nubla');
  h.store.say('nova', "Nova here. Let's look at the export.");
  const before = relayed(convs[0]).length;
  // his page hands the call over: a conversation in Nova's voice, told what he last asked; Nubla's stays on meanwhile
  const r2: any = await h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' });
  assert.equal(r2.as, 'nova');
  const o = convs[1].sent[0].conversation_config_override;
  assert.equal(o.tts.voice_id, 'novaVoice01');
  assert.match(o.agent.prompt.prompt, /^You are Nova, Owner's CTO/);
  assert.match(o.agent.prompt.prompt, /Owner just said on this call, before it came over to you: "Plan the export with me\."/);
  assert.ok(o.conversation.max_duration_seconds <= CALL_MAX_MINUTES * 60 - 40, 'what is left of its 30 minutes');
  assert.deepEqual([convs[0].closed, p1.closed, h.voice.state().call.live?.as], [false, null, 'nubla'], 'the call stays on until the new one is up');
  assert.equal(relayed(convs[0]).length, before, "Nubla's says nothing more while it goes over");
  // the page's sound comes up on Nova's: Nubla's ends, its time counted, and Nova says what it said meanwhile
  const p2 = openSound(r2.ticket);
  assert.deepEqual([convs[0].closed, p1.closed?.code, h.voice.state().call.live?.as], [true, 1000, 'nova']);
  assert.deepEqual(relayed(convs[1]), ["[Nova] Nova here. Let's look at the export."], "Nova's own line, once; Nubla's from then left unsaid");
  assert.ok(Number(h.store.getKv(`call-seconds:${day()}`)) >= 40);
  assert.deepEqual(events().slice(-2), ['the call ended after 0 min 40 s: the call went over to Nova', 'the call went over to Nova']);
  assert.equal((h.calls as any).live.before >= 40, true, 'the call goes on: its 30 minutes count from its start');
  // back to Nubla: the same, the other way
  talk.with = 'nubla';
  const r3: any = await h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' });
  assert.equal(convs[2].sent[0].conversation_config_override.tts.voice_id, 'nublaVoice02');
  openSound(r3.ticket);
  assert.deepEqual([convs[1].closed, p2.closed?.code, h.voice.state().call.live?.as], [true, 1000, 'nubla']);
  assert.deepEqual(relayed(convs[2]), ['[Nova] Nubla here again.']);
  // a hand-over whose page never opens the new sound: the call stays where it was
  h.calls.ticketMs = 60;
  talk.with = 'nova';
  const lost: any = await h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' });
  assert.ok(isTicket(lost.ticket));
  await sleep(150);
  assert.deepEqual([convs[3].closed, convs[2].closed, h.voice.state().call.live?.as], [true, false, 'nubla']);
  assert.match(events().at(-1)!, /the call couldn't go over to Nova: its page didn't open the call's sound in time/);
  assert.equal(h.calls.claim(lost.ticket, 'dashboard'), null, 'its ticket is spent');
  // ElevenLabs refusing the new conversation leaves the call where it is, and says why
  const { answers } = setupAnswersOf(h);
  answers['get-signed-url'] = () => Response.json({ detail: { message: 'Concurrency limit reached.' } }, { status: 429 });
  await assert.rejects(h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' }), /ElevenLabs didn't start the call \(429\): Concurrency limit reached\./);
  assert.deepEqual([convs[2].closed, h.voice.state().call.live?.as], [false, 'nubla']);
});
/** The stand-in's answers, reached from its harness (the test above set it up). */
function setupAnswersOf(h: InstanceType<typeof Harness>) {
  const answers: Record<string, (r: Req) => Response> = {};
  const fine = h.calls.fetch;
  h.calls.fetch = (async (url: string, init: any) => { for (const [k, f] of Object.entries(answers)) if (String(url).includes(k)) return f({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: null }); return fine(url, init); }) as any;
  return { answers };
}

test("on ElevenLabs the day's cap, the 30 minutes and the silence hold, on Nova's own clock, and ElevenLabs is told no more time than is left; a phone cut off ends its call at once", async () => {
  // the day's minutes: a minute used, two a day, so the conversation may run one more, and ends there
  const capped = setup({ call: { dailyMinutes: 2 } });
  capped.h.store.setKv(`call-seconds:${day()}`, '60');
  const r: any = await capped.h.calls.start('', 'dashboard');
  assert.equal(capped.convs[0].sent[0].conversation_config_override.conversation.max_duration_seconds, 60);
  const page = capped.openSound(r.ticket);
  (capped.h.calls as any).live.startedAt -= 61_000;
  (capped.h.calls as any).tick();
  assert.deepEqual([capped.convs[0].closed, page.closed?.code, capped.h.voice.state().call.live], [true, 1000, null]);
  assert.ok(Number(capped.h.store.getKv(`call-seconds:${day()}`)) >= 121, "counted on Nova's clock");
  assert.match(capped.events().at(-1)!, /: the day's call minutes ran out$/);
  await assert.rejects(capped.h.calls.start('', 'dashboard'), /Today's 2 call minutes are used up/);
  // 30 minutes
  const long = setup({ call: { dailyMinutes: 600 } });
  long.openSound(((await long.h.calls.start('', 'dashboard')) as any).ticket);
  (long.h.calls as any).live.startedAt -= CALL_MAX_MINUTES * 60_000;
  (long.h.calls as any).tick();
  assert.deepEqual([long.convs[0].closed, long.h.voice.state().call.live], [true, null]);
  assert.match(long.events().at(-1)!, new RegExp(`a call stops at ${CALL_MAX_MINUTES} minutes$`));
  // two minutes of silence, but not while Nova works on what he asked
  const quiet = setup();
  quiet.openSound(((await quiet.h.calls.start('', 'dashboard')) as any).ticket);
  quiet.emit(quiet.convs[0], { type: 'client_tool_call', client_tool_call: { tool_name: 'ask_nova', tool_call_id: 'tc_1', parameters: { request: 'Check the build.' }, event_id: 1, expects_response: true } });
  (quiet.h.calls as any).live.lastSound = Date.now() - SILENCE_MS - 1000;
  (quiet.h.calls as any).tick();
  assert.equal(quiet.convs[0].closed, false, 'Nova is still on it');
  quiet.h.store.say('nova', 'The build is green.');
  (quiet.h.calls as any).live.lastSound = Date.now() - SILENCE_MS - 1000;
  (quiet.h.calls as any).tick();
  assert.deepEqual([quiet.convs[0].closed, quiet.h.voice.state().call.live], [true, null]);
  assert.match(quiet.events().at(-1)!, /two minutes of silence$/);
  // ElevenLabs closing the conversation (its own limit) ends the call too, its time counted
  const closed = setup();
  closed.openSound(((await closed.h.calls.start('', 'dashboard')) as any).ticket);
  (closed.h.calls as any).live.startedAt -= 5_000;
  closed.convs[0].close();
  await settle();
  assert.equal(closed.h.voice.state().call.live, null);
  assert.match(closed.events().at(-1)!, /ended after 0 min 5 s: the call ended \(ElevenLabs closed it\)/);
  // a phone's call: another phone can't end it; cutting the phone off ends it at once, and its unused ticket goes with it
  const { Phones } = await import('../src/phone.ts');
  const ph = setup(), phones = new Phones(ph.h.store);
  const pair = (name: string) => phones.pair(phones.newCode().code, name).phone;
  const a = pair('Pixel A'), b = pair('Pixel B');
  const pr: any = await ph.h.calls.start('', 'phone', { phone: a });
  assert.equal(ph.h.calls.claim(pr.ticket, 'dashboard'), null, "a phone's ticket doesn't open on the dashboard's listener");
  const pr2: any = await (async () => { ph.h.calls.end(); return ph.h.calls.start('', 'phone', { phone: a }); })();
  const pp = ph.openSound(pr2.ticket, 'phone');
  assert.equal(ph.h.calls.end('Owner hung up', b.id), false);
  await assert.rejects(ph.h.calls.start('', 'phone', { switching: true, phone: b, service: 'elevenlabs' }), /already on/);
  await assert.rejects(ph.h.calls.start(OFFER, 'phone', { switching: true, phone: b, service: 'openai' }), /already on/, 'nor move it to the other service');
  phones.revoke(a.id, 'Owner, on the dashboard');
  assert.deepEqual([ph.convs.at(-1).closed, pp.closed?.code, ph.h.voice.state().call.live], [true, 1000, null]);
  assert.match(ph.events().at(-1)!, /its phone was cut off$/);
  // a phone cut off before its page opened the sound: its ticket stops working
  const c = pair('Pixel C');
  const pc: any = await ph.h.calls.start('', 'phone', { phone: c });
  phones.revoke(c.id, 'a test');
  assert.equal(ph.h.calls.claim(pc.ticket, 'phone'), null);
  assert.equal(ph.h.voice.state().call.live, null);
});

test("the one switch: it moves to a service only once that one has all it needs, says what is missing otherwise, sets up the ElevenLabs agent as it moves, keeps each service's keys and voices, and waits for a call to end", async () => {
  const { h, requests } = setup({ provider: 'openai', nublaVoiceId: undefined, openaiVoice: 'ash', nublaVoice: 'coral' });
  const file = () => JSON.parse(readFileSync(configFile, 'utf8')).voice;
  // ElevenLabs lacks Nubla's voice: refused, with what is missing, and nothing changes
  await assert.rejects(h.voice.setProvider('elevenlabs', 'Owner'), /^Error: ElevenLabs isn't set up yet: it needs Nubla's ElevenLabs voice\. Add it in Settings → Voice\. Nova stays on OpenAI\.$/);
  assert.deepEqual([h.cfg.voice.provider, file().provider, requests.length], ['openai', 'openai', 0]);
  assert.deepEqual(h.voice.state().services.elevenlabs, { ready: false, missing: ["Nubla's ElevenLabs voice"] });
  // the same voice for both can't tell them apart
  h.voice.saveVoice({ nublaVoiceId: 'novaVoice01' });
  await assert.rejects(h.voice.setProvider('elevenlabs', 'Owner'), /it needs a voice for Nubla apart from Nova's/);
  h.voice.saveVoice({ nublaVoiceId: 'nublaVoice02' });
  // ElevenLabs refusing to set up the agent leaves Nova on OpenAI, and says why
  const { answers } = setupAnswersOf(h);
  answers['/v1/convai/agents/create'] = () => Response.json({ detail: { message: 'This key may not use ElevenLabs Agents.' } }, { status: 403 });
  await assert.rejects(h.voice.setProvider('elevenlabs', 'Owner'), /ElevenLabs didn't set up Nova's call agent \(403\): This key may not use ElevenLabs Agents\./);
  assert.deepEqual([h.cfg.voice.provider, file().provider], ['openai', 'openai']);
  delete answers['/v1/convai/agents/create'];
  // ready: the agent is set up as it moves, and everything moves together
  const st = await h.voice.setProvider('elevenlabs', 'Owner, on the dashboard');
  assert.deepEqual([st.provider, st.ready, st.call.ready, h.cfg.voice.provider, file().provider], ['elevenlabs', { speak: true, hear: true }, true, 'elevenlabs', 'elevenlabs']);
  assert.deepEqual([h.cfg.voice.agentId, file().agentId], ['agent_nova', 'agent_nova']);
  // the other service keeps all it had
  assert.deepEqual([h.voice.openaiKey(), file().openaiVoice, file().nublaVoice], [OA_KEY, 'ash', 'coral']);
  assert.equal((await h.voice.setProvider('openai', 'Owner')).provider, 'openai');
  assert.deepEqual([h.voice.key(), file().voiceId, file().nublaVoiceId, file().agentId], [EL_KEY, 'novaVoice01', 'nublaVoice02', 'agent_nova']);
  // OpenAI without its key: refused, and Nova stays on ElevenLabs
  await h.voice.setProvider('elevenlabs', 'Owner');
  h.voice.setOpenaiKey('');
  await assert.rejects(h.voice.setProvider('openai', 'Owner'), /OpenAI isn't set up yet: it needs an OpenAI key\. Add it in Settings → Voice\. Nova stays on ElevenLabs\./);
  h.voice.setOpenaiKey(OA_KEY);
  // while a call is on, the switch waits: the call's own bar moves it
  await h.calls.start('', 'dashboard');
  await assert.rejects(h.voice.setProvider('openai', 'Owner'), /A call is on/);
  h.calls.end();
  await assert.rejects(h.voice.setProvider('anthropic', 'Owner'), /OpenAI or ElevenLabs/);
  // Settings' Save from a page that read the config before the switch keeps the switch, and the agent, as Nova wrote them
  const settings = new Settings(h);
  const draft = { ...JSON.parse(readFileSync(configFile, 'utf8')), voice: { provider: 'openai', voiceId: 'novaVoice01', nublaVoiceId: 'nublaVoice02', dailyChars: 9000 } };
  settings.save(draft);
  assert.deepEqual([file().provider, file().agentId, file().dailyChars, h.cfg.voice.provider], ['elevenlabs', 'agent_nova', 9000, 'elevenlabs']);
  assert.throws(() => settings.save({ ...draft, voice: { ...draft.voice, nublaVoiceId: 'novaVoice01' } }), /Nubla's ElevenLabs voice must be apart from Nova's/);
  assert.equal(file().nublaVoiceId, 'nublaVoice02', 'nothing written');
});

test("switching mid-call hands the call over to the other service, both ways: the new session is up before the old one hangs up, the minutes carry over, and one that fails leaves the call and the switch where they were", async () => {
  const { h, convs, sides, openSound, relayed, events, talk } = setup({ provider: 'openai' });
  const file = () => JSON.parse(readFileSync(configFile, 'utf8')).voice;
  const closes = (s: any) => s.sent.filter((e: any) => e.type === 'session.close').length;
  // on OpenAI first
  await h.calls.start(OFFER, 'dashboard');
  await settle();
  (h.calls as any).live.startedAt -= 30_000;
  await h.calls.nova!.hear('Plan the export with me.', { via: 'call' });
  talk.with = 'nubla';
  // to ElevenLabs: its conversation starts, and OpenAI's stays on until the page's sound is up on it
  const r: any = await h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' });
  assert.deepEqual([r.as, closes(sides[0]), sides[0].closed, h.voice.state().call.live?.service, h.cfg.voice.provider], ['nubla', 0, false, 'openai', 'openai']);
  assert.match(convs[0].sent[0].conversation_config_override.agent.prompt.prompt, /Owner just said on this call, before it came over to you: "Plan the export with me\."/, 'told what he just said');
  openSound(r.ticket);
  assert.deepEqual([closes(sides[0]), sides[0].closed, h.voice.state().call.live?.service], [1, true, 'elevenlabs']);
  assert.deepEqual([h.cfg.voice.provider, file().provider], ['elevenlabs', 'elevenlabs'], 'the switch moved with the call');
  assert.ok(Number(h.store.getKv(`call-seconds:${day()}`)) >= 30, "OpenAI's minutes counted");
  assert.ok((h.calls as any).live.before >= 30, 'its 30 minutes go on');
  assert.deepEqual(events().slice(-2), ['the call ended after 0 min 30 s: the call went over to ElevenLabs', 'the call went over to ElevenLabs']);
  assert.equal(h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'voice' ORDER BY id").at(-1)!.text, "Nova's voice now runs on ElevenLabs (a call moved to it)");
  // the same one, on: no greeting, and Nova's lines go on there
  h.store.say('nova', 'The export streams its rows.', {}, 'reply', undefined, 'nubla');
  assert.deepEqual(relayed(convs[0]), ['[Nova] The export streams its rows.']);
  // back to OpenAI: ElevenLabs' conversation stays on until the page's connection is up on OpenAI's
  (h.calls as any).live.startedAt -= 20_000;
  assert.deepEqual(await h.calls.start(OFFER, 'dashboard', { switching: true, service: 'openai' }), { answer: ANSWER, as: 'nubla' });
  await settle();
  assert.deepEqual([convs[0].closed, h.voice.state().call.live?.service, h.cfg.voice.provider], [false, 'elevenlabs', 'elevenlabs']);
  assert.equal(h.calls.joined(), true);
  assert.deepEqual([convs[0].closed, h.voice.state().call.live?.service, h.cfg.voice.provider, file().provider], [true, 'openai', 'openai', 'openai']);
  assert.ok((h.calls as any).live.before >= 50, 'both services count toward the 30 minutes');
  // a move whose page never comes up on the new service: the call stays, and so does the switch
  h.calls.joinMs = 60;
  await h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' }).then(() => {});
  h.calls.ticketMs = 10_000;
  await sleep(150);
  assert.deepEqual([h.voice.state().call.live?.service, closes(sides[1]), h.cfg.voice.provider, file().provider], ['openai', 0, 'openai', 'openai']);
  assert.match(events().at(-1)!, /the call couldn't go over to ElevenLabs: it didn't come up in time/);
  // a move ElevenLabs refuses: the call stays on OpenAI
  const { answers } = setupAnswersOf(h);
  answers['get-signed-url'] = () => new Response('busy', { status: 503 });
  await assert.rejects(h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' }), /ElevenLabs didn't start the call \(503\)/);
  assert.deepEqual([h.voice.state().call.live?.service, closes(sides[1]), h.cfg.voice.provider], ['openai', 0, 'openai']);
  delete answers['get-signed-url'];
  // a move to a service that isn't ready: refused before anything starts, with what is missing
  h.voice.setKey('');
  await assert.rejects(h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' }), /ElevenLabs isn't set up yet: it needs an ElevenLabs key/);
  assert.equal(h.voice.state().call.live?.service, 'openai');
  h.voice.setKey(EL_KEY);
  // switching back and forth gets no more minutes: each session counts, and the call on counts against what is left
  h.cfg.voice.call.dailyMinutes = 2;
  (h.calls as any).live.startedAt -= 120_000;
  await assert.rejects(h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' }), /used up/);
  // a fresh call starts only on the service Nova's voice runs on
  h.calls.end();
  await settle();
  h.cfg.voice.call.dailyMinutes = 600;
  await assert.rejects(h.calls.start('', 'dashboard', { service: 'elevenlabs' }), /Calls run on OpenAI now/);
});

test("Settings' library: his ElevenLabs voices with their ids, names and plain labels only; a sample in any of them; Nubla's lines read aloud in Nubla's own voice", async () => {
  const { h } = setup();
  const voices: { url: string; headers: any; body: any }[] = [];
  h.voice.fetch = (async (url: string, init: any = {}) => {
    voices.push({ url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(String(init.body)) : null });
    if (String(url).startsWith('https://api.elevenlabs.io/v2/voices')) return Response.json({
      voices: [
        { voice_id: 'novaVoice01', name: 'Nova', category: 'generated', labels: { description: 'calm' }, preview_url: 'https://storage.example/nova.mp3', settings: { stability: 0.5 } },
        { voice_id: 'nublaVoice02', name: 'Aria\u0007', category: 'premade', labels: { gender: 'female', accent: 'american', secret: 'x' }, preview_url: 'https://storage.example/aria.mp3' },
        { voice_id: '../etc/passwd', name: 'Bad' },
      ], has_more: false, next_page_token: null,
    });
    if (String(url).includes('/v1/text-to-speech/')) return new Response(Buffer.from('ID3 mp3'), { status: 200 });
    return new Response('not found', { status: 404 });
  }) as any;
  const lib = await h.voice.library();
  assert.deepEqual(voices[0].url, 'https://api.elevenlabs.io/v2/voices?page_size=100&include_total_count=false');
  assert.equal(voices[0].headers['xi-api-key'], EL_KEY);
  assert.deepEqual(lib, [
    { id: 'novaVoice01', name: 'Nova', category: 'generated', labels: { description: 'calm' } },
    { id: 'nublaVoice02', name: 'Aria', category: 'premade', labels: { gender: 'female', accent: 'american' } },
  ], 'no links to fetch, no settings, no stray labels, and no id that is not one');
  await h.voice.library();
  assert.equal(voices.length, 1, 'kept a minute');
  // a sample in one of them: the same sentence as OpenAI's, Nubla's as Nubla
  await h.voice.elevenSample('roger03', 'nubla');
  assert.match(voices.at(-1)!.url, /\/v1\/text-to-speech\/roger03\?/);
  assert.match(voices.at(-1)!.body.text, /^Hi Owner, I'm Nubla\./);
  await assert.rejects(h.voice.elevenSample('../secrets'), /isn't an ElevenLabs voice/);
  // reading aloud on ElevenLabs: Nova's lines in Nova's voice, Nubla's in Nubla's own
  await h.voice.speakChat(h.store.say('nova', 'Two things need you.'));
  assert.match(voices.at(-1)!.url, /\/v1\/text-to-speech\/novaVoice01\?/);
  await h.voice.speakChat(h.store.say('nova', 'On it.', {}, 'reply', undefined, 'nubla'));
  assert.match(voices.at(-1)!.url, /\/v1\/text-to-speech\/nublaVoice02\?/);
  // until Nubla has one, Nova's
  h.cfg.voice.nublaVoiceId = undefined;
  await h.voice.speakChat(h.store.say('nova', 'Still on it.', {}, 'reply', undefined, 'nubla'));
  assert.match(voices.at(-1)!.url, /\/v1\/text-to-speech\/novaVoice01\?/);
  // without a key, no library
  h.voice.setKey('');
  await assert.rejects(h.voice.library(), /no ElevenLabs key yet/);
});

test("the dashboard's voice routes for ElevenLabs: his voices and their samples behind the token; the switch refuses what isn't ready", async () => {
  const { createServer } = await import('node:net');
  const { loadToken, startServer } = await import('../src/server.ts');
  const port = await new Promise<number>(resolve => { const s = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  const { h } = setup({ provider: 'openai', nublaVoiceId: undefined }, { config: { port } });
  h.voice.fetch = (async (url: string) => String(url).startsWith('https://api.elevenlabs.io/v2/voices') ? Response.json({ voices: [{ voice_id: 'roger03', name: 'Roger', category: 'premade', labels: {} }] }) : new Response(Buffer.from('ID3 mp3'), { status: 200 })) as any;
  const nova = h.calls.nova;
  const server = startServer(h, { status: () => 'idle', thinking: false, live: null } as any, {} as any, port);
  h.calls.nova = nova;
  await new Promise(r => server.once('listening', r));
  try {
    const token = loadToken(h.home), M = `http://127.0.0.1:${port}`;
    const as = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: { 'x-nova-token': token, 'content-type': 'application/json', ...(init.headers as any) } });
    assert.equal((await fetch(M + '/api/voice/elevenlabs/voices')).status, 401);
    assert.deepEqual(await (await as('/api/voice/elevenlabs/voices')).json(), { voices: [{ id: 'roger03', name: 'Roger', category: 'premade', labels: {} }] });
    const sample = await as('/api/voice/elevenlabs/voices/roger03/sample?as=nubla');
    assert.equal(sample.headers.get('content-type'), 'audio/mpeg');
    assert.equal((await fetch(M + '/api/voice/elevenlabs/voices/roger03/sample')).status, 401);
    assert.equal((await fetch(M + '/api/voice/provider', { method: 'POST', body: JSON.stringify({ provider: 'elevenlabs' }) })).status, 401);
    const refused = await as('/api/voice/provider', { method: 'POST', body: JSON.stringify({ provider: 'elevenlabs' }) });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /ElevenLabs isn't set up yet: it needs Nubla's ElevenLabs voice\..*Nova stays on OpenAI\./);
    h.voice.saveVoice({ nublaVoiceId: 'roger03' });
    const moved = await as('/api/voice/provider', { method: 'POST', body: JSON.stringify({ provider: 'elevenlabs' }) });
    const st = await moved.json();
    assert.deepEqual([moved.status, st.provider, st.call.ready], [200, 'elevenlabs', true]);
    for (const word of [EL_KEY, OA_KEY]) assert.ok(!JSON.stringify(st).includes(word), 'never a key');
  } finally { server.close(); server.closeAllConnections(); }
});

test("a call whose old session ends while it goes over carries on in the new one, its 30 minutes still counted from the call's start", async () => {
  const { h, talk, convs, openSound } = setup();
  const r1: any = await h.calls.start('', 'dashboard');
  openSound(r1.ticket);
  (h.calls as any).live.startedAt -= 600_000;
  talk.with = 'nova';
  const r2: any = await h.calls.start('', 'dashboard', { switching: true, service: 'elevenlabs' });
  // ElevenLabs closes Nubla's conversation before the page's sound is up on Nova's
  convs[0].close();
  await settle();
  assert.equal(h.voice.state().call.live?.service, 'elevenlabs', 'the call is still on, going over: no page hangs up');
  openSound(r2.ticket);
  assert.equal(h.voice.state().call.live?.as, 'nova');
  assert.ok((h.calls as any).live.before >= 600, 'its 30 minutes go on from where the call was');
  assert.ok(Number(h.store.getKv(`call-seconds:${day()}`)) >= 600, "the old one's minutes counted");
});

test("on ElevenLabs the call's sound is his voice and the agent's answers, to him, to Nova's lines or to its tool: not what the agent says by itself to a silent Owner", async () => {
  const { h, convs, emit, openSound, relayed } = setup();
  const r: any = await h.calls.start('', 'dashboard');
  openSound(r.ticket);
  const conv = convs[0], live = () => (h.calls as any).live, long = Date.now() - 100_000;
  live().lastSound = long;
  // the agent speaking up by itself ("are you still there?"): no sound of the call's
  emit(conv, { type: 'audio', audio_event: { audio_base_64: Buffer.alloc(3200).toString('base64'), event_id: 1 } });
  emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'Are you still there, Owner?', event_id: 1 } });
  assert.equal(live().lastSound, long);
  // a line of Nova's, said by the agent once it has stopped speaking: sound, to the end of its playing
  h.store.say('nova', 'The build is green.');
  await sleep(400);
  assert.deepEqual(relayed(conv), ['[Nova] Nova says: The build is green.']);
  assert.equal(live().lastSound, long, 'given to the agent, not yet said');
  const before = Date.now();
  emit(conv, { type: 'audio', audio_event: { audio_base_64: Buffer.alloc(32_000).toString('base64'), event_id: 2 } });
  assert.ok(live().lastSound >= before + 900, 'a second of it, to its end');
  // his own words: sound, and the agent's answer to them too
  live().lastSound = long;
  emit(conv, { type: 'user_transcript', user_transcription_event: { user_transcript: 'Thanks. What else?', event_id: 3 } });
  assert.ok(live().lastSound >= before);
  live().lastSound = long;
  emit(conv, { type: 'agent_response', agent_response_event: { agent_response: 'Nothing else for now.', event_id: 4 } });
  assert.ok(live().lastSound >= before, 'its answer to him');
});
