// Part 7: the Nova dock, on every page. The main chat with Nubla and Nova: day by day, Nova's words as rich text, its
// questions as buttons, what each line is about as chips, and the composer with the .env panel. Above it, the streams:
// one row per objective under way, whose news and whose own Nova conversation are in its thread; the main chat gets a
// headline from each. Clear empties the main chat's view and starts Nova's conversation there afresh.
'use strict';
let chatAll = false, chatPending = null;

function renderDock() {
  if (!S) return;
  const thinking = !!S.nova?.thinking;
  const mark = $('dockMark');
  if (thinking) mark.setAttribute('state', 'thinking'); else mark.removeAttribute('state');
  if (thinking) $('brandMark').setAttribute('state', 'thinking'); else $('brandMark').removeAttribute('state');
  const working = (S.jobs || []).filter(active).length;
  // the voice's buttons show once Nova can read aloud (a key and a voice) and hear (a key)
  const ar = $('autoRead'), mic = $('micBtn');
  if (ar) { ar.hidden = !voiceReady(); ar.setAttribute('aria-pressed', String(autoRead())); }
  if (mic) mic.hidden = !S.voice?.ready?.hear;
  quietForCall();
  renderCall();
  // who the owner is talking with: Nubla, their secretary, first; Nova, their CTO, once they summon it
  const withNova = S.talk?.with === 'nova', who = $('dockWho'), sw = $('talkSwitch');
  if (who) who.textContent = withNova ? 'Nova' : 'Nubla';
  if (sw) { sw.hidden = false; sw.textContent = withNova ? 'Back to Nubla' : 'Talk to Nova'; sw.title = withNova ? 'Nubla, your secretary, answers you again' : 'Bring Nova, your CTO, to talk with you directly'; }
  // their message goes to whoever they talk with
  const say = $('sayText');
  if (say) { say.placeholder = `Ask ${withNova ? 'Nova' : 'Nubla'} anything, on any project…`; say.setAttribute('aria-label', `Message to ${withNova ? 'Nova' : 'Nubla'}`); }
  const st = $('dockState');
  st.textContent = !online ? 'Offline: is Nova running?' : thinking ? 'Thinking…' : working ? `Ready · ${working} job${working === 1 ? '' : 's'} moving` : 'Ready';
  st.className = thinking ? 'is-thinking' : '';
  const clear = $('chatClear'); if (clear) clear.onclick = clearChat;
  if (!dockVisible()) return;
  renderStreams();
  const box = $('msgs');
  // never redraw under the owner typing their own answer to a question
  if (box.contains(document.activeElement) && typing()) return;
  // Nova's live steps are in the key, so each new step redraws the dock
  once('talk', [S.chat.map(c => [c.id, c.chosen, c.choices ? 1 : 0, c.about?.task?.title, c.about?.project, c.steps?.length ?? 0, c.step_count ?? 0, c.thought_count ?? 0, c.worked_ms ?? null]), thinking, novaLive(), S.nova?.aside ?? null, liveAll, chatAll, chatPending, projects().length], () => keepFocus(box, () => drawChat(box, thinking)));
}
function drawChat(box, thinking) {
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const lastOwner = Math.max(0, ...S.chat.filter(c => c.who === 'ziad').map(c => c.id));
  const rows = chatAll ? S.chat : S.chat.slice(-80);
  const nodes = [];
  if (rows.length < S.chat.length) nodes.push(btn(`Show ${S.chat.length - rows.length} earlier`, 'ghost sm more-btn', () => { chatAll = true; drawn.talk = null; renderDock(); }));
  let day = null, prevC = null;
  for (const c of rows) {
    const d = dayLabel(c.at);
    if (d !== day) { day = d; nodes.push(el('div', 'day', d)); prevC = null; }
    nodes.push(chatLine(c, prevC, lastOwner));
    prevC = c;
  }
  if (chatPending && !S.chat.some(c => c.who === 'ziad' && c.text === chatPending && c.at > Date.now() - 60_000)) {
    const m = el('div', 'm ziad'); const b = el('div', 'bubble', chatPending); b.style.opacity = '.6'; m.append(b); nodes.push(m);
  } else chatPending = null;
  if (thinking) nodes.push(novaWorking(novaLive()), ...streamingReplies());
  if (!S.chat.length) nodes.push(empty(S.streams?.length ? 'Each piece of work reports in its own thread above. Say what you want done, on any project.' : 'Say what you want done, on any project.', 'chat'));
  box.replaceChildren(...nodes);
  if (atBottom || nodes.length < 6) scrollChat();
}
function scrollChat() { const b = $('msgs'); b.scrollTop = b.scrollHeight; }

/** One line of the chat, as its speaker. */
function chatLine(c, prevC, lastOwner) {
  // a line goes on from the one before when the same one said it: Nubla's and Nova's lines are apart
  const cont = prevC && prevC.who === c.who && (prevC.persona ?? null) === (c.persona ?? null) && c.at - prevC.at < 5 * 60_000 && c.who !== 'system';
  if (c.who === 'system') {
    const m = el('div', 'm system'); m.dataset.id = c.id;
    const b = el('div', 'sys-b'), r = rich(c.text);
    r.lastChild?.append?.(el('time', null, time(c.at)));
    b.append(r);
    const ab = aboutRow(c); if (ab) b.append(ab);
    m.append(whoIcon('system'), b);
    return m;
  }
  const nubla = c.who === 'nova' && c.persona === 'nubla';
  const m = el('div', 'm ' + c.who + (nubla ? ' nubla' : '') + (cont && c.kind !== 'brief' ? ' cont' : '') + (c.kind === 'brief' ? ' brief' : '')); m.dataset.id = c.id;
  if (c.who === 'ziad') {
    if (!cont || c.kind === 'thread') { const h = el('div', 'm-h'); if (c.kind === 'thread') h.append(el('span', null, `in its thread, to ${c.about?.task?.experts ? 'its expert' : c.about ? `the ${c.about.projectLabel} lead` : 'its lead'} ·`)); h.append(el('time', null, time(c.at))); m.append(h); }
    m.append(el('div', 'bubble', c.text));
    const ab = aboutRow(c); if (ab) m.append(ab);
    return m;
  }
  // a watcher's line starts with who it is: "My app git watcher: …"
  const by = c.who === 'watcher' ? /^([^:]{3,48}):\s*/.exec(c.text) : null;
  if (!cont || c.kind === 'brief') {
    const h = el('div', 'm-h');
    if (c.who === 'nova') { h.append(...whoMark(nubla), el('b', null, nubla ? 'Nubla' : 'Nova')); if (c.kind === 'brief') h.append(pill('accent', 'brief')); }
    else { h.append(whoIcon('watcher'), el('b', null, by ? by[1].replace(/ git watcher$/i, ' watcher') : 'Git watcher')); }
    h.append(el('time', null, time(c.at)));
    if (voiceReady()) h.append(speakButton(c.id));
    m.append(h);
  } else if (voiceReady()) m.append(speakButton(c.id));
  m.append(rich(by ? c.text.slice(by[0].length) : c.text));
  const ab = aboutRow(c); if (ab) m.append(ab);
  const links = linkChips(c.text); if (links) m.append(links);
  if (c.choices?.options?.length) m.append(choicesBox(c, lastOwner > c.id));
  // "merge N" typed on the phone: the button that opens its merge dialog
  if (c.choices?.merge) m.append(mergeOffer(c.choices.merge));
  const wf = workedFold(c); if (wf) m.append(wf);
  return m;
}

// ---------- Nova's voice: a line read aloud, replies read as they come, and the owner's speech into the box ----------
const AUTO_READ = 'nova-voice-auto';
// the server says whether the service in use can read aloud and hear: OpenAI with its key, ElevenLabs with a key and a voice
const voiceReady = () => !!S?.voice?.ready?.speak;
/** Whether this device reads Nova's new replies aloud by itself. */
const autoRead = () => voiceReady() && store.get(AUTO_READ) === '1';
let playing = null, hearing = null;
function speakButton(id) {
  const b = el('button', 'icon-btn speak'); b.type = 'button'; b.dataset.id = String(id); b.title = 'Read aloud'; b.setAttribute('aria-label', 'Read this aloud');
  b.setAttribute('aria-pressed', String(playing?.id === id)); b.append(icon('speaker'));
  b.onclick = () => speakLine(id);
  return b;
}
/** Reads a line aloud in Nova's voice; the same line again stops it. One line plays at a time. */
// lines read aloud by themselves take turns: each starts when the one before it ends. A call speaks Nova's replies
// itself, so while one is on, this page's or another's (the Mac's, or a phone's), the page reads none by itself
const aloud = [];
/** A call is on, here or on another of the owner's screens. */
const callOn = () => !!call || !!S?.voice?.call?.live;
function readAloud(id) { if (callOn()) return; if (!aloud.includes(id)) aloud.push(id); if (!playing) nextAloud(); }
let callWasOn = false;
/** A call starting anywhere stops what this page was reading aloud by itself, and drops what waited: it would play over the call. */
function quietForCall() {
  const on = callOn();
  if (on && !callWasOn) { aloud.length = 0; stopSpeaking(); }
  callWasOn = on;
}
function nextAloud() { const id = aloud.shift(); if (id) void speakLine(id); }
async function speakLine(id) {
  const again = playing?.id === id;
  stopSpeaking();
  // the same line again stops it, and what was waiting to be read with it
  if (again) { aloud.length = 0; return; }
  const mine = playing = { id, audio: null, url: null };
  markPlaying();
  try {
    const r = await fetch(`/api/voice/chat/${id}`, { headers: authHeaders() });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const url = URL.createObjectURL(await r.blob());
    if (playing !== mine) { URL.revokeObjectURL(url); return; }
    mine.url = url; mine.audio = new Audio(url);
    mine.audio.onended = () => { if (playing === mine) { stopSpeaking(); nextAloud(); } };
    await mine.audio.play();
  } catch (e) { if (playing === mine) stopSpeaking(); toast('bad', "Nova couldn't read it aloud", e.message); nextAloud(); }
}
function stopSpeaking() {
  const p = playing; playing = null;
  if (p?.audio) p.audio.pause();
  if (p?.url) URL.revokeObjectURL(p.url);
  markPlaying();
}
function markPlaying() { document.querySelectorAll('#msgs .speak').forEach(b => b.setAttribute('aria-pressed', String(playing?.id === Number(b.dataset.id)))); }
function toggleAutoRead() {
  store.set(AUTO_READ, autoRead() ? '0' : '1');
  if (!autoRead()) stopSpeaking();
  $('autoRead')?.setAttribute('aria-pressed', String(autoRead()));
}
/** Starts hearing the owner: the microphone records until they let go of the button. */
async function startHearing() {
  if (hearing) return;
  const mine = hearing = { mr: null, stream: null, parts: [] };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (hearing !== mine) { stream.getTracks().forEach(t => t.stop()); return; }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(t => window.MediaRecorder?.isTypeSupported?.(t)) || '';
    mine.stream = stream; mine.mr = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    mine.mr.ondataavailable = e => { if (e.data.size) mine.parts.push(e.data); };
    mine.mr.onstop = () => void heard(new Blob(mine.parts, { type: mine.mr.mimeType || type || 'audio/webm' }), stream);
    mine.mr.start();
    $('micBtn').classList.add('on');
  } catch (e) { if (hearing === mine) hearing = null; toast('bad', "Couldn't use the microphone", e.message); }
}
function stopHearing() {
  const h = hearing; hearing = null;
  $('micBtn').classList.remove('on');
  if (h?.mr && h.mr.state !== 'inactive') h.mr.stop(); else h?.stream?.getTracks().forEach(t => t.stop());
}
/** What the owner said comes into the box, for them to look over and send. */
async function heard(blob, stream) {
  stream.getTracks().forEach(t => t.stop());
  if (blob.size < 1000) return toast('none', 'Hold to talk', 'Hold the button while you speak, then let go.');
  const btn = $('micBtn'); btn.disabled = true;
  try {
    const r = await fetch('/api/voice/listen', { method: 'POST', headers: { ...authHeaders(), 'content-type': blob.type }, body: blob });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(b.error || r.statusText);
    const t = $('sayText'); t.value = [t.value.trim(), b.text].filter(Boolean).join(' '); t.focus(); autosize(t);
  } catch (e) { toast('bad', "Nova couldn't hear it", e.message); }
  btn.disabled = false;
}

/** What a line is about: its project, its task (a job, objective or pull request) and its account. */
function aboutRow(c) {
  const a = c.about; if (!a) return null;
  const row = el('div', 'about');
  const proj = el('button', 'achip'); proj.type = 'button'; proj.title = `Open ${a.projectLabel} in Projects${a.contextLabel ? ` · ${a.contextLabel}` : ''}${a.accountLabel ? ` · on ${a.accountLabel}` : ''}`;
  // its context first, when it says more than the project's own name
  proj.append(pdot(a.project), el('span', null, a.contextLabel && a.contextLabel !== a.projectLabel ? `${a.contextLabel} · ${a.projectLabel}` : a.projectLabel)); proj.onclick = () => go('projects');
  row.append(proj);
  if (a.task) {
    const t = a.task, name = t.kind === 'job' ? `Job ${t.id}` : t.kind === 'objective' ? `Objective #${t.id}` : `#${t.id}`;
    const chip = t.href ? link('', t.href, 'achip') : el('button', 'achip');
    chip.append(el('b', null, name)); if (t.title) { chip.append(el('span', null, t.title)); chip.title = `${name}: ${t.title}`; }
    if (!t.href) { chip.type = 'button'; chip.onclick = () => openThread(t.kind === 'job' ? threadKeyOfJob(t.id) ?? 'j' + t.id : 'o' + t.id); }
    row.append(chip);
  }
  return row;
}

/** Nova's question with options, as buttons: a press is the owner's answer, and so is their own line typed under it. */
function choicesBox(c, past) {
  const q = c.choices, box = el('div', 'choices' + (past && !c.chosen ? ' past' : '')); box.setAttribute('role', 'group'); box.setAttribute('aria-label', q.question);
  if (q.question.trim() !== String(c.text).trim()) box.append(el('div', 'cq', q.question));
  const labels = q.options.map(o => o.label);
  const answer = async (text, b) => {
    text = text.trim(); if (!text) return;
    box.querySelectorAll('button, input').forEach(x => (x.disabled = true)); b?.classList.add('picked');
    try { await post(`/api/chat/${c.id}/choose`, { answer: text }); }
    catch (e) { toast('bad', 'Not sent', e.message); box.querySelectorAll('button, input').forEach(x => (x.disabled = false)); b?.classList.remove('picked'); return; }
    refresh();
  };
  q.options.forEach((o, i) => {
    const b = el('button', 'chbtn'); b.type = 'button';
    const name = el('b', null, o.label); if (i === 0 && q.recommended) name.append(el('span', 'rec', 'Recommended'));
    b.append(el('span', 'n', String(i + 1)), name); if (o.description) b.append(el('small', null, o.description));
    // an answer said on a call may be misheard: its buttons stay, and their press answers in its place
    if (c.chosen) { b.disabled = !q.aloud; if (c.chosen === o.label) b.classList.add('picked'); }
    b.onclick = () => answer(o.label, b);
    box.append(b);
  });
  if (c.chosen && (q.aloud || !labels.includes(c.chosen))) { const s = el('div', 'said'); s.append(document.createTextNode(q.aloud ? 'You said on the call: ' : 'You answered: '), el('b', null, c.chosen)); box.append(s); }
  if (!c.chosen) {
    const f = el('form', 'own'); const i = el('input', 'input'); i.placeholder = 'Or answer in your own words'; i.setAttribute('aria-label', `Your own answer to: ${q.question}`);
    const go = btn('Send', 'sm'); go.type = 'submit';
    f.onsubmit = e => { e.preventDefault(); answer(i.value); };
    f.append(i, go); box.append(f);
  }
  return box;
}

async function send(text) {
  text = String(text || '').trim(); if (!text) return;
  chatPending = text; drawn.talk = null; renderDock(); scrollChat();
  try { await post('/api/say', { text }); } catch (e) { chatPending = null; toast('bad', 'Could not send', e.message); }
  refresh();
}

// ---------- Nova's steps: live while it works, then folded under its reply ----------
// /api/state sends the turn's steps as nova.live = { since, steps: [{ at, kind: 'step' | 'thought', label }] } while
// Nova works, and each reply's own as chat.steps and chat.worked_ms. Only the latest replies carry their steps: an older
// one has chat.step_count and chat.thought_count, and its fold fetches the steps from /api/chat/<id>/steps when it first
// opens. A label is drawn as text, never as markup.
const LIVE_SHOWN = 8;
// the turn (by its `since`) whose whole list the owner opened, and the replies whose steps they opened
let liveAll = null, liveTimer = null, liveClock = null;
const foldOpen = new Set();
// an older reply's steps, fetched once by line id: { steps } once they came, { error } if they didn't, {} on the way
const foldSteps = new Map();
// the fold drawn last for each older reply, which its steps fill when they come: a redraw makes a new one
const foldFill = new Map();

/** Nova's turn while it works, { since, steps }; null when it isn't working or this Nova sends no live steps. */
const novaLive = () => (S?.nova?.thinking && S.nova.live ? S.nova.live : null);
/** A length of time as the dock says it: "42s", "1m 12s", "1h 5m". */
function spanWords(ms, least = 1) {
  const s = Math.max(least, Math.round((Number(ms) || 0) / 1000)), m = Math.floor(s / 60);
  return s < 60 ? `${s}s` : m < 60 ? `${m}m${s % 60 ? ` ${s % 60}s` : ''}` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}
/** "14 steps": the tool steps, as thoughts aren't steps; a turn of only thoughts counts those. */
function stepCount(steps) {
  const n = steps.filter(s => s.kind !== 'thought').length;
  return countWords(n, steps.length - n);
}
/** "14 steps" for `n` steps, or "3 thoughts" for a turn of only thoughts; null for a turn of neither. */
function countWords(n, t) {
  return n ? `${n} step${n === 1 ? '' : 's'}` : t ? `${t} thought${t === 1 ? '' : 's'}` : null;
}
/** One step as a list item. A thought is set apart; the newest live step is marked as the one Nova is on. */
function stepItem(s, now) {
  const li = el('li', s.kind === 'thought' ? 'thought' : 'step', String(s.label ?? ''));
  if (now) { li.classList.add('now'); li.setAttribute('aria-current', 'step'); }
  return li;
}

/** In place of "Nova is thinking…": how long it has worked, and its steps so far, oldest first. A long list shows its last few. */
function novaWorking(live) {
  const head = el('div', 'thinking'), mk = el('nova-mark'); mk.setAttribute('state', 'thinking');
  head.append(mk, el('span', null, `${S?.talk?.turn === 'nubla' ? 'Nubla' : 'Nova'} is thinking…`));
  if (!live) return head;
  // the time and the steps change all the time: the dock's live region doesn't read them out
  const box = el('div', 'nlive'); box.setAttribute('aria-live', 'off');
  const clock = el('time', 'elapsed', spanWords(Date.now() - live.since, 0)); clock.title = 'Working for';
  head.append(clock); box.append(head);
  liveClock = { node: clock, since: live.since };
  liveTimer ??= setInterval(tickLive, 1000);
  const steps = Array.isArray(live.steps) ? live.steps : [];
  if (!steps.length) return box;
  const all = liveAll === live.since, shown = all ? steps : steps.slice(-LIVE_SHOWN);
  const list = el('ol', 'nsteps'); list.id = 'nliveSteps'; list.setAttribute('aria-label', "Nova's steps so far");
  list.append(...shown.map((s, i) => stepItem(s, i === shown.length - 1)));
  if (steps.length > LIVE_SHOWN) {
    const more = btn(all ? 'Show fewer' : `Show ${steps.length - shown.length} earlier`, 'ghost xs nsteps-more', () => { liveAll = all ? null : live.since; renderDock(); });
    more.dataset.focus = 'live-more'; more.setAttribute('aria-expanded', String(all)); more.setAttribute('aria-controls', list.id);
    box.append(more);
  }
  box.append(list);
  return box;
}
/**
 * Nova's replies while it writes them: the turn under way's, and a quick reply beside a full turn. The text is drawn as
 * rich text as it grows (richStream, in rich.js), and the finished line takes its place; /api/events sends the text as
 * it grows (novaText).
 */
function streamingReplies() {
  const live = novaLive(), aside = S?.nova?.aside;
  // the turn under way is Nubla's when it is a quick one; a quick reply beside a full turn is Nubla's too
  return [[live, S?.talk?.turn === 'nubla'], [aside, true]].filter(([t]) => t && t.text).map(([t, nubla]) => {
    const m = el('div', 'm nova streaming' + (nubla ? ' nubla' : '')), h = el('div', 'm-h');
    h.append(...whoMark(nubla, true), el('b', null, nubla ? 'Nubla' : 'Nova'), el('span', 'writing', 'writing…'));
    // it changes many times a second: the finished line is the one read out
    const body = el('div', 'stream'); body.dataset.stream = String(t.since); body.setAttribute('aria-live', 'off');
    richStream(body, t.text);
    m.append(h, body);
    return m;
  });
}
/**
 * A reply's text as it streams, from /api/events: kept with its turn and drawn in place, with no refetch of the state.
 * A quick reply beside a full turn says so; any other text is the turn under way's, even before the state has said that
 * turn started, so the first words show as soon as they come.
 */
function novaText(t) {
  // a thread's text is its own: it never shows in the main chat
  if (t?.stream) return streamText(t);
  if (!S?.nova || typeof t?.text !== 'string') return;
  let turn = t.aside ? S.nova.aside : S.nova.live;
  if (!turn && !t.aside) { S.nova.thinking = true; turn = S.nova.live = { since: t.since, steps: [] }; }
  if (!turn) return;
  turn.text = t.text;
  if (!dockVisible()) return;
  const box = $('msgs'), atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const node = box.querySelector(`[data-stream="${turn.since}"]`);
  if (node) richStream(node, t.text, { scroller: box }); else renderDock();
  if (atBottom) scrollChat();
}
/** A thread's reply as it streams: kept with that thread's turn, and drawn in its drawer if it is open. */
function streamText(t) {
  if (typeof t.text !== 'string') return;
  const r = (S?.streams || []).find(x => 'o' + x.id === t.stream); if (!r) return;
  r.nova ??= { thinking: true, live: null, aside: null, talk: null };
  let turn = t.aside ? r.nova.aside : r.nova.live;
  if (!turn && !t.aside) { r.nova.thinking = true; turn = r.nova.live = { since: t.since, steps: [] }; }
  if (!turn) return;
  turn.text = t.text;
  if (typeof threadStreamed === 'function') threadStreamed(r.id);
}

// ---------- the streams: each objective under way, in a thread of its own ----------
/** The list above the main chat: one row per objective under way, newest news first; a tap opens its thread. */
function renderStreams() {
  const box = $('streams'); if (!box) return;
  const rows = S.streams || [];
  box.hidden = !rows.length;
  once('streams', rows.map(r => [r.id, r.label, r.title, r.last?.at, r.last?.text, r.unread, !!r.nova?.thinking]), () => box.replaceChildren(...rows.map(streamRow)));
}
function streamRow(r) {
  const b = el('button', 'stream-row' + (r.unread ? ' unread' : '')); b.type = 'button';
  const top = el('div', 'st-top'), proj = el('span', 'st-proj');
  proj.append(pdot(r.project), el('span', null, r.label));
  top.append(proj, el('b', 'st-title', r.title));
  if (r.nova?.thinking) { const busy = el('span', 'st-busy'); busy.title = 'Nova is answering in this thread'; top.append(busy); }
  if (r.unread) top.append(el('span', 'st-unread', r.unread > 50 ? '50+' : String(r.unread)));
  b.append(top, el('div', 'st-last', r.last ? cut(plainText(r.last.text), 140) : 'Nothing said yet.'));
  b.setAttribute('aria-label', `${r.label}: ${r.title}${r.unread ? `, ${r.unread} unread` : ''}. Open its thread`);
  b.onclick = () => openThread('o' + r.id);
  return b;
}
/** The owner's Clear: said to Nova as their word, which empties the main chat's view and starts its conversation afresh. */
async function clearChat() {
  try { await post('/api/say', { text: 'clear' }); chatAll = false; drawn.talk = null; }
  catch (e) { toast('bad', "Couldn't clear the chat", e.message); }
  refresh();
}

/** The mark beside a line of Nova's: Nova's own, or Nubla's small orb. `live` marks it as working. */
function whoMark(nubla, live = false) {
  if (nubla) { const o = el('span', 'nubla-mark' + (live ? ' live' : '')); o.setAttribute('aria-hidden', 'true'); return [o]; }
  const mk = el('nova-mark'); if (live) mk.setAttribute('state', 'thinking'); else mk.setAttribute('still', '');
  return [mk];
}
/** The owner's switch in the dock: Nova to talk with directly, or back to Nubla. It is said in the chat, as their words. */
async function switchTalk() {
  try { await post('/api/say', { text: S?.talk?.with === 'nova' ? 'back to Nubla' : 'get Nova' }); } catch (e) { toast('bad', "Couldn't switch", e.message); }
  refresh();
}
/** Each second while Nova works: the time on its live steps, without redrawing them. */
function tickLive() {
  const live = novaLive();
  if (!live || !liveClock || live.since !== liveClock.since) { clearInterval(liveTimer); liveTimer = null; liveClock = null; return; }
  liveClock.node.textContent = spanWords(Date.now() - live.since, 0);
}

/**
 * Under a reply of Nova's: "Worked for 1m 12s · 14 steps", a button that opens the steps it took, in order. An older
 * reply, which the state sends with its counts only, says as much from them and fetches its steps when it first opens.
 */
function workedFold(c) {
  if (c.who !== 'nova') return null;
  const carried = Array.isArray(c.steps) && c.steps.length ? c.steps : null, worked = c.worked_ms > 0 ? `Worked for ${spanWords(c.worked_ms)}` : '';
  const count = carried ? stepCount(carried) : countWords(Number(c.step_count) || 0, Number(c.thought_count) || 0);
  if (!count) return worked ? el('div', 'worked', worked) : null;
  const box = el('div', 'worked'), id = `nsteps-${c.id}`;
  const b = el('button', 'wfold'); b.type = 'button'; b.dataset.focus = 'fold-' + c.id; b.setAttribute('aria-controls', id);
  b.append(icon('right', 'ic sm chev'), el('span', null, worked ? `${worked} · ${count}` : count));
  const list = el('ol', 'nsteps'); list.id = id; list.setAttribute('aria-label', 'Steps Nova took for this reply');
  box.append(b, list);
  // an older reply's fold: a short line while its steps are on the way, or why they didn't come, with a way to try again
  const note = carried ? null : el('div', 'nsteps-note');
  if (note) { note.setAttribute('role', 'status'); note.hidden = true; box.append(note); foldFill.set(c.id, () => fill()); }
  // the list is built the first time it opens with its steps: most folds never are
  let built = false;
  const fill = () => {
    const open = b.getAttribute('aria-expanded') === 'true', got = carried ? { steps: carried } : foldSteps.get(c.id), steps = got?.steps;
    if (open && steps && !built) { list.append(...steps.map(s => stepItem(s, false))); built = true; }
    list.hidden = !open || !steps?.length;
    if (!note) return;
    const say = !open || steps?.length ? '' : got?.error ? `Couldn't load the steps: ${got.error}` : steps ? 'No steps were kept for this reply.' : 'Loading the steps…';
    note.hidden = !say;
    note.classList.toggle('bad', !!(say && got?.error));
    note.replaceChildren(...(say ? [el('span', null, say)] : []));
    if (say && got?.error) {
      const again = btn('Try again', 'ghost xs', () => { b.focus({ preventScroll: true }); loadFoldSteps(c.id, true); fill(); });
      again.dataset.focus = 'fold-again-' + c.id;
      note.append(again);
    }
  };
  const show = open => {
    b.setAttribute('aria-expanded', String(open));
    if (open) foldOpen.add(c.id); else foldOpen.delete(c.id);
    if (open && !carried) loadFoldSteps(c.id);
    fill();
  };
  // a button: Enter and Space press it, as a click does
  b.onclick = () => show(b.getAttribute('aria-expanded') !== 'true');
  show(foldOpen.has(c.id));
  return box;
}
/** Fetches an older reply's steps once, then fills its fold. After an error only `again`, the owner's "Try again", fetches anew. */
function loadFoldSteps(id, again = false) {
  const got = foldSteps.get(id);
  if (got && !(again && got.error)) return;
  foldSteps.set(id, {});
  api(`/api/chat/${encodeURIComponent(id)}/steps`)
    .then(r => foldSteps.set(id, { steps: Array.isArray(r.steps) ? r.steps : [] }), e => foldSteps.set(id, { error: e.message || 'Nova didn’t answer.' }))
    .then(() => foldFill.get(id)?.());
}

/** Draws `box` afresh and gives focus back to the button of the dock's that had it (a fold, "Show earlier"). */
function keepFocus(box, draw) {
  const a = document.activeElement, key = a && box.contains(a) ? a.dataset?.focus : null;
  draw();
  if (key) [...box.querySelectorAll('[data-focus]')].find(x => x.dataset.focus === key)?.focus({ preventScroll: true });
}

// ---------- a live call with Nova ----------
// The page sends its microphone and plays the call; Nova's server starts it with the key that stays on the Mac, hands
// what the owner asks for to Nova, and has the call speak Nova's answers. It runs on the service Nova's voice runs on: on
// OpenAI the page's own connection carries the call (WebRTC); on ElevenLabs the page's sound goes to Nova over a socket
// (call-audio.js), and Nova is the agent's client. A call starts from the dock's Call button or a tap on Home's sphere or
// Nubla's orb beside it, which show it as the dock's bar does; the bar's switch moves it to the other service.
let call = null, dialing = false, handing = false, tapping = false;
/**
 * The call routes' auth, set in this one place: the main token on the Mac, the phone's own on the phone (core.js's
 * authHeaders), and JSON unless the call's offer goes as SDP: the phone's listener takes no other write.
 */
const callHeaders = (more = {}) => ({ ...authHeaders(), 'content-type': 'application/json', ...more });
const serviceName = s => (s === 'elevenlabs' ? 'ElevenLabs' : 'OpenAI');
/** The service calls run on now. */
const callService = () => (S?.voice?.provider === 'elevenlabs' ? 'elevenlabs' : 'openai');
/** Whether that service is set up for calls; a Nova from before the switch has calls on OpenAI only. */
const callReady = () => (S?.voice?.services ? !!S.voice.services[callService()]?.ready : S?.voice?.provider === 'openai' && !!S?.voice?.openai?.key);
/**
 * A tap on Home's sphere, Nova's, or on Nubla's orb: the owner talks with the one they tap. If they were talking with the other one,
 * the switch is said in their chat first, as the dock's switch says it. Off a call, it then calls that one once calls are
 * set up, or opens the chat; on a call, the call goes over to it (renderCall), and a tap on the one the call is already
 * with does nothing: the buttons under them do.
 */
async function tapBody(who) {
  if (dialing || handing || tapping) return;
  if ((S?.talk?.with ?? 'nubla') !== who) {
    tapping = true;
    try { await post('/api/say', { text: who === 'nova' ? 'get Nova' : 'back to Nubla' }); await refresh(); }
    catch (e) { toast('bad', "Couldn't switch", e.message); return; }
    finally { tapping = false; }
  } else if (call) { call.missed = null; renderCall(); }
  if (call) return;
  if (callReady()) void startCall(); else openDock(true);
}
async function startCall() {
  if (call) return endCall();
  if (dialing) return;
  dialing = true;
  const b = $('callBtn');
  if (b) b.disabled = true;
  renderCall();
  let d = null, mic = null, meter = null, ctx = null;
  try {
    // made in their tap, so the page may measure sound, and play a call's sound on ElevenLabs, now or once it moves there
    meter = voiceMeter();
    ctx = window.NovaCallAudio?.context() ?? null;
    mic = await navigator.mediaDevices.getUserMedia({ audio: window.NovaCallAudio?.MIC ?? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    meter?.hear('you', mic);
    d = await dial(mic, meter, false, callService(), ctx);
    call = { ...d, mic, meter, ctx, started: Date.now(), muted: false, timer: setInterval(renderCallTime, 1000) };
    // what the page was reading aloud stops, and what waited to be read is dropped: it would play over the call
    aloud.length = 0; stopSpeaking();
    if (d.pc) watchCall(d.pc);
  } catch (e) {
    closeClient(d);
    mic?.getTracks().forEach(t => t.stop());
    meter?.close();
    void ctx?.close?.()?.catch?.(() => {});
    toast('bad', "Couldn't start the call", e.message);
  }
  dialing = false;
  if (b) b.disabled = false;
  renderCall();
}
/**
 * Dials the call on `service`, with the owner's microphone, and says who the call is with: Nubla, or Nova once they asked for it.
 * On OpenAI over a new peer connection, with OpenAI's answer through the server; on ElevenLabs over a socket to Nova,
 * once it is up. `handing` hands the call that is on over to this one.
 */
async function dial(mic, meter, handing, service = 'openai', ctx = null) {
  if (service === 'elevenlabs') return dialEleven(mic, meter, handing, ctx);
  const pc = new RTCPeerConnection();
  const audio = new Audio();
  audio.autoplay = true;
  pc.ontrack = e => { audio.srcObject = e.streams[0]; void audio.play().catch(() => {}); meter?.hear('nova', e.streams[0]); };
  for (const t of mic.getTracks()) pc.addTrack(t, mic);
  pc.createDataChannel('oai-events');
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const r = await fetch(`/api/voice/call${handing ? '?switch=1' : ''}`, { method: 'POST', headers: callHeaders({ 'content-type': 'application/sdp' }), body: offer.sdp });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const as = r.headers?.get?.('x-call-as') === 'nova' ? 'nova' : 'nubla';
    await pc.setRemoteDescription({ type: 'answer', sdp: await r.text() });
    return { pc, audio, as, service: 'openai' };
  } catch (e) { try { pc.close(); } catch {} throw e; }
}
/** A call on ElevenLabs: Nova's one-time ticket for its sound, then the sound itself, the owner's microphone in and the agent's voice out. */
async function dialEleven(mic, meter, handing, ctx) {
  const r = await fetch(`/api/voice/call?service=elevenlabs${handing ? '&switch=1' : ''}`, { method: 'POST', headers: callHeaders({ 'content-type': 'application/json' }), body: '{}' });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error || r.statusText);
  if (!window.NovaCallAudio) throw new Error("This page can't carry a call's sound.");
  const el = await NovaCallAudio.connect({ ctx, mic, ticket: b.ticket, onEnd: () => { if (call?.el === el && !handing) endCall(); } });
  if (el.stream) meter?.hear('nova', el.stream);
  return { el, as: b.as === 'nova' ? 'nova' : 'nubla', service: 'elevenlabs' };
}
/** Lets go of a call's connection, whichever service it is on. */
function closeClient(d) {
  if (!d) return;
  try { d.pc?.close(); } catch {}
  if (d.audio) d.audio.srcObject = null;
  d.el?.close();
}
/**
 * A call's connection: once it is up, Nova's server hears so (a call that went over greets the owner then); one that fails or
 * closes ends the call, unless the call has gone over to another one.
 */
function watchCall(pc, told = false) {
  const seen = () => {
    if (call?.pc !== pc) return;
    if (pc.connectionState === 'connected') void fetch('/api/voice/call/joined', { method: 'POST', headers: callHeaders() }).catch(() => {});
    if (['failed', 'closed'].includes(pc.connectionState)) endCall();
  };
  pc.onconnectionstatechange = seen;
  // one the call moved to is up already, and Nova's server has heard so
  if (!told) seen();
}
/**
 * A connection the call moves to from ElevenLabs: once it is up, Nova's server hears so and has the call go over to it,
 * and only then may the old one go. One that doesn't come up leaves the call where it was.
 */
function connected(pc, ms = 15000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("the new connection didn't come up")), ms);
    const seen = () => {
      if (pc.connectionState === 'connected') {
        clearTimeout(t);
        pc.onconnectionstatechange = null;
        fetch('/api/voice/call/joined', { method: 'POST', headers: callHeaders() }).then(r => (r.ok ? resolve() : reject(new Error('Nova lost the call as it moved.'))), reject);
      } else if (['failed', 'closed'].includes(pc.connectionState)) { clearTimeout(t); reject(new Error("the new connection didn't come up")); }
    };
    pc.onconnectionstatechange = seen;
    seen();
  });
}
/**
 * The owner asked for the other one on a call (Nova, or Nubla again), or moved it to the other service (`to`): the call goes
 * over to a new session, their microphone, the meter and the call's time kept. On OpenAI the old voice stops once the new
 * one has answered; to, on or from ElevenLabs, once the new one is up and Nova's server has it, so there is no gap. A
 * call that couldn't go over stays as it is and says so, once: it is tried again only when they ask again.
 */
async function handOverCall(to) {
  const c = call, want = S?.talk?.with, from = c?.service ?? 'openai', service = to ?? from;
  if (!c || dialing || handing) return;
  handing = true;
  renderCall();
  let d = null;
  try {
    d = await dial(c.mic, c.meter, true, service, c.ctx);
    if (call !== c) { closeClient(d); return; }
    if (d.pc && (service !== from || c.el)) { await connected(d.pc); if (call !== c) { closeClient(d); return; } }
    const old = { pc: c.pc, audio: c.audio, el: c.el };
    if (c.audio) c.audio.srcObject = null;
    Object.assign(c, { pc: d.pc ?? null, audio: d.audio ?? null, el: d.el ?? null, as: d.as, service });
    if (c.muted) c.el?.setMuted(true);
    if (d.pc) watchCall(d.pc, service !== from || !!old.el);
    closeClient(old);
  } catch (e) {
    closeClient(d);
    toast('bad', service !== from ? `Couldn't move the call to ${serviceName(service)}` : `Couldn't hand the call over to ${want === 'nova' ? 'Nova' : 'Nubla'}`, e.message);
  }
  finally { if (c.as !== want) c.missed = want; handing = false; renderCall(); }
}
/** The bar's switch: a call moves to the other service, as the call goes over; off a call, the switch in Settings is moved. */
function switchService() {
  const to = (call?.service ?? callService()) === 'elevenlabs' ? 'openai' : 'elevenlabs';
  if (call) return void handOverCall(to);
  void setService(to);
}
/** Moves Nova's voice to `to`, once it is set up for it; the server says what is missing otherwise. */
async function setService(to) {
  if (call) return handOverCall(to);
  try {
    await post('/api/voice/provider', { provider: to });
    toast('live', `Nova's voice runs on ${serviceName(to)}`, 'Reading aloud, hearing you and calls.');
  } catch (e) { toast('bad', `Couldn't switch to ${serviceName(to)}`, e.message); }
  await refresh();
}
function endCall() {
  const c = call;
  call = null;
  if (c) {
    clearInterval(c.timer);
    closeClient(c);
    c.mic.getTracks().forEach(t => t.stop());
    c.meter?.close();
    void c.ctx?.close?.()?.catch?.(() => {});
    void fetch('/api/voice/call/end', { method: 'POST', headers: callHeaders() }).catch(() => {});
  }
  renderCall();
}
/**
 * How loud the call's two voices are, from 0 to 1, for the sphere: Nova's from the call's sound, the owner's from their
 * microphone. It only measures: nothing plays through it. Null where the page can't measure sound.
 */
function voiceMeter() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const ac = new AC();
    void ac.resume?.()?.catch?.(() => {});
    // a silent way out, so every browser keeps measuring
    const out = ac.createGain();
    out.gain.value = 0;
    out.connect(ac.destination);
    const ears = {}, buf = new Float32Array(512);
    const loud = a => {
      if (!a) return 0;
      a.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      // the room's hush counts for nothing; a voice at full is about 0.2
      return Math.min(1, Math.max(0, (Math.sqrt(sum / buf.length) - 0.01) * 5));
    };
    return {
      hear(who, stream) { try { const a = ac.createAnalyser(); a.fftSize = buf.length; ac.createMediaStreamSource(stream).connect(a); a.connect(out); ears[who] = a; } catch {} },
      levels: () => ({ nova: loud(ears.nova), you: loud(ears.you) }),
      close() { void ac.close?.()?.catch?.(() => {}); },
    };
  } catch { return null; }
}
function muteCall() {
  if (!call) return;
  call.muted = !call.muted;
  call.mic.getAudioTracks().forEach(t => (t.enabled = !call.muted));
  call.el?.setMuted(call.muted);
  renderCall();
}
function renderCall() {
  const b = $('callBtn'), bar = $('callBar');
  // a call Nova's side ended (its cap, silence, the service) ends here too, once the page has heard it started
  if (call && !handing && S?.voice?.call && !S.voice.call.live && Date.now() - call.started > 5000) return endCall();
  // the owner asked for the other one: the call goes over to them, in their voice; one it couldn't reach waits for the owner's next ask
  if (call && S?.talk?.with === call.as) call.missed = null;
  if (call && !dialing && !handing && S?.talk?.with && call.as && S.talk.with !== call.as && S.talk.with !== call.missed) void handOverCall();
  // a call is with whoever the owner talks with: Nubla first, Nova once they have asked for it
  if (b) { b.hidden = !call && !callReady(); b.setAttribute('aria-pressed', String(!!call)); b.title = call ? 'Hang up' : `Call ${S?.talk?.with === 'nova' ? 'Nova' : 'Nubla'}`; }
  renderNovaCall();
  if (!bar) return;
  bar.hidden = !call;
  if (!call) return;
  const with_ = bar.querySelector('b');
  if (with_) with_.textContent = `Call with ${call.as === 'nova' ? 'Nova' : 'Nubla'}`;
  bar.querySelector('.state').textContent = callState();
  bar.querySelector('[data-act="mute"]').textContent = call.muted ? 'Unmute' : 'Mute';
  // the switch between the two services, for the call that is on: shown where Nova can say what each one needs
  const sw = bar.querySelector('[data-act="service"]');
  if (sw) {
    const on = call.service ?? 'openai', other = on === 'elevenlabs' ? 'openai' : 'elevenlabs', set = S?.voice?.services?.[other];
    sw.hidden = !S?.voice?.services;
    sw.disabled = handing;
    sw.textContent = handing ? 'Moving…' : `On ${serviceName(on)} · Switch to ${serviceName(other)}`;
    sw.title = set && !set.ready ? `${serviceName(other)} needs ${set.missing.join(', ')}` : `Moves the call, reading aloud and hearing you to ${serviceName(other)}`;
  }
  renderCallTime();
}
const callState = () => (call.muted ? 'Muted' : S?.voice?.call?.live?.waiting ? 'Nova is working on it' : 'Listening');
/** Sets, or with null removes, a data- attribute only when it changes: the sphere redraws on each change. */
function setData(e, k, v) { if (v == null) { if (k in e.dataset) delete e.dataset[k]; } else if (e.dataset[k] !== v) e.dataset[k] = v; }
/**
 * Home's sphere, Nubla's orb beside it, and the line under them: whoever the owner talks with is lit, and each breathes while
 * its own turn runs; a call, its state and its voices are on the one it is with, and go over with it. Under them, who a
 * tap calls, Calling…, then the call's time and state with Mute and Hang up.
 */
function renderNovaCall() {
  const sphere = $('novaSphere'), body = $('nublaOrb'), orb = body?.querySelector('nubla-orb'), box = $('novaCall');
  if (!sphere || !box) return;
  const state = call ? (call.muted ? 'muted' : S?.voice?.call?.live?.waiting ? 'waiting' : 'live') : dialing ? 'calling' : null;
  const talk = S?.talk, withNova = talk?.with === 'nova', on = call ? call.as : dialing ? (withNova ? 'nova' : 'nubla') : null;
  const name = (on ?? (withNova ? 'nova' : 'nubla')) === 'nova' ? 'Nova' : 'Nubla';
  setData(box, 'state', state);
  setData(sphere, 'call', on === 'nova' ? state : null);
  setData(sphere, 'lit', withNova ? '' : null);
  // whose turn it is: Nova's full turns, Nubla's quick ones (before a page knew of turns, any)
  setData(sphere, 'busy', (talk ? talk.turn === 'nova' : S?.nova?.thinking) ? '' : null);
  sphere.level = on === 'nova' ? call?.meter?.levels ?? null : null;
  if (orb) {
    setData(orb, 'call', on === 'nubla' ? state : null);
    setData(orb, 'lit', withNova ? null : '');
    setData(orb, 'busy', talk?.turn === 'nubla' ? '' : null);
    orb.level = on === 'nubla' ? call?.meter?.levels ?? null : null;
  }
  // each says what a tap on it does: call it, take the call over to it, or nothing, on the call it already has
  const label = who => { const n = who === 'nova' ? 'Nova' : 'Nubla'; return call ? (call.as === who ? `On a call with ${n}` : `Hand the call to ${n}`) : dialing ? `Calling ${name}` : callReady() ? `Call ${n}` : `Open the chat with ${n}`; };
  sphere.setAttribute('aria-label', label('nova'));
  body?.setAttribute('aria-label', label('nubla'));
  const hint = box.querySelector('.hint');
  hint.hidden = !!call;
  hint.textContent = dialing ? 'Calling…' : `${callReady() ? 'Tap Nova or Nubla to call' : 'Tap to chat'} · drag to spin`;
  box.querySelector('.live').hidden = box.querySelector('.acts').hidden = !call;
  if (!call) return;
  box.querySelector('.state').textContent = callState();
  const m = box.querySelector('[data-act="mute"]');
  m.setAttribute('aria-pressed', String(call.muted));
  m.title = call.muted ? 'Unmute' : 'Mute';
  m.setAttribute('aria-label', m.title);
  m.querySelector('use')?.setAttribute('href', call.muted ? '#i-mic-off' : '#i-mic');
  renderCallTime();
}
function renderCallTime() {
  if (!call) return;
  const s = Math.floor((Date.now() - call.started) / 1000), text = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  for (const t of [$('callBar')?.querySelector('.time'), $('novaCall')?.querySelector('.time')]) if (t) t.textContent = text;
}
