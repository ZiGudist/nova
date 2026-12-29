// Nova's voice on the screens: the dashboard's own scripts (the phone runs the same page), in a VM on a small document, with the
// server, the audio player and the microphone as stand-ins. A line of Nova's gets a speaker that plays its sound and
// stops it; a device set to read aloud reads Nova's new reply; holding the mic records Owner and puts his words in the
// box for him to send; and Settings saves the key, makes three samples and uses the one he picks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, fire, settle } from './page-dom.ts';

/** What a page did: its requests (and their headers and bodies), the sounds it played, and the microphone. */
interface World { requests: { path: string; method: string; headers: Record<string, string>; body: any }[]; played: { url: string; paused: boolean }[]; mic: { started: number; stopped: number } }
function stand(world: World, answer: (path: string, method: string) => unknown) {
  return {
    fetch: async (path: string, opts: any = {}) => {
      world.requests.push({ path, method: opts.method ?? 'GET', headers: opts.headers ?? {}, body: opts.body });
      const body = answer(path, opts.method ?? 'GET');
      const blob = body === 'mp3';
      return { ok: true, status: 200, statusText: 'OK', json: async () => JSON.parse(JSON.stringify(body)), blob: async () => ({ size: 9, type: 'audio/mpeg' }) , ...(blob ? {} : {}) };
    },
    Audio: class { url: string; paused = false; onended: null | (() => void) = null; constructor(url: string) { this.url = url; world.played.push(this as any); } async play() {} pause() { this.paused = true; } },
    URL: { createObjectURL: () => `blob:sound-${world.played.length + 1}`, revokeObjectURL() {} },
    navigator: { clipboard: { writeText: async () => {} }, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() { world.mic.stopped++; } }] }) } },
    MediaRecorder: class {
      static isTypeSupported(t: string) { return t === 'audio/mp4'; }
      state = 'inactive'; mimeType = 'audio/mp4'; ondataavailable: any = null; onstop: any = null;
      start() { this.state = 'recording'; world.mic.started++; }
      stop() { this.state = 'inactive'; this.ondataavailable?.({ data: { size: 4000 } }); this.onstop?.(); }
    },
    Blob: class { size: number; type: string; constructor(parts: { size: number }[], o: { type: string }) { this.size = parts.reduce((n, p) => n + p.size, 0); this.type = o.type; } },
  };
}

// ---------- the dashboard ----------
function dashboard(state: any, answer: (path: string, method: string) => unknown) {
  const world: World = { requests: [], played: [], mic: { started: 0, stopped: 0 } };
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'dash-token'; doc.documentElement.prepend(meta);
  for (const id of ['msgs', 'toasts', 'saveBar', 'saveMsg', 'paneGeneral', 'autoRead', 'micBtn']) { const e = doc.createElement(id === 'autoRead' || id === 'micBtn' ? 'button' : 'div'); e.id = id; doc.body.append(e); }
  const t = doc.createElement('textarea'); t.id = 'sayText'; t.value = ''; doc.body.append(t);
  const storage = new Map<string, string>();
  const sandbox: Record<string, any> = {
    document: doc, console, performance, setTimeout: (f: () => void, ms?: number) => { const x = setTimeout(f, ms); x.unref(); return x; }, clearTimeout, requestAnimationFrame: () => 0,
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    ...stand(world, answer),
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(`'use strict'; function render() {} function go() {} var actOpen = null, actKind = null; const goNeeds = () => {}; const dockVisible = () => true; function refresh() {} function linkChips() { return null; }`, sandbox, { filename: 'stubs.js' });
  load('dock.js'); load('settings.js');
  const run = (code: string) => runInContext(code, sandbox);
  run('S = __s'.replace('__s', JSON.stringify(state)));
  return { doc, world, run, storage, $: (id: string) => doc.getElementById(id) as El };
}
const voiceState = (o: { provider?: string; ready?: object; elevenlabs?: object; openai?: object } = {}) => ({
  provider: 'elevenlabs', ready: { speak: true, hear: true }, dailyChars: 20000, usedToday: 52, call: { dailyMinutes: 60 }, ...o,
  elevenlabs: { key: true, voiceId: 'voiceAbC123', voiceName: 'Nova', model: 'eleven_flash_v2_5', ...o.elevenlabs }, openai: { key: false, voice: 'marin', checked: null, ...o.openai },
});
const ready = { voice: voiceState() };
const line = (id: number, who = 'nova', text = 'Two things need you.') => ({ id, at: Date.now(), who, text, kind: who === 'nova' ? 'reply' : null, choices: null });

test("the dashboard: Nova's line has a speaker that plays its sound with the page's token, and stops it; none without a voice", async () => {
  const p = dashboard({ ...ready, chat: [line(7)] }, path => (path.startsWith('/api/voice/chat/') ? 'mp3' : {}));
  const m = p.run('chatLine')(line(7), null, 0) as El;
  p.$('msgs').append(m);
  const speak = m.querySelector('.speak')!;
  assert.equal(speak.getAttribute('aria-label'), 'Read this aloud');
  click(speak); await settle();
  assert.deepEqual(p.world.requests.map(r => [r.path, r.headers['x-nova-token']]), [['/api/voice/chat/7', 'dash-token']]);
  assert.equal(p.world.played.length, 1);
  assert.equal(speak.getAttribute('aria-pressed'), 'true');
  click(speak); await settle();
  assert.equal(p.world.played[0].paused, true, 'the same line again stops it');
  assert.equal(speak.getAttribute('aria-pressed'), 'false');
  // with no voice picked, or no key, no speaker
  const q = dashboard({ voice: voiceState({ ready: { speak: false, hear: true }, elevenlabs: { voiceId: null } }), chat: [line(7)] }, () => ({}));
  assert.equal((q.run('chatLine')(line(7), null, 0) as El).querySelector('.speak'), null);
  // on OpenAI, its key alone is enough: no ElevenLabs key or designed voice needed
  const o = dashboard({ voice: voiceState({ provider: 'openai', ready: { speak: true, hear: true }, elevenlabs: { key: false, voiceId: null }, openai: { key: true } }), chat: [line(7)] }, () => ({}));
  assert.ok((o.run('chatLine')(line(7), null, 0) as El).querySelector('.speak'), "the speaker shows on OpenAI's key");
});

test("the dashboard: set to read aloud, Nova's new reply is read by itself; holding the mic puts Owner's words in the box", async () => {
  const p = dashboard({ ...ready, chat: [line(7)], approvals: [], objectives: [], jobs: [], readyToMerge: [], drafts: [] }, path => (path.startsWith('/api/voice/chat/') ? 'mp3' : path === '/api/voice/listen' ? { text: 'Start the parent report.' } : {}));
  p.run('prev = S; notice()');  // the first look only takes in what is there
  p.run('toggleAutoRead()');
  assert.equal(p.storage.get('nova-voice-auto'), '1');
  p.run(`prev = S; S = { ...S, chat: [...S.chat, ${JSON.stringify(line(8, 'nova', 'Done: #29 is green.'))}] }; notice()`);
  await settle();
  assert.deepEqual(p.world.requests.map(r => r.path), ['/api/voice/chat/8']);
  // hold to talk: record while held, then the words come into the box, not sent
  await p.run('startHearing()');
  assert.equal(p.world.mic.started, 1);
  assert.ok(p.$('micBtn').classList.contains('on'));
  p.run('stopHearing()'); await settle();
  const sent = p.world.requests.at(-1)!;
  assert.deepEqual([sent.path, sent.method, sent.headers['content-type'], sent.body.size], ['/api/voice/listen', 'POST', 'audio/mp4', 4000]);
  assert.equal((p.$('sayText') as any).value, 'Start the parent report.');
  assert.equal(p.world.mic.stopped, 1, 'the microphone is let go');
  assert.ok(!p.$('micBtn').classList.contains('on'));
});

test("Settings' voice card: the key is saved, three samples are made from the description, and the one picked becomes Nova's voice", async () => {
  const p = dashboard({ voice: voiceState({ ready: { speak: false, hear: false }, elevenlabs: { key: false, voiceId: null, voiceName: null } }) }, (path) => (
    path === '/api/voice/design' ? { samples: [{ id: 'gv1', seconds: 9.5 }, { id: 'gv2', seconds: 10.5 }, { id: 'gv3', seconds: 11.5 }] }
      : path === '/api/voice/pick' ? { voiceId: 'voiceAbC123', voiceName: 'Nova' } : path.startsWith('/api/voice/sample/') ? 'mp3' : {}));
  p.run(`SET = { config: { voice: {} }, home: '/x' }; draft = { voice: {}, accounts: {}, projects: {} }`);
  let card = p.run('voiceCard()') as El;
  const make = () => card.querySelectorAll('button').find(b => b.textContent === 'Make three samples')!;
  assert.equal(make().disabled, true, 'no samples without a key');
  card.querySelector('input')!.value = 'xi_key_from_settings';
  click(card.querySelectorAll('button').find(b => b.textContent === 'Save')!); await settle();
  assert.deepEqual(p.world.requests.map(r => [r.path, JSON.parse(r.body)]), [['/api/voice/key', { key: 'xi_key_from_settings' }]]);
  p.run(`S = { ...S, voice: { ...S.voice, elevenlabs: { ...S.voice.elevenlabs, key: true } } }; renderGeneralPane = () => {}`);
  card = p.run('voiceCard()') as El;
  click(make()); await settle();
  const design = p.world.requests.at(-1)!;
  assert.equal(design.path, '/api/voice/design');
  assert.match(JSON.parse(design.body).description, /calm, warm, clear voice/);
  card = p.run('voiceCard()') as El;
  assert.deepEqual(card.querySelectorAll('.sample span').filter(s => /^Sample/.test(s.textContent)).map(s => s.textContent), ['Sample 1 · 10 s', 'Sample 2 · 11 s', 'Sample 3 · 12 s']);
  click(card.querySelectorAll('.sample')[1].querySelectorAll('button').find(b => b.textContent === 'Play')!); await settle();
  assert.equal(p.world.requests.at(-1)!.path, '/api/voice/sample/gv2');
  click(card.querySelectorAll('.sample')[1].querySelectorAll('button').find(b => b.textContent === 'Use this voice')!); await settle();
  assert.deepEqual(JSON.parse(p.world.requests.at(-1)!.body), { id: 'gv2', name: 'Nova' });
  assert.deepEqual(JSON.parse(JSON.stringify(p.run('[draft.voice, SET.config.voice]'))), [{ voiceId: 'voiceAbC123', voiceName: 'Nova' }, { voiceId: 'voiceAbC123', voiceName: 'Nova' }], 'unsaved settings keep the new voice too');
});

test("Settings' voice card: one switch runs all of Nova's voice; on OpenAI, its key with what OpenAI said of it, and a voice calls share", async () => {
  const { OPENAI_VOICES } = await import('../src/config.ts');
  const checked = { ok: true, text: 'GPT-Live-1 is available on this key.', at: 1 };
  const st = (openai: object) => ({ voice: voiceState({ provider: 'openai', ready: { speak: true, hear: true }, elevenlabs: { key: false, voiceId: null, voiceName: null }, openai }) });
  const p = dashboard(st({}), path => (path === '/api/voice/openai-key' ? st({ key: true, checked }).voice : path.startsWith('/api/voice/openai-sample/') ? 'mp3' : {}));
  // the pane redraws after a switch; here the card is drawn again by hand
  p.run(`SET = { config: { voice: {} }, home: '/x' }; draft = { voice: {}, accounts: {}, projects: {} }; drawPane = () => {}`);
  let card = p.run('voiceCard()') as El;
  assert.equal(p.run('draft.voice.provider'), undefined, 'drawing the card adds nothing to unsaved settings');
  const seg = () => card.querySelectorAll('.seg button');
  const input = (label: string) => card.querySelectorAll('input').find(i => i.getAttribute('aria-label') === label);
  assert.deepEqual(seg().map(b => [b.textContent, b.getAttribute('aria-pressed')]), [['OpenAI', 'true'], ['ElevenLabs', 'false']]);
  // both services side by side, the one in use first: ElevenLabs' key is there to set up before switching to it
  const inputs = card.querySelectorAll('input').map(i => i.getAttribute('aria-label'));
  assert.ok(inputs.indexOf('OpenAI API key') >= 0 && inputs.indexOf('OpenAI API key') < inputs.indexOf('ElevenLabs API key'), inputs.join(' / '));
  input('OpenAI API key')!.value = 'sk-proj-from-settings0123456789';
  click(card.querySelectorAll('button').find(b => b.textContent === 'Save')!); await settle();
  assert.deepEqual(p.world.requests.map(r => [r.path, JSON.parse(r.body)]), [['/api/voice/openai-key', { key: 'sk-proj-from-settings0123456789' }]]);
  assert.equal(input('OpenAI API key')!.value, '', 'the field empties once the key is sent');
  p.run(`S = ${JSON.stringify(st({ key: true, checked }))}`);
  card = p.run('voiceCard()') as El;
  assert.ok(card.textContent.includes('Saved on this Mac. GPT-Live-1 is available on this key.'));
  // the voice: OpenAI's that calls have too, to hear before picking; the pick waits for Save
  const pick = card.querySelectorAll('select').find(x => x.getAttribute('aria-label') === "Nova's OpenAI voice")!;
  assert.deepEqual(pick.querySelectorAll('option').map(o => o.value), [...OPENAI_VOICES], "the page's list is the config's");
  assert.equal(pick.value, 'marin');
  // each says whose voice it sounds like, Nubla's list as Nova's: a pick for a man or a woman is that, and Alloy is neither
  const npick = card.querySelectorAll('select').find(x => x.getAttribute('aria-label') === "Nubla's OpenAI voice")!;
  const names = (s: El) => s.querySelectorAll('option').map(o => o.textContent);
  assert.deepEqual(names(pick).slice(0, 3), ["Marin, a woman's voice", "Cedar, a man's voice", 'Alloy, a neutral voice']);
  assert.ok(names(pick).every(t => /^[A-Z][a-z]+, a (man's|woman's|neutral) voice$/.test(t)), names(pick).join(' / '));
  assert.deepEqual(names(npick), names(pick));
  // with none saved yet, as Owner has them: Nova a man's voice, Nubla a woman's
  p.run(`S = ${JSON.stringify(st({ key: true, checked, voice: null }))}`);
  const fresh = (p.run('voiceCard()') as El).querySelectorAll('select').filter(x => / OpenAI voice$/.test(x.getAttribute('aria-label') ?? ''));
  assert.deepEqual(fresh.map(x => [x.getAttribute('aria-label'), x.value]), [["Nova's OpenAI voice", 'cedar'], ["Nubla's OpenAI voice", 'marin']]);
  p.run(`S = ${JSON.stringify(st({ key: true, checked }))}`);
  p.$('saveBar').hidden = true;
  pick.value = 'cedar'; fire(pick, 'change');
  assert.equal(p.run('draft.voice.openaiVoice'), 'cedar');
  assert.equal(p.$('saveBar').hidden, false, 'the pick waits for Save like the others');
  click(card.querySelectorAll('button').find(b => b.textContent === 'Play')!); await settle();
  assert.equal(p.world.requests.at(-1)!.path, '/api/voice/openai-sample/cedar');
  assert.equal(p.world.played.length, 1);
  click(card.querySelectorAll('button').find(b => b.textContent === 'Remove the OpenAI key')!); await settle();
  assert.deepEqual(JSON.parse(p.world.requests.at(-1)!.body), { key: '' });
  // ElevenLabs instead: the switch moves everything at once, through Nova, which first checks ElevenLabs has all it
  // needs; it is no draft waiting for Save
  p.run(`draft.voice.call = { dailyMinutes: 45 }`);
  click(seg()[1]); await settle();
  assert.deepEqual([p.world.requests.at(-1)!.path, p.world.requests.at(-1)!.method, JSON.parse(p.world.requests.at(-1)!.body)], ['/api/voice/provider', 'POST', { provider: 'elevenlabs' }]);
  assert.equal(p.run('draft.voice.provider'), undefined, 'nothing of it waits for Save');
  card = p.run('voiceCard()') as El;
  assert.ok(input('OpenAI API key') && input('ElevenLabs API key'), "each service's key stays, whichever is in use");
  const minutes = input('Call minutes a day')!;
  assert.equal(String(minutes.value), '45');
  minutes.value = '30'; fire(minutes, 'input');
  assert.equal(p.run('draft.voice.call.dailyMinutes'), 30);
});

test("the dashboard reads a wait for his OK aloud once: after Nova's turn, not when Nova's own line about it said so; lines take turns", async () => {
  const p = dashboard({ ...ready, nova: { thinking: false }, chat: [line(7)], approvals: [], objectives: [], jobs: [], readyToMerge: [], drafts: [] }, path => (path.startsWith('/api/voice/chat/') ? 'mp3' : {}));
  p.run('prev = S; notice()');
  p.run('toggleAutoRead()');
  const wait = (id: number, objective: number) => ({ ...line(id, 'system', `Waiting for your OK: objective #${objective} on Demo`), kind: 'wait', objective_id: objective });
  const nova = (id: number, text: string, objective: number | null) => ({ ...line(id, 'nova', text), objective_id: objective });
  const step = (chat: object[], thinking: boolean) => p.run(`prev = S; S = { ...S, nova: { thinking: ${thinking} }, chat: [...S.chat, ...${JSON.stringify(chat)}] }; notice()`);
  const read = () => p.world.requests.filter(r => r.path.startsWith('/api/voice/chat/')).map(r => Number(r.path.split('/').pop()));
  const ended = async () => { (p.world.played.at(-1) as any).onended?.(); await settle(); };
  // Nova proposes #12 mid-turn: the wait is held to the turn's end, and Nova's own line about #12 says it
  step([wait(8, 12)], true); await settle();
  assert.deepEqual(read(), [], 'nothing while Nova is still in its turn');
  step([nova(9, 'Proposed #12 from main. It waits for you: press Start or type "go 12".', 12)], false); await settle();
  assert.deepEqual(read(), [9], "only Nova's line, which already said the work waits");
  await ended();
  // a wait from elsewhere, with no word of Nova's about it, is read by itself
  step([wait(10, 13)], false); await settle();
  assert.deepEqual(read(), [9, 10]);
  await ended();
  // a wait, and a line of Nova's about something else: both, in order, the second once the first has ended
  step([wait(11, 14)], true); await settle();
  step([nova(12, 'Done: #29 is green.', null)], false); await settle();
  assert.deepEqual(read(), [9, 10, 11], 'one at a time, never cut off');
  await ended();
  assert.deepEqual(read(), [9, 10, 11, 12]);
});

// The phone runs this same page (the control center, served by the phone listener): its speaker, its mic and reading a
// wait aloud are the dashboard's above, on the phone's own token (test/phone-page.test.ts).
