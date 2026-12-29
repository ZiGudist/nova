// Part 14: Settings, as tabs. General (your name and time zone, theme, quiet hours, how work starts), Projects & accounts, Roles & models,
// Connectors, Automations (briefs included), Phones, and How you work (Nova's notes on the owner's rules and habits).
// General and Projects & accounts are edited as a draft with a Save bar; the rest act at once, as they always did.
'use strict';
let projOpen = null, WAYS = null, WAYS_ERR = null;
const TABS = ['general', 'accounts', 'roles', 'conn', 'auto', 'phones', 'ways'];
function renderSettingsPage() {
  if (!TABS.includes(settingsTab)) settingsTab = 'general';
  document.querySelectorAll('#sTabs .tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === settingsTab)));
  document.querySelectorAll('.spane').forEach(p => p.classList.toggle('on', p.dataset.pane === settingsTab));
  $('saveBar').hidden = !dirty;
  // never redraw a pane under a control being used, or over unsaved edits: the inputs edit the draft itself
  if (typing() && document.activeElement.closest('.spane')) return;
  const draftTab = settingsTab === 'general' || settingsTab === 'accounts';
  if (draftTab && dirty) return;
  if ((draftTab || settingsTab === 'roles') && !SET) { $(paneId()).replaceChildren(empty('Reading the settings…', 'settings')); return; }
  const data = { general: [SET, theme(), S.voice, S.update], accounts: [SET, S.usage, projOpen, S.connections, S.briefPaused], roles: [SET], conn: [CONN, CONN_ERR, S.terminalBusy], auto: [AUTOS, AUTOS_ERR, [...autoEdit]], phones: [PHONES, PAIRING, PHONE_APP ? [pushState, S.phone] : null], ways: [WAYS, WAYS_ERR] }[settingsTab];
  once('settings', [settingsTab, data], () => { if (draftTab) freshDraft(); drawPane(); });
}
/** Draws the open pane again from the draft as it stands, edits and all. */
const redrawPane = () => { drawn.settings = null; drawPane(); };
const paneId = () => ({ general: 'paneGeneral', accounts: 'paneAccounts', roles: 'paneRoles', conn: 'paneConn', auto: 'paneAuto', phones: 'panePhones', ways: 'paneWays' })[settingsTab];
function drawPane() {
  if (settingsTab === 'general') { if (SET && draft) renderGeneralPane(); }
  else if (settingsTab === 'accounts') {
    if (!SET || !draft) return;
    const pane = $('paneAccounts'), a = el('div'), p = el('div'); a.id = 'acctBox'; p.id = 'projBox'; p.className = 'stack';
    pane.replaceChildren(sectH('Accounts', Object.keys(draft.accounts).length), a, sectH('Projects', Object.keys(draft.projects).length), p);
    renderAccountsPane(); renderProjectsPane();
    if (projOpen) pane.querySelector('details[open]')?.scrollIntoView({ block: 'start' });
  }
  else if (settingsTab === 'roles') { if (SET) renderRolesPane(); else $('paneRoles').replaceChildren(empty('Reading the settings…', 'settings')); }
  else if (settingsTab === 'conn') renderConn();
  else if (settingsTab === 'auto') renderAutos();
  else if (settingsTab === 'phones') renderPhonesPane();
  else if (settingsTab === 'ways') renderWaysPane();
}

/** One setting: what it is on the left, its control on the right. */
function srow(label, hint, ...controls) {
  const r = el('div', 'srow'), l = el('div', 'l'), c = el('div', 'c');
  l.append(el('b', null, label)); if (hint) l.append(el('small', null, hint));
  c.append(...controls); r.append(l, c);
  return r;
}
function renderGeneralPane() {
  const d = draft;
  d.quietHours ??= { start: '23:00', end: '08:00' };
  const seg = (options, value, onPick) => { const s = el('div', 'seg'); for (const [v, l] of options) { const b = el('button', null, l); b.type = 'button'; b.setAttribute('aria-pressed', String(v === value)); b.onclick = () => { onPick(v); s.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); }; s.append(b); } return s; };
  // what Nova and its agents call you, and the time zone your days run on: a save applies both at once
  const you = el('div', 'card');
  const nameIn = textInput(d.owner ?? '', v => { if (v.trim()) d.owner = v; else delete d.owner; }, { placeholder: 'Owner', maxLength: 40, autocomplete: 'given-name' });
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  if (d.timeZone && !zones.includes(d.timeZone)) zones.unshift(d.timeZone);
  const zoneIn = selectInput([['', `This Mac's (${String(SET.systemZone ?? 'its own').replace(/_/g, ' ')})`], ...zones.map(z => [z, z.replace(/_/g, ' ')])], d.timeZone ?? '', v => { if (v) d.timeZone = v; else delete d.timeZone; markDirty(); });
  you.append(
    srow('Your name', 'What Nova and the agents call you. Until you set it, they say "Owner".', nameIn),
    srow('Time zone', "Briefs, automations and the git watchers' days follow it.", zoneIn));
  const look = el('div', 'card');
  look.append(srow('Theme', 'Dark by default; this browser remembers its choice.', seg([['system', PHONE_APP ? 'Follow my phone' : 'Follow my Mac'], ['dark', 'Dark'], ['light', 'Light']], theme(), setTheme)));
  const work = el('div', 'card');
  const start = selectInput([['confirm', 'After my OK'], ['countdown', 'After a countdown']], d.objectiveStart ?? 'confirm', v => { d.objectiveStart = v; markDirty(); drawn.settings = null; renderGeneralPane(); });
  work.append(
    srow('New work starts', (d.objectiveStart ?? 'confirm') === 'confirm' ? 'Work Nova proposes waits in Needs you until you press Start or say "go".' : 'Work Nova proposes starts by itself unless you cancel it in time.', start),
    ...((d.objectiveStart ?? 'confirm') === 'countdown' ? [srow('Countdown', 'Seconds you have to say "cancel".', numInput(d.readBackSeconds ?? 10, v => (d.readBackSeconds = v), { min: 0, max: 600 }))] : []),
    srow('Agents at once', 'Hands-on agents across all accounts: experts and automations. Nova is not counted.', numInput(d.maxAgents ?? 8, v => (d.maxAgents = v), { min: 1, max: 40 })),
    srow('Room kept for Nova', "New agents on Nova's own account wait above this share of any limit, in %.", numInput(Math.round((d.personalHeadroom ?? 0.85) * 100), v => (d.personalHeadroom = v == null ? undefined : v / 100), { min: 10, max: 100 })),
    srow("Nova's account", 'The account Nova itself thinks on.', selectInput(Object.keys(d.accounts).map(k => [k, accountName(k)]), d.novaAccount, v => { d.novaAccount = v; markDirty(); })));
  const quiet = el('div', 'card'), qh = el('div', 'inline');
  const qs = textInput(d.quietHours.start, v => (d.quietHours.start = v), { type: 'time' }), qe = textInput(d.quietHours.end, v => (d.quietHours.end = v), { type: 'time' });
  qs.style.width = qe.style.width = '120px';
  qh.append(qs, el('span', 'faint', 'to'), qe);
  quiet.append(srow('Quiet hours', 'The Mac app holds its notifications in these hours, except approvals and work waiting to start.', qh));
  const prs = el('div', 'card');
  prs.append(
    srow('Nova keeps its pull requests current', "When Nova's own pull request falls behind and merges cleanly, Nova updates it. Yours are never touched.", selectInput([['true', 'Yes, update them'], ['false', 'No, show me a button']], String(d.keepPullsCurrent ?? true), v => { d.keepPullsCurrent = v === 'true'; markDirty(); })),
    srow('Check GitHub every', 'Minutes between reads. Restart Nova after changing.', numInput(d.githubPollMinutes ?? 5, v => (d.githubPollMinutes = v), { min: 1, max: 120 })));
  const adv = el('div', 'card');
  // the program Nova runs and the port it listens on change only on the Mac: shown here, never edited from a phone
  const cp = textInput(d.claudePath ?? '', v => (d.claudePath = v || undefined), { disabled: PHONE_APP }); cp.classList.add('mono');
  const restart = PHONE_APP ? 'Change it in Settings on your Mac.' : 'Restart Nova after changing.';
  adv.append(srow('Claude program', `Blank: the claude on your PATH for sign-ins, and the copy Nova installed for its agents. ${restart}`, cp), srow('Dashboard port', restart, numInput(d.port ?? 4747, v => (d.port = v), { min: 1024, max: 65535, disabled: PHONE_APP })),
    srow('Where Nova keeps its state', `Its live configuration is ${SET.configPath ?? 'nova.config.json'} and your role choices ${SET.roleChoicesPath ?? 'roles.json'}: updates and rollbacks keep both.`, el('code', 'mono', SET.home)));
  $('paneGeneral').replaceChildren(sectH('You'), you, sectH('Appearance'), look, sectH('Work'), work, sectH('Notifications'), quiet, sectH('Voice'), voiceCard(), sectH('Pull requests'), prs, sectH("Nova's version"), updateCard(d), sectH('Advanced'), adv);
}

// ---------- Nova's voice: the one switch, each service's key and voices side by side, and the daily caps ----------
const VOICE_DESCRIPTION = 'A calm, warm, clear voice for a personal chief of staff: mid-pitch, unhurried and articulate, quietly confident and friendly, in neutral international English.';
let VOICE_SAMPLES = null, samplePlaying = null;
/** The owner's ElevenLabs voices, fetched once a key is saved: Nova's and Nubla's are picked from them. */
let VOICE_LIBRARY = null, libraryLoading = false;
/** OpenAI's voices that both reading aloud and GPT-Live-1 have: OPENAI_VOICES in src/config.ts. */
const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'];
/** Whose voice each one sounds like, said beside its name, so a pick for a man or a woman is that: Alloy is neither. */
const VOICE_KIND = { marin: 'woman', cedar: 'man', alloy: 'neutral', ash: 'man', ballad: 'man', coral: 'woman', echo: 'man', sage: 'woman', shimmer: 'woman', verse: 'man' };
const voiceOption = name => {
  const o = el('option', null, `${name[0].toUpperCase() + name.slice(1)}, ${VOICE_KIND[name] === 'neutral' ? 'a neutral voice' : `a ${VOICE_KIND[name]}'s voice`}`);
  o.value = name;
  return o;
};
/** Fetches the owner's ElevenLabs voices once, then draws the card again with them. */
async function loadLibrary() {
  if (libraryLoading) return;
  libraryLoading = true;
  try { VOICE_LIBRARY = { voices: (await api('/api/voice/elevenlabs/voices')).voices, error: null }; }
  catch (e) { VOICE_LIBRARY = { voices: [], error: e.message }; }
  libraryLoading = false;
  if (!dirty) redrawPane();
}
/** A pick of one of the owner's ElevenLabs voices, with a Play: the pick waits for Save like the others. */
function libraryPick(label, current, currentName, onPick, as) {
  const pick = el('select', 'input'); pick.setAttribute('aria-label', label);
  const voices = VOICE_LIBRARY?.voices ?? [];
  const none = el('option', null, voices.length ? 'Pick one of your voices' : libraryLoading || !VOICE_LIBRARY ? 'Reading your voices…' : 'No voices found'); none.value = ''; pick.append(none);
  if (current && !voices.some(x => x.id === current)) { const o = el('option', null, currentName || current); o.value = current; pick.append(o); }
  for (const x of voices) {
    const about = [x.labels?.gender, x.labels?.accent, x.labels?.age].filter(Boolean).join(', ');
    const o = el('option', null, `${x.name}${about ? ` · ${about}` : ''}${x.category === 'generated' ? ' · designed' : ''}`); o.value = x.id; pick.append(o);
  }
  pick.value = current ?? '';
  pick.onchange = () => { const x = voices.find(v => v.id === pick.value); onPick(pick.value || undefined, x?.name); markDirty(); };
  const row = el('div', 'inline');
  const play = btn('Play', 'sm', () => { if (pick.value) void playSample(`/api/voice/elevenlabs/voices/${encodeURIComponent(pick.value)}/sample${as === 'nubla' ? '?as=nubla' : ''}`); }, 'speaker');
  row.append(pick, play);
  return row;
}
function voiceCard() {
  const v = S?.voice ?? {}, d = draft, el11 = v.elevenlabs ?? {}, oa = v.openai ?? {}, services = v.services ?? {};
  d.voice ??= {};
  const card = el('div', 'card');
  // one switch for all of Nova's voice: reading aloud, hearing the owner, and live calls. It moves at once, and only to a
  // service that has all it needs; a call on this Mac moves with it
  const provider = v.provider ?? 'openai', name = s => (s === 'elevenlabs' ? 'ElevenLabs' : 'OpenAI');
  const seg = el('div', 'seg');
  for (const id of ['openai', 'elevenlabs']) {
    const bt = el('button', null, name(id)); bt.type = 'button'; bt.setAttribute('aria-pressed', String(provider === id));
    bt.onclick = () => { if (id !== provider) void setService(id); };
    seg.append(bt);
  }
  const other = provider === 'openai' ? 'elevenlabs' : 'openai', otherSet = services[other];
  card.append(srow("Nova's voice runs on", `${provider === 'openai' ? 'OpenAI reads aloud, hears you, and takes live calls on GPT-Live-1.' : 'ElevenLabs reads aloud, hears you, and takes live calls, in the voices you picked.'} ${otherSet ? (otherSet.ready ? `${name(other)} is set up too: the switch moves everything, even a call that is on.` : `${name(other)} needs ${otherSet.missing.join(', ')} before you can switch to it.`) : ''}`.trim(), seg));
  const section = id => {
    const set = services[id], head = el('div', 'voice-svc');
    head.append(el('b', null, name(id)), el('small', 'faint', id === provider ? ' · in use' : set?.ready ? ' · ready to switch to' : set ? ` · needs ${set.missing.join(', ')}` : ''));
    card.append(head);
    if (id === 'openai') openaiRows(card, d, oa); else elevenRows(card, d, el11);
  };
  section(provider);
  section(other);
  card.append(srow('Read aloud a day', `Characters, as a cap on the bill: ${v.usedToday ?? 0} read today.`, numInput(d.voice.dailyChars ?? 20000, n => (d.voice.dailyChars = n), { min: 0, max: 1000000 })));
  const call = v.call ?? {}, dc = d.voice.call ?? {};
  const mins = numInput(dc.dailyMinutes ?? call.dailyMinutes ?? 60, n => ((d.voice.call ??= {}).dailyMinutes = n), { min: 0, max: 1440 });
  mins.setAttribute('aria-label', 'Call minutes a day');
  card.append(srow('Call minutes a day', 'A cap on the bill, on either service: GPT-Live-1 costs $0.05 a minute, and ElevenLabs bills call minutes on your ElevenLabs plan. You call Nubla; asking for Nova brings Nova onto the call in its own voice.', mins));
  return card;
}
function openaiRows(card, d, oa) {
  const ok = el('input', 'input'); ok.type = 'password'; ok.autocomplete = 'off'; ok.placeholder = oa.key ? 'Saved on this Mac' : 'Your OpenAI API key (sk-…)'; ok.setAttribute('aria-label', 'OpenAI API key');
  const row = el('div', 'inline');
  // saved, then checked against GPT-Live-1: the toast and the card say what OpenAI answered
  const save = btn('Save', 'sm', async () => {
    const k = ok.value.trim(); if (!k) return; ok.value = ''; ok.blur(); save.disabled = true;
    try { const c = (await post('/api/voice/openai-key', { key: k })).openai?.checked; toast(c?.ok ? 'live' : 'bad', c?.ok ? 'OpenAI key saved' : 'OpenAI key saved, but it may not work', c?.text ?? ''); } catch (e) { toast('bad', "Couldn't save the key", e.message); }
    save.disabled = false; refresh();
  });
  row.append(ok, save);
  if (oa.key) row.append(btn('Remove the OpenAI key', 'sm', () => void voiceAct('/api/voice/openai-key', { key: '' }, ['OpenAI key removed', ''])));
  // keys are set on the Mac: the phone says only whether there is one
  card.append(PHONE_APP ? macKeyRow('OpenAI key', oa.key, oa.key && oa.checked ? oa.checked.text : '') : srow('OpenAI key', oa.key ? `Saved on this Mac.${oa.checked ? ` ${oa.checked.text}` : ''}` : 'Runs reading aloud, hearing you and live calls, on a paid plan. It stays on this Mac.', row));
  // the voice: one of OpenAI's that calls have too, so Nova sounds the same on both
  const pick = el('select', 'input'); pick.setAttribute('aria-label', "Nova's OpenAI voice");
  for (const name of OPENAI_VOICES) pick.append(voiceOption(name));
  pick.value = d.voice.openaiVoice ?? oa.voice ?? 'cedar';
  pick.onchange = () => { d.voice.openaiVoice = pick.value; markDirty(); };
  const hear = el('div', 'inline');
  hear.append(pick, btn('Play', 'sm', () => void playSample(`/api/voice/openai-sample/${encodeURIComponent(pick.value)}`), 'speaker'));
  hear.querySelector('button').disabled = !oa.key;
  card.append(srow("Nova's voice", 'The same voice reads aloud and talks on calls. Play one to hear it; the pick is saved with the other settings.', hear));
  // Nubla's voice, apart from Nova's: the owner's secretary answers them first, in this one
  const npick = el('select', 'input'); npick.setAttribute('aria-label', "Nubla's OpenAI voice");
  for (const name of OPENAI_VOICES) npick.append(voiceOption(name));
  npick.value = d.voice.nublaVoice ?? oa.nublaVoice ?? 'marin';
  npick.onchange = () => { d.voice.nublaVoice = npick.value; markDirty(); };
  const nhear = el('div', 'inline');
  nhear.append(npick, btn('Play', 'sm', () => void playSample(`/api/voice/openai-sample/${encodeURIComponent(npick.value)}?as=nubla`), 'speaker'));
  nhear.querySelector('button').disabled = !oa.key;
  card.append(srow("Nubla's voice", 'Nubla, your secretary, answers you first in this voice. Nova, your CTO, speaks in the one above: pick the same for both, and Nubla speaks in Marin (or Cedar) instead, so you can tell them apart.', nhear));
}
function elevenRows(card, d, el11) {
  // the key goes to secrets.json on the Mac; the page only ever learns whether there is one
  const key = el('input', 'input'); key.type = 'password'; key.autocomplete = 'off'; key.placeholder = el11.key ? 'Saved on this Mac' : 'Your ElevenLabs API key'; key.setAttribute('aria-label', 'ElevenLabs API key');
  const keyRow = el('div', 'inline');
  // the field empties and lets go, so the card can show the key as saved (a field in use is never drawn over)
  const save = btn('Save', 'sm', () => { const k = key.value.trim(); if (!k) return; key.value = ''; key.blur(); VOICE_LIBRARY = null; void voiceAct('/api/voice/key', { key: k }, ['ElevenLabs key saved', 'Kept in secrets.json on this Mac, never in the config.'], save); });
  keyRow.append(key, save);
  if (el11.key) keyRow.append(btn('Remove the ElevenLabs key', 'sm', () => { VOICE_LIBRARY = null; void voiceAct('/api/voice/key', { key: '' }, ['ElevenLabs key removed', '']); }));
  card.append(PHONE_APP ? macKeyRow('ElevenLabs key', el11.key, '') : srow('ElevenLabs key', el11.key ? 'Saved on this Mac. Pages and phones never see it.' : 'Nova reads aloud, hears you and takes calls through ElevenLabs. The key stays on this Mac.', keyRow));
  if (el11.key && !VOICE_LIBRARY) void loadLibrary();
  // Nova's voice: one of the owner's ElevenLabs voices, or an original one made from a description
  const novaId = d.voice.voiceId ?? el11.voiceId ?? undefined, nublaId = d.voice.nublaVoiceId ?? el11.nublaVoiceId ?? undefined;
  const novaPick = libraryPick("Nova's ElevenLabs voice", novaId, d.voice.voiceName ?? el11.voiceName, (id, name) => { d.voice.voiceId = id; d.voice.voiceName = name; });
  const desc = el('textarea', 'input'); desc.rows = 3; desc.value = store.get('nova-voice-description') || VOICE_DESCRIPTION; desc.setAttribute('aria-label', 'What the voice sounds like');
  desc.oninput = () => store.set('nova-voice-description', desc.value);
  const make = btn('Make three samples', 'sm', async () => {
    make.disabled = true; make.textContent = 'Making them…';
    try { VOICE_SAMPLES = (await post('/api/voice/design', { description: desc.value })).samples; } catch (e) { toast('bad', "Couldn't make the samples", e.message); }
    drawn.settings = null; renderGeneralPane();
  });
  make.disabled = !el11.key;
  const pick = el('div', 'stack');
  if (el11.key) pick.append(novaPick);
  pick.append(desc, make);
  if (VOICE_SAMPLES?.length) {
    const name = el('input', 'input'); name.value = 'Nova'; name.setAttribute('aria-label', "The voice's name in your ElevenLabs voices");
    const list = el('div', 'samples');
    VOICE_SAMPLES.forEach((s, i) => {
      const row = el('div', 'inline sample');
      row.append(el('span', null, `Sample ${i + 1} · ${Math.round(s.seconds)} s`), btn('Play', 'sm', () => void playSample(`/api/voice/sample/${encodeURIComponent(s.id)}`), 'speaker'),
        btn('Use this voice', 'primary sm', async () => {
          try {
            const r = await post('/api/voice/pick', { id: s.id, name: name.value });
            // Nova wrote it to the config; what this page holds and any unsaved changes keep it too
            for (const c of [d, SET?.config]) if (c) c.voice = { ...(c.voice ?? {}), voiceId: r.voiceId, voiceName: r.voiceName };
            VOICE_SAMPLES = null; VOICE_LIBRARY = null;
            toast('live', `Nova's voice is ${r.voiceName}`, 'Saved to your ElevenLabs voices.');
          } catch (e) { toast('bad', "Couldn't use that voice", e.message); }
          refresh();
        }));
      list.append(row);
    });
    pick.append(field('Its name', name), list);
  }
  card.append(srow("Nova's voice", el11.voiceName ? `Now: ${el11.voiceName}. Pick another of your voices, or describe a new one and hear three samples. It reads aloud and talks on calls.` : 'Pick one of your ElevenLabs voices, or describe one, hear three samples, and pick one: an original voice, not a copy of anyone.', pick));
  // Nubla's own, apart from Nova's, so the owner can tell them apart
  if (el11.key) {
    const same = !!novaId && novaId === nublaId;
    card.append(srow("Nubla's voice", same ? "Pick a voice for Nubla apart from Nova's: the two must sound different." : "Nubla, your secretary, answers you first in this voice, on calls and reading aloud. Pick one apart from Nova's.", libraryPick("Nubla's ElevenLabs voice", nublaId, d.voice.nublaVoiceName ?? el11.nublaVoiceName, (id, name) => { d.voice.nublaVoiceId = id; d.voice.nublaVoiceName = name; }, 'nubla')));
  }
  if (VOICE_LIBRARY?.error) card.append(el('p', 'faint', `Couldn't read your ElevenLabs voices: ${VOICE_LIBRARY.error}`));
}
/** On the phone, a key's row says only whether it is saved: keys are set and removed on the Mac. */
function macKeyRow(name, saved, note) {
  return srow(name, saved ? `Saved on your Mac.${note ? ` ${note}` : ''}` : 'Not set yet. Keys stay on your Mac: set it in Settings there.', el('span', 'pill' + (saved ? ' ok' : ''), saved ? 'on your Mac' : 'not set'));
}
async function voiceAct(path, body, done, b) {
  if (b) b.disabled = true;
  try { await post(path, body); if (done) toast('live', done[0], done[1]); } catch (e) { toast('bad', 'Could not', e.message); }
  if (b) b.disabled = false;
  refresh();
}
/** Plays one of the samples; another one stops it. */
async function playSample(path) {
  if (samplePlaying) { samplePlaying.audio.pause(); URL.revokeObjectURL(samplePlaying.url); samplePlaying = null; }
  try {
    const r = await fetch(path, { headers: authHeaders() });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const url = URL.createObjectURL(await r.blob()), audio = new Audio(url);
    samplePlaying = { url, audio };
    await audio.play();
  } catch (e) { toast('bad', "Couldn't play the sample", e.message); }
}

/** An account's limits, each with its own reset; an older Nova only has the two windows. */
function usageCard(u) {
  const c = el('div', 'ucard');
  const rows = u.limits?.length
    ? u.limits.map(l => [l.label, l.percent == null ? null : l.percent / 100, l.resetsAt ? l.resetsAt * 1000 : null, l.kind === 'session' && !l.active ? 'no session running' : ''])
    : [['Current session', u.fiveHour, u.fiveHourResets ? u.fiveHourResets * 1000 : null, ''], ['This week, all models', u.sevenDay, u.sevenDayResets ? u.sevenDayResets * 1000 : null, '']];
  for (const [name, v, resets, note] of rows) {
    const b = el('div', 'ubar'), r = el('div', 'row');
    r.append(el('span', null, name + (note ? ` · ${note}` : resets && resets > Date.now() ? ` · resets ${when(resets)}` : '')), el('span', null, pct(v)));
    const m = el('div', 'meter' + (v >= 0.95 ? ' bad' : v >= 0.85 ? ' warn' : '')), f = el('i'); f.style.width = Math.min(100, (v || 0) * 100) + '%'; m.append(f);
    for (const mk of [0.85, 0.9, 0.95]) { const x = el('span', 'mark'); x.style.left = mk * 100 + '%'; m.append(x); }
    b.append(r, m); c.append(b);
  }
  c.append(el('small', 'faint', 'At 85% new agents wait to keep room for Nova · at 90% Nova tells you · at 95% work moves to another account.'));
  return c;
}

// ---------- How you work: what Nova has learned of the owner's rules and habits ----------
async function loadWays() {
  if (S && !('ways' in S)) { WAYS = null; WAYS_ERR = 'Nova keeps notes on how you work once it runs the new back end.'; return; }
  try { const r = await api('/api/ways'); WAYS = Array.isArray(r) ? r : r.ways ?? []; WAYS_ERR = null; }
  catch (e) { WAYS_ERR = e.status === 404 ? 'Nova keeps notes on how you work once it restarts with the new back end.' : `Couldn't read them: ${e.message}`; }
}
async function wayAct(id, method, body, ok) {
  try { await api(`/api/ways/${id}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }); if (ok) toast('live', ok, ''); }
  catch (e) { toast('bad', 'Could not', e.message); }
  await loadWays(); redrawPane();
}
const wayEdit = new Set();
function renderWaysPane() {
  const pane = $('paneWays');
  const intro = el('p', 'muted'); intro.style.margin = '0';
  intro.textContent = 'Rules and habits Nova has picked up from what you say, like "always open PRs into dev on My app". It follows the ones that are on. Edit one to say it better, switch it off, or drop it.';
  if (WAYS_ERR || !WAYS) { pane.replaceChildren(intro, empty(WAYS_ERR || 'Reading them…', 'book', 'box')); return; }
  const list = el('div', 'card');
  for (const w of WAYS) {
    const on = !!w.active && w.active !== '0';
    const row = el('div', 'way' + (on ? '' : ' off'));
    const text = w.text ?? w.rule ?? '';
    if (wayEdit.has(w.id)) {
      const ta = el('textarea', 'input'); ta.value = text; ta.rows = 3; ta.setAttribute('aria-label', 'The rule');
      const acts = el('div', 'acts');
      acts.append(btn('Save', 'primary sm', () => { wayEdit.delete(w.id); wayAct(w.id, 'PUT', { text: ta.value.trim() }, 'Saved'); }), btn('Cancel', 'ghost sm', () => { wayEdit.delete(w.id); redrawPane(); }));
      row.append(ta, acts);
    } else {
      row.append(el('div', 'wt', text));
      const acts = el('div', 'acts');
      const sw = el('label', 'switch'), box = el('input'); box.type = 'checkbox'; box.checked = on; box.setAttribute('role', 'switch'); box.setAttribute('aria-label', 'Nova follows it');
      box.onchange = () => wayAct(w.id, 'PUT', { active: box.checked }, box.checked ? 'Nova follows it again' : 'Nova stops following it');
      sw.append(box);
      acts.append(sw, btn('Edit', 'ghost sm', () => { wayEdit.add(w.id); redrawPane(); }), btn('Drop', 'ghost sm danger', () => { if (confirm(`Drop this one? Nova stops following it.\n\n${text}`)) wayAct(w.id, 'DELETE', null, 'Dropped'); }));
      row.append(acts);
      const meta = el('div', 'wm');
      if (w.kind) meta.append(pill('', w.kind));
      if (w.project) meta.append(el('span', null, projLabel(w.project)));
      if (w.words) meta.append(el('span', null, `from your words: “${cut(w.words, 90)}”`));
      if (w.at || w.updated_at) meta.append(el('span', null, agoLong(w.updated_at ?? w.at)));
      if (meta.childElementCount) row.append(meta);
    }
    list.append(row);
  }
  pane.replaceChildren(intro, WAYS.length ? list : empty('Nothing yet. Nova notes a rule when you tell it how you like things done.', 'book', 'box'));
}
const CONN_STATUS = { connected: ['ok', 'connected'], 'needs-auth': ['warn', 'needs sign-in'], failed: ['bad', 'failed'], pending: ['info', 'connecting'], disabled: ['', 'turned off'] };
async function connAct(path, body, done, btn) {
  if (btn) btn.disabled = true;
  try { CONN = await api(path, { method: 'POST', body: JSON.stringify(body || {}) }); if (done) toast('live', done[0], done[1]); }
  catch (e) { toast('bad', 'Could not', e.message); }
  if (btn) btn.disabled = false;
  drawn.conn = null; render();
}
// A connector's sign-in happens in the account's own terminal, with its Claude login: /mcp lists its connectors, Authenticate opens the browser
async function connSignIn(account, typed, how) {
  // `claude` on a signed-out account would start Claude's own sign-in in this terminal: that one happens outside Nova, so its words come first
  const u = S.usage.find(x => x.account === account);
  if (typed === 'claude' && u?.status === 'signed-out') return signInDialog(u);
  openTerminal(account);
  for (let i = 0; i < 40 && !TERMS[account]?.live; i++) await new Promise(r => setTimeout(r, 150));
  const busy = (S.terminalBusy || []).some(x => x.endsWith(`in the ${termLabel(account)} terminal`));
  if (TERMS[account]?.live && !busy) termSend(TERMS[account], typed + '\r');
  toast('live', `Signing in on ${S.accounts[account]}`, busy ? `Something is running in that terminal. When it finishes, run: ${typed}` : how);
}
// a connector needs a Claude login, which an API-key account hasn't: it has nothing to sign in to or check
function connKeyRow(label) { const r = el('div', 'crow'), a = el('div', 'a'); a.append(el('span', null, label), pill('', 'needs a Claude login')); r.append(a, el('span')); return r; }
function connRow(label, where, action) {
  const r = el('div', 'crow'); const a = el('div', 'a'); a.append(el('span', null, label));
  const [cls, word] = where ? CONN_STATUS[where.status] || ['', where.status] : ['', 'not added'];
  a.append(pill(cls, word)); r.append(a, action || el('span'));
  const note = where ? [where.status === 'connected' && where.reads + where.changes ? `${where.reads} read · ${where.changes} change` : '', where.error, `checked ${agoLong(where.at)}`].filter(Boolean).join(' · ') : '';
  if (note) r.append(el('span', 'n', note));
  return r;
}
// AWS stays Nova's own (its profile is kept for a coming cloud tool), but Nova doesn't use it for now
const awsOffHint = () => CONN.awsOff || "Nova doesn't use AWS itself: it is a profile for the AWS CLI, and Nova has no shell; its profile is kept, and checked, for a Nova-run cloud tool.";
function connCard(s) {
  const c = el('article', 'ccard' + (s.enabled ? ' on' : ''));
  const h = el('div', 'ch'); const t = el('div'); t.append(el('h3', null, s.label), el('small', null, s.own ? "Nova's own" : `${s.where.filter(w => w.status === 'connected').length} of ${CONN.accounts.length} accounts connected`));
  const sw = el('label', 'switch'); const box = el('input'); box.type = 'checkbox'; box.checked = s.enabled; box.setAttribute('role', 'switch');
  box.onchange = () => connAct('/api/connectors/enable', { service: s.service, enabled: box.checked }, box.checked ? [`Nova may use ${s.label}`, s.service === 'aws' ? awsOffHint() : 'Nova uses it itself when you ask: it reads at once, and changes something only on your word.'] : [`${s.label} is off`, "Nova doesn't use it."]);
  sw.append(box, el('span', null, s.enabled ? 'Nova may use it' : 'Off'));
  h.append(el('span', 'cmono', s.label.slice(0, 2)), t, sw); c.append(h);
  if (s.service === 'aws' && PHONE_APP) {
    c.append(connRow(CONN.awsProfile ? `profile ${CONN.awsProfile}` : 'no profile set: set it on your Mac', s.where[0]));
    c.append(el('p', 'hint', awsOffHint()));
    return c;
  }
  if (s.service === 'openrouter' && PHONE_APP) {
    c.append(CONN.openRouterKey ? connRow('key, saved on your Mac', s.where[0]) : el('p', 'hint', 'No key yet: add it in Settings on your Mac. Keys stay there.'));
    return c;
  }
  if (s.service === 'aws') {
    const f = el('form', 'own'); const i = el('input', 'input'); i.placeholder = 'AWS CLI profile, like default'; i.value = CONN.awsProfile || ''; i.setAttribute('aria-label', 'AWS CLI profile');
    const save = el('button', 'btn sm', 'Save'); save.type = 'submit'; f.onsubmit = e => { e.preventDefault(); connAct('/api/connectors/aws', { profile: i.value }, ['AWS profile saved', 'Checked with aws sts get-caller-identity.'], save); };
    f.append(i, save); c.append(f);
    const w = s.where[0]; let act = null;
    if (CONN.awsProfile && w?.status === 'needs-auth') { act = el('button', 'btn sm', 'Sign in'); act.onclick = () => connSignIn(S.novaAccount, `aws sso login --profile ${CONN.awsProfile}`, 'The AWS sign-in opens in your browser. Then press Check again here.'); }
    if (CONN.awsProfile) c.append(connRow(`profile ${CONN.awsProfile}`, w, act));
    c.append(el('p', 'hint', awsOffHint()));
    return c;
  }
  if (s.service === 'openrouter') {
    const f = el('form', 'own'); const i = el('input', 'input'); i.type = 'password'; i.autocomplete = 'off'; i.placeholder = CONN.openRouterKey ? 'Saved. Paste a new key to replace it' : 'sk-or-…'; i.setAttribute('aria-label', 'OpenRouter key');
    const save = el('button', 'btn sm', 'Save'); save.type = 'submit'; f.onsubmit = e => { e.preventDefault(); if (i.value.trim()) connAct('/api/connectors/openrouter', { key: i.value }, ['OpenRouter key saved', 'Kept in secrets.json on this Mac, never in the config.'], save); };
    f.append(i, save);
    if (CONN.openRouterKey) { const rm = el('button', 'btn sm', 'Remove'); rm.type = 'button'; rm.onclick = () => connAct('/api/connectors/openrouter', { key: '' }, ['OpenRouter key removed', ''], rm); f.append(rm); }
    c.append(f);
    if (CONN.openRouterKey) c.append(connRow('key', s.where[0]));
    c.append(el('p', 'hint', CONN.openRouterOff || "Nova doesn't use OpenRouter itself: its key went to errand agents, which are gone, and it is kept for whatever uses it next."));
    return c;
  }
  for (const a of CONN.accounts) {
    if (a.auth === 'apiKey') { c.append(connKeyRow(a.label)); continue; }
    const w = s.where.find(x => x.account === a.account); let act = null;
    if (w && w.status !== 'connected' && !PHONE_APP) { act = el('button', 'btn sm', 'Sign in'); act.onclick = () => connSignIn(a.account, 'claude', `Claude is starting in the ${a.label} terminal: type /mcp, pick ${s.label}, then Authenticate. Then press Check again here.`); }
    c.append(connRow(a.label, w, act));
  }
  if (CONN.accounts.some(a => a.auth !== 'apiKey' && !s.where.some(x => x.account === a.account))) c.append(el('p', 'hint', `To add it to an account: claude.ai → Settings → Connectors, signed in as that account (your browser may be on another one), then Check again.`));
  return c;
}
function renderConn() {
  const box = $('paneConn');
  if (CONN_ERR || !CONN) { box.replaceChildren(empty(CONN_ERR || 'Reading your connectors…')); return; }
  const head = el('div', 'card'); const h = el('div', 'card-h'); h.append(el('h2', null, 'Accounts'), el('span', 'sub', "Each account's sign-ins are its own: Nova checks them every half hour, and again before every task."));
  const all = el('button', 'btn sm primary', CONN.checking.length ? 'Checking…' : 'Check all'); all.disabled = !!CONN.checking.length;
  all.onclick = () => { all.textContent = 'Checking…'; connAct('/api/connectors/refresh', {}, ['Checked', 'Every account and Nova\'s own connectors.'], all); };
  const right = el('div', 'right'); right.append(all); h.append(right);
  const b = el('div', 'card-b caccts');
  for (const a of CONN.accounts) {
    if (a.auth === 'apiKey') { const k = el('span', 'acc'); k.append(el('b', null, a.label), el('small', null, 'API key: connectors need a Claude login')); b.append(k); continue; }
    const r = el('span', 'acc'); r.append(el('b', null, a.label), el('small', null, CONN.checking.includes(a.account) ? 'checking…' : a.checkedAt ? `checked ${agoLong(a.checkedAt)}` : 'not checked yet'));
    const again = el('button', 'btn sm', 'Check again'); again.disabled = CONN.checking.includes(a.account);
    again.onclick = () => connAct('/api/connectors/refresh', { account: a.account }, [`Checked ${a.label}`, ''], again);
    r.append(again); b.append(r);
  }
  head.append(h, b);
  const on = CONN.services.filter(s => s.enabled), off = CONN.services.filter(s => !s.enabled);
  const parts = [head];
  parts.push(sectH(`Nova may use · ${on.length}`));
  if (on.length) { const g = el('div', 'ccards'); g.append(...on.map(connCard)); parts.push(g); }
  else parts.push(empty('Nothing yet. Switch a connector on below and Nova can use it when you ask.'));
  // the ones switched off fold away and stay as the owner left them; while none is on, they start open, as the switches the owner came for
  if (off.length) { const g = el('div', 'ccards'); g.append(...off.map(connCard)); parts.push(foldSection('settings:conn-off', 'Off', off.length, [g], { open: !on.length, head: 'sect-h', tag: 'h2', sep: ' · ' })); }
  box.replaceChildren(...parts);
}


let AUTOS = null, AUTOS_ERR = null;
const autoEdit = new Set();
async function loadAutos() {
  try { AUTOS = await api('/api/automations'); AUTOS_ERR = null; }
  catch (e) { AUTOS_ERR = /not found/i.test(e.message) ? 'Automations turn on when Nova restarts with this version.' : `Couldn't load automations: ${e.message}`; }
}
async function autoAct(path, opts, ok) {
  try { const r = await api(path, opts); if (ok) toast('live', ok[0], ok[1]); return r; } catch (e) { toast('bad', 'Could not', e.message); }
  finally { await loadAutos(); redrawPane(); }
}
function autoForm(a, onDone) {
  const f = el('div', 'form');
  const name = el('input', 'input'); name.value = a?.name || ''; name.placeholder = 'e.g. Morning GitHub round-up';
  const prompt = el('textarea', 'input'); prompt.value = a?.prompt || ''; prompt.placeholder = 'What should it do? It runs as a read-only scout: it can search and read the web and GitHub, and hands back cards or a message.';
  const times = el('input', 'input'); times.value = (a?.times || []).join(', '); times.placeholder = '08:00, 18:30'; times.style.fontFamily = 'var(--mono)';
  const output = selectInput([['cards', 'Cards in the Newsletter'], ['message', 'A message to Nova']], a?.output || 'cards', () => {});
  if (a?.kind === 'digest' || a?.kind === 'brief' || a?.kind === 'improve' || a?.kind === 'evaluate') output.disabled = true;
  const r = el('div', 'field-row'); r.append(field('Name', name), field(`Times of day (${zoneCity(a?.tz)})`, times, 'Comma-separated, 24-hour.'), field('Result', output));
  const save = el('button', 'btn sm primary', a ? 'Save' : 'Add automation');
  save.onclick = async () => {
    const body = JSON.stringify({ name: name.value, prompt: prompt.value, times: times.value, output: output.value });
    const r2 = await autoAct(a ? `/api/automations/${a.id}` : '/api/automations', { method: a ? 'PUT' : 'POST', body }, a ? ['Saved', a.name] : ['Added', `It runs at the times you gave, in ${zoneCity()} time.`]);
    if (r2) onDone?.();
  };
  f.append(r, field('What it does', prompt), save);
  return f;
}
function renderAutos() {
  const box = $('paneAuto');
  if (AUTOS_ERR || !AUTOS) { box.replaceChildren(empty(AUTOS_ERR || 'Loading automations…')); return; }
  const cards = AUTOS.automations.map(a => {
    const c = el('div', 'card'); const h = el('div', 'card-h');
    h.append(el('h2', null, a.name), pill(a.kind === 'custom' ? '' : 'accent', a.kind === 'digest' ? 'newsletter' : a.kind === 'brief' ? 'brief to you' : a.kind === 'improve' ? 'Nova fixing itself' : a.kind === 'evaluate' ? 'Nova measuring itself' : a.output === 'cards' ? 'cards' : 'message to Nova'));
    if (a.paused) h.append(pill('warn', 'paused'));
    if (a.running) h.append(pill('info', 'running now'));
    const right = el('div', 'right');
    const run = el('button', 'btn sm', 'Run now'); run.disabled = a.running;
    run.onclick = () => autoAct(`/api/automations/${a.id}/run`, { method: 'POST' }, ['Started', `${a.name} is running.`]);
    const pause = el('button', 'btn sm', a.paused ? 'Resume' : 'Pause');
    pause.onclick = () => autoAct(`/api/automations/${a.id}/pause`, { method: 'POST', body: JSON.stringify({ paused: !a.paused }) });
    const edit = el('button', 'btn sm', autoEdit.has(a.id) ? 'Close' : 'Edit');
    edit.onclick = () => { autoEdit.has(a.id) ? autoEdit.delete(a.id) : autoEdit.add(a.id); redrawPane(); };
    right.append(run, pause, edit);
    if (a.kind === 'custom') { const del = el('button', 'btn sm danger', 'Delete'); del.onclick = () => { if (confirm(`Delete "${a.name}"? Its past results stay.`)) autoAct(`/api/automations/${a.id}`, { method: 'DELETE' }, ['Deleted', a.name]); }; right.append(del); }
    h.append(right);
    const b = el('div', 'card-b form');
    const meta = el('div', 'meta'); meta.append(el('span', null, `Every day at ${a.times.join(' and ')}, ${zoneCity(a.tz)} time`), el('span', null, a.paused ? '· paused' : a.nextText ? `· next ${a.nextText}` : ''));
    b.append(meta);
    if (autoEdit.has(a.id)) b.append(autoForm(a, () => { autoEdit.delete(a.id); }));
    const runs = AUTOS.runs.filter(r => r.automation_id === a.id).slice(0, 6);
    const list = el('div', 'runs');
    for (const r of runs) {
      const row = el('div', 'run'); row.append(el('time', null, r.atText));
      row.append(pill(r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : r.status === 'skipped' ? 'warn' : 'info', r.status === 'running' ? 'running' : r.status));
      row.append(el('span', null, [r.trigger === 'catch-up' ? 'catch-up' : r.trigger === 'manual' ? 'run now' : 'on schedule', r.status === 'done' && a.output === 'cards' ? `${r.card_count} new card${r.card_count === 1 ? '' : 's'}` : '', r.cost ? `$${r.cost.toFixed(2)} of usage` : '', r.note || '', r.error ? r.error.slice(0, 160) : ''].filter(Boolean).join(' · ')));
      list.append(row);
    }
    b.append(field('Recent runs', runs.length ? list : el('small', 'muted', 'No runs yet.')));
    c.append(h, b); return c;
  });
  const add = el('div', 'card'); const ah = el('div', 'card-h'); ah.append(el('h2', null, 'Add an automation'), el('span', 'sub', 'a prompt and the times it runs'));
  const ab = el('div', 'card-b'); ab.append(autoForm(null, () => {})); add.append(ah, ab);
  const note = el('p', 'muted'); note.style.margin = '0 4px'; note.style.fontSize = '.84rem';
  note.textContent = 'Automations run while Nova is running: the Mac app, or ./bin/nova start. If a time passes while it isn\'t, the latest missed run happens once when Nova next starts. Turn on Open at login in the Mac app to keep it running.';
  const cost = el('p', 'muted', 'Each run uses your Claude usage or spends on your API key, so the automations Nova comes with start paused: resume the ones you want.'); cost.style.margin = '0 4px'; cost.style.fontSize = '.84rem';
  box.replaceChildren(...cards, add, cost, note);
}


let SET = null, draft = null, dirty = false, settingsTab = store.get('nova-settings-tab') || 'general';
async function loadSettings() { SET = await api('/api/settings'); if (!draft) draft = structuredClone(SET.config); }
// the inputs edit `draft`'s objects, so it is replaced only when the page is redrawn from it
function freshDraft() { if (!dirty && SET) draft = structuredClone(SET.config); }
function markDirty() { dirty = true; const bar = $('saveBar'); bar.hidden = false; $('saveMsg').textContent = 'Unsaved changes'; }
function clearDirty() { dirty = false; $('saveBar').hidden = true; }
function field(label, input, hint) { const f = el('label', 'field'); f.append(el('span', null, label), input); if (hint) f.append(el('small', null, hint)); return f; }
function textInput(value, onInput, attrs = {}) { const i = el('input', 'input'); i.value = value ?? ''; Object.assign(i, attrs); i.oninput = () => { onInput(i.value); markDirty(); }; return i; }
function numInput(value, onInput, attrs = {}) { const i = el('input', 'input'); i.type = 'number'; i.value = value ?? ''; Object.assign(i, attrs); i.oninput = () => { onInput(i.value === '' ? undefined : Number(i.value)); markDirty(); }; return i; }
function selectInput(options, value, onChange) { const s = el('select', 'input'); for (const [v, l] of options) { const o = el('option', null, l); o.value = v; if (v === value) o.selected = true; s.append(o); } s.onchange = () => onChange(s.value); return s; }
const accountName = k => draft.accounts[k]?.label || k;

/** How an account reaches Claude: a setting of the Mac's, where its key is kept. */
function kindField(acc) {
  const s = selectInput([['login', 'Its own claude login'], ['apiKey', 'An API key']], acc.auth === 'apiKey' ? 'apiKey' : 'login', v => { if (v === 'apiKey') acc.auth = v; else delete acc.auth; markDirty(); redrawPane(); });
  s.disabled = PHONE_APP;
  return field('How it reaches Claude', s, PHONE_APP ? 'Changed only on your Mac.' : 'Its own login to the claude program, done outside Nova, or an Anthropic API key, billed to that key.');
}
/** An API-key account's key, saved from here and never shown again, as Nova's other keys are; on the phone, whether it has one. */
function keyForm(key, acc, u) {
  if (PHONE_APP) return el('p', 'hint', u.key === 'saved' ? 'Its key is saved on your Mac. Keys stay there.' : u.key === 'environment' ? 'It uses the key in the environment Nova started in.' : 'No key yet: add it in Settings on your Mac. Keys stay there.');
  const box = el('div', 'stack'), f = el('form', 'keyform'), i = el('input', 'input');
  i.type = 'password'; i.autocomplete = 'off'; i.placeholder = u.key === 'saved' ? 'Saved. Paste a new key to replace it' : 'sk-ant-…'; i.setAttribute('aria-label', `${acc.label}'s API key`);
  const send = async (value, done, b) => {
    // an account added here reaches Nova with the next save
    if (!SET.config.accounts?.[key]) return toast('alert', 'Save first', 'Save your changes before adding its key.');
    b.disabled = true;
    try { await api(`/api/accounts/${key}/key`, { method: 'POST', body: JSON.stringify({ key: value }) }); i.value = ''; toast('live', done, 'Kept in secrets.json on this Mac, never in the config.'); }
    catch (e) { toast('bad', 'Not saved', e.message); }
    b.disabled = false;
    await refresh();
    redrawPane();
  };
  const save = el('button', 'btn sm', 'Save key'); save.type = 'submit';
  f.onsubmit = e => { e.preventDefault(); if (i.value.trim()) send(i.value, 'API key saved', save); };
  f.append(i, save);
  if (u.key === 'saved') { const rm = el('button', 'btn sm', 'Remove key'); rm.type = 'button'; rm.onclick = () => send('', 'API key removed', rm); f.append(rm); }
  box.append(f, el('small', 'hint', u.key === 'saved' ? 'Kept in secrets.json on this Mac, never in the config.' : u.key === 'environment' ? 'It uses ANTHROPIC_API_KEY from the environment Nova started in. A key saved here goes first.' : 'No key yet: paste it here. It is kept in secrets.json on this Mac, never in the config.'));
  return box;
}
const usd = n => `$${(n || 0).toFixed(2)}`;
function removeAccountBtn(key, acc) {
  const rm = el('button', 'btn danger', 'Remove');
  rm.onclick = () => { const used = Object.entries(draft.projects).filter(([, p]) => p.accounts.includes(key)).map(([k]) => k); if (used.length) return toast('alert', 'Still in use', `Unassign it from ${used.join(', ')} first.`); if (confirm(`Remove ${acc.label} from Nova? ${acc.auth === 'apiKey' ? 'Its saved API key goes with it when you save; its folder stays on disk.' : 'Its login folder stays on disk.'}`)) { delete draft.accounts[key]; markDirty(); redrawPane(); } };
  return rm;
}
/** An API-key account's card: its key and what Nova spent on it, with no sign-in and no limit bars. */
function keyCard(key, acc) {
  const u = S.usage.find(x => x.account === key) || { account: key, label: acc.label };
  const card = el('div', 'card acct-card'), b = el('div', 'card-b form'), head = el('div', 'head');
  head.append(dot(acctClass(key)), el('b', null, acc.label), el('span', 'pill ' + (u.key ? 'ok' : 'warn'), u.key ? 'API key' : 'no API key yet'));
  if (key === draft.novaAccount) head.append(el('span', 'pill info', "Nova's own account"));
  const row = el('div', 'field-row');
  row.append(field('Name shown', textInput(acc.label, v => (acc.label = v))), field('Its folder', textInput(acc.configDir ?? '~/.claude (default)', v => { if (v && !v.includes('(default)')) acc.configDir = v; else delete acc.configDir; }, { disabled: !acc.configDir || PHONE_APP }), PHONE_APP ? 'Changed only on your Mac.' : 'Claude Code keeps this account\'s sessions here.'));
  b.append(head, kindField(acc), row, keyForm(key, acc, u), el('p', null, `API key: usage is billed to your key. Nova recorded ${usd(u.spend?.week)} in the last 7 days and ${usd(u.spend?.all)} in all.`));
  // removing it takes its saved key, so it is done on the Mac
  if (key !== draft.novaAccount && !PHONE_APP) { const acts = el('div', 'chips'); acts.append(removeAccountBtn(key, acc)); b.append(acts); }
  card.append(b);
  return card;
}

/**
 * What an account's card says of its sign-in. No program to ask comes first, as on Home and the chip. Then the mark the last read
 * of its limits left, as they read it, so a login that lapsed is not signed in whatever Claude said earlier; and Claude's own no,
 * since a read that fails leaves an older mark that can't outweigh it. After those, Claude's yes or a read that worked means signed
 * in. A check that only couldn't ask Claude says that, not that the person signed out.
 */
function signInState(u, auth) {
  const error = auth?.noProgram ? auth.error : auth?.error ? `Nova couldn't ask Claude: ${auth.error}` : null;
  if (auth?.noProgram) return { out: true, noProgram: true, pill: 'no program', error };
  if (u.status === 'signed-out' || (auth && !auth.loggedIn && !auth.error)) return { out: true, pill: 'not signed in', error };
  if (auth?.loggedIn) return { pill: `signed in${auth.email ? ' · ' + auth.email : ''}` };
  if (u.status === 'allowed' || u.status === 'rejected') return { pill: 'signed in', error };
  return error ? { out: true, pill: 'not checked', error } : { out: true, pill: 'checking…', checking: true };
}
/** How the account signs in, for its card: outside Nova, on the folder saved. An edit of the folder waits for Save, and an account only the nova command added waits for a restart. */
function signInPart(key, acc, u, state) {
  const saved = SET.config.accounts?.[key];
  if (PHONE_APP) return state.out && !state.checking ? [el('span', 'faint', state.noProgram ? 'Fix it on your Mac' : 'Sign in on your Mac')] : [];
  if (saved && !u.signIn) return [el('small', 'muted', 'Restart Nova to apply. This card then says how to sign it in.')];
  if (!u.signIn || acc.configDir !== saved?.configDir) return [el('small', 'muted', 'Save first. This card then says how to sign it in.')];
  // no sign-in works until the program runs: its reason, above, stands alone
  if (state.noProgram) return [];
  if (state.out) return [signInHelp(u)];
  const again = el('details', 'signin-again'); again.append(el('summary', null, 'How to sign in again'), signInHelp(u));
  return [again];
}

/** Opens Settings on the accounts, at the top of the pane: a project card left open would scroll the page down to itself. */
const openAccounts = () => { projOpen = null; go('settings/accounts'); };

function renderAccountsPane() {
  const pane = $('acctBox'); const cards = [];
  for (const [key, acc] of Object.entries(draft.accounts)) {
    if (acc.auth === 'apiKey') { cards.push(keyCard(key, acc)); continue; }
    const u = S.usage.find(x => x.account === key) || { account: key, label: acc.label };
    const auth = SET.auth[key], state = signInState(u, auth);
    const card = el('div', 'card acct-card'); const b = el('div', 'card-b form');
    const head = el('div', 'head');
    head.append(dot(acctClass(key)), el('b', null, acc.label), el('span', 'pill ' + (state.out ? 'warn' : 'ok'), state.pill));
    if (key === draft.novaAccount) head.append(el('span', 'pill info', "Nova's own account"));
    b.append(head);
    b.append(kindField(acc));
    // a sign-in happens in the person's own terminal app, outside Nova: the card says how, and the phone sends them to the Mac
    const how = el('div');
    const row = el('div', 'field-row');
    row.append(field('Name shown', textInput(acc.label, v => (acc.label = v))), field('Login folder', textInput(acc.configDir ?? '~/.claude (default)', v => { if (v && !v.includes('(default)')) acc.configDir = v; else delete acc.configDir; how.replaceChildren(...signInPart(key, acc, u, state)); }, { disabled: !acc.configDir || PHONE_APP }), PHONE_APP ? 'Changed only on your Mac.' : acc.configDir ? 'Each account keeps its own login here.' : 'Your main Claude login.'));
    b.append(row);
    if (state.error) b.append(el('small', 'muted', state.error));
    how.replaceChildren(...signInPart(key, acc, u, state));
    b.append(how);
    const acts = el('div', 'chips');
    // Claude's word comes back with the read, so the pill above follows it too
    const rf = el('button', 'btn', 'Refresh usage'); rf.onclick = async () => { rf.disabled = true; await api(`/api/accounts/${key}/refresh`, { method: 'POST' }).catch(() => {}); rf.disabled = false; await loadSettings().catch(() => {}); drawn.settings = null; refresh(); };
    // what it checks is the Mac's, and an account not saved yet isn't there to check
    if (!PHONE_APP && u.signIn) acts.append(checkSignInBtn(u, '', async () => { await loadSettings().catch(() => {}); redrawPane(); }));
    acts.append(rf);
    if (key !== draft.novaAccount) acts.append(removeAccountBtn(key, acc));
    b.append(acts, usageCard(u));
    card.append(b); cards.push(card);
  }
  const add = el('div', 'card'); const ab = el('div', 'card-b form');
  ab.append(el('p', 'label', 'Add an account'));
  const nm = el('input', 'input'); nm.placeholder = 'short name, e.g. work'; const lb = el('input', 'input'); lb.placeholder = 'shown as, e.g. Work';
  const r = el('div', 'field-row'); r.append(field('Name', nm, 'letters, digits and dashes'), field('Shown as', lb));
  const btn = el('button', 'btn primary', 'Add account');
  btn.onclick = () => { const k = nm.value.trim(); if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(k)) return toast('alert', 'Check the name', 'Use lowercase letters, digits and dashes.'); if (draft.accounts[k]) return toast('alert', 'Already there', k); draft.accounts[k] = { label: lb.value.trim() || k, configDir: `~/.nova/accounts/${k}` }; markDirty(); redrawPane(); toast('nova', `${k} added`, 'Save, then follow the words on its card to sign it in.'); };
  ab.append(r, el('div', null), btn); add.append(ab);
  // a new account comes with a login folder, so it is added on the Mac
  const grid = el('div', 'ugrid'); grid.append(...cards, ...(PHONE_APP ? [] : [add])); pane.replaceChildren(grid);
}
function cmdEditor(list, label, hint) {
  const box = el('div', 'cmdlist');
  // commands Nova runs change only on the Mac: the phone shows them
  if (PHONE_APP) {
    box.replaceChildren(...(list.length ? list.map(c => { const r = el('div', 'cmdrow ro'); r.append(el('code', null, c.cwd && c.cwd !== '.' ? `${c.cwd} · ${c.command}` : c.command)); return r; }) : [el('span', 'faint', 'None.')]));
    return field(label, box, `${hint} Changed only on your Mac.`);
  }
  const draw = () => {
    box.replaceChildren(...list.map((c, i) => {
      const r = el('div', 'cmdrow');
      const cwd = textInput(c.cwd, v => (c.cwd = v || '.')); cwd.placeholder = 'folder, e.g. apps/api';
      const cmd = textInput(c.command, v => (c.command = v)); cmd.placeholder = 'command, e.g. pnpm test'; cmd.style.fontFamily = 'var(--mono)';
      const rm = el('button', 'btn sm danger', 'Remove'); rm.onclick = () => { list.splice(i, 1); markDirty(); draw(); };
      r.append(cwd, cmd, rm); return r;
    }));
    const addb = el('button', 'btn sm', '+ Add'); addb.onclick = () => { list.push({ cwd: '.', command: '' }); markDirty(); draw(); };
    box.append(addb);
  };
  draw();
  return field(label, box, hint);
}
// GitHub repository and branch: written as owner/name (a pasted link is shortened), looked up through Nova's gh
const GITHUB_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const slugOf = v => { const t = (v || '').trim(); const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(t); return m ? `${m[1]}/${m[2]}` : t; };
const repoLookups = new Map();
function lookUpRepo(repo, branch) {
  const key = `${repo.toLowerCase()} ${branch}`; const hit = repoLookups.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.info;
  const info = api(`/api/github?repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(branch)}`).catch(e => ({ found: false, error: e.message }));
  repoLookups.set(key, { at: Date.now(), info });
  info.then(r => { if (!r.found) repoLookups.delete(key); });
  return info;
}
// Fills `box` with what GitHub and the local folder say about a project's repository and branch, and `list` with its branches
function repoStatus(box, list, p, remotes, onInfo) {
  const repo = slugOf(p.repo), branch = (p.base || 'main').trim();
  const ticket = box.dataset.ticket = `${repo} ${branch} ${Date.now()}`;
  if (!repo) {
    const r = remotes?.find(x => x.name === (p.remote || 'origin'));
    box.replaceChildren(el('span', null, r ? `No repository set: Nova uses the remote ${r.name}${r.github ? ` (${r.github})` : ''} as it is.` : 'Add the GitHub repository Nova works on.'));
    return list.replaceChildren();
  }
  if (!GITHUB_RE.test(repo)) return box.replaceChildren(pill('warn', 'write it as owner/name'));
  box.replaceChildren(pill('', 'checking GitHub…'));
  lookUpRepo(repo, branch).then(info => {
    if (box.dataset.ticket !== ticket) return;
    if (!info.found) { box.replaceChildren(repoProblem(info.error || 'GitHub has no such repository')); return list.replaceChildren(); }
    const link = el('a', 'pill ok', `github.com/${info.name}`); link.href = info.url; link.target = '_blank'; link.rel = 'noopener';
    const out = [link, pill('', info.private ? 'private' : 'public'), info.canPush ? pill('ok', 'you can push') : pill('warn', `read-only for you: Nova can't push here`)];
    out.push(info.branchExists ? pill('ok', `branch ${branch} found`) : pill('bad', `no branch ${branch} on GitHub`));
    if (info.defaultBranch && info.defaultBranch !== branch) out.push(pill('', `default branch is ${info.defaultBranch}`));
    if (remotes) {
      const r = remotes.find(x => x.github?.toLowerCase() === info.name.toLowerCase());
      if (r) out.push(pill('ok', `your folder's remote ${r.name}`));
      else {
        const name = [info.name.split('/')[0].toLowerCase(), 'github', 'nova'].find(n => !remotes.some(x => x.name === n)) || 'nova-github';
        const cmd = `git -C '${p.path}' remote add ${name} https://github.com/${info.name}.git`;
        const copy = el('button', 'btn sm', 'Copy'); copy.type = 'button';
        copy.onclick = () => navigator.clipboard.writeText(cmd).then(() => toast('live', 'Copied', 'Run it in Terminal, then come back.'), () => toast('alert', 'Could not copy', 'Select the command and copy it.'));
        out.push(pill('warn', 'no remote in your folder points here; jobs need one:'), el('code', null, cmd), copy);
      }
    }
    box.replaceChildren(...out);
    list.replaceChildren(...(info.branches || []).map(n => { const o = el('option'); o.value = n; return o; }));
    onInfo?.(info);
  });
}
// The repository and branch inputs for `p`, with the status line and branch list they drive. `inDraft` marks Settings unsaved as you type.
function repoFields(p, remotes, onInfo, inDraft = true) {
  const box = el('div', 'ghstat'); const list = el('datalist'); list.id = 'branches-' + Math.random().toString(36).slice(2);
  let timer; const check = () => repoStatus(box, list, p, remotes, onInfo); const later = () => { clearTimeout(timer); timer = setTimeout(check, 500); };
  const input = (value, onInput) => { const i = el('input', 'input'); i.value = value ?? ''; Object.assign(i, { spellcheck: false, autocomplete: 'off' }); i.style.fontFamily = 'var(--mono)'; i.oninput = () => { onInput(i.value); if (inDraft) markDirty(); later(); }; return i; };
  const repo = input(p.repo, v => (p.repo = slugOf(v) || undefined));
  const base = input(p.base ?? 'main', v => (p.base = v.trim() || 'main'));
  repo.placeholder = 'owner/name'; base.setAttribute('list', list.id);
  // a pasted link, or one typed out in full, is shown as owner/name once it's in
  const tidy = () => { if (p.repo && GITHUB_RE.test(p.repo) && repo.value.trim() !== p.repo) repo.value = p.repo; };
  repo.addEventListener('paste', () => setTimeout(tidy)); repo.addEventListener('change', tidy);
  check();
  return { repo, base, box, list, check };
}

/** How a project's accounts are used: by an expert per task. A config that still says teams mode hears that it is gone. */
function accountsHint(p) {
  const n = p.accounts.length;
  const gone = p.mode === 'teams' ? ' Teams mode is gone: this project is worked by experts, and its "mode": "teams" no longer does anything.' : '';
  if (!n) return `Assign at least one account.${gone}`;
  return `${n > 1 ? `Runs on ${n} accounts: each task's expert starts on the one with the most room.` : 'Runs on one account: each task gets an expert of its own.'}${gone}`;
}

/** Why a repository can't be looked up. A pill never wraps, so a sentence from gh is a line of its own, or its end would be cut off. */
const repoProblem = words => (words.length > 40 ? el('small', 'muted', words) : pill('bad', words));
function renderProjectsPane() {
  const pane = $('projBox'); const cards = [];
  const accts = Object.keys(draft.accounts);
  for (const [key, p] of Object.entries(draft.projects)) {
    p.accounts ??= []; p.neverAccounts ??= []; p.setup ??= []; p.requiredChecks ??= [];
    const card = el('details', 'card pset'); card.open = projOpen === key; card.ontoggle = () => { if (card.open) projOpen = key; else if (projOpen === key) projOpen = null; };
    const h = el('summary'); h.append(pdot(key), el('h3', null, p.label || key), el('span', 'sub', key), el('span', 'faint', `${p.repo ?? 'no repository'} · ${p.base ?? 'main'} · ${(p.accounts || []).map(accountName).join(' + ') || 'no account'}`));
    const chk = SET.projectChecks[key]; if (chk && !chk.git) h.append(el('span', 'pill warn', chk.exists ? 'not a git repo' : 'folder not found'));
    const rm = el('button', 'btn sm danger', 'Remove project'); rm.onclick = () => { if (confirm(`Remove ${key} from Nova? Nothing in the repo is touched.`)) { delete draft.projects[key]; markDirty(); redrawPane(); } };
    const state = el('div', 'seg');
    for (const [paused, l] of [[false, 'Active'], [true, 'Paused']]) { const bt = el('button', null, l); bt.type = 'button'; bt.setAttribute('aria-pressed', String(!!p.paused === paused)); bt.onclick = () => { if (paused) p.paused = true; else delete p.paused; markDirty(); redrawPane(); }; state.append(bt); }
    // Nova's own project (src/improve.ts SELF_PROJECT): a phone may update Nova from its repository and branch, so on a phone they don't change and it has no Remove
    const macOnly = PHONE_APP && key === 'nova';
    const right = el('div', 'right'); right.append(state, ...(macOnly ? [] : [rm])); right.onclick = e => e.preventDefault(); h.append(right);
    const b = el('div', 'card-b form');
    // the folder's remotes are known for the saved folder only
    const gh = repoFields(p, SET.config.projects[key]?.path === p.path ? chk?.remotes : null);
    gh.repo.disabled = PHONE_APP; gh.base.disabled = macOnly;
    const r1 = el('div', 'field-row'); r1.append(field('Branch', gh.base, `Jobs start from this branch and their pull requests go to it.${macOnly ? ' Changed only on your Mac.' : ''}`), field('Merge method', selectInput([['', "The repository's default"], ['merge', 'Merge commit'], ['squash', 'Squash'], ['rebase', 'Rebase']], p.mergeMethod ?? '', v => { if (v) p.mergeMethod = v; else delete p.mergeMethod; markDirty(); }), 'How your merges land.'), field('Name shown', textInput(p.label ?? key, v => (p.label = v || undefined))));
    // the folder Nova reads its checkout from changes only on the Mac
    const pathIn = textInput(p.path, v => (p.path = v), { disabled: PHONE_APP }); pathIn.style.fontFamily = 'var(--mono)';
    b.append(field('GitHub repository', gh.repo, `owner/name, or paste its link. Jobs push here and open their pull requests here.${PHONE_APP ? ' Changed only on your Mac.' : ''}`), r1, gh.box, gh.list, field('Repository folder', pathIn, `Your checkout of that repository. Nova never edits it; jobs work in their own copies.${PHONE_APP ? ' Changed only on your Mac.' : ''}`));
    const assign = el('div', 'assign');
    for (const a of accts) {
      const mode = p.accounts.includes(a) ? 'uses' : p.neverAccounts.includes(a) ? 'never' : 'off';
      const row = el('div', 'row'); row.append(dot(acctClass(a)), el('span', null, accountName(a)));
      const tg = el('div', 'seg');
      for (const [m, l] of [['uses', 'Runs here'], ['off', 'Not assigned'], ['never', 'Never']]) {
        const bt = el('button', m === 'never' ? 'never' : '', l); bt.type = 'button'; bt.setAttribute('aria-pressed', String(mode === m));
        bt.onclick = () => { p.accounts = p.accounts.filter(x => x !== a); p.neverAccounts = p.neverAccounts.filter(x => x !== a); if (m === 'uses') p.accounts.push(a); if (m === 'never') p.neverAccounts.push(a); markDirty(); redrawPane(); };
        tg.append(bt);
      }
      row.append(tg); assign.append(row);
    }
    b.append(field('Accounts', assign, accountsHint(p)));
    // its pill says what is wrong: this says what to do about it, first thing in the open card
    if (chk && !chk.git && !PHONE_APP) b.prepend(el('p', 'hint', chk.exists ? `${p.path} isn't a git checkout, and jobs start from one. Clone the repository there, or point Repository folder at your checkout.` : `Nothing is at ${p.path} yet, and jobs start from a checkout there. ${p.repo ? `Clone it with gh repo clone ${p.repo} ${p.path}` : 'Clone the repository there'}, or point Repository folder at your checkout.`));
    if (Object.keys(draft.contexts || {}).length) b.append(field('Context', selectInput([['', 'None'], ...Object.entries(draft.contexts).map(([k, c]) => [k, c.label || k])], p.context ?? '', v => { if (v) p.context = v; else delete p.context; markDirty(); }), 'Which side of your work it belongs to: its lines and cards say so, and the ways of working noted for that context hold here.'));
    b.append(cmdEditor(p.requiredChecks, 'Required checks', 'Every change must pass these, on top of the checks its expert reports. Leave empty to let the expert choose per change.'));
    b.append(cmdEditor(p.setup, 'Setup commands', 'Run in each new worktree, e.g. installing dependencies. Verify also installs from lockfiles when it needs to.'));
    b.append(field('Check time limit (minutes)', numInput(p.checkTimeoutMinutes ?? 60, v => (p.checkTimeoutMinutes = v || undefined), { min: 1, max: 600 }), 'How long one check may run before verify stops it.'));
    b.append(field('Review request', textInput(p.reviewRequest ?? '', v => (p.reviewRequest = v.trim() || undefined)), 'A comment Nova posts on each pull request it opens, to ask a review bot to read it, like @coderabbitai review. Its serious findings go back to the expert. Empty: Nova posts nothing.'));

    card.append(h, b); cards.push(card);
  }
  const add = el('div', 'empty box'); add.append(icon('plus'), el('span', null, 'New projects come from your GitHub repositories, on the Projects page.'), btn('Add a project', 'sm', () => { go('projects'); toggleProjectAdd(true); }));
  // a project names a folder on the Mac, so it is added there
  pane.replaceChildren(contextsCard(), remoteCard(), ...cards, ...(PHONE_APP ? [el('p', 'muted', 'Add a project on your Mac: it names a folder there.')] : [add]));
}

/**
 * The VM sessions Nova may send a task to through its desk, by the names Remote Control lists them with; a production
 * one only on the owner's own words for that task. With none named, Nova sends nothing.
 */
function remoteCard() {
  draft.remote ??= {}; draft.remote.sessions ??= [];
  const list = draft.remote.sessions;
  const card = el('div', 'card'), h = el('div', 'card-h'), b = el('div', 'card-b form');
  h.append(el('h2', null, 'VM sessions'), el('span', 'sub', "Claude sessions on remote VMs that Nova may send a task to, by the name Remote Control lists. A session started with a name of its own keeps it; others are named after their conversation, which changes."));
  list.forEach((s, i) => {
    const row = el('div', 'field-row');
    const kind = el('div', 'seg');
    for (const [prod, l] of [[false, 'Dev or test'], [true, 'Production']]) {
      const bt = el('button', null, l); bt.type = 'button'; bt.setAttribute('aria-pressed', String(!!s.production === prod));
      bt.onclick = () => { if (prod) s.production = true; else delete s.production; markDirty(); redrawPane(); };
      kind.append(bt);
    }
    // its connection, while one is open: waiting for the owner's next task, or on one, and theirs to close
    const conn = (S?.connections ?? []).find(c => c.session === s.name);
    let line = null;
    if (conn) {
      line = el('div', 'inline conn');
      line.append(el('span', 'pill done', conn.waiting ? 'Connected · waiting for your next task' : `Connected · on VM task ${conn.task}`), btn('Disconnect', 'sm', async () => {
        try { await post('/api/remote/disconnect', { session: s.name }); toast('live', `Disconnected from ${s.name}`, 'Its next task opens a new connection.'); } catch (e) { toast('bad', "Couldn't disconnect", e.message); }
        refresh();
      }));
    }
    row.append(field('Session', textInput(s.name, v => (s.name = v.trim()))), field('Machine', kind, s.production ? 'Nova sends it a task only on your own words for that task.' : ''), btn('Remove', 'sm danger', () => { list.splice(i, 1); markDirty(); redrawPane(); }));
    b.append(row);
    if (line) b.append(line);
  });
  if (!list.length) b.append(el('p', 'muted', 'None named: Nova sends nothing to any VM.'));
  // what is typed here changes nothing until Add
  const name = el('input', 'input'); name.placeholder = 'Build VM';
  const add = btn('Add a session', 'sm', () => {
    const n = name.value.trim();
    if (!n) return toast('bad', 'Name the session', 'As Remote Control lists it.');
    if (list.some(s => s.name === n)) return toast('bad', 'It is already there', `${n} is named.`);
    list.push({ name: n }); markDirty(); redrawPane();
  }, 'plus');
  const r = el('div', 'field-row'); r.append(field('Session', name), add);
  b.append(r);
  card.append(h, b);
  return card;
}

const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/**
 * The owner's contexts: each one's name and work hours. While one's hours last, Nova holds the other contexts' routine news
 * for their next brief. Each project picks its context on its own card below.
 */
function contextsCard() {
  draft.contexts ??= {};
  const card = el('div', 'card'), h = el('div', 'card-h'), b = el('div', 'card-b form');
  h.append(el('h2', null, 'Contexts'), el('span', 'sub', `Your sides of work, such as a day job and a side business. ${S.briefPaused ? "Your brief is paused, so every side's news reaches you as it comes. Resume it in Automations, and during one's work hours the others' routine news waits for the next brief; decisions and failures still reach you." : "During one's work hours, the others' routine news waits for your next brief; decisions and failures still reach you."}`));
  for (const [key, c] of Object.entries(draft.contexts)) {
    const box = el('div', 'ctx-row');
    const days = el('div', 'seg');
    for (const d of WEEK) {
      const bt = el('button', null, d[0].toUpperCase() + d.slice(1)); bt.type = 'button'; bt.setAttribute('aria-pressed', String(!!c.hours?.days.includes(d)));
      bt.onclick = () => {
        // the first day gives it hours; taking the last one away leaves it with none
        const on = new Set(c.hours?.days ?? []); if (on.has(d)) on.delete(d); else on.add(d);
        if (!on.size) delete c.hours; else c.hours = { start: '08:00', end: '16:00', ...c.hours, days: WEEK.filter(x => on.has(x)) };
        markDirty(); redrawPane();
      };
      days.append(bt);
    }
    const time = (k, label) => { const i = el('input', 'input'); i.type = 'time'; i.value = c.hours?.[k] ?? ''; i.disabled = !c.hours; i.setAttribute('aria-label', `${c.label || key}: ${label}`); i.onchange = () => { if (c.hours && i.value) { c.hours[k] = i.value; markDirty(); } }; return i; };
    const tz = textInput(c.hours?.tz ?? '', v => { if (!c.hours) return; if (v.trim()) c.hours.tz = v.trim(); else delete c.hours.tz; }, { placeholder: "the Mac's clock", disabled: !c.hours });
    const rm = btn('Remove', 'sm danger', () => {
      if (!confirm(`Remove the context ${c.label || key}? Its projects keep working, with no context.`)) return;
      delete draft.contexts[key];
      for (const p of Object.values(draft.projects)) if (p.context === key) delete p.context;
      markDirty(); redrawPane();
    });
    const r1 = el('div', 'field-row'); r1.append(field('Name', textInput(c.label, v => (c.label = v)), key), field('Work days', days));
    const r2 = el('div', 'field-row'); r2.append(field('From', time('start', 'work hours from')), field('To', time('end', 'work hours to')), field('Clock', tz, 'A time zone like Asia/Tokyo'));
    // its tasks: keys of their own in Nova's tracker, or a Linear team's issues
    const letters = (c.label || key).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 3);
    const keys = textInput(c.key ?? '', v => { v = v.trim().toUpperCase(); if (v) c.key = v; else delete c.key; }, { placeholder: letters, maxLength: 5, disabled: !!c.linear });
    keys.setAttribute('aria-label', `${c.label || key}: its tasks' keys`);
    const team = textInput(c.linear ?? '', v => { v = v.trim().toUpperCase(); if (v) c.linear = v; else delete c.linear; keys.disabled = !!c.linear; }, { placeholder: 'none', maxLength: 7 });
    team.setAttribute('aria-label', `${c.label || key}: its Linear team`);
    const r3 = el('div', 'field-row'); r3.append(field('Task keys', keys, `Its tasks in Nova read ${c.key || letters || 'ABC'}-1, ${c.key || letters || 'ABC'}-2…`), field('Linear team', team, "With a team's key (THE), its tasks are that team's Linear issues, and Nova keeps none of them."));
    box.append(r1, r2, r3, rm);
    b.append(box);
  }
  // what is typed here changes nothing until Add
  const key = el('input', 'input'), label = el('input', 'input');
  key.placeholder = 'acme'; label.placeholder = 'Acme';
  const add = btn('Add a context', 'sm', () => {
    const k = key.value.trim(), l = label.value.trim() || k;
    if (!/^[A-Za-z0-9_.-]+$/.test(k)) return toast('bad', 'Name the context', 'Its key takes letters, digits, dots, dashes and underscores.');
    if (draft.contexts[k]) return toast('bad', 'It is already there', `There is a context called ${k}.`);
    draft.contexts[k] = { label: l }; markDirty(); redrawPane();
  }, 'plus');
  const r = el('div', 'field-row'); r.append(field('Key', key), field('Name', label));
  b.append(r, add);
  card.append(h, b);
  return card;
}

const MODEL_NAMES = { 'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-haiku-5-5': 'Haiku 5.5' };
function renderRolesPane() {
  const pane = $('paneRoles');
  const card = el('div', 'card'); const h = el('div', 'card-h'); h.append(el('h2', null, 'Roles & models'), el('span', 'sub', 'Changes apply to the next agent of that role. They save right away.'));
  const wrap = el('div'); wrap.style.overflowX = 'auto';
  const t = el('table', 'roles'); const th = el('tr'); for (const x of ['Role', 'What it does', 'Model', 'Effort', 'Last 7 days', 'Rights']) th.append(el('th', null, x)); t.append(th);
  for (const r of SET.roles) {
    const tr = el('tr'); const name = el('td'); name.append(roleTag(r.name));
    const desc = el('td'); desc.append(el('span', 'muted', r.description));
    const model = selectInput(SET.models.map(m => [m, MODEL_NAMES[m] || m]), r.model, async v => { await saveRole(r.name, v, r.effort); });
    const effort = selectInput([['', 'default'], ...SET.efforts.map(e => [e, e])], r.effort || '', async v => { await saveRole(r.name, r.model, v || null); });
    const md = el('td'); md.append(model); const ef = el('td'); ef.append(effort);
    const rights = el('td'); rights.append(el('span', 'pill ' + (r.writes ? 'info' : ''), r.writes ? 'writes in its worktree' : 'read-only'), el('span', null, ' '), r.canAsk ? el('span', 'pill warn', 'can ask you') : el('span'));
    tr.append(name, desc, md, ef, weekCell(r), rights); t.append(tr);
  }
  wrap.append(t); card.append(h, wrap);
  const note = el('div', 'card'); const nb = el('div', 'card-b'); nb.append(el('p', 'muted', 'Higher effort thinks harder and uses more of the account\'s limits. Last 7 days shows each role\'s runs: the typical and slow minutes, what they cost, and how they ended. Each run stops at its role\'s time limit. The rules each role must follow are code and can\'t be changed here.')); note.append(nb);
  pane.replaceChildren(card, note);
}
/** A role's last week: how many runs, typical and slow minutes, spend, and how they ended. */
function weekCell(r) {
  const td = el('td'); const w = r.week;
  if (!w) { td.append(el('span', 'muted', r.maxMinutes ? `no runs · stops at ${r.maxMinutes} min` : 'no runs')); return td; }
  const ends = Object.entries(w.outcomes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(', ');
  td.append(el('span', null, `${w.runs} run${w.runs === 1 ? '' : 's'} · ${Math.round(w.medianMinutes)} min typical, ${Math.round(w.p90Minutes)} slow · $${w.costUsd.toFixed(2)}`), el('br'), el('span', 'muted', `${ends}${r.maxMinutes ? ` · stops at ${r.maxMinutes} min` : ''}`));
  return td;
}
async function saveRole(name, model, effort) {
  try { await api(`/api/roles/${name}`, { method: 'PUT', body: JSON.stringify({ model, effort }) }); toast('live', `${name} updated`, `${MODEL_NAMES[model] || model}${effort ? ' at ' + effort : ''}. The next ${name} uses it.`); await loadSettings(); redrawPane(); }
  catch (e) { toast('bad', 'Could not change the role', e.message); }
}


// Phones: a code that pairs one, the paired ones, and cutting one off. The phone app itself is served on a port of its own.
let PHONES = null, PAIRING = null, pairTimer = null;
async function loadPhones() { try { PHONES = await api('/api/phones'); } catch (e) { PHONES = { error: e.message }; } if (!PHONES.pairing) PAIRING = null; }
// the QR code as squares on white, with the quiet zone scanners need around it
function qrSvg(rows) {
  const ns = 'http://www.w3.org/2000/svg', n = rows.length, q = 4;
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', `0 0 ${n + q * 2} ${n + q * 2}`); svg.setAttribute('class', 'qr'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'QR code that opens Nova on your phone');
  const bg = document.createElementNS(ns, 'rect'); bg.setAttribute('width', String(n + q * 2)); bg.setAttribute('height', String(n + q * 2)); bg.setAttribute('fill', '#fff');
  let d = ''; rows.forEach((r, y) => { for (let x = 0; x < n; x++) if (r[x] === '1') d += `M${x + q} ${y + q}h1v1h-1z`; });
  const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); p.setAttribute('fill', '#000');
  svg.append(bg, p); return svg;
}
function renderPhonesPane() {
  const pane = $('panePhones');
  if (!PHONES) { pane.replaceChildren(empty('Reading the phones…')); loadPhones().then(() => { if (settingsTab === 'phones') renderPhonesPane(); }); return; }
  if (PHONES.error) { pane.replaceChildren(empty(`Couldn't read the phones: ${PHONES.error}`)); return; }
  const c1 = el('div', 'card'); const b1 = el('div', 'card-b form'); b1.append(el('p', 'label', 'Phone access'));
  if (!PHONES.on) {
    b1.append(el('p', null, 'Phone access is off. Your iPhone reaches Nova over your Tailscale tailnet, through a listener of its own on this Mac; the dashboard\'s port is never published.'));
    const steps = el('ol', 'steps-ol');
    steps.append(el('li', null, 'Install Tailscale on this Mac and the iPhone, signed in to the same account, with MagicDNS and HTTPS certificates on.'),
      el('li', null, 'Add "phone": { "port": 4748, "hosts": ["<this-mac>.<tailnet>.ts.net"] } to nova.config.json, then restart Nova.'),
      el('li', null, 'Publish it to your tailnet: tailscale serve --bg 4748'));
    b1.append(steps);
  } else {
    b1.append(el('p', null, PHONES.address ? `Your phone reaches Nova at ${PHONES.address}, on your tailnet only. Nova listens for it on 127.0.0.1:${PHONES.port}, and tailscale serve --bg ${PHONES.port} publishes it.` : `Nova listens for phones on 127.0.0.1:${PHONES.port}. Add this Mac's tailnet name to "phone.hosts" in nova.config.json so the QR code points at it.`));
    clearTimeout(pairTimer);
    if (PAIRING && PHONES.pairing && PAIRING.until > Date.now()) {
      const box = el('div', 'pairbox'), info = el('div', 'pairinfo');
      info.append(el('span', 'muted', 'Pairing code'), el('b', 'paircode', `${PAIRING.code.slice(0, 4)}-${PAIRING.code.slice(4)}`), el('small', 'muted', `Works once, until ${time(PAIRING.until)}. Five wrong tries end it.`));
      const steps = el('ol', 'steps-ol');
      steps.append(el('li', null, `Scan this with the iPhone's camera, or open ${PAIRING.url.split('#')[0]} in Safari.`), el('li', null, 'Share → Add to Home Screen.'), el('li', null, 'Open Nova from the Home Screen and enter the code.'));
      const stop = el('button', 'btn sm', 'Cancel the code'); stop.onclick = async () => { await api('/api/phones/pair', { method: 'DELETE' }).catch(() => {}); PAIRING = null; await loadPhones(); renderPhonesPane(); };
      const acts = el('div', 'chips'); acts.append(stop);
      info.append(steps, acts); box.append(qrSvg(PAIRING.qr), info); b1.append(box);
      pairTimer = setTimeout(async () => { await loadPhones(); if (page === 'settings' && settingsTab === 'phones') renderPhonesPane(); }, PAIRING.until - Date.now() + 500);
    } else {
      const pair = el('button', 'btn primary', PHONES.phones.length ? 'Pair another phone' : 'Pair a phone');
      pair.onclick = async () => { pair.disabled = true; try { PAIRING = await api('/api/phones/pair', { method: 'POST' }); await loadPhones(); renderPhonesPane(); } catch (e) { toast('bad', 'No code', e.message); pair.disabled = false; } };
      const acts = el('div', 'chips'); acts.append(pair);
      b1.append(acts);
    }
  }
  c1.append(b1);
  const c2 = el('div', 'card'); const b2 = el('div', 'card-b form'); b2.append(el('p', 'label', 'Paired phones'));
  if (!PHONES.phones.length) b2.append(el('p', 'muted', 'No phone is paired.'));
  for (const ph of PHONES.phones) {
    const row = el('div', 'phone-row'), t = el('div');
    t.append(el('b', null, ph.name), el('small', 'muted', ` · paired ${when(ph.paired_at)} · ${ph.last_seen ? `last seen ${agoLong(ph.last_seen)}` : 'not seen since'} · notifications ${ph.push ? 'on' : 'off'}`));
    const acts = el('div', 'chips');
    if (ph.push) {
      const test = el('button', 'btn sm', 'Send a test notification');
      test.onclick = async () => { test.disabled = true; try { const r = await api(`/api/phones/${ph.id}/test`, { method: 'POST' }); toast(r.sent ? 'live' : 'bad', r.sent ? 'Sent' : 'Not sent', r.sent ? `It reaches ${ph.name} in a moment.` : 'The Activity page says why.'); } catch (e) { toast('bad', 'Not sent', e.message); } test.disabled = false; };
      acts.append(test);
    }
    const cut = el('button', 'btn sm danger', 'Revoke');
    cut.onclick = async () => { if (!confirm(`Cut off ${ph.name}? Its token stops working at once, its notifications stop, and pairing it again needs a new code.`)) return; try { await api(`/api/phones/${ph.id}/revoke`, { method: 'POST' }); toast('none', `${ph.name} is cut off`, 'Its token no longer works.'); } catch (e) { toast('bad', 'Could not', e.message); } await loadPhones(); renderPhonesPane(); };
    acts.append(cut);
    row.append(t, acts); b2.append(row);
  }
  b2.append(el('small', 'muted', 'Each phone has its own token, and this Mac keeps only a hash of it. Pair phones only: a browser on this Mac would keep its token where agents can read it.'));
  c2.append(b2);
  // on the phone: this phone, and the list to cut one off from; a new phone is paired on the Mac
  pane.replaceChildren(...(PHONE_APP ? [thisPhoneCard(), c2] : [c1, c2]));
}
async function saveSettings() {
  const btn = $('save'); btn.disabled = true; $('saveMsg').textContent = 'Saving…';
  try {
    const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ config: draft }) });
    clearDirty(); await loadSettings(); freshDraft(); redrawPane(); refresh();
    toast('live', 'Settings saved', [r.restartNeeded?.length ? `Restart Nova to apply: ${r.restartNeeded.join(', ')}.` : 'Applied to the running Nova.', ...(r.warnings || [])].join(' '));
  } catch (e) { $('saveMsg').textContent = 'Not saved: ' + e.message; toast('bad', 'Not saved', e.message); }
  finally { btn.disabled = false; }
}
