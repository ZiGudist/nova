// Part 3: what Nova says is going on, and what the pages draw from it. /api/state on every change; mail, activity and
// pull requests only when a page needs them (the old page refetched 700 KB on every event). Needs you counts
// everything that waits on the owner. The board is the server's when it sends one, else derived here from tasks and jobs.
'use strict';
let S = null, prev = null, online = false, firstLoad = true, page = 'home';
let MAIL = null, ACT = null, PULLS = null, PULLS_SIG = '', PULLS_AT = 0, CONN = null, CONN_ERR = null, CONN_AT = 0;
/** Which of the new back end's routes this Nova has. Its /api/state carries `board`, so nothing is probed before. */
const CAPS = { get thread() { return !!S && 'board' in S; } };

async function refresh() {
  // a phone that isn't paired asks for nothing
  if (PHONE_APP && !TOKEN) return;
  try {
    const needMail = page === 'activity' || page === 'map' || (THREAD && !CAPS.thread);
    const [st, ml] = await Promise.all([api('/api/state'), needMail ? api('/api/mail') : null]);
    prev = S; S = st; if (ml) MAIL = ml;
    noteVersion();
    const sig = JSON.stringify([S.pulls, (S.readyToMerge || []).map(r => [r.number, r.headOid]), S.mergeOrders?.map(o => [o.id, o.status])]);
    if (page === 'pulls' || sig !== PULLS_SIG || Date.now() - PULLS_AT > 90_000) { PULLS_SIG = sig; await loadPulls(); }
    if (page === 'activity') ACT = await api('/api/activity').catch(() => ACT);
    if (Date.now() - CONN_AT > 5 * 60_000) void loadConn().then(() => render());
    await pageLoads();
    setOnline(true); notice(); render();
  } catch (e) { if (e?.status !== 404) setOnline(false); else console.warn(e); }
}
async function loadPulls() { PULLS_AT = Date.now(); PULLS = await api('/api/pulls').catch(() => PULLS); }
async function loadConn() {
  CONN_AT = Date.now();
  try { CONN = await api('/api/connectors'); CONN_ERR = null; }
  catch (e) { CONN_ERR = /not found/i.test(e.message) ? 'Connectors turn on when Nova restarts with this version.' : `Couldn't load connectors: ${e.message}`; }
}
// ---------- a newer dashboard on disk: offer a reload ----------
let UI_LOADED = null;
function noteVersion() {
  if (!S.ui) return;
  if (UI_LOADED == null) UI_LOADED = S.ui;
  else if (S.ui !== UI_LOADED) $('updateBar').hidden = false;
}
/** Opens the dashboard again through a fresh one-time link: a plain reload in a browser would get the locked page. */
async function reloadDashboard() {
  $('updateReload').disabled = true;
  // the phone's page carries no token to lose: a plain reload
  if (PHONE_APP) { location.reload(); return; }
  try { location.replace((await post('/api/links')).url); } catch { location.reload(); }
}
function setOnline(on) {
  online = on;
  $('connDot').className = 'dot' + (on ? ' live' : ' failed');
  $('connText').textContent = on ? (PHONE_APP ? 'Live · your Mac' : 'Live · 127.0.0.1') : PHONE_APP ? "Can't reach your Mac" : 'Nova is not reachable';
  if (!on) { $('dockState').textContent = 'Offline: is Nova running?'; $('dockMark').removeAttribute('state'); }
}

// ---------- what waits on the owner ----------
const DISMISSED_KEY = 'nova-dismissed';
let DISMISSED = new Set(store.json(DISMISSED_KEY, []));
const dismiss = key => { DISMISSED.add(key); store.put(DISMISSED_KEY, [...DISMISSED].slice(-400)); render(); };
const NEED_ORDER = { approval: 0, question: 1, start: 2, merge: 3, draft: 4, failure: 5, signin: 6, waiting: 7, other: 8 };
const jobById = id => S?.jobs?.find(j => j.id === id);
const threadKeyOfJob = id => { const j = jobById(id); return j ? (j.objective_id ? 'o' + j.objective_id : 'j' + j.id) : null; };
/** Every decision or fix only the owner can make, each with what it is about and the thread it belongs to. */
function needsYou() {
  if (!S) return [];
  const out = [], seenKeys = new Set();
  const add = it => { if (seenKeys.has(it.key) || DISMISSED.has(it.key)) return; seenKeys.add(it.key); out.push(it); };
  for (const a of S.approvals || []) {
    const j = jobById(a.job_id);
    add({ key: 'a' + a.id, kind: 'approval', at: a.at, project: j?.project ?? null, thread: threadKeyOfJob(a.job_id), a });
  }
  for (const o of S.objectives || []) add({ key: 'o' + o.id, kind: 'start', at: o.at, project: o.project, thread: 'o' + o.id, o });
  for (const r of S.readyToMerge || []) add({ key: `m${r.project}#${r.number}`, kind: 'merge', at: Date.now(), project: r.project, thread: r.jobId ? threadKeyOfJob(r.jobId) : null, r });
  for (const d of S.drafts || []) add({ key: 'd' + d.id, kind: 'draft', at: d.at, project: d.project, thread: null, d });
  // Nova's questions with choices nobody answered, from the last day; one that asks about an approval is that approval's
  // card above, so it isn't listed twice
  const dayAgo = Date.now() - 86400_000;
  for (const c of S.chat || []) if (c.choices?.options?.length && c.chosen == null && !c.choices.approval && c.at > dayAgo) add({ key: 'q' + c.id, kind: 'question', at: c.at, project: c.project ?? null, thread: c.objective_id ? 'o' + c.objective_id : c.job_id ? threadKeyOfJob(c.job_id) : null, c, dismissable: true });
  // a failed job is the owner's to look at, unless a later job on the same objective took over or it was stopped
  for (const j of CAPS.thread ? [] : S.jobs || []) {
    if (j.status !== 'failed' || (j.updated_at ?? 0) < dayAgo) continue;
    if (j.objective_id && S.jobs.some(x => x.objective_id === j.objective_id && x.id > j.id)) continue;
    const t = (S.tasks || []).find(x => x.objectiveId && x.objectiveId === j.objective_id);
    if (t && t.state === 'dropped') continue;
    add({ key: 'f' + j.id, kind: 'failure', at: j.updated_at, project: j.project, thread: threadKeyOfJob(j.id), j, dismissable: true });
  }
  // accounts that can't run (cantRun), and the jobs waiting on them
  for (const u of S.usage || []) {
    if (!cantRun(u)) continue;
    const waiting = (S.jobs || []).filter(j => j.status === 'waiting' && j.account === u.account);
    add({ key: 's' + u.account, kind: 'signin', at: u.at ?? Date.now(), project: null, thread: waiting[0] ? threadKeyOfJob(waiting[0].id) : null, u, waiting });
  }
  for (const j of S.jobs || []) if (j.status === 'waiting' && !(S.usage || []).some(u => u.account === j.account && cantRun(u))) add({ key: 'w' + j.id, kind: 'waiting', at: j.updated_at, project: j.project, thread: threadKeyOfJob(j.id), j });
  // connectors the owner switched on that need signing in again
  for (const s of CONN?.services || []) if (s.enabled) for (const w of s.where) if (w.status === 'needs-auth') add({ key: `c${s.service}:${w.account}`, kind: 'signin', at: w.at, project: null, thread: null, conn: { service: s, where: w }, dismissable: true });
  // what the board says waits on the owner, where the lists above don't already have it
  for (const card of S.board ? boardCards() : []) {
    const n = card.needsYou; if (!n) continue;
    const key = n.kind === 'approval' && n.approvalId ? 'a' + n.approvalId : n.kind === 'start' ? 'o' + card.objectiveId : n.kind === 'merge' && n.pr ? `m${card.project}#${n.pr}` : `b${card.key}:${n.kind}`;
    if (seenKeys.has(key)) continue;
    if (n.kind === 'question' && out.some(x => x.kind === 'question' && x.thread === card.key)) continue;
    if (n.kind === 'draft' && out.some(x => x.kind === 'draft' && x.project === card.project && x.d.pr === n.pr)) continue;
    if (n.kind === 'failure') { const last = card.jobs.at(-1); add({ key, kind: 'failure', at: card.lastAt, project: card.project, thread: card.key, j: { ...(jobById(last?.id) ?? { id: last?.id, title: card.title, phase: last?.phase, status: 'failed', updated_at: card.lastAt }), result: plainText(n.text).replace(/^Job \d+ /, '') } }); continue; }
    add({ key, kind: NEED_ORDER[n.kind] != null ? n.kind : 'other', at: card.lastAt, project: card.project, thread: card.key, card, n, board: true });
  }
  return out.sort((x, y) => NEED_ORDER[x.kind] - NEED_ORDER[y.kind] || x.at - y.at);
}

// ---------- the board: one card per task ----------
const BUCKETS = ['needs-you', 'working', 'in-review', 'done', 'failed', 'stopped'];
/** A pull request as the board shows it: its number, state and checks, from what GitHub said last. */
function prOf(project, url) {
  const n = Number(/\/pull\/(\d+)/.exec(url || '')?.[1]); if (!n) return null;
  const x = PULLS?.projects?.find(p => p.project === project);
  const open = x?.open.find(p => p.number === n), closed = x?.recent.find(p => p.number === n);
  const ready = (S?.readyToMerge || []).find(r => r.project === project && r.number === n);
  if (open || ready) return { number: n, url, state: 'OPEN', checks: (open ?? ready).checks, mergeable: open?.mergeable ?? 'MERGEABLE', ready: !!ready && !open?.draft, draft: !!open?.draft };
  if (closed) return { number: n, url, state: closed.state, checks: null };
  return { number: n, url, state: null, checks: null };
}
function deriveBoard() {
  const cards = new Map();
  const card = (key, base) => cards.get(key) ?? cards.set(key, { key, objectiveId: null, taskId: null, project: null, label: '', title: '', words: null, bucket: 'working', needsYou: null, statusLine: '', lastLine: '', lastAt: 0, jobs: [], pr: null, unread: false, ...base }).get(key);
  for (const t of S.tasks || []) {
    if (!t.objectiveId) continue;
    const c = card('o' + t.objectiveId, { objectiveId: t.objectiveId, taskId: t.id, project: t.project, title: t.title, words: t.words });
    Object.assign(c, { taskState: t.state, taskStatus: t.status, prUrl: t.prUrl }); c.lastAt = Math.max(c.lastAt, t.at);
  }
  for (const o of S.objectives || []) { const c = card('o' + o.id, { objectiveId: o.id, project: o.project, title: o.title }); c.waiting = o; c.lastAt = Math.max(c.lastAt, o.at); }
  for (const j of S.jobs || []) {
    const c = card(j.objective_id ? 'o' + j.objective_id : 'j' + j.id, { objectiveId: j.objective_id ?? null, project: j.project, title: j.title });
    c.jobs.push({ id: j.id, title: j.title, status: j.status, phase: j.phase, kind: j.kind, account: j.account, lead: j.lead, result: j.result, pr_url: j.pr_url, updated_at: j.updated_at,
      statusLine: j.status === 'waiting' ? `waits: ${j.result || 'on you'}` : phaseWords(j),
      steps: j.steps.map(s => ({ id: s.id, key: s.key, role: s.role, status: s.status, state: STEP_WORDS[s.status] ?? s.status, line: s.title })) });
    c.lastAt = Math.max(c.lastAt, j.updated_at || 0);
  }
  for (const ch of S.chat || []) {
    const key = ch.objective_id ? 'o' + ch.objective_id : ch.job_id ? threadKeyOfJob(ch.job_id) : null, c = key && cards.get(key);
    if (!c || ch.who === 'ziad') continue;
    if (ch.at >= (c.lastLineAt || 0)) { c.lastLine = plainText(ch.text).slice(0, 200); c.lastLineAt = ch.at; }
    c.lastAt = Math.max(c.lastAt, ch.at);
  }
  const approvals = S.approvals || [];
  for (const c of cards.values()) {
    c.label = projLabel(c.project);
    c.jobs.sort((a, b) => a.id - b.id);
    const open = c.jobs.filter(active), last = c.jobs.at(-1);
    c.pr = prOf(c.project, [...c.jobs].reverse().find(x => x.pr_url?.startsWith('http'))?.pr_url ?? c.prUrl);
    const asks = approvals.filter(a => c.jobs.some(j => j.id === a.job_id));
    if (c.waiting) { c.bucket = 'needs-you'; c.needsYou = { kind: 'start', text: 'Waits for your Start' }; c.statusLine = `Waits for your Start · from ${c.waiting.base}`; }
    else if (open.length) {
      const j = open.at(-1); c.bucket = 'working';
      c.statusLine = j.status === 'waiting' ? `Job ${j.id} waits: ${j.result || 'on you'}` : `Job ${j.id} · ${phaseWords(j)}`;
      if (asks.length) { c.bucket = 'needs-you'; c.needsYou = { kind: 'approval', approvalId: asks[0].id, text: `Approval #${asks[0].id}: ${asks[0].summary}` }; c.statusLine = `Waits for your yes: approval #${asks[0].id}`; }
      else if (j.status === 'waiting') { c.bucket = 'needs-you'; c.needsYou = { kind: 'failure', text: j.result || 'waits on you' }; }
    }
    else if (c.taskState === 'dropped' || last?.status === 'cancelled') { c.bucket = 'stopped'; c.statusLine = c.taskStatus ? cap(c.taskStatus) : 'Stopped'; }
    else if (last?.status === 'failed') { c.bucket = 'failed'; c.statusLine = `Job ${last.id} failed${last.result ? ': ' + plainText(last.result).replace(/^verify failed:?\s*/i, 'verify, ') : ''}`; }
    else if (last?.status === 'done') {
      if (c.pr?.state === 'OPEN') {
        c.bucket = c.pr.ready ? 'needs-you' : 'in-review';
        if (c.pr.ready) c.needsYou = { kind: 'merge', pr: c.pr.number, text: 'Green and clean: merges when you say so' };
        c.statusLine = c.pr.ready ? `#${c.pr.number} is green: merge when you're ready` : c.pr.checks === 'failure' ? `#${c.pr.number}: checks failing` : c.pr.checks === 'pending' ? `#${c.pr.number}: checks running` : `#${c.pr.number} is open`;
      } else if (c.pr?.state == null && c.pr && Date.now() - (last.updated_at || 0) < 3 * 86400_000) { c.bucket = 'in-review'; c.statusLine = `#${c.pr.number} is open`; }
      else { c.bucket = 'done'; c.statusLine = c.pr?.state === 'MERGED' ? `Merged #${c.pr.number}` : c.pr?.state === 'CLOSED' ? `#${c.pr.number} closed` : 'Done'; }
    }
    else if (c.taskState === 'running') { c.bucket = 'working'; c.statusLine = cap(peopleText(c.taskStatus || 'planning')); }
    else if (c.taskState === 'done') { c.bucket = 'done'; c.statusLine = cap(c.taskStatus || 'done'); }
    else if (c.taskState === 'failed') { c.bucket = 'failed'; c.statusLine = cap(c.taskStatus || 'failed'); }
  }
  return [...cards.values()];
}
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
const STATE_WORDS = { pending: 'queued', working: 'working', 'needs-you': 'waits for you', done: 'done', failed: 'failed', idle: 'idle', stale: 'quiet' };
const STATE_TONE = { pending: 'ring', working: 'working', 'needs-you': 'needs', done: 'done', failed: 'failed', idle: 'ring', stale: 'needs' };
/** A card from the server's board, in this page's keys ('o12', 't40') and with GitHub's own words for a pull request's state. */
function serverCard(c) {
  return { ...c, key: c.objectiveId ? 'o' + c.objectiveId : c.taskId ? 't' + c.taskId : c.key, label: c.label || projLabel(c.project), statusLine: cap(c.statusLine || ''), server: true,
    pr: c.pr ? { ...c.pr, state: c.pr.state ? c.pr.state.toUpperCase() : null, ready: (S.readyToMerge || []).some(r => r.project === c.project && r.number === c.pr.number) } : null,
    jobs: (c.jobs || []).map(j => ({ ...j, steps: (j.steps || []).map(s => ({ ...s, live: s.state, state: STATE_WORDS[s.state] ?? s.state, tone: STATE_TONE[s.state] })) })) };
}
/** The board's cards: the server's, else derived. Each with its unread state. */
function boardCards() {
  if (!S) return [];
  const cards = S.board ? S.board.map(serverCard) : deriveBoard();
  for (const c of cards) if (!c.server) c.unread = seenOf(c) < c.lastAt;
  return cards;
}

// ---------- read state of each thread (the server keeps it once it can; till then, this browser does) ----------
const SEEN_KEY = 'nova-thread-seen';
let SEEN = store.json(SEEN_KEY, null);
function seenOf(c) {
  if (!SEEN) { SEEN = {}; for (const x of deriveBoard()) SEEN[x.key] = x.lastAt; store.put(SEEN_KEY, SEEN); }
  return SEEN[c.key] ?? 0;
}
function markSeen(c) {
  if (!c) return;
  SEEN ??= {}; SEEN[c.key] = Math.max(c.lastAt || 0, Date.now()); store.put(SEEN_KEY, SEEN);
  if (c.objectiveId && CAPS.thread) post(`/api/objectives/${c.objectiveId}/seen`).catch(() => {});
}

// ---------- live: one stream of "something changed" ----------
let refreshTimer = null;
const soon = (ms = 160) => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, ms); };
let streaming = false, streamCtl = null, lastBeat = 0, watching = false;
async function stream() {
  if (streaming) return;
  streaming = true;
  watchStream();
  // on the phone, until it is cut off or forgotten
  while (!PHONE_APP || TOKEN) {
    const ctl = streamCtl = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      const r = await fetch('/api/events', { headers: authHeaders(), ...(ctl ? { signal: ctl.signal } : {}) });
      if (r.status === 401 && PHONE_APP) { phoneUnpaired('Nova no longer knows this phone. Pair it again with a new code from your Mac.'); break; }
      if (!r.ok) throw new Error('stream');
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = '';
      lastBeat = Date.now();
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        lastBeat = Date.now();
        buf += dec.decode(value, { stream: true });
        // each event ends with a blank line: Nova's reply as it streams is drawn in place, and any other says look again
        for (let end; (end = buf.indexOf('\n\n')) >= 0; ) {
          const ev = buf.slice(0, end); buf = buf.slice(end + 2);
          if (/^event: nova-text$/m.test(ev)) { try { novaText(JSON.parse(/^data: (.*)$/m.exec(ev)[1])); } catch {} }
          // this phone was cut off on the Mac: its stream ends, and it goes back to pairing
          else if (PHONE_APP && /^event: revoked$/m.test(ev)) phoneUnpaired('This phone was cut off from Nova on your Mac. Pair it again with a new code.');
          else if (/^data:/m.test(ev)) soon();
        }
      }
    } catch {}
    if (PHONE_APP && !TOKEN) break;
    setOnline(false);
    await new Promise(res => setTimeout(res, 3000));
  }
  streaming = false;
}
/**
 * A stream that stops beating (Nova pings every 20 s) is replaced: iOS drops a phone's quietly when the app goes away,
 * and on coming back the page looks again at once. Watched from the first stream on.
 */
function watchStream() {
  if (watching) return;
  watching = true;
  setInterval(() => { if (streaming && lastBeat && Date.now() - lastBeat > 45_000) { lastBeat = 0; streamCtl?.abort(); } }, 15_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || (PHONE_APP && !TOKEN)) return;
    soon(0);
    if (lastBeat && Date.now() - lastBeat > 25_000) streamCtl?.abort();
  });
}

// ---------- toasts for what just happened, each opening its place ----------
let lastNovaChat = 0, lastNovaRead = 0, lastWaitChat = 0, novaUnread = false;
function notice() {
  const lastNova = [...S.chat].reverse().find(c => c.who === 'nova');
  if (lastNova && lastNova.id > lastNovaChat) {
    if (!firstLoad && !dockVisible()) { novaUnread = true; toast('nova', lastNova.persona === 'nubla' ? 'Nubla' : 'Nova', plainText(lastNova.text).slice(0, 160), () => openDock(true)); }
    lastNovaChat = lastNova.id;
  }
  // a device set to read aloud reads Nova's new reply, and a line saying work waits for the owner's OK (or starts in a few
  // seconds) once Nova's turn is over, unless Nova's own line about the same objective came after it and said so
  const toRead = [];
  if (lastNova && lastNova.id > lastNovaRead) { if (!firstLoad) toRead.push(lastNova.id); lastNovaRead = lastNova.id; }
  const wait = [...S.chat].reverse().find(c => c.who === 'system' && c.kind === 'wait');
  if (wait && wait.id > lastWaitChat && (firstLoad || !S.nova?.thinking)) {
    if (!firstLoad && !S.chat.some(c => c.who === 'nova' && c.id > wait.id && c.objective_id === wait.objective_id)) toRead.push(wait.id);
    lastWaitChat = wait.id;
  }
  if (autoRead()) toRead.sort((a, b) => a - b).forEach(readAloud);
  if (firstLoad || !prev) { firstLoad = false; return; }
  const was = new Set((prev.readyToMerge || []).map(r => `${r.project}#${r.number}:${r.headOid}`));
  for (const r of S.readyToMerge || []) if (!was.has(`${r.project}#${r.number}:${r.headOid}`)) toast('alert', `#${r.number} is ready to merge`, `${r.label}: ${r.title}`, () => goNeeds());
  const drafted = new Set((prev.drafts || []).map(d => d.id));
  for (const d of S.drafts || []) if (!drafted.has(d.id)) toast('alert', 'A comment waits for you', `For ${d.author}'s #${d.pr}`, () => goNeeds());
  const proposed = new Set((prev.objectives || []).map(o => o.id));
  for (const o of S.objectives || []) if (!proposed.has(o.id)) toast('alert', `Objective #${o.id} is ready to start`, `${o.label} from ${o.base}: ${o.title}`, () => goNeeds());
  const before = new Set(prev.approvals.map(a => a.id));
  for (const a of S.approvals) if (!before.has(a.id)) toast('alert', `Approval #${a.id} needs you`, a.summary, () => goNeeds());
  for (const j of S.jobs) {
    const p = prev.jobs.find(x => x.id === j.id), open = () => openThread(threadKeyOfJob(j.id));
    // while the owner is focused on another context, its work starting and finishing waits for the brief; a failure does not
    if (!p) { if (prev.jobs.length && !heldNow(j.project)) toast('nova', `New job ${j.id}`, `${projLabel(j.project)}: ${j.title}`, open); continue; }
    if (p.status !== j.status && j.status === 'done' && !heldNow(j.project)) toast('live', `Job ${j.id} done`, j.pr_url?.startsWith('http') ? `${j.title}. Pull request opened.` : j.title, open);
    if (p.status !== j.status && j.status === 'failed') toast('bad', `Job ${j.id} failed`, j.title, open);
  }
}
