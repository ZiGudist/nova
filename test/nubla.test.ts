// Nubla and Nova: Owner talks with Nubla, his secretary, first and all the time (the quick turns), and with Nova, his CTO,
// for designs and decisions (the full turns), in one conversation and one memory. "Get Nova" brings Nova to him, and his
// lines go to Nova until he says "back to Nubla" or goes quiet for a while; Nubla can bring Nova by its own words too.
// Each line of theirs says who said it, and each is read aloud in its own voice.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fillOwner } from '../src/owner.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-nubla-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova, SUMMONED_MS, wantsToTalkTo } = await import('../src/nova.ts');
const { nublaVoiceOf } = await import('../src/voice.ts');
const { phoneState } = await import('../src/phone.ts');
const { stepLabel } = await import('../src/steps.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type RunOutcome = import('../src/runtime.ts').RunOutcome;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
function setup(voice: Record<string, unknown> = {}) {
  process.env.NOVA_HOME = mkdtempSync(join(tmpdir(), 'nova-nubla-'));
  const h = new Harness(parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {}, voice }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  const runs: RunSpec[] = [];
  let answer: (spec: RunSpec) => Promise<Partial<RunOutcome>> | Partial<RunOutcome> = spec => ({ text: spec.effort === 'low' ? 'Sure.' : 'Decided.' });
  nova.runAgent = async spec => {
    runs.push(spec);
    const o = await answer(spec);
    return { sessionId: spec.fork ? 'copy' : 's1', text: '', structured: null, isError: false, usageLimited: false, costUsd: 0, lastUuid: `u${runs.length}`, contextTokens: 9000, ...o };
  };
  const last = () => h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' ORDER BY id DESC LIMIT 1");
  return { h, nova, runs, last, answer: (f: typeof answer) => { answer = f; } };
}
const settle = async (nova: { thinking: boolean }) => { for (let i = 0; i < 300 && nova.thinking; i++) await sleep(10); };
const tool = (spec: RunSpec, name: string, a: object) => spec.tools!.find(t => t.name === name)!.handler(a as any, {}) as Promise<{ content: { text: string }[] }>;

test('who he asks to talk with: "get Nova" and its kin bring Nova, "back to Nubla" Nubla again, and anything else is neither', () => {
  for (const w of ['get Nova', 'Get Nova!', 'Nubla, get Nova please', 'call nova', 'bring in Nova', 'summon Nova', 'can I talk to Nova?', 'let me speak with Nova', "I'd like to talk to Nova", 'Hey Nubla, can I speak to Nova now?']) assert.equal(wantsToTalkTo(w), 'nova', w);
  for (const w of ['back to Nubla', 'Back to Nubla.', 'Nubla', 'switch to Nubla', 'talk to Nubla', 'Nova, back to Nubla please', 'get Nubla']) assert.equal(wantsToTalkTo(w), 'nubla', w);
  // the name as a transcript of his voice on a call may spell it, and a "for me" at the end
  for (const w of ['Noobla, get Nova for me', 'Nebula, get Nova, please', 'nobla call nova']) assert.equal(wantsToTalkTo(w), 'nova', w);
  for (const w of ['back to Nebula', 'Noobla.', 'go back to nobula']) assert.equal(wantsToTalkTo(w), 'nubla', w);
  // the same words ask for either one: what brings Nova brings Nubla back
  for (const w of ['Get me Nubla', 'Get me Nubla back, please.', 'Can I talk to Nubla?', 'Can I go back to Nubla?', "I'd like to talk to Nubla again", 'bring Nubla back', 'bring back Nubla', 'switch me back to Nubla', 'take me back to Nubla', 'Nova, get me Nubla.', 'hand me back to Nubla', 'give me Nubla', 'I want Nubla', 'Can I have Nubla back?', 'Nubla, come back', 'Nubla please']) assert.equal(wantsToTalkTo(w), 'nubla', w);
  for (const w of ['back to Nova', 'bring Nova back', 'give me Nova', 'hand me over to Nova', 'switch me to Nova', 'Nova, come back']) assert.equal(wantsToTalkTo(w), 'nova', w);
  // and Nubla as a call's transcript of his voice has spelled it
  for (const w of ['Back to Nabula.', 'Back to Nubula', 'Okay Nova, can you get Nabula back?', 'Newbla', 'Nabula please']) assert.equal(wantsToTalkTo(w), 'nubla', w);
  for (const w of ['tell Nova to fix the export', 'get Nova on the export', 'what did Nova decide?', 'nova', 'how is Nubla doing', 'go']) assert.equal(wantsToTalkTo(w), null, w);
  // Nova's name only starts what he says, as may "I want Nova" or "get Nova on" cut off by a pause; words that ask for
  // something else are not a switch
  for (const w of ['Nova please', 'Nova, please check the PR', 'I want Nova', 'can I get Nova', 'get Nova on', 'put Nova', 'back to the export', 'get me the logs', 'bring back the old design', 'Can I talk to you about Nubla?', 'Nubla is a woman', 'I want Nova to fix it', 'get Nubla to check the PR', 'talk to Nubla about the release', 'noble']) assert.equal(wantsToTalkTo(w), null, w);
});

test('"get Nova" brings Nova at once, in code: his next lines go to Nova\'s full turns, until "back to Nubla" hands him back to Nubla', async () => {
  const { h, nova, runs, last } = setup();
  assert.deepEqual(nova.talk, { with: 'nubla', turn: null }, 'Nubla answers him first');
  assert.equal(await nova.hear('get Nova'), 'Nova here. What are we working out?');
  assert.equal(runs.length, 0, 'no model needed to switch');
  assert.deepEqual([last().text, last().persona], ['Nova here. What are we working out?', null], "Nova's own line");
  assert.deepEqual(nova.talk, { with: 'nova', turn: null });
  assert.equal(await nova.hear('get Nova'), "I'm here.", 'asked again, Nova is already there');
  let seen: unknown = null;
  await nova.hear('How should the export work?');
  for (let i = 0; i < 100 && !runs.length; i++) await sleep(5);
  seen = nova.talk;
  await settle(nova);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].effort, undefined, "a full turn, Nova's");
  assert.match(runs[0].prompt, /^\[full turn\] Owner summoned you: they are talking with you, Nova, directly\.\n\n/);
  assert.deepEqual(seen, { with: 'nova', turn: 'nova' }, "while it works the state says it is Nova's turn");
  assert.deepEqual([last().text, last().persona], ['Decided.', null]);
  // back to Nubla: Nubla's line, and his next line gets Nubla's quick turn
  assert.equal(await nova.hear('back to Nubla'), 'Nubla here again. Say "get Nova" whenever you need Nova.');
  assert.deepEqual([last().persona, nova.talk.with], ['nubla', 'nubla']);
  await nova.hear('thanks');
  for (let i = 0; i < 100 && runs.length < 2; i++) await sleep(5);
  assert.deepEqual(nova.talk, { with: 'nubla', turn: 'nubla' }, "while it works the state says it is Nubla's turn");
  await settle(nova);
  assert.deepEqual([runs.length, runs[1].effort], [2, 'low']);
  assert.deepEqual([last().text, last().persona], ['Sure.', 'nubla'], "a quick turn's reply is Nubla's");
  assert.equal(h.store.all("SELECT 1 FROM chat WHERE who = 'ziad'").length, 5, 'each of his lines is in the chat as he said it');
});

test("Nubla brings Nova by Owner's own words: summon_nova hands his message to Nova and keeps Nova with him", async () => {
  const { nova, runs, last, answer } = setup();
  const told: string[] = [];
  answer(async spec => {
    if (spec.effort === 'low') { told.push((await tool(spec, 'summon_nova', { note: 'he wants to decide the export format' })).content[0].text); return { text: "I'm getting Nova." }; }
    told.push((await tool(spec, 'summon_nova', { note: 'again' })).content[0].text);
    return { text: 'Nova here: CSV, streamed.' };
  });
  await nova.hear('I need Nova for the export format');
  await settle(nova);
  assert.equal(runs.length, 2, "Nubla's quick turn, then Nova's full turn on the same message");
  assert.match(told[0], /^Nova is coming in: it takes Owner's message right after this one/);
  assert.match(told[1], /^You're Nova, with Owner already/, 'Nova has no one to summon');
  assert.match(runs[1].prompt, /^\[full turn\] Owner summoned you: they are talking with you, Nova, directly\. Your quick turn handed Owner's message to you: he wants to decide the export format\n\n/);
  assert.match(runs[1].prompt, /Owner: I need Nova for the export format$/);
  assert.deepEqual([last().text, last().persona, nova.talk.with], ['Nova here: CSV, streamed.', null, 'nova']);
  answer(() => ({ text: 'Agreed.' }));
  await nova.hear('and the file name?');
  await settle(nova);
  assert.equal(runs[2].effort, undefined, 'his next line is for Nova too');
});

test('Nova stays with him a quarter of an hour after his last line to it, then Nubla answers him again', async () => {
  const { h, nova, runs } = setup();
  await nova.hear('get Nova');
  h.store.setKv('nova-summoned-at', String(Date.now() - SUMMONED_MS + 60_000));
  await nova.hear('one more thing');
  await settle(nova);
  assert.equal(runs.at(-1)!.effort, undefined, 'within the quarter hour: Nova');
  assert.ok(Date.now() - Number(h.store.getKv('nova-summoned-at')) < 1000, 'and his line keeps Nova a while longer');
  h.store.setKv('nova-summoned-at', String(Date.now() - SUMMONED_MS - 1000));
  assert.equal(nova.talk.with, 'nubla');
  await nova.hear('hello again');
  await settle(nova);
  assert.equal(runs.at(-1)!.effort, 'low', 'after it: Nubla');
});

test('a line to Nova while Nova works waits for Nova: no quick reply from Nubla cuts in', async () => {
  const { h, nova, runs, last, answer } = setup();
  await nova.hear('hi');
  await settle(nova);
  await nova.hear('get Nova');
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  answer(async spec => { if (runs.length === 2) await held; return { text: spec.effort === 'low' ? 'Sure.' : `Nova on: ${spec.prompt.split('Owner: ').at(-1)}` }; });
  await nova.hear('design the export with me');
  for (let i = 0; i < 100 && runs.length < 2; i++) await sleep(5);
  await nova.hear('and keep it small');
  await sleep(50);
  assert.equal(runs.length, 2, 'no copy answers beside it');
  assert.equal(h.store.all("SELECT 1 FROM chat WHERE text LIKE 'Nova is in a full turn%'").length, 0);
  release();
  await settle(nova);
  assert.equal(runs.length, 3);
  assert.equal(runs[2].effort, undefined);
  assert.equal(last().text, 'Nova on: and keep it small');
});

test('who said each line: a quick turn and a quick reply beside a full turn are Nubla\'s, a full turn Nova\'s, and plain code answers for whoever he talks with', async () => {
  const { h, nova, last, answer } = setup();
  await nova.hear('status');
  assert.equal(last().persona, 'nubla', "a quick command's answer, while he talks with Nubla");
  h.mail.send({ from: 'demo/lead.personal', to: 'nova', kind: 'question', subject: 'Which format?', body: 'b' });
  await sleep(20);
  await settle(nova);
  assert.deepEqual([last().text, last().persona], ['Decided.', null], "a mail turn is Nova's");
  await nova.hear('get Nova');
  await nova.hear('status');
  assert.equal(last().persona, null, 'and while he talks with Nova, it is Nova that answers');
});

test("each one reads aloud in its own voice: Nubla's lines in Nubla's, Nova's in Nova's, and Nubla's voice is a setting of its own", async () => {
  const { h } = setup({ provider: 'openai', nublaVoice: 'sage' });
  const sent: any[] = [];
  h.voice.fetch = (async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/v1/models/gpt-live-1')) return Response.json({ id: 'gpt-live-1' });
    sent.push(JSON.parse(String(init.body)));
    return new Response(Buffer.from('mp3'), { status: 200 });
  }) as any;
  h.voice.setOpenaiKey('sk-proj-good0123456789abcdefXYZ');
  const nubla = h.store.say('nova', 'Got it, Owner.', {}, 'reply', undefined, 'nubla');
  const nova = h.store.say('nova', 'Stream the rows.', {}, 'reply');
  await h.voice.speakChat(nubla);
  await h.voice.speakChat(nova);
  assert.deepEqual(sent.map(b => [b.input, b.voice]), [['Got it, Owner.', 'sage'], ['Stream the rows.', 'cedar']]);
  assert.match(sent[0].instructions, /bright, friendly, light voice/);
  assert.match(sent[1].instructions, /calm, warm, clear voice/);
  // never one voice for both: set to Nova's own, Nubla speaks in marin instead, or in cedar when Nova's is marin
  h.cfg.voice.nublaVoice = 'cedar';
  h.store.say('nova', 'Stream the rows.', {}, 'reply', undefined, 'nubla');
  await h.voice.speakChat(h.store.get<{ id: number }>("SELECT id FROM chat WHERE persona = 'nubla' ORDER BY id DESC LIMIT 1")!.id);
  assert.deepEqual([sent.length, sent[2].voice], [3, 'marin']);
  assert.deepEqual([nublaVoiceOf({ openaiVoice: 'cedar', nublaVoice: 'cedar' }), nublaVoiceOf({ openaiVoice: 'ash', nublaVoice: 'ash' }), nublaVoiceOf({ openaiVoice: 'marin', nublaVoice: 'marin' }), nublaVoiceOf({ openaiVoice: 'marin', nublaVoice: 'sage' })], ['marin', 'marin', 'cedar', 'sage']);
  h.cfg.voice.nublaVoice = 'sage';
  // trying a voice for Nubla in Settings says so
  await h.voice.openaiSample('coral', 'nubla');
  assert.deepEqual([sent[3].voice, sent[3].input], ['coral', "Hi Owner, I'm Nubla. This is how I sound when I answer you, and on our calls."]);
  assert.equal(h.voice.state().openai.nublaVoice, 'sage');
  const { voice } = parseConfig({ novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: {} });
  assert.deepEqual([voice.openaiVoice, voice.nublaVoice], ['cedar', 'marin'], "from the start, as Owner has them: Nova a man's voice, Nubla a woman's");
});

test('the states and the role say it: who he talks with and whose turn it is, who said each line, and how Nubla brings Nova', async () => {
  const { h, nova } = setup();
  h.store.say('nova', 'Sure.', {}, 'reply', undefined, 'nubla');
  const phone = { id: 1, name: 'iPhone' } as any;
  const s = phoneState(h, nova, phone);
  assert.deepEqual(s.talk, { with: 'nubla', turn: null });
  assert.equal(s.chat.at(-1)!.persona, 'nubla');
  await nova.hear('get Nova');
  assert.deepEqual(phoneState(h, nova, phone).talk, { with: 'nova', turn: null });
  const role = fillOwner(readFileSync(new URL('../roles/nova.md', import.meta.url), 'utf8'));
  assert.match(role, /You are Nova, Owner's chief of staff for their software work, and Nubla, its secretary/);
  assert.match(role, /A \[quick turn\] is Nubla's\./);
  assert.match(role, /calls `summon_nova`/);
  assert.equal(stepLabel('mcp__nova__summon_nova', { note: 'x' }), 'Bringing Nova in');
});

test('an approval is put to him by whoever he talks with: Nubla, his secretary, or Nova while he has it with him', async () => {
  const { h, nova, last } = setup();
  h.approvals.request({ agent: 'demo/job3/builder', tool: 'Bash', input: { command: 'npm install left-pad' }, reason: 'it installs a package' });
  await sleep(10);
  assert.match(last().text, /needs your OK for one step/);
  assert.equal(last().persona, 'nubla');
  await nova.hear('get Nova');
  h.approvals.request({ agent: 'demo/job3/builder', tool: 'Bash', input: { command: 'npm install right-pad' }, reason: 'it installs a package' });
  await sleep(10);
  assert.match(last().text, /needs your OK for one step[\s\S]*right-pad/);
  assert.equal(last().persona, null);
});
