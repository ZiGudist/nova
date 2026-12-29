// Part 6: a task's thread, in a drawer over the page. Its project, title, state and pull request with the actions
// that fit; the design; a lead's plan with its slices; each job's steps with their latest line; who said what, in time
// order; Nova's turn in this thread while it works; and a composer that talks to Nova here by default (a conversation of
// its own for this objective), or writes to its expert or its lead. The new back end serves the timeline (/api/objectives/:id/thread); until then it is gathered
// here from the chat, the mail and the jobs' own logs.
'use strict';
let THREAD = null;
const JOBS = {}; // job details from /api/jobs/:id, with the signature they were read at

function openThread(key, opts = {}) {
  if (!key) return;
  const same = THREAD?.key === key;
  if (!same) {
    // opts.job: a job older than /api/state carries, as its opener knows it, till /api/jobs/<id> answers
    THREAD = { key, back: document.activeElement, draft: opts.draft ?? '', items: null, design: null, objective: null, loading: true, job: opts.job ?? null };
    const d = $('drawer');
    d.replaceChildren(Object.assign(el('div', 'th-h'), { id: 'thHead' }), Object.assign(el('div', 'th-b'), { id: 'thBody' }), Object.assign(el('div', 'th-compose'), { id: 'thCompose' }));
    d.hidden = false; $('drawerScrim').hidden = false; document.body.classList.add('thread-open');
    requestAnimationFrame(() => { d.classList.add('on'); $('drawerScrim').classList.add('on'); });
    drawn.thHead = drawn.thBody = null;
    buildComposer();
  } else if (opts.draft) { const t = $('thText'); if (t) { t.value = opts.draft; t.focus(); } }
  const card = threadCard();
  if (card) markSeen(card);
  drawn.board = null;
  void loadThread();
  render();
  setTimeout(() => (opts.draft ? $('thText') : $('drawer').querySelector('.th-top .icon-btn'))?.focus({ preventScroll: true }), 60);
}
function closeThread() {
  if (!THREAD) return;
  const back = THREAD.back; THREAD = null;
  const d = $('drawer'); d.classList.remove('on'); $('drawerScrim').classList.remove('on'); document.body.classList.remove('thread-open');
  setTimeout(() => { if (!THREAD) { d.hidden = true; $('drawerScrim').hidden = true; d.replaceChildren(); } }, REDUCED ? 0 : 200);
  drawn.board = null; render();
  if (back?.isConnected) back.focus({ preventScroll: true });
}
/** The board's card for the open thread, or one made from what is known. */
function threadCard() {
  if (!THREAD) return null;
  const c = boardCards().find(x => x.key === THREAD.key);
  if (c) return c;
  const id = Number(THREAD.key.slice(1));
  // a job /api/state no longer carries: from its details once read, else from what opened it
  const j = THREAD.key.startsWith('j') ? jobById(id) ?? JOBS[id]?.data ?? THREAD.job : null;
  if (j) return { key: THREAD.key, objectiveId: null, project: j.project, label: projLabel(j.project), title: j.title, bucket: active(j) ? 'working' : j.status, statusLine: j.phase ? phaseWords(j) : j.status, jobs: [{ ...j }], pr: prOf(j.project, j.pr_url), lastAt: j.updated_at };
  return { key: THREAD.key, objectiveId: id, project: THREAD.objective?.project ?? null, label: projLabel(THREAD.objective?.project), title: THREAD.objective?.title ?? `Objective #${id}`, bucket: THREAD.objective?.status === 'waiting' ? 'needs-you' : 'working', statusLine: '', jobs: [], pr: null, lastAt: 0 };
}
const jobSig = j => JSON.stringify([j.status, j.phase, j.updated_at, (j.steps || []).map(s => s.status)]);
/** Reads what the thread shows that /api/state doesn't carry: job details, and the timeline. */
async function loadThread() {
  const t = THREAD; if (!t) return;
  const c = threadCard();
  const ids = (c?.jobs || []).map(j => j.id);
  await Promise.all(ids.map(async id => {
    const j = jobById(id), sig = j ? jobSig(j) : '';
    if (JOBS[id] && JOBS[id].sig === sig) return;
    try { JOBS[id] = { sig, data: await api(`/api/jobs/${id}`) }; } catch {}
  }));
  if (c?.objectiveId && CAPS.thread) {
    try {
      const r = await api(`/api/objectives/${c.objectiveId}/thread`); Object.assign(t, { items: r.items || [], design: r.design ?? null, objective: r.objective ?? null, proof: r.proof || [], lead: r.lead ?? null });
      // a lead's objective, now that its thread says so: the composer says its words go to the lead
      if (THREAD === t) t.relabel?.();
      // the owner is reading it: what just came in is read, so the streams list counts nothing new for it
      if (THREAD === t) markSeen(c);
    }
    catch (e) { if (e.status !== 404) toast('bad', "Couldn't read the thread", e.message); }
  } else if (!CAPS.thread && !MAIL) MAIL = await api('/api/mail').catch(() => MAIL);
  t.loading = false;
  if (THREAD === t) { drawn.thBody = drawn.thHead = null; renderThread(); }
}
let threadLoadSig = '';
function renderThread() {
  const t = THREAD; if (!t) return;
  const c = threadCard(); if (!c) return;
  // a change to any of its jobs, or anything new, reads it again
  const sig = JSON.stringify([c.lastAt, c.jobs.map(j => jobSig(jobById(j.id) ?? j)), c.lead ?? null]);
  if (sig !== threadLoadSig) { threadLoadSig = sig; if (!t.loading) void loadThread(); }
  once('thHead', [c.key, c.title, c.bucket, c.statusLine, c.pr, c.needsYou, c.jobs.map(j => j.status), (S.readyToMerge || []).length, c.words, (S.objectives || []).find(o => o.id === c.objectiveId)?.news], () => drawThreadHead(c));
  const body = $('thBody'); if (!body) return;
  if (body.contains(document.activeElement) && typing()) return;
  const nova = threadNova(c);
  once('thBody', [c.key, t.items, t.design, t.proof, t.lead, (S.readyToMerge || []).map(r => r.number), t.loading, c.jobs.map(j => [j.id, j.status, j.steps.map(s => [s.status, s.line])]), ids(c).map(id => JOBS[id]?.sig), CAPS.thread ? 0 : [S.chat.length, MAIL?.length], t.showAll, nova?.thinking ? [nova.live?.since, nova.live?.steps?.length, nova.talk?.turn] : 0], () => {
    const keep = body.scrollTop;
    body.replaceChildren(...threadSections(c));
    body.scrollTop = keep;
  });
}
const ids = c => c.jobs.map(j => j.id);

function drawThreadHead(c) {
  const h = $('thHead'); if (!h) return;
  const top = el('div', 'th-top');
  top.append(pdot(c.project), el('span', 'pl', c.label || 'No project'), el('span', null, c.objectiveId ? `· objective #${c.objectiveId}` : c.jobs[0] ? `· job ${c.jobs[0].id}` : ''));
  const acts = el('div', 'acts');
  const ready = c.pr && (S.readyToMerge || []).find(r => r.project === c.project && r.number === c.pr.number);
  const waiting = (S.objectives || []).find(o => o.id === c.objectiveId);
  // one from the newsletter that touches safety says so here too, and its Start asks first (decideObjective)
  const unsafe = waiting ? safetyChip(waiting) : null;
  if (waiting) acts.append(btn(unsafe ? 'Start…' : 'Start', 'primary sm', () => decideObjective(waiting.id, true), 'play'), btn("Don't start", 'sm', () => decideObjective(waiting.id, false)));
  if (ready) acts.append(btn(`Merge #${ready.number}`, 'primary sm', () => mergeDialog(ready.project, { number: ready.number, title: ready.title, base: ready.base, headOid: ready.headOid, checkList: ready.checkList }, ready.method), 'merge'));
  if (c.pr?.url) acts.append(link('', c.pr.url, 'btn sm'));
  if (c.pr?.url) { const a = acts.lastChild; a.append(icon('ext'), document.createTextNode(`#${c.pr.number}`)); a.title = 'Open the pull request on GitHub'; }
  const live = c.jobs.some(active);
  if (!waiting && (live || (c.objectiveId && ['working', 'needs-you'].includes(c.bucket)))) acts.append(btn('Stop', 'ghost sm danger', () => stopThread(c), 'stop'));
  const x = el('button', 'icon-btn'); x.type = 'button'; x.title = 'Close (Esc)'; x.setAttribute('aria-label', 'Close the thread'); x.append(icon('x')); x.onclick = closeThread;
  acts.append(x); top.append(acts);
  const title = el('h2', 'th-title', c.title);
  const sub = el('div', 'th-sub');
  const word = { 'needs-you': 'Needs you', working: 'Working', 'in-review': 'In review', done: 'Done', failed: 'Failed', stopped: 'Stopped' }[c.bucket] ?? c.bucket;
  sub.append(pill(c.needsYou ? 'needs' : { working: 'working', 'in-review': 'review', done: 'done', failed: 'failed' }[c.bucket] ?? '', word));
  if (c.pr) sub.append(prChip({ ...c.pr, ready: !!ready }));
  if (c.statusLine) sub.append(el('span', null, plainText(c.statusLine)));
  if (waiting?.news) sub.append(el('span', 'faint', 'from the newsletter'));
  if (unsafe) sub.append(unsafe);
  h.replaceChildren(top, title, sub);
  if (c.words) { const w = el('div', 'th-sub'); w.append(el('span', 'words', `You asked: “${c.words.replace(/\s+/g, ' ')}”`)); h.append(w); }
  $('drawer').setAttribute('aria-label', `Thread: ${c.title}`);
}

async function stopThread(c) {
  if (c.objectiveId) {
    if (!confirm(`Stop objective #${c.objectiveId}, "${c.title}"? ${{ lead: 'Its lead and its workers are cancelled.', expert: 'Its task is cancelled, and its expert stops.' }[threadWho(c)] ?? 'Its jobs are cancelled.'}`)) return;
    // the same words the owner would type: Nova's quick command stops it without the model
    try { await post('/api/say', { text: `stop ${c.objectiveId}` }); toast('none', `Stopping objective #${c.objectiveId}`, 'Its jobs are being cancelled.'); } catch (e) { toast('bad', 'Could not stop it', e.message); }
  } else {
    const j = c.jobs.find(active); if (!j) return;
    if (!confirm(`Cancel job ${j.id}?`)) return;
    try { await post(`/api/jobs/${j.id}/cancel`); toast('none', `Job ${j.id} cancelled`, ''); } catch (e) { toast('bad', 'Could not cancel', e.message); }
  }
  refresh();
}

// ---------- the body ----------
/**
 * What proves a task's change, from its newest task that reported: what to check and where to look first, each "done
 * when" point with its evidence (marked when Nova re-ran that check), the critic's reads and its app run, and the checks
 * Nova ran.
 */
function proofSection(list) {
  const p = (list || [])[0]; if (!p) return null;
  const s = el('section', 'th-sec th-proof'); const h = el('h4'); h.append('Proof');
  const met = p.points.filter(x => x.met === true).length;
  if (p.points.length) h.append(el('span', 'faint', ` · ${met} of ${p.points.length} points met`));
  s.append(h);
  if (p.end) { const e = el('p', 'proof-end'); e.append(el('b', null, 'What to check: '), document.createTextNode(p.end)); s.append(e); }
  if (p.peak) { const k = el('p', 'faint'); k.append(el('b', null, 'Look at first: '), document.createTextNode(p.peak)); s.append(k); }
  if (p.points.length) {
    const ul = el('ul', 'proof-points');
    for (const x of p.points) {
      const li = el('li', x.met === true ? 'met' : x.met === false ? 'unmet' : 'none');
      li.append(el('span', 'mark', x.met === true ? '✓' : x.met === false ? '✗' : '–'));
      const body = el('span'); body.append(el('span', null, x.point));
      body.append(el('span', 'faint', x.met === true ? ` — ${x.evidence}${x.rerun ? ' · Nova re-ran it' : ''}` : x.met === false ? ` — not met: ${x.note || 'no reason given'}` : ' — not accounted for'));
      li.append(body); ul.append(li);
    }
    s.append(ul);
  }
  const c = p.critic;
  if (c) {
    // its second read replaced the first as the newest; the first is kept beside it
    const first = (c.reads || 1) >= 2 ? c.first : null;
    // the change moved on after its last read (a merge of its base, a fix after another check): the critic read an older commit
    if (p.judged && c.judged && p.judged !== c.judged) s.append(el('p', 'faint proof-stale', `The critic read ${c.judged.slice(0, 7)}; this is ${p.judged.slice(0, 7)}, which it did not read.`));
    const minor = (c.findings || []).filter(f => f.severity === 'minor').length;
    const line = first
      ? c.verdict === 'none' ? `Critic: its first read sent the change back once; its second read, of the fix, couldn't run (${c.why || 'no verdict'}), so no one read the fix.`
        : c.verdict === 'fix' ? 'Critic: it read the change twice. Its first read sent it back once, and its second read still found what is listed below: it goes to you, never back.'
        : 'Critic: it read the change twice. Its first read sent it back once, and its second read passed the fix.'
      : c.verdict === 'none' ? `Critic: it couldn't read this change (${c.why || 'no verdict'}).`
      : c.sentBack ? 'Critic: its first read sent the change back once.'
      : `Critic: it read the change and passed it${minor ? `, with ${minor} minor finding${minor === 1 ? '' : 's'}` : ''}.`;
    s.append(el('p', 'proof-critic', line));
    // a second read that couldn't run leaves the first in view: its app run and what it found
    const r = c.verdict === 'none' ? first : c;
    if (r?.app) s.append(el('p', 'faint proof-app', criticApp(r.app)));
    // what the owner acts on: the points claimed met that are a gap, and the critical and major findings
    const open = r ? [...(r.gaps || []).map(i => `gap: ${p.points[i]?.point ?? `point ${i + 1}`} — ${r.points?.[i]?.why ?? ''}`), ...(r.findings || []).filter(f => f.severity !== 'minor').map(f => `${f.severity}, ${f.file}${f.line ? `:${f.line}` : ''}: ${f.problem}`)] : [];
    if (open.length) {
      s.append(el('p', 'faint', first && c.verdict === 'fix' ? 'Still open after the fix:' : first ? 'What its first read found:' : c.sentBack ? 'What it sent back:' : 'What it found:'));
      const ul = el('ul', 'proof-findings'); for (const t of open.slice(0, 12)) ul.append(el('li', null, t)); s.append(ul);
    }
  }
  if (p.checks.length) {
    const row = el('div', 'proof-checks');
    for (const k of p.checks) {
      const pill = el('span', `pill ${k.passed ? 'ok' : k.skipped ? 'outline' : 'bad'}`, `${k.passed ? '✓' : k.skipped ? '–' : '✗'} ${k.command}`);
      // why a check was set aside: one the base fails by itself, or one not re-run
      if (k.skipped) pill.title = k.skipped;
      row.append(pill);
    }
    s.append(row);
  }
  return s;
}

/** What the critic's run of the app in its copy showed, in a line (src/harness.ts appLine). */
function criticApp(a) {
  if (a.state === 'ran') return `It ran the app${a.how ? `: ${a.how}` : ''}${a.saw ? ` · it saw: ${a.saw}` : ''}`;
  if (a.state === 'nothing_to_run') return `Nothing to run${a.how ? `: ${a.how}` : ''}.`;
  return `It couldn't run the app${a.saw || a.how ? `: ${a.saw || a.how}` : ''}.`;
}

/**
 * A lead's plan (src/lead-view.ts): how it stands, each slice with its state and pull request, a Merge on each that is
 * ready, and the order to merge them. Its keys, titles and briefs are the lead's words: drawn as text, never as HTML.
 */
function planSection(c, v) {
  const s = el('section', 'th-sec th-plan'), h = el('h4');
  const decided = { proposed: "waiting for Nova's approval", approved: v.plan?.by === 'owner' ? 'approved by you, through Nova' : 'approved by Nova', changes: 'Nova asked for changes', superseded: 'superseded' };
  const ended = v.final ? 'the lead reported' : v.status === 'failed' ? "the lead's job failed" : v.status === 'cancelled' ? "the lead's job was cancelled" : null;
  h.append('Plan', el('span', 'faint', ` · ${[v.plan ? `plan ${v.plan.id}, ${decided[v.plan.status] ?? v.plan.status}` : v.job ? 'no plan yet' : 'the lead is starting', ended].filter(Boolean).join(' · ')}`));
  s.append(h);
  const ol = el('ol', 'slices');
  for (const x of v.slices) {
    const li = el('li', 'slice'), top = el('div', 'slice-h');
    top.append(dot(SLICE_TONE[x.state] ?? ''), el('b', 'sk', x.key), el('span', 'st', x.title), pill(`${SLICE_TONE[x.state] ?? ''} ss`, SLICE_WORDS[x.state] ?? x.state));
    if (x.pr?.url?.startsWith('https://')) top.append(link(`#${x.pr.number}`, x.pr.url, 'pill outline pr'));
    const r = sliceReady(c.project, x.pr);
    if (r) top.append(btn(`Merge #${r.number}`, 'primary xs', () => mergeDialog(r.project, { number: r.number, title: r.title, base: r.base, headOid: r.headOid, checkList: r.checkList }, r.method), 'merge'));
    li.append(top);
    // why it was dropped, what it waits for, or its expert's line now
    const deps = x.depends_on.join(', ');
    const line = x.state === 'dropped' ? `Dropped: ${x.why || 'no reason given'}` : x.state === 'at-work' ? c.jobs.find(j => j.id === x.job)?.statusLine : x.state === 'not-started' && deps ? `starts after ${deps} merge${x.depends_on.length === 1 ? 's' : ''}` : null;
    if (line) li.append(el('div', 's-line', line));
    if (x.brief) { const d = el('details', 's-report'); d.append(el('summary', 'disclose', 'Brief'), el('p', 'slice-brief', x.brief)); li.append(d); }
    ol.append(li);
  }
  if (v.slices.length) s.append(ol);
  const prs = new Map(v.slices.filter(x => x.pr).map(x => [x.key, x.pr.number]));
  if (v.mergeOrder.length) s.append(el('p', 'merge-order', `${v.final ? 'Merge in this order' : 'Merge order'}: ${v.mergeOrder.map(k => (prs.has(k) ? `#${prs.get(k)} ${k}` : k)).join(' → ')}`));
  return s;
}

function threadSections(c) {
  const t = THREAD, parts = [];
  // the design: Nova's design text, else the objective or the brief with its done-when points
  const sec = (title, ...nodes) => { const s = el('section', 'th-sec'); const h = el('h4'); h.append(...[].concat(title)); s.append(h, ...nodes); return s; };
  const waiting = (S.objectives || []).find(o => o.id === c.objectiveId);
  const brief = c.jobs.map(j => JOBS[j.id]?.data?.brief).find(Boolean);
  const designText = t.design || waiting?.design || null;
  const goal = t.objective?.objective || waiting?.objective || brief?.goal || null;
  const doneWhen = (t.objective?.done_when && (typeof t.objective.done_when === 'string' ? JSON.parse(t.objective.done_when) : t.objective.done_when)) || waiting?.done_when || brief?.done_when || [];
  if (designText || goal || doneWhen.length) {
    const d = el('details'); d.open = !designText || designText.length < 900;
    const s = el('summary', 'disclose', designText ? 'Design' : 'Goal'); d.append(s);
    const box = el('div', 'th-design');
    if (designText) box.append(rich(designText));
    else if (goal) box.append(rich(goal));
    if (doneWhen.length) { const ul = el('ul', 'done-when'); for (const x of doneWhen) ul.append(el('li', null, x)); box.append(el('div', 'caps', 'Done when'), ul); box.lastChild.previousSibling.style.marginTop = '12px'; }
    d.append(box);
    const wrap = el('section', 'th-sec'); wrap.append(d); parts.push(wrap);
  }
  // a lead's plan and its slices, the whole of its work, before any one slice's proof
  const lead = t.lead ?? c.lead;
  if (lead) parts.push(planSection(c, lead));
  // what proves its newest task's change, before anything else it did
  const proof = proofSection(t.proof);
  if (proof) parts.push(proof);
  // live steps, newest job first; older jobs fold away
  if (c.jobs.length) {
    const jobs = [...c.jobs].sort((a, b) => b.id - a.id);
    const s = sec('Live steps');
    jobs.forEach((j, i) => {
      const box = jobBox(jobById(j.id) ? { ...j, ...jobById(j.id), steps: j.steps } : j, JOBS[j.id]?.data);
      if (i > 0 && !active(j)) { const d = el('details', 'th-job'); const sm = el('summary'); sm.append(box.firstChild); d.append(sm, ...box.childNodes); s.append(d); }
      else s.append(box);
    });
    parts.push(s);
  } else if (!waiting) parts.push(sec('Live steps', el('p', 'muted', { lead: 'Its lead is starting.', expert: 'Its expert is starting.' }[threadWho(c)] ?? 'Its lead, from before team mode was cut, planned no job for it.')));
  // the timeline
  const items = timelineItems(c);
  const tl = el('div', 'tl');
  const shown = t.showAll ? items : items.slice(-40);
  if (items.length > shown.length) { const more = btn(`Show ${items.length - shown.length} earlier`, 'ghost sm', () => { THREAD.showAll = true; drawn.thBody = null; renderThread(); }); tl.append(more); }
  let day = null;
  for (const it of shown) {
    const d = dayLabel(it.at); if (d !== day) { day = d; tl.append(el('div', 'tl-day', d)); }
    tl.append(timelineItem(it, threadWho(c) === 'expert'));
  }
  if (!items.length) tl.append(el('p', 'muted', t.loading ? 'Reading the thread…' : 'Nothing said about it yet.'));
  // Nova's turn in this thread while it works: its steps, then its words as they come
  const live = threadLive(c); if (live) tl.append(live);
  parts.push(sec('Timeline', tl));
  return parts;
}
/** This thread's Nova conversation as the streams list carries it: whether a turn is under way, its steps and text. */
const threadNova = c => (c?.objectiveId ? (S?.streams || []).find(x => x.id === c.objectiveId)?.nova ?? null : null);
/** Nova's turn in this thread while it works, as the dock shows the main chat's: who is thinking, its latest steps, its text so far. */
function threadLive(c) {
  const n = threadNova(c); if (!n?.thinking) return null;
  const box = el('div', 'th-live'); box.setAttribute('aria-live', 'off');
  const head = el('div', 'thinking'), mk = el('nova-mark'); mk.setAttribute('state', 'thinking');
  head.append(mk, el('span', null, `${n.talk?.turn === 'nova' ? 'Nova' : 'Nubla'} is thinking…`));
  box.append(head);
  const steps = Array.isArray(n.live?.steps) ? n.live.steps.slice(-6) : [];
  if (steps.length) { const ol = el('ol', 'nsteps'); ol.setAttribute('aria-label', "Nova's steps so far"); ol.append(...steps.map((s, i) => { const li = el('li', s.kind === 'thought' ? 'thought' : 'step', String(s.label ?? '')); if (i === steps.length - 1) li.classList.add('now'); return li; })); box.append(ol); }
  for (const t of [n.live, n.aside]) if (t?.text) { const w = el('div', 'stream', t.text); w.dataset.thstream = String(t.since); box.append(w); }
  return box;
}
/** A reply streaming in a thread: drawn in place when its drawer is open. */
function threadStreamed(id) {
  if (THREAD?.key !== 'o' + id) return;
  drawn.thBody = null; renderThread();
}
function jobBox(j, detail) {
  const box = el('div', 'th-job'), h = el('div', 'th-job-h');
  h.append(el('b', null, `Job ${j.id}`), track(j), el('span', 'muted', j.status === 'running' ? stageName(j) : j.status === 'waiting' ? 'waiting' : j.status));
  const r = el('div', 'right');
  if (j.pr_url?.startsWith('http')) r.append(link(`#${j.pr_url.split('/').pop()}`, j.pr_url, 'pill outline'));
  if (j.created_at) r.append(el('span', 'faint', `started ${agoLong(j.created_at)}`));
  if (active(j)) { const x = btn('Cancel job', 'ghost xs danger', async () => { if (!confirm(`Cancel job ${j.id}?`)) return; await post(`/api/jobs/${j.id}/cancel`).catch(e => toast('bad', 'Could not cancel', e.message)); refresh(); }); r.append(x); }
  h.append(r); box.append(h);
  const steps = detail?.steps ?? j.steps ?? [];
  const lineOf = s => {
    const fromBoard = (j.steps || []).find(x => x.key === s.key)?.line;
    const agent = `${j.project}/job${j.id}/${s.key}`;
    // the agent's own live line first (the new back end keeps one), then its last words or tool, then its report
    if (fromBoard && fromBoard !== s.title && s.status !== 'done') return { text: fromBoard, live: s.status === 'running' };
    const ev = detail?.events?.find(e => e.agent === agent && (e.kind === 'say' || e.kind === 'tool' || e.kind === 'denied'));
    if (ev && s.status !== 'done') return { text: ev.kind === 'tool' ? `Using ${ev.text.replace(/^\[tool\]\s*/, '')}` : ev.text, live: active(j) && s.status === 'running', at: ev.at };
    if (s.report?.summary) return { text: s.report.summary };
    if (ev) return { text: ev.text, at: ev.at };
    return null;
  };
  for (const s of steps) {
    const row = el('div', 'step-row');
    const tt = el('div', 's-t'); tt.append(el('b', null, s.role), el('span', null, s.title || s.key));
    // the live state the new back end reads from the agent's runs says more than the step's own status
    const live = s.status !== 'done' && (j.steps || []).find(x => x.key === s.key && x.live);
    const tone = live ? live.tone : stepTone(s.status);
    const st = pill(tone === 'ring' ? '' : tone, live ? live.state : STEP_WORDS[s.status] ?? s.status);
    row.append(whoIcon('step', s.role), tt, st);
    const l = lineOf(s);
    if (l) { const ln = el('div', 's-line' + (l.live ? ' live' : '')); ln.append(document.createTextNode(cut(plainText(l.text), 300))); if (l.at) ln.title = when(l.at); row.append(ln); }
    // the line above is a preview; the whole report, with its code blocks and their Copy, folds out under it
    if (s.report?.summary) { const d = el('details', 's-report'); d.append(el('summary', 'disclose', 'Report'), rich(s.report.summary)); row.append(d); }
    box.append(row);
  }
  if (!steps.length) box.append(el('div', 'step-row', { expert: 'Its expert is starting.', coordinator: 'The lead is starting.' }[j.kind] ?? 'The lead is still picking the team.'));
  // what the gates found, the result, and the raw log for when something looks wrong
  if (detail) {
    const x = el('div', 'extra');
    if (detail.result && detail.status !== 'running') x.append(el('div', 'caps', 'Result'), rich(detail.result));
    const rv = detail.review;
    if (rv?.checks?.length || rv?.verdict) {
      const d = el('details'); d.open = detail.status === 'failed';
      const failed = (rv.checks || []).filter(c => !c.passed && !c.skipped).length;
      d.append(el('summary', 'disclose', `Checks and review${failed ? ` · ${failed} failed` : ''}`));
      const cl = el('div', 'checks-list');
      for (const c of rv.checks || []) { const r2 = el('div', 'ck ' + (c.passed ? 'ok' : c.skipped ? 'skip' : c.timedOut ? 'time' : 'bad')); r2.append(el('span', 'i', c.passed ? '✓' : c.skipped ? '–' : c.timedOut ? '⏱' : '✗'), el('code', null, c.command), el('span', 'faint', `${c.cwd}${c.skipped ? ' · ' + c.skipped : ''}`)); cl.append(r2); }
      d.append(cl);
      if (rv.verdict) {
        const v = rv.verdict, top = el('div', 'finding'); top.append(pill(v.verdict === 'approve' ? 'done' : 'failed', `review: ${v.verdict}`), el('span', 'muted', `${(v.findings || []).length} finding${(v.findings || []).length === 1 ? '' : 's'}`));
        d.append(top, rich(v.summary || ''));
        for (const f of v.findings || []) { const r3 = el('div', 'finding'); r3.append(el('span', 'sev ' + f.severity, f.severity), el('span', null, `${f.file ? f.file + (f.line ? ':' + f.line : '') + ' — ' : ''}${f.issue}`)); d.append(r3); }
      }
      x.append(d);
    }
    if (detail.board?.length || detail.events?.length) {
      const d = el('details'); d.append(el('summary', 'disclose', 'Raw log'));
      if (detail.board?.length) d.append(el('pre', 'raw', detail.board.map(b => `${b.kind.toUpperCase()} · ${addrName(b.author)} · ${time(b.at)}\n${b.text}`).join('\n\n')));
      d.append(el('pre', 'raw', detail.events.map(e => `${time(e.at)} ${e.agent ? addrName(e.agent) + ' ' : ''}[${e.kind}] ${e.text}`).join('\n')));
      x.append(d);
    }
    if (x.childElementCount) box.append(x);
  }
  return box;
}

// ---------- who said what ----------
/** The thread's items, oldest first: the server's, else gathered from the chat, the mail and the jobs' logs. */
function timelineItems(c) {
  if (THREAD.items && CAPS.thread) return [...THREAD.items].sort((a, b) => a.at - b.at);
  const jobIds = new Set(c.jobs.map(j => j.id)), out = [];
  for (const ch of S.chat) if ((c.objectiveId && ch.objective_id === c.objectiveId) || (ch.job_id && jobIds.has(ch.job_id))) out.push({ at: ch.at, who: ch.who, from: ch.who, text: ch.text, kind: ch.kind ?? null, chat: ch });
  const subj = c.objectiveId ? new RegExp(`objective #${c.objectiveId}\\b`, 'i') : null;
  for (const m of MAIL || []) if ((m.job_id && jobIds.has(m.job_id)) || (subj && subj.test(m.subject))) {
    const k = addrKind(m.from_addr);
    out.push({ at: m.at, who: k === 'other' ? 'system' : k, from: m.from_addr, to: m.to_addr, subject: m.subject, text: m.body, kind: m.kind, mail: m });
  }
  for (const id of jobIds) for (const e of JOBS[id]?.data?.events ?? []) {
    if (e.kind === 'say' && e.agent) out.push({ at: e.at, who: addrKind(e.agent) === 'lead' ? 'lead' : 'step', from: e.agent, text: e.text, kind: 'say' });
    else if (['job-done', 'job-failed', 'check', 'denied', 'waiting', 'review', 'job-planned'].includes(e.kind)) out.push({ at: e.at, who: 'system', from: e.agent || 'harness', text: e.text, kind: e.kind, event: e });
  }
  return out.sort((a, b) => a.at - b.at || 0);
}
/** One item of the thread; `experts` when the thread's work is an expert's, so the owner's own lines went to it, else to a lead. */
function timelineItem(it, experts) {
  // an address says who spoke better than a label: on a project named "nova", nova/job12/build is a builder, not Nova
  const k = it.from ? addrKind(it.from) : null, said = k && k !== 'other' ? k : it.who;
  const who = ['step', 'lead', 'watcher', 'ziad', 'nova'].includes(said) ? said : 'system';
  const row = el('div', 'tl-item ' + who);
  const role = it.from ? /^[^/]+\/job(\d+)\/(.+)$/.exec(it.from) : null;
  row.append(whoIcon(who, role ? stepRole(Number(role[1]), role[2]) : null));
  const b = el('div'), h = el('div', 'tl-h');
  const by = who === 'watcher' && !it.from ? /^([^:]{3,48}):\s*/.exec(it.text || '') : null;
  const name = who === 'ziad' ? 'You' : who === 'nova' ? (it.persona === 'nubla' ? 'Nubla' : 'Nova') : who === 'system' ? (it.from && it.from !== 'system' && it.from !== 'harness' ? addrName(it.from) : 'Nova') : by ? by[1].replace(/ git watcher$/i, ' watcher') : addrName(it.from || '') || cap(who);
  h.append(el('b', null, name));
  if (it.to) h.append(el('span', 'to', `→ ${addrName(it.to)}`));
  if (it.kind === 'brief') h.append(pill('accent', 'brief'));
  else if (it.kind === 'thread' && who === 'ziad') h.append(pill('', experts ? 'to its expert' : 'to the lead'));
  else if (it.kind && !['say', 'reply', 'thread', 'ziad'].includes(it.kind) && (it.mail || CAPS.thread)) h.append(pill(['question', 'failure', 'blocked'].includes(it.kind) ? 'needs' : it.kind === 'done' ? 'done' : '', kindWord(it.kind)));
  h.append(el('time', null, time(it.at)));
  b.append(h);
  if (it.subject && !/^re:/i.test(it.subject) && plainText(it.subject) !== plainText(it.text).slice(0, it.subject.length)) b.append(el('div', 'tl-subj', peopleText(it.subject)));
  const text = el('div', 'tl-text');
  text.append(rich(by ? it.text.slice(by[0].length) : it.text || ''));
  if ((it.text || '').length > 600) { text.classList.add('clip'); text.title = 'Show all of it'; text.onclick = () => { text.classList.remove('clip'); text.onclick = null; }; }
  b.append(text);
  // a question Nova asked in this thread: its buttons answer it here as in the main chat
  if (it.chat?.choices?.options?.length) b.append(choicesBox(it.chat, false));
  // "merge N" typed in this thread on the phone: the button that opens its merge dialog
  if (it.chat?.choices?.merge) b.append(mergeOffer(it.chat.choices.merge));
  row.append(b);
  return row;
}

// ---------- the composer: the owner's words to Nova in this thread, or to its expert or its lead ----------
function buildComposer() {
  const box = $('thCompose'); if (!box) return;
  const f = el('form', 'composer'), ta = el('textarea'); ta.id = 'thText'; ta.rows = 1; ta.value = THREAD.draft || '';
  const send = el('button', 'btn primary sm'); send.type = 'submit'; send.append(icon('send')); send.setAttribute('aria-label', 'Send');
  const bar = el('div', 'bar'), hint = el('span', 'hint faint', '↵ send · ⇧↵ new line');
  // an objective's thread has its own Nova conversation: the owner's words go to Nova by default, or to its expert
  const first = threadCard(), withNova = !!first?.objectiveId && CAPS.thread;
  THREAD.to = withNova ? THREAD.to ?? 'nova' : 'task';
  const to = el('div', 'th-to'); to.setAttribute('role', 'group'); to.setAttribute('aria-label', 'Who your words go to');
  const toNova = btn('To Nova', 'xs', () => setTo('nova')); toNova.id = 'thToNova'; toNova.title = "Nova answers here, from this objective's own conversation";
  const toTask = btn('To its expert', 'xs', () => setTo('task')); toTask.id = 'thToTask'; toTask.title = 'Your own word, straight to the work';
  const clear = btn('Clear', 'ghost xs', () => clearThreadNova()); clear.id = 'thClear'; clear.title = "Start Nova's conversation in this thread afresh. The thread keeps its story.";
  to.append(toNova, toTask, clear);
  bar.append(hint, send); f.append(...(withNova ? [to] : []), ta, bar); box.replaceChildren(f);
  const label = () => {
    const c = threadCard(), lead = threadWho(c) === 'lead';
    toNova.setAttribute('aria-pressed', String(THREAD.to === 'nova')); toTask.setAttribute('aria-pressed', String(THREAD.to !== 'nova'));
    // a lead's objective: the owner's own words go to its lead
    toTask.textContent = lead ? 'To the lead' : 'To its expert'; toTask.title = lead ? 'Your own word, straight to the lead' : 'Your own word, straight to the work';
    ta.placeholder = THREAD.to === 'nova' ? 'Ask Nova about this objective…' : threadToExpert(c) ? (lead ? 'Message the lead…' : 'Message its expert…') : 'Message Nova about this…';
    ta.setAttribute('aria-label', ta.placeholder);
  };
  const setTo = v => { if (!THREAD) return; THREAD.to = v; label(); ta.focus(); };
  THREAD.relabel = label;
  label();
  autosize(ta);
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); f.requestSubmit(); } });
  f.onsubmit = async e => {
    e.preventDefault();
    const text = ta.value.trim(); if (!text) return;
    const c = threadCard(); if (!c) return;
    send.disabled = true;
    try {
      if (THREAD.to === 'nova' && c.objectiveId) {
        // Nova answers in this thread; its reply comes into the timeline
        await post(`/api/objectives/${c.objectiveId}/nova`, { text });
        ta.value = ''; autosize(ta, true);
      } else {
        const r = await sayInThread(c, text);
        ta.value = ''; autosize(ta, true);
        // an expert's task says what became of the words: its expert heard them, or a follow-up task started
        toast('live', 'Sent', r?.told ?? 'Nova has it.');
      }
    } catch (err) { toast('bad', 'Not sent', err.message); }
    send.disabled = false; ta.focus(); refresh();
  };
}
/** The thread's Clear: Nova's conversation in this thread starts afresh, from the objective and its story, which stay. */
async function clearThreadNova() {
  const c = threadCard(); if (!c?.objectiveId) return;
  try { await post(`/api/objectives/${c.objectiveId}/nova`, { text: 'clear' }); toast('none', "Cleared Nova's conversation here", 'The thread keeps its story.'); }
  catch (e) { toast('bad', "Couldn't clear it", e.message); }
  refresh();
}
/**
 * Who does the thread's work: 'lead' when today's lead runs it (src/coordinator.ts: its card and its thread carry its
 * plan), 'expert' for every other objective since team mode was cut, and 'old' for one handed to a lead before then
 * (its objective's lead, or a job of team mode's kinds): its old lines still read as they were.
 */
function threadWho(c) {
  if (!c) return 'old';
  if (c.lead || THREAD?.lead) return 'lead';
  const lead = THREAD?.objective?.lead;
  const old = (lead && lead !== 'nova') || THREAD?.objective?.experts === false || c.jobs.some(j => !['expert', 'coordinator'].includes((jobById(j.id) ?? j).kind));
  return old ? 'old' : 'expert';
}
/** Whether the owner's words in the thread go to its expert or its lead (or start a follow-up task), as sayInThread sends them. */
function threadToExpert(c) {
  const waiting = (S.objectives || []).some(o => o.id === c.objectiveId);
  return !!c.objectiveId && CAPS.thread && !waiting && threadWho(c) !== 'old' && (!THREAD?.objective || THREAD.objective.status === 'started');
}
/** The owner's own words in the thread: to its expert or its lead while its work goes on, else to Nova, about this objective. */
async function sayInThread(c, text) {
  if (threadToExpert(c)) return post(`/api/objectives/${c.objectiveId}/say`, { text });
  return post('/api/say', { text: c.objectiveId ? `About objective #${c.objectiveId}: ${text}` : text });
}
/** A textarea that grows with what is typed, up to its max-height. */
function autosize(ta, reset) {
  const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 220) + 'px'; };
  if (!ta.dataset.auto) { ta.dataset.auto = '1'; ta.addEventListener('input', fit); }
  if (reset) ta.style.height = ''; else requestAnimationFrame(fit);
}
