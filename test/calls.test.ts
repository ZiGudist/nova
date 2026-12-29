import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { deepOnly } from './quick-turns.ts';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

// Live calls: Owner talks with Nova out loud through OpenAI's GPT-Live-1. OpenAI is a stand-in here, for the session a
// call starts and the side channel Nova joins, answering as its API reference says; Nova is a stand-in that records what
// it hears, except where Nova's own handling of a call's words is the point.
process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-calls-'));
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { CALL_MAX_MINUTES, SILENCE_MS } = await import('../src/call.ts');
const { wantsToTalkTo } = await import('../src/talk.ts');
const { day } = await import('../src/voice.ts');
const { click, Doc, settle } = await import('./page-dom.ts');

const raw = { novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {} };
const OFFER = 'v=0\r\no=- 46117 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
const ANSWER = 'v=0\r\no=- 99 2 IN IP4 0.0.0.0\r\ns=answer\r\n';
const KEY = 'sk-proj-calls0123456789abcdefXYZ';

function setup(voice: object = {}, more: object = {}, { started = true } = {}) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-calls-'));
  const h = new Harness(parseConfig({ ...raw, ...more, voice: { provider: 'openai', ...voice } }), new Store(':memory:'));
  h.voice.setOpenaiKey(KEY);
  const heard: { text: string; via: string }[] = [];
  h.calls.nova = { hear: async (text, o) => { heard.push({ text, via: o.via }); h.store.say('ziad', text, {}, 'call'); return null; }, status: () => 'No job is running. Two pull requests wait for you.' };
  const opened: { url: string; init: any }[] = [];
  h.calls.fetch = (async (url: string, init: any) => { opened.push({ url: String(url), init }); return Response.json({ session: { id: 'live_123' }, transport: { type: 'webrtc', sdp: ANSWER } }, { status: 201 }); }) as any;
  const sides: { url: string; headers: Record<string, string>; sent: any[]; side: any }[] = [];
  h.calls.connect = (url, headers) => {
    const s: any = { sent: [] as any[], closed: false, send(d: string) { this.sent.push(JSON.parse(d)); }, close() { this.closed = true; }, onmessage: null, onclose: null, onerror: null };
    sides.push({ url, headers, sent: s.sent, side: s });
    // as OpenAI's side channel does, it says the session started as soon as it is joined
    if (started) queueMicrotask(() => s.onmessage?.({ data: JSON.stringify({ type: 'session.started', session: { id: 'live_123' } }) }));
    return s;
  };
  const emit = (e: object) => sides.at(-1)!.side.onmessage({ data: JSON.stringify(e) });
  const asks = (request: string, callId = 'call_1') => emit({ type: 'response.event', delegation_id: 'item_1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name: 'ask_nova', arguments: JSON.stringify({ request }) } } });
  return { h, heard, opened, sides, emit, asks };
}
const spokenOn = (sent: any[]) => sent.filter(e => e.type === 'session.commentary.append').map(e => e.content);

test("a call: started from the page's offer with the key that stays here, with Nubla in Nubla's voice; Owner's requests go to Nova and Nova's answers are spoken", async () => {
  const { h, heard, opened, sides, asks, emit } = setup({ openaiVoice: 'cedar', nublaVoice: 'sage' });
  h.store.say('nova', 'An old line from before the call.');
  assert.deepEqual(await h.calls.start(OFFER, 'dashboard'), { answer: ANSWER, as: 'nubla' }, 'a call is with Nubla, his secretary, first');
  const [o] = opened;
  assert.deepEqual([o.url, o.init.method, o.init.headers.authorization], ['https://api.openai.com/v1/live/sessions', 'POST', `Bearer ${KEY}`]);
  const body = JSON.parse(o.init.body);
  assert.deepEqual(body.transport, { type: 'webrtc', sdp: OFFER });
  assert.deepEqual([body.session.model, body.session.store, body.session.audio.output.voice], ['gpt-live-1', false, 'sage'], "Nubla's voice, and nothing kept by OpenAI");
  assert.match(body.session.instructions, /^You are Nubla, Owner's secretary, on a live call with them/);
  assert.match(body.session.instructions, /Status now, from Nova: No job is running\. Two pull requests wait for you\./);
  assert.match(body.session.instructions, /can't approve, merge, start, stop or cancel anything/);
  // it speaks as Nova writes: Simplified Technical English, as the owner asked
  assert.match(body.session.instructions, /Speak in ASD-STE100 Simplified Technical English: short sentences of at most 20 words/);
  assert.deepEqual([body.session.delegation.type, body.session.delegation.responses.tools.map((t: any) => t.name)], ['responses', ['ask_nova']]);
  assert.deepEqual(body.session.client.data_channel.allowed_client_events, [], 'the page can change nothing about the call');
  assert.deepEqual([sides[0].url, sides[0].headers.authorization], ['wss://api.openai.com/v1/live/sessions/live_123/attach', `Bearer ${KEY}`]);
  assert.deepEqual([h.voice.state().call.live?.via, h.voice.state().call.live?.as], ['dashboard', 'nubla']);
  assert.ok(!JSON.stringify(h.voice.state()).includes(KEY), 'what pages see never holds the key');
  // Owner asks: his words go to Nova as said on a call, and the call is answered at once so it keeps talking
  asks('What is running on orbit?');
  assert.deepEqual(heard, [{ text: 'What is running on orbit?', via: 'call' }]);
  const [out, go] = sides[0].sent;
  assert.deepEqual([out.type, out.item.type, out.item.call_id, go.type], ['response.item.create', 'function_call_output', 'call_1', 'response.create']);
  assert.match(out.item.output, /without saying again that you asked/, 'the call has already said it is asking: no second word of it');
  assert.equal(h.voice.state().call.live?.waiting, true);
  assert.deepEqual(spokenOn(sides[0].sent), [], "his own line, and Nova's from before the call, are never spoken");
  // Nova's answer is spoken as reading aloud would read it: markdown gone, secrets blanked
  h.store.say('nova', 'Job 31 is running on **orbit_app**; its token is ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789.');
  assert.deepEqual(sides[0].sent.filter(e => e.type === 'session.commentary.append').map(e => [e.delegation_id, e.content]), [[null, 'Nova says: Job 31 is running on orbit_app; its token is a hidden value.']]);
  assert.equal(h.voice.state().call.live?.waiting, false);
  // a long answer goes in pieces the call can take
  h.store.say('nova', 'This sentence is about the parent report and its tests. '.repeat(60));
  const long = spokenOn(sides[0].sent).slice(1);
  assert.ok(long.length >= 2 && long.every(p => p.length <= 1600), `${long.length} pieces`);
  // he hangs up: OpenAI closes it and says how long it was, and the minutes count against the day
  h.calls.end();
  assert.equal(sides[0].sent.at(-1).type, 'session.close');
  emit({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 73 } });
  assert.equal(h.voice.state().call.live, null);
  assert.equal(sides[0].side.closed, true);
  assert.equal(h.store.getKv(`call-seconds:${day()}`), '73');
  assert.ok(h.store.all<any>("SELECT text FROM events WHERE kind = 'call'").some(e => /ended after 1 min 13 s: Owner hung up/.test(e.text)));
  h.store.say('nova', 'A line after the call.');
  assert.equal(spokenOn(sides[0].sent).length, 1 + long.length, 'nothing is spoken once the call is over');
});

test("a call needs its service set up, OpenAI its key, and minutes left; one at a time; it ends at the day's cap, at 30 minutes, or after two minutes of silence", async () => {
  // on ElevenLabs a call needs ElevenLabs set up, and says what it still needs (eleven-calls.test.ts has the rest)
  await assert.rejects(setup({ provider: 'elevenlabs' }).h.calls.start(OFFER, 'dashboard'), /ElevenLabs isn't set up yet: it needs an ElevenLabs key, Nova's ElevenLabs voice and Nubla's ElevenLabs voice\./);
  const nokey = setup(); nokey.h.voice.setOpenaiKey('');
  await assert.rejects(nokey.h.calls.start(OFFER, 'dashboard'), /no OpenAI key yet/);
  await assert.rejects(setup().h.calls.start('<html>', 'dashboard'), /isn't a call offer/);
  const one = setup();
  await one.h.calls.start(OFFER, 'dashboard');
  await assert.rejects(one.h.calls.start(OFFER, 'phone'), /already on/);
  assert.equal(one.opened.length, 1);
  // OpenAI's refusal says why, and leaves no call behind
  const refused = setup();
  refused.h.calls.fetch = (async () => Response.json({ error: { message: 'You exceeded your current quota.' } }, { status: 429 })) as any;
  await assert.rejects(refused.h.calls.start(OFFER, 'dashboard'), /OpenAI didn't start the call \(429\): You exceeded your current quota\./);
  assert.deepEqual([refused.sides.length, refused.h.voice.state().call.live], [0, null]);
  // the day's minutes
  const spent = setup({ call: { dailyMinutes: 1 } });
  spent.h.store.setKv(`call-seconds:${day()}`, '60');
  await assert.rejects(spent.h.calls.start(OFFER, 'dashboard'), /Today's 1 call minutes are used up/);
  const capped = setup({ call: { dailyMinutes: 2 } });
  await capped.h.calls.start(OFFER, 'dashboard');
  capped.emit({ type: 'session.usage.updated', usage: { seconds: 119 } });
  assert.notEqual(capped.sides[0].sent.at(-1)?.type, 'session.close');
  capped.emit({ type: 'session.usage.updated', usage: { seconds: 121 } });
  assert.equal(capped.sides[0].sent.at(-1).type, 'session.close', "it ends as the day's minutes run out");
  const long = setup({ call: { dailyMinutes: 600 } });
  await long.h.calls.start(OFFER, 'dashboard');
  long.emit({ type: 'session.usage.updated', usage: { seconds: CALL_MAX_MINUTES * 60 } });
  assert.equal(long.sides[0].sent.at(-1).type, 'session.close', `a call stops at ${CALL_MAX_MINUTES} minutes`);
  // silence: two minutes with nothing said ends it, but not while Nova works on what he asked
  const quiet = setup();
  await quiet.h.calls.start(OFFER, 'dashboard');
  const live = () => (quiet.h.calls as any).live;
  quiet.asks('Check the build.');
  live().lastSound = Date.now() - SILENCE_MS - 1000;
  (quiet.h.calls as any).tick();
  assert.equal(quiet.sides[0].sent.filter((e: any) => e.type === 'session.close').length, 0, 'Nova is still on it');
  quiet.h.store.say('nova', 'The build is green.');
  live().lastSound = Date.now() - SILENCE_MS - 1000;
  (quiet.h.calls as any).tick();
  assert.equal(quiet.sides[0].sent.at(-1).type, 'session.close');
  // an error from a channel closing after the call ended is not noted
  const ended = setup();
  await ended.h.calls.start(OFFER, 'dashboard');
  ended.emit({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 5 } });
  ended.sides[0].side.onerror(new Error('closed'));
  assert.ok(!ended.h.store.all<any>("SELECT text FROM events WHERE kind = 'call'").some(e => /side channel had an error/.test(e.text)));
  // a side channel that drops ends the call here too
  const dropped = setup();
  await dropped.h.calls.start(OFFER, 'dashboard');
  dropped.sides[0].side.onclose();
  assert.equal(dropped.h.voice.state().call.live, null);
});

test("a call from a phone is that phone's: only it may end, join or hand it over; starts that race make one call; revoking the phone ends its call, even one still dialing", async () => {
  const { h, opened, sides, emit } = setup();
  const { Phones } = await import('../src/phone.ts');
  const phones = new Phones(h.store);
  const pair = (name: string) => phones.pair(phones.newCode().code, name).phone;
  const a = pair('Pixel A'), b = pair('Pixel B');
  const said = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'call' ORDER BY id").map(e => e.text);
  const closes = (i: number) => sides[i].sent.filter(e => e.type === 'session.close').length;
  assert.deepEqual(await h.calls.start(OFFER, 'phone', { phone: a }), { answer: ANSWER, as: 'nubla' });
  assert.deepEqual([h.voice.state().call.live?.via, h.voice.state().call.live?.phone], ['phone', { id: a.id, name: 'Pixel A' }]);
  assert.equal(said().at(-1), `a call started from Pixel A (#${a.id})`);
  // another phone, or the Mac's own hand-over, can't take it: only a new call, which one at a time refuses
  await assert.rejects(h.calls.start(OFFER, 'phone', { phone: b }), /already on/);
  await assert.rejects(h.calls.start(OFFER, 'phone', { switching: true, phone: b }), /already on/);
  await assert.rejects(h.calls.start(OFFER, 'dashboard', { switching: true }), /already on/);
  assert.equal(h.calls.end('Owner hung up', b.id), false, 'phone B ends nothing of phone A');
  assert.equal(h.calls.joined(b.id), false);
  assert.deepEqual([opened.length, sides.length, closes(0), h.voice.state().call.live?.phone?.id], [1, 1, 0, a.id]);
  // phone A hands its own call over, and joins it
  assert.deepEqual(await h.calls.start(OFFER, 'phone', { switching: true, phone: a }), { answer: ANSWER, as: 'nubla' });
  assert.deepEqual([sides.length, closes(0), h.calls.joined(a.id)], [2, 1, true]);
  assert.equal(h.voice.state().call.live?.phone?.id, a.id, 'still phone A');
  // revoking phone B leaves A's call; revoking phone A ends it at once
  phones.revoke(b.id, 'Owner, on the dashboard');
  assert.equal(closes(1), 0);
  phones.revoke(a.id, 'Owner, on the dashboard');
  assert.equal(closes(1), 1, 'the session is closed at once');
  emit({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 12 } });
  assert.equal(h.voice.state().call.live, null);
  assert.match(said().at(-1)!, /ended after 0 min 12 s: its phone was cut off/);

  // starts that race, from phones and the Mac alike, while OpenAI takes its time: one call, one session
  const c = pair('Pixel C');
  let release!: () => void;
  const fine = h.calls.fetch, gate = new Promise<void>(r => (release = r));
  h.calls.fetch = (async (...x: Parameters<typeof fetch>) => { await gate; return fine(...x); }) as any;
  const tries = [h.calls.start(OFFER, 'phone', { phone: c }), h.calls.start(OFFER, 'phone', { phone: c }), h.calls.start(OFFER, 'phone', { switching: true, phone: c }), h.calls.start(OFFER, 'dashboard')];
  release();
  const got = await Promise.allSettled(tries);
  assert.deepEqual(got.map(g => g.status), ['fulfilled', 'rejected', 'rejected', 'rejected']);
  assert.deepEqual([opened.length, sides.length], [3, 3], 'one more session, no more');
  h.calls.end();
  emit({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 3 } });

  // a phone cut off while its call is still dialing: the session OpenAI started is closed as it comes, and none stays on
  let open!: () => void;
  const slow = new Promise<void>(r => (open = r));
  h.calls.fetch = (async (...x: Parameters<typeof fetch>) => { await slow; return fine(...x); }) as any;
  const dialing = h.calls.start(OFFER, 'phone', { phone: c });
  phones.revoke(c.id, 'Owner, on the dashboard');
  open();
  await assert.rejects(dialing, /cut off/);
  assert.deepEqual([sides.length, closes(3)], [4, 1]);
  emit({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 1 } });
  assert.equal(h.voice.state().call.live, null);
});

test("words said on a call: no quick command runs on them, Nova reads them as said aloud, and they never count as Owner's go-ahead", async () => {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-calls-'));
  const h = new Harness(parseConfig({ ...raw, remote: { sessions: [{ name: 'Prod VM', production: true }] } }), new Store(':memory:'));
  const nova = new Nova(h);
  const prompts: string[] = [];
  const tries: { text: string; error: boolean }[] = [];
  nova.runAgent = deepOnly(async spec => {
    prompts.push(spec.prompt);
    const t = spec.tools!.find(x => x.name === 'vm_task')!;
    const r: any = await t.handler({ session: 'Prod VM', task: 'Restart the API.', owner_said: 'Restart the API on Prod VM' }, {});
    tries.push({ text: r.content[0].text, error: !!r.isError });
    return { sessionId: 's', text: 'It waits for you to type it.', structured: null, isError: false, usageLimited: false, costUsd: 0 };
  });
  const turns = async (n: number) => { for (let i = 0; i < 200 && prompts.length < n; i++) await new Promise(r => setTimeout(r, 10)); };
  // "approve 12" typed is a quick command; said on a call it goes to Nova instead, which acts on nothing by it
  assert.equal(await nova.hear('approve 12', { via: 'call' }), null);
  await turns(1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /\(said aloud on a live call, so it may be misheard: read back anything that matters before acting on it\) approve 12/);
  assert.equal(h.store.get<any>("SELECT kind FROM chat WHERE who = 'ziad' ORDER BY id DESC LIMIT 1").kind, 'call');
  // a production VM's task needs his own word: a call's words are refused
  await nova.hear('Restart the API on Prod VM', { via: 'call' });
  for (let i = 0; i < 200 && tries.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  const tried = tries[1];
  assert.ok(tried.error);
  assert.match(tried.text, /only on Owner's typed word or a press on their screen: words said on a live call may be misheard/);
  assert.equal(h.store.all('SELECT * FROM vm_tasks').length, 0, 'nothing was sent');
});

test("what Nubla hands over from a call brings Nova onto it, in its own voice, as when he asks for it; typed, or with Nova there already, it doesn't", async () => {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-calls-'));
  const h = new Harness(parseConfig(raw), new Store(':memory:'));
  const nova = new Nova(h);
  let full = 0;
  nova.runAgent = deepOnly(async () => { full++; return { sessionId: 's', text: 'On it.', structured: null, isError: false, usageLimited: false, costUsd: 0 }; });
  const done = async (n: number) => { for (let i = 0; i < 300 && (full < n || nova.thinking); i++) await new Promise(r => setTimeout(r, 10)); };
  const joined = () => h.store.all<any>("SELECT persona FROM chat WHERE who = 'nova' AND text = 'Nova here. I''m on it.'").map(r => r.persona);
  await nova.hear('Plan the export.'); await done(1);
  assert.deepEqual([nova.withNova, joined().length], [false, 0], 'typed: Nubla hands it to Nova, and he goes on with Nubla');
  await nova.hear('Plan the import too.', { via: 'call' }); await done(2);
  assert.deepEqual([nova.withNova, nova.talk.with, joined()], [true, 'nova', [null]], 'said on a call: Nova comes on, says so in its own voice, and stays');
  await nova.hear('And its tests.', { via: 'call' }); await done(3);
  assert.equal(joined().length, 1, 'with Nova there already, it carries on');
  // a line queued before Nova came may still hand over from Nubla's turn: Nova, there by then, says nothing again
  (nova as any).joinCall();
  assert.equal(joined().length, 1);
});

test("a call keeps Nova's and Nubla's voices apart: set to one voice, Nubla's call is in marin, or in cedar when Nova's is marin", async () => {
  for (const [nova, nubla] of [['cedar', 'marin'], ['ash', 'marin'], ['marin', 'cedar']]) {
    const { h, opened } = setup({ openaiVoice: nova, nublaVoice: nova });
    await h.calls.start(OFFER, 'dashboard');
    assert.equal(JSON.parse(opened[0].init.body).session.audio.output.voice, nubla, `Nova's is ${nova}`);
  }
});

test("only what he said on the call in the last three minutes is passed to the one taking it over", async () => {
  const { h, opened } = setup();
  const talk = { with: 'nubla' as 'nubla' | 'nova' };
  (h.calls.nova as any).talk = talk;
  await h.calls.start(OFFER, 'dashboard');
  await h.calls.nova!.hear('Plan the export with me.', { via: 'call' });
  h.store.run("UPDATE chat SET at = ? WHERE who = 'ziad'", Date.now() - 3 * 60_000 - 1000);
  talk.with = 'nova';
  await h.calls.start(OFFER, 'dashboard', { switching: true });
  assert.doesNotMatch(JSON.parse(opened.at(-1)!.init.body).session.instructions, /He just said/);
  // nor what asked for the other one, nor a line said on the call before a newer one he typed or pressed
  for (const [said, typed] of [['Back to Nubla, please.', null], ['Plan the import.', 'get Nova'], ['Plan the import.', 'Also look at its tests.']]) {
    await h.calls.nova!.hear(said!, { via: 'call' });
    if (typed) h.store.say('ziad', typed);
    talk.with = talk.with === 'nova' ? 'nubla' : 'nova';
    await h.calls.start(OFFER, 'dashboard', { switching: true });
    assert.doesNotMatch(JSON.parse(opened.at(-1)!.init.body).session.instructions, /He just said/, `${said} then ${typed}`);
  }
});

test("a call says nothing before its session has started: a line from before then is said once it has", async () => {
  const { h, sides, emit } = setup({}, {}, { started: false });
  await h.calls.start(OFFER, 'dashboard');
  h.store.say('nova', 'The build is green.');
  assert.deepEqual(spokenOn(sides[0].sent), [], 'not into a side channel not yet open');
  emit({ type: 'session.started', session: { id: 'live_123' } });
  assert.deepEqual(spokenOn(sides[0].sent), ['Nova says: The build is green.']);
});

test("the dashboard's call routes: behind the token, the page's offer in and OpenAI's answer out; hanging up ends it", async () => {
  const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  // its side channel holds back its start, to see the page join first
  const { h, sides, emit } = setup({}, { port }, { started: false });
  const nova = h.calls.nova;
  const server = startServer(h, { status: () => 'idle', thinking: false, live: null } as any, {} as any, port);
  h.calls.nova = nova; // the stand-in, not the server's
  await new Promise(r => server.once('listening', r));
  after(() => { server.close(); server.closeAllConnections(); });
  const token = loadToken(h.home), M = `http://127.0.0.1:${port}`;
  const offer = (headers: Record<string, string>) => fetch(M + '/api/voice/call', { method: 'POST', headers: { 'content-type': 'application/sdp', ...headers }, body: OFFER });
  assert.equal((await offer({})).status, 401);
  const r = await offer({ 'x-nova-token': token });
  assert.deepEqual([r.status, r.headers.get('content-type'), await r.text(), r.headers.get('x-call-as')], [201, 'application/sdp', ANSWER, 'nubla'], 'the page hears who the call is with');
  const again = await offer({ 'x-nova-token': token });
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, /already on/);
  // asking for the other one hands the call over through ?switch=1: the call that is on goes, the new one is with Nova
  (h.calls.nova as any).talk = { with: 'nova' };
  const over = await fetch(M + '/api/voice/call?switch=1', { method: 'POST', headers: { 'content-type': 'application/sdp', 'x-nova-token': token }, body: OFFER });
  assert.deepEqual([over.status, over.headers.get('x-call-as'), await over.text()], [201, 'nova', ANSWER]);
  assert.deepEqual([sides.length, sides[0].side.closed], [2, true]);
  // his page says when its connection is up: the one who took over greets him then, whichever comes first
  assert.equal((await fetch(M + '/api/voice/call/joined', { method: 'POST' })).status, 401);
  assert.equal((await fetch(M + '/api/voice/call/joined', { method: 'POST', headers: { 'x-nova-token': token } })).status, 200);
  assert.deepEqual(spokenOn(sides[1].sent), []);
  emit({ type: 'session.started', session: { id: 'live_123' } });
  assert.deepEqual(spokenOn(sides[1].sent), ['Nova here. What are we working out?']);
  const st = await (await fetch(M + '/api/state', { headers: { 'x-nova-token': token } })).json();
  assert.equal(st.voice.call.live.via, 'dashboard');
  assert.equal((await fetch(M + '/api/voice/call/end', { method: 'POST', headers: { 'x-nova-token': token } })).status, 200);
  assert.equal(sides[1].sent.at(-1).type, 'session.close');
});

/** The dashboard's own scripts in a VM on a small document, with the microphone, the call's connection, the server and
 * the audio player as stand-ins. */
function callPage() {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const [id, tag] of [['callBtn', 'button'], ['autoRead', 'button'], ['micBtn', 'button'], ['msgs', 'div'], ['toasts', 'div']] as const) { const e = doc.createElement(tag); e.id = id; doc.body.append(e); }
  const bar = doc.createElement('div'); bar.id = 'callBar'; bar.hidden = true;
  for (const [cls, tag] of [['state', 'span'], ['time', 'span']] as const) { const e = doc.createElement(tag); e.className = cls; bar.append(e); }
  const mute = doc.createElement('button'); mute.dataset.act = 'mute'; bar.append(mute);
  doc.body.append(bar);
  // Home's sphere, and the line under it: a hint, the call's time and state, and its Mute and Hang up
  const sphere = doc.createElement('nova-sphere'); sphere.id = 'novaSphere'; doc.body.append(sphere);
  // Nubla's orb beside it: a button around the orb itself
  const orbBody = doc.createElement('button'); orbBody.id = 'nublaOrb';
  const orb = doc.createElement('nubla-orb'); orbBody.append(orb); doc.body.append(orbBody);
  const hero = doc.createElement('div'); hero.id = 'novaCall';
  const hint = doc.createElement('span'); hint.className = 'hint'; hero.append(hint);
  const live = doc.createElement('span'); live.className = 'live'; live.hidden = true; hero.append(live);
  for (const cls of ['time', 'state']) { const e = doc.createElement('span'); e.className = cls; live.append(e); }
  const acts = doc.createElement('span'); acts.className = 'acts'; acts.hidden = true; hero.append(acts);
  for (const act of ['mute', 'end']) { const b = doc.createElement('button'); b.dataset.act = act; b.append(doc.createElement('use')); acts.append(b); }
  doc.body.append(hero);
  const requests: { path: string; method: string; headers: any; body: any }[] = [];
  const world = { tracks: [] as { enabled: boolean; stopped: boolean }[], pcs: [] as any[], played: [] as { paused: boolean }[] };
  const storage = new Map<string, string>();
  const sandbox: Record<string, any> = {
    document: doc, console, performance, setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 0,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    fetch: async (path: string, o: any = {}) => { requests.push({ path, method: o.method ?? 'GET', headers: o.headers ?? {}, body: o.body }); return { ok: true, status: path === '/api/voice/call' ? 201 : 200, text: async () => ANSWER, json: async () => ({}), blob: async () => ({ size: 9, type: 'audio/mpeg' }) }; },
    URL: { createObjectURL: () => 'blob:sound', revokeObjectURL() {} },
    navigator: { mediaDevices: { getUserMedia: async () => { const t = { enabled: true, stopped: false, stop() { this.stopped = true; } }; world.tracks.push(t); return { getTracks: () => [t], getAudioTracks: () => [t] }; } } },
    RTCPeerConnection: class {
      added: any[] = []; channels: string[] = []; local: any = null; remote: any = null; closed = false; ontrack: any = null; onconnectionstatechange: any = null; connectionState = 'new';
      constructor() { world.pcs.push(this); }
      addTrack(t: any) { this.added.push(t); } createDataChannel(n: string) { this.channels.push(n); return {}; }
      async createOffer() { return { type: 'offer', sdp: OFFER }; } async setLocalDescription(d: any) { this.local = d; } async setRemoteDescription(d: any) { this.remote = d; } close() { this.closed = true; }
    },
    // the call plays its stream; a line read aloud is a sound of its own, kept to see whether it was stopped
    Audio: class { autoplay = false; srcObject: any = null; paused = false; onended: null | (() => void) = null; constructor(url?: string) { if (url) world.played.push(this); } async play() {} pause() { this.paused = true; } },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(`'use strict'; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() {} function linkChips() { return null; }`, sandbox);
  load('dock.js');
  const run = (code: string) => runInContext(code, sandbox);
  const voice = (o: object) => JSON.stringify({ provider: 'openai', ready: { speak: true, hear: true }, openai: { key: true, voice: 'marin', checked: null }, elevenlabs: { key: false }, call: { dailyMinutes: 60, usedMinutes: 0, live: null }, ...o });
  return { doc, bar, sphere, orb, orbBody, hero, requests, world, sandbox, run, voice };
}

test("the dashboard's Call button: on OpenAI with its key; it sends the page's offer with the token, plays the call, and hangs up", async () => {
  const { doc, bar, requests, world, sandbox, run, voice } = callPage();
  run(`S = { voice: ${voice({ openai: { key: false } })} }; renderCall()`);
  assert.equal(doc.getElementById('callBtn')!.hidden, true, 'no key, no Call button');
  run(`S = { voice: ${voice({ provider: 'elevenlabs' })} }; renderCall()`);
  assert.equal(doc.getElementById('callBtn')!.hidden, true, 'calls run on OpenAI only');
  run(`S = { voice: ${voice({})} }; renderCall()`);
  assert.equal(doc.getElementById('callBtn')!.hidden, false);
  await run('startCall()'); await settle();
  const pc = world.pcs[0];
  assert.deepEqual([pc.added.length, pc.channels, pc.local.sdp], [1, ['oai-events'], OFFER], 'its microphone, and the channel OpenAI expects');
  const sent = requests.find(r => r.path === '/api/voice/call')!;
  assert.deepEqual([sent.method, sent.headers['x-nova-token'], sent.headers['content-type'], sent.body], ['POST', 'dash-token', 'application/sdp', OFFER]);
  assert.deepEqual(JSON.parse(JSON.stringify(pc.remote)), { type: 'answer', sdp: ANSWER });
  assert.equal(bar.hidden, false);
  assert.equal(doc.getElementById('callBtn')!.getAttribute('aria-pressed'), 'true');
  run(`S = { voice: ${voice({ call: { dailyMinutes: 60, usedMinutes: 0, live: { via: 'dashboard', startedAt: 1, waiting: true } } })} }; renderCall()`);
  assert.equal(bar.querySelector('.state')!.textContent, 'Nova is working on it');
  run('muteCall()');
  assert.deepEqual([world.tracks[0].enabled, bar.querySelector('.state')!.textContent], [false, 'Muted']);
  run('endCall()'); await settle();
  assert.deepEqual([pc.closed, world.tracks[0].stopped, bar.hidden], [true, true, true]);
  assert.equal(requests.at(-1)!.path, '/api/voice/call/end');
  // a page that can't reach the microphone says so, and starts nothing
  sandbox.navigator.mediaDevices.getUserMedia = async () => { throw new Error('Permission denied'); };
  await run('startCall()'); await settle();
  assert.deepEqual([world.pcs.length, bar.hidden], [1, true]);
  assert.match(doc.getElementById('toasts')!.textContent, /Couldn't start the call.*Permission denied/);
});

test("during a call the dashboard reads nothing aloud by itself: the call speaks Nova's replies, so none is heard twice or reaches its microphone; reading picks up after", async () => {
  const { requests, world, run, voice } = callPage();
  const line = (id: number, who = 'nova', more: object = {}) => ({ id, at: 1, who, text: `Line ${id}.`, kind: who === 'nova' ? 'reply' : null, choices: null, ...more });
  run(`S = { voice: ${voice({})}, nova: { thinking: false }, chat: [${JSON.stringify(line(7))}], approvals: [], objectives: [], jobs: [], readyToMerge: [], drafts: [] }; prev = S; notice()`);
  run('toggleAutoRead()');
  const step = (...chat: object[]) => run(`prev = S; S = { ...S, chat: [...S.chat, ...${JSON.stringify(chat)}] }; notice()`);
  const read = () => requests.filter(r => r.path.startsWith('/api/voice/chat/')).map(r => Number(r.path.split('/').pop()));
  // before the call: a reply is read, and the next one waits its turn
  step(line(8)); await settle();
  step(line(9)); await settle();
  assert.deepEqual(read(), [8]);
  // the call starts: the line being read stops, and the one waiting is dropped
  await run('startCall()'); await settle();
  assert.equal(world.played[0].paused, true, 'the line being read stops');
  // on the call, Nova's reply and a line saying work waits for his OK are the call's to speak, not the page's
  step(line(10), line(11, 'system', { kind: 'wait', objective_id: 14 })); await settle();
  assert.deepEqual(read(), [8], 'nothing read aloud during the call');
  // after it, reading picks up with the next new line, not one from before or during the call
  run('endCall()'); await settle();
  step(line(12)); await settle();
  assert.deepEqual(read(), [8, 12]);
});

test("Home's sphere and Nubla's orb carry the call: a tap on one is for that one, a call or its chat; the call, its state and its voices are on the one it is with, and go over with it; under them the time and the state, with Mute and Hang up", async () => {
  const { doc, sphere, orb, orbBody, hero, requests, world, sandbox, run, voice } = callPage();
  const q = (s: string) => hero.querySelector(s)!;
  let chats = 0;
  sandbox.openDock = () => { chats++; };
  // the page's sound meter: every voice at a level of 0.11, which reads as half loud
  const sound = { closed: 0 };
  sandbox.AudioContext = class {
    destination = {};
    resume() { return Promise.resolve(); } close() { sound.closed++; return Promise.resolve(); }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createAnalyser() { return { fftSize: 0, connect() {}, getFloatTimeDomainData(b: Float32Array) { b.fill(0.11); } }; }
    createMediaStreamSource() { return { connect() {} }; }
  };
  const marks = (e: any) => [e.getAttribute('data-call'), e.getAttribute('data-lit'), e.getAttribute('data-busy')];
  // before calls are set up, a tap opens the chat
  run(`S = { voice: ${voice({ openai: { key: false } })}, nova: { thinking: false }, talk: { with: 'nubla', turn: null } }; renderCall()`);
  assert.deepEqual([q('.hint').textContent, sphere.getAttribute('aria-label'), orbBody.getAttribute('aria-label')], ['Tap to chat · drag to spin', 'Open the chat with Nova', 'Open the chat with Nubla']);
  await run("tapBody('nubla')"); await settle();
  assert.deepEqual([chats, requests.filter(r => r.path === '/api/voice/call').length], [1, 0]);
  // with OpenAI's key a tap calls Nubla, whom he talks with: Nubla's orb is lit, and breathes while Nubla thinks
  run(`S = { voice: ${voice({})}, nova: { thinking: true }, talk: { with: 'nubla', turn: 'nubla' } }; renderCall()`);
  assert.deepEqual([q('.hint').textContent, sphere.getAttribute('aria-label'), orbBody.getAttribute('aria-label')], ['Tap Nova or Nubla to call · drag to spin', 'Call Nova', 'Call Nubla']);
  assert.deepEqual([marks(orb), marks(sphere)], [[null, '', ''], [null, null, null]], "Nubla's turn: the orb breathes, not the sphere");
  run("tapBody('nubla')");
  assert.deepEqual([q('.hint').textContent, orb.dataset.call, sphere.getAttribute('data-call'), sphere.getAttribute('aria-label')], ['Calling…', 'calling', null, 'Calling Nubla'], 'calling, before the call is up');
  run("tapBody('nubla')");
  await settle();
  assert.deepEqual([requests.filter(r => r.path === '/api/voice/call').length, world.tracks.length, chats], [1, 1, 1], 'a second tap while it calls starts nothing more');
  // on the call: the time, the state, Mute and Hang up under them, and the call on Nubla's orb
  assert.deepEqual([q('.hint').hidden, q('.live').hidden, q('.acts').hidden], [true, false, false]);
  assert.deepEqual([q('.state').textContent, q('.time').textContent, orb.dataset.call, sphere.getAttribute('data-call'), orbBody.getAttribute('aria-label'), sphere.getAttribute('aria-label')], ['Listening', '0:00', 'live', null, 'On a call with Nubla', 'Hand the call to Nova']);
  // a tap on the one the call is with changes nothing: the buttons under them do
  await run("tapBody('nubla')"); await settle();
  assert.deepEqual([requests.some(r => r.path === '/api/voice/call/end'), orb.dataset.call], [false, 'live']);
  // the orb's light follows the voices: Owner's from his microphone, Nubla's once the call's sound comes; the sphere's doesn't
  world.pcs[0].ontrack({ streams: [{}] });
  const lv = orb.level();
  assert.ok(Math.abs(lv.you - 0.5) < 1e-6 && Math.abs(lv.nova - 0.5) < 1e-6, JSON.stringify(lv));
  assert.equal(sphere.level, null);
  // working on what he asked
  run(`S = { ...S, voice: ${voice({ call: { dailyMinutes: 60, usedMinutes: 0, live: { via: 'dashboard', startedAt: 1, waiting: true } } })} }; renderCall()`);
  assert.deepEqual([q('.state').textContent, orb.dataset.call], ['Nova is working on it', 'waiting']);
  // muted: its button shows it, with its own icon, and the dock's bar says the same
  run('muteCall()');
  const mute = q('[data-act="mute"]');
  assert.deepEqual([world.tracks[0].enabled, orb.dataset.call, hero.dataset.state, q('.state').textContent], [false, 'muted', 'muted', 'Muted']);
  assert.deepEqual([mute.getAttribute('aria-pressed'), mute.title, mute.querySelector('use')!.getAttribute('href')], ['true', 'Unmute', '#i-mic-off']);
  assert.equal(doc.getElementById('callBar')!.querySelector('.state')!.textContent, 'Muted');
  run('muteCall()');
  assert.deepEqual([world.tracks[0].enabled, mute.querySelector('use')!.getAttribute('href')], [true, '#i-mic']);
  // he asked for Nova and the call went over: Nova's sphere is lit and has the call and its voices, and Nova's turn makes it breathe
  run(`S = { ...S, voice: ${voice({ call: { dailyMinutes: 60, usedMinutes: 0, live: { via: 'dashboard', startedAt: 1, waiting: false, as: 'nova' } } })}, talk: { with: 'nova', turn: 'nova' } }; call.as = 'nova'; renderCall()`);
  assert.deepEqual([marks(sphere), marks(orb), sphere.getAttribute('aria-label'), orbBody.getAttribute('aria-label')], [['live', '', ''], [null, null, null], 'On a call with Nova', 'Hand the call to Nubla']);
  assert.ok(sphere.level === run('call.meter.levels') && orb.level === null, 'the voices go over with the call');
  // hung up: a tap calls Nova again, the meter is closed and the light let go
  run('endCall()'); await settle();
  assert.equal(requests.at(-1)!.path, '/api/voice/call/end');
  assert.deepEqual([q('.hint').hidden, q('.hint').textContent, q('.live').hidden, q('.acts').hidden, sphere.getAttribute('data-call'), sphere.level, orb.level, sound.closed], [false, 'Tap Nova or Nubla to call · drag to spin', true, true, null, null, null, 1]);
  // a call that can't start leaves them as they were, and closes its meter; while it tries, Nova's sphere shows it calling
  sandbox.navigator.mediaDevices.getUserMedia = async () => { throw new Error('Permission denied'); };
  run("tapBody('nova')");
  assert.deepEqual([sphere.dataset.call, orb.getAttribute('data-call'), sphere.getAttribute('aria-label')], ['calling', null, 'Calling Nova'], 'calling Nova, whom he talks with');
  await settle();
  assert.deepEqual([q('.hint').textContent, sphere.getAttribute('data-call'), orb.getAttribute('data-call'), sound.closed], ['Tap Nova or Nubla to call · drag to spin', null, null, 2]);
  // a Nova from before turns were told: any thinking makes the sphere breathe
  run(`S = { voice: ${voice({})}, nova: { thinking: true } }; renderCall()`);
  assert.deepEqual([sphere.getAttribute('data-busy'), orb.getAttribute('data-busy'), orb.getAttribute('data-lit')], ['', null, '']);
  // the page wires them so: the sphere's own tap (never the click a drag ends with), the orb's click, and the buttons under them as the dock bar's
  const boot = readFileSync(new URL('../web/app/boot.js', import.meta.url), 'utf8');
  assert.match(boot, /\$\('novaSphere'\)\.addEventListener\('tap', \(\) => void tapBody\('nova'\)\);/);
  assert.match(boot, /\$\('nublaOrb'\)\.onclick = \(\) => void tapBody\('nubla'\);/);
  assert.match(boot, /\$\('novaCall'\)\.onclick = callActs;/);
});

test("a call is with whoever Owner talks with, in that one's voice; asking for the other hands the call over, the old session ending only once the new one has started", async () => {
  const { h, opened, sides, emit, asks } = setup({ openaiVoice: 'cedar', nublaVoice: 'sage' });
  const talk = { with: 'nubla' as 'nubla' | 'nova' };
  (h.calls.nova as any).talk = talk;
  await h.calls.start(OFFER, 'dashboard');
  // OpenAI last said 25 s; the call has been on for 40
  emit({ type: 'session.usage.updated', usage: { seconds: 25 } });
  (h.calls as any).live.startedAt -= 40_000;
  // he asked Nubla for Nova: the call he is on says nothing more while it goes over
  await h.calls.nova!.hear('Plan the export with me.', { via: 'call' });
  talk.with = 'nova';
  h.store.say('nova', 'Getting Nova.', {}, 'reply', undefined, 'nubla');
  h.store.say('nova', "Nova here. Let's look at the export.");
  assert.deepEqual(spokenOn(sides[0].sent), [], 'nothing more on the call that is handing over');
  // a second call without the hand-over is refused, as before
  await assert.rejects(h.calls.start(OFFER, 'dashboard'), /already on/);
  // a new session that fails to start leaves him on the call he is on
  const fine = h.calls.fetch;
  h.calls.fetch = (async () => Response.json({ error: { message: 'Busy.' } }, { status: 503 })) as any;
  await assert.rejects(h.calls.start(OFFER, 'dashboard', { switching: true }), /OpenAI didn't start the call \(503\)/);
  assert.deepEqual([h.voice.state().call.live?.as, sides[0].side.closed, sides.length], ['nubla', false, 1], 'still on the call with Nubla');
  h.calls.fetch = fine;
  assert.deepEqual(await h.calls.start(OFFER, 'dashboard', { switching: true }), { answer: ANSWER, as: 'nova' });
  const body = JSON.parse(opened.at(-1)!.init.body);
  assert.equal(body.session.audio.output.voice, 'cedar', "Nova's voice");
  assert.match(body.session.instructions, /^You are Nova, Owner's CTO, on a live call with them/);
  assert.match(body.session.instructions, /\n\nOwner just said on this call, before it came over to you: "Plan the export with me\."\. If your own turn is working on it, its answer comes to you: tell them in a few words that you're on it\.\n\nStatus now/, 'it picks up from what he last said there');
  assert.doesNotMatch(JSON.parse(opened[0].init.body).session.instructions, /He just said/, 'a call that starts has nothing to pick up from');
  assert.equal(sides[0].sent.filter(e => e.type === 'session.close').length, 1, 'the old session is closed');
  assert.equal(sides[0].side.closed, true);
  assert.equal(sides[1].sent.length, 0, 'nothing is sent before the new side channel is open');
  emit({ type: 'session.started', session: { id: 'live_123' } });
  h.store.say('nova', 'The export streams its rows.');
  assert.deepEqual(spokenOn(sides[1].sent), [], 'nor before his page can hear it, a line that comes meanwhile included');
  h.calls.joined();
  h.calls.joined();
  emit({ type: 'session.started', session: { id: 'live_123' } });
  assert.deepEqual(spokenOn(sides[1].sent), ["Nova here. Let's look at the export.", 'The export streams its rows.'], "Nova says first, in its own voice and once, what it said while the call went over; Nubla's line from then is left unsaid");
  assert.equal(h.voice.state().call.live?.as, 'nova');
  assert.ok(Number(h.store.get<{ value: string }>("SELECT value FROM kv WHERE key LIKE 'call-seconds:%'")!.value) >= 40, "the old session's minutes are counted");
  const said = h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'call' ORDER BY id").map(e => e.text);
  assert.deepEqual(said.slice(-2), ['the call ended after 0 min 40 s: the call went over to Nova', 'the call went over to Nova'], 'the old one ends as it goes over, and the new one starts');
  // on Nova's call, Nova's lines are its own words, and Nubla's are said as Nubla's
  h.store.say('nova', 'Stream the rows.');
  h.store.say('nova', 'Still on the export.', {}, 'reply', undefined, 'nubla');
  assert.deepEqual(spokenOn(sides[1].sent).slice(2), ['Stream the rows.', 'Nubla says: Still on the export.']);
  // he said "back to Nubla", and Nova's model passes it on too: Nova is told Nubla is coming
  talk.with = 'nubla';
  asks('back to Nubla', 'call_9');
  assert.equal(sides[1].sent.filter(e => e.type === 'response.item.create').at(-1)!.item.output, 'Nubla is coming onto the call now, in its own voice: say nothing more.');
});

test("on a call, asking for Nova or for Nubla again switches as soon as the call has heard him say it, whether or not its model passes it on, and only once", async () => {
  const { h, heard, sides, emit, asks } = setup();
  h.calls.pauseMs = 40;
  const talk = { with: 'nubla' as 'nubla' | 'nova' }, nova = h.calls.nova as any, hear = nova.hear;
  nova.talk = talk;
  nova.hear = async (text: string, o: any) => { talk.with = wantsToTalkTo(text) ?? talk.with; return hear(text, o); };
  await h.calls.start(OFFER, 'dashboard');
  const says = (...words: string[]) => { for (const delta of words) emit({ type: 'session.input_transcript.delta', delta, start_ms: 0, end_ms: 200 }); };
  const pause = () => new Promise(r => setTimeout(r, 120));
  // his line, a few words at a time as the call hears it: nothing until he pauses
  says('Nubla,', ' get', ' Nova,');
  await new Promise(r => setTimeout(r, 15));
  says(' please');
  assert.equal(heard.length, 0, 'not before he has finished');
  await pause();
  assert.deepEqual([heard, talk.with], [[{ text: 'Nubla, get Nova, please', via: 'call' }], 'nova']);
  // the call's model passing it on too switches nothing twice: the call is told Nova is coming
  asks('get Nova please', 'call_2');
  assert.equal(heard.length, 1, 'heard once');
  const told = () => sides[0].sent.filter(e => e.type === 'response.item.create').at(-1).item.output;
  assert.equal(told(), 'Nova is coming onto the call now, in its own voice: say nothing more.');
  assert.equal(h.voice.state().call.live?.waiting, false, 'nothing waits for an answer');
  // anything else he says is the model's to pass on, not read from what the call heard; each line is read on its own
  says('What', ' is', ' running', ' on', ' orbit?');
  await pause();
  assert.equal(heard.length, 1);
  says('Back', ' to', ' Nubla.');
  await pause();
  assert.deepEqual([heard.length, heard.at(-1)!.text, talk.with], [2, 'Back to Nubla.', 'nubla']);
  // asking on Nubla's own call for Nubla: nothing is coming, so the call carries on
  asks('back to Nubla', 'call_3');
  assert.deepEqual([heard.length, told()], [2, 'You are Nubla, already on the call with them: carry on.']);
  // and when only the model passes it on, that switches too
  asks('get Nova', 'call_4');
  assert.deepEqual([heard.length, heard.at(-1)!.text, talk.with, told()], [3, 'get Nova', 'nova', 'Nova is coming onto the call now, in its own voice: say nothing more.']);
  // a line still in the air when the call ends switches nothing
  says('Noobla,', ' back', ' to', ' Nubla');
  h.calls.end();
  emit({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 20 } });
  await pause();
  assert.deepEqual([heard.length, talk.with], [3, 'nova']);
});

test("on a call with Nova, asking for Nubla again in his own words switches back as the call hears it, however the transcript spells Nubla", async () => {
  const { h, heard, emit } = setup();
  h.calls.pauseMs = 40;
  const talk = { with: 'nova' as 'nubla' | 'nova' }, nova = h.calls.nova as any, hear = nova.hear;
  nova.talk = talk;
  nova.hear = async (text: string, o: any) => { talk.with = wantsToTalkTo(text) ?? talk.with; return hear(text, o); };
  await h.calls.start(OFFER, 'dashboard');
  const pause = () => new Promise(r => setTimeout(r, 120));
  for (const line of ['Can you get me Nabula back?', 'Back to Nubula, please.', 'Can I talk to Nubla?', 'Nova, get me Nubla.', 'Nubla, come back.']) {
    talk.with = 'nova';
    for (const delta of line.split(/(?= )/)) emit({ type: 'session.input_transcript.delta', delta, start_ms: 0, end_ms: 200 });
    await pause();
    assert.deepEqual([heard.at(-1)?.text, heard.at(-1)?.via, talk.with], [line, 'call', 'nubla'], line);
  }
});

test('each call is told to hand on his asking for the other one, in any words, as the very words that switch it: "get Nova", or "back to Nubla"', async () => {
  for (const [w, words] of [['nubla', 'get Nova'], ['nova', 'back to Nubla']] as const) {
    const { h, opened } = setup();
    (h.calls.nova as any).talk = { with: w };
    await h.calls.start(OFFER, 'dashboard');
    assert.match(JSON.parse(opened[0].init.body).session.instructions, new RegExp(`in any words \\(.*\\), say in a word .* and call ask_nova with exactly "${words}"`), w);
    assert.equal(wantsToTalkTo(words), w === 'nubla' ? 'nova' : 'nubla', `and "${words}" switches it`);
  }
});

test("a tap on Nova's sphere is for Nova, and on Nubla's orb for Nubla: the switch is said in his chat first, then the call; on a call, a tap on the other one takes the call over; a switch that fails starts nothing", async () => {
  const { sphere, orbBody, requests, run, voice, sandbox } = callPage();
  // Nova's server, as it answers: "get Nova" and "back to Nubla" switch who he talks with, and a call is with that one
  let talk = 'nubla', refuse = false;
  sandbox.fetch = async (path: string, o: any = {}) => {
    requests.push({ path, method: o.method ?? 'GET', headers: o.headers ?? {}, body: o.body });
    if (path === '/api/say') {
      if (refuse) return { ok: false, status: 500, statusText: 'x', json: async () => ({ error: 'Nova is restarting.' }) };
      talk = JSON.parse(o.body).text === 'get Nova' ? 'nova' : 'nubla';
    }
    return { ok: true, status: path.startsWith('/api/voice/call') ? 201 : 200, headers: { get: (k: string) => (k === 'x-call-as' ? talk : null) }, text: async () => ANSWER, json: async () => ({}) };
  };
  sandbox.refreshed = () => run(`S.talk = { with: '${talk}', turn: null }; renderCall()`);
  run(`refresh = async () => refreshed(); S = { voice: ${voice({ call: { dailyMinutes: 60, usedMinutes: 0, live: { via: 'dashboard', startedAt: 1, waiting: false } } })}, talk: { with: 'nubla', turn: null } }; renderCall()`);
  const said = () => requests.filter(r => r.path === '/api/say' || r.path.startsWith('/api/voice/call')).map(r => (r.path === '/api/say' ? `say: ${JSON.parse(r.body).text}` : r.path));
  // off a call, with Nubla: a tap on Nova's sphere asks for Nova first, then calls Nova
  await run("tapBody('nova')"); for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(said(), ['say: get Nova', '/api/voice/call']);
  assert.deepEqual([run('call.as'), sphere.getAttribute('aria-label'), orbBody.getAttribute('aria-label')], ['nova', 'On a call with Nova', 'Hand the call to Nubla']);
  // on Nova's call: a tap on Nova's sphere does nothing; one on Nubla's orb asks for Nubla, and the call goes over
  await run("tapBody('nova')"); await settle();
  assert.equal(said().length, 2);
  await run("tapBody('nubla')"); for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(said().slice(2), ['say: back to Nubla', '/api/voice/call?switch=1']);
  assert.equal(run('call.as'), 'nubla');
  // a switch that fails says so and moves nothing
  refuse = true;
  await run("tapBody('nova')"); for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual([said().slice(4), run('call.as')], [['say: get Nova'], 'nubla']);
  assert.match(run("document.getElementById('toasts').textContent"), /Couldn't switch.*Nova is restarting\./);
  refuse = false;
  // off a call again, with Nubla already: a tap on Nubla's orb just calls
  run('endCall()'); await settle();
  await run("tapBody('nubla')"); for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(said().slice(5), ['/api/voice/call/end', '/api/voice/call']);
  // and off a call, a switch that fails calls no one
  run('endCall()'); await settle();
  refuse = true;
  await run("tapBody('nova')"); for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(said().slice(7), ['/api/voice/call/end', 'say: get Nova']);
  assert.equal(run('call'), null);
});

test("on a call, asking for the other one hands the call over: a new session in their voice, his microphone kept, and the call bar saying who", async () => {
  const { doc, requests, world, sandbox, run, voice } = callPage();
  const who = doc.createElement('b'); doc.getElementById('callBar')!.prepend(who);
  run(`S = { voice: ${voice({})}, talk: { with: 'nubla', turn: null } }; renderCall()`);
  assert.equal(doc.getElementById('callBtn')!.title, 'Call Nubla', 'he calls Nubla first');
  await run('startCall()'); await settle();
  assert.equal(run('call.as'), 'nubla');
  assert.equal(who.textContent, 'Call with Nubla');
  const joined = () => requests.filter(r => r.path === '/api/voice/call/joined').map(r => [r.method, r.headers['x-nova-token']]);
  world.pcs[0].connectionState = 'connected'; world.pcs[0].onconnectionstatechange?.(); await settle();
  assert.deepEqual(joined(), [['POST', 'dash-token']], "Nova's server hears when the call can be heard");
  const first = world.pcs[0], mics = world.tracks.length;
  // he asked Nubla for Nova on the call: the server answers that the call is with Nova now
  sandbox.fetch = async (path: string, o: any = {}) => { requests.push({ path, method: o.method ?? 'GET', headers: o.headers ?? {}, body: o.body }); return { ok: true, status: 201, headers: { get: (k: string) => (k === 'x-call-as' ? 'nova' : null) }, text: async () => ANSWER, json: async () => ({}) }; };
  run(`S.talk = { with: 'nova', turn: null }; S.voice.call = { live: { as: 'nubla', waiting: false } }; renderCall()`);
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(requests.at(-1)!.path, '/api/voice/call?switch=1');
  assert.equal(world.pcs.length, 2, 'a new connection');
  assert.ok(first.closed, 'the old one closed, once the new one answered');
  assert.deepEqual([world.tracks.length, world.tracks.some(t => t.stopped)], [mics, false], 'his microphone kept: no new one asked for, none stopped');
  assert.equal(run('call.as'), 'nova');
  assert.ok(run('call.pc') === world.pcs[1]);
  assert.equal(who.textContent, 'Call with Nova');
  world.pcs[1].connectionState = 'connected'; world.pcs[1].onconnectionstatechange?.(); await settle();
  assert.equal(joined().length, 2, "and when the new connection is up: Nova's greeting waits for it");
  // and the call is still on: the old connection closing doesn't end it
  first.connectionState = 'closed'; first.onconnectionstatechange?.();
  assert.ok(run('!!call'));
  // a hand-over that can't happen (here the day's minutes ran out) leaves the call as it is and says so once: it isn't
  // tried again on every redraw, only when he asks again
  let refuse = true;
  sandbox.fetch = async (path: string, o: any = {}) => {
    requests.push({ path, method: o.method ?? 'GET', headers: o.headers ?? {}, body: o.body });
    if (refuse) return { ok: false, status: 409, statusText: 'Conflict', headers: { get: () => null }, text: async () => '', json: async () => ({ error: "Today's 60 call minutes are used up." }) };
    return { ok: true, status: 201, headers: { get: (k: string) => (k === 'x-call-as' ? 'nubla' : null) }, text: async () => ANSWER, json: async () => ({}) };
  };
  const asked = () => requests.filter(r => r.path === '/api/voice/call?switch=1').length, toasts = doc.getElementById('toasts')!;
  run(`S.talk = { with: 'nubla', turn: null }; renderCall()`);
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(asked(), 2);
  assert.deepEqual([run('call.as'), run('call.pc') === world.pcs[1], world.pcs[2].closed, run('!!call')], ['nova', true, true, true], 'the call stays with Nova; the connection tried is closed');
  assert.deepEqual([toasts.children.length, toasts.textContent], [1, "Couldn't hand the call over to NublaToday's 60 call minutes are used up."]);
  run('renderCall(); renderCall(); renderCall()');
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual([asked(), toasts.children.length], [2, 1], 'not tried again on every redraw');
  refuse = false;
  run(`S.talk = { with: 'nova', turn: null }; renderCall()`);
  run(`S.talk = { with: 'nubla', turn: null }; renderCall()`);
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual([asked(), run('call.as'), who.textContent], [3, 'nubla', 'Call with Nubla'], 'he asked again: it went over');
});
