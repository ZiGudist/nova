// Part 5: Home, the one screen to live on: the date and the counts, Needs you (one row per decision with its action
// inline), and Nova itself below it, a sphere of the night sky (web/nova-sphere.js). And the Board, a page of its own:
// what is working, in review and done today, one card per task, with what ended below.
'use strict';
let boardProject = store.get('nova-board-project') || 'all', needsAll = false;
/** The board's project filter; a context's chip goes when it no longer holds two projects. */
function boardScope() {
  if (boardProject.startsWith('ctx:') && !scopeChips().some(([k]) => k === boardProject)) boardProject = 'all';
  return boardProject;
}

function boardColumns(cards) {
  const today = dayStart(), recent = Date.now() - 3 * 86400_000;
  const mine = c => inScope(boardProject, c.project);
  const byNew = (a, b) => (b.needsYou ? 1 : 0) - (a.needsYou ? 1 : 0) || b.lastAt - a.lastAt;
  const isNeed = c => c.bucket === 'needs-you';
  return {
    working: cards.filter(c => mine(c) && (c.bucket === 'working' || (isNeed(c) && !['start', 'merge'].includes(c.needsYou?.kind)))).sort(byNew),
    review: cards.filter(c => mine(c) && (c.bucket === 'in-review' || (isNeed(c) && c.needsYou?.kind === 'merge'))).sort(byNew),
    done: cards.filter(c => mine(c) && c.bucket === 'done' && c.lastAt >= today).sort(byNew),
    ended: cards.filter(c => mine(c) && ['failed', 'stopped'].includes(c.bucket) && c.lastAt >= recent).sort(byNew).slice(0, 12),
  };
}

function renderHome() {
  boardScope();
  // the counts are the Board's, under its filter, and each opens it
  const items = needsYou(), cols = boardColumns(boardCards());
  once('topline', [dayStart(), items.length, cols.working.length, cols.review.length, boardProject, contexts(), S.focus, S.focusSet, S.briefPaused, S.update?.job, S.update?.available?.sha, S.update?.available?.count, S.update?.failure?.at], () => drawTopline(items, cols));
  // Nova's latest brief, folded to a line, for catching up after time away
  const brief = [...S.chat].reverse().find(c => c.kind === 'brief' && c.at > Date.now() - 16 * 3600_000);
  once('brief', [brief?.id], () => {
    const box = $('briefBox'); if (!brief) { box.replaceChildren(); return; }
    const d = el('details', 'brief-card'), s = el('summary');
    s.append(el('nova-mark'), el('b', null, `${new Date(brief.at).getHours() < 15 ? 'Morning' : 'Evening'} brief`), el('span', 'faint', time(brief.at)), el('span', 'pv', plainText(brief.text).replace(/^(Morning|Evening) brief\s*/i, '')), el('span', 'disclose', 'Read'));
    d.append(s, rich(brief.text.replace(/^\*\*(Morning|Evening) brief\*\*\s*/i, '')));
    d.ontoggle = () => { s.querySelector('.disclose').textContent = d.open ? 'Fold' : 'Read'; };
    box.replaceChildren(d);
  });
  // never redraw a row under the owner's typing (their own answer, an edited draft)
  if (!($('needsBox').contains(document.activeElement) && typing())) once('needs', [items.map(needSig), S.mergeOrders, needsAll, PHONE_APP ? pushState : null], () => drawNeeds(items));
  once('north', [JSON.stringify(S.northStar ?? null)], () => drawNorth(S.northStar));
}

/**
 * The plan's north star, one line a project: how Nova's pull requests land against the owner's own over the last 30
 * days, and how its tasks were proved. Nothing until there is a reading.
 */
function drawNorth(list) {
  const box = $('northBox'); if (!box) return;
  if (!list?.length) { box.replaceChildren(); return; }
  const card = el('div', 'north-card');
  card.append(el('div', 'caps', "How Nova's work lands · last 30 days"));
  const share = s => (s.opened ? `${Math.round((s.merged / s.opened) * 100)}%` : '–');
  for (const x of list) {
    const row = el('div', 'north-row');
    row.append(el('b', null, x.label));
    const l = x.landing, p = x.proof;
    if (l) row.append(el('span', null, `Nova ${l.nova.merged} of ${l.nova.opened} merged (${share(l.nova)})`), el('span', 'faint', `yours ${l.own.merged} of ${l.own.opened} (${share(l.own)})`));
    if (p?.tasks) row.append(el('span', 'faint', `${p.met} of ${p.points} points proved · the critic sent ${p.criticBack} of ${p.criticRead} back in ${p.criticReads ?? p.criticRead} read${(p.criticReads ?? p.criticRead) === 1 ? '' : 's'}, ${p.criticRan ?? 0} of them running the app`));
    card.append(row);
  }
  box.replaceChildren(card);
}

function drawTopline(items, cols) {
  const t = $('topline');
  const date = el('div', 'date', new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }));
  const counts = el('div', 'counts');
  const c = (n, word, cls, fn) => { const b = el('button'); b.type = 'button'; b.append(dot(cls), el('b', null, String(n)), document.createTextNode(' ' + word)); b.onclick = fn; return b; };
  counts.append(c(items.length, items.length === 1 ? 'needs you' : 'need you', items.length ? 'needs' : 'ring', goNeeds), c(cols.working.length, 'working', 'working', () => go('board')), c(cols.review.length, 'in review', 'review', () => go('board')));
  const acts = el('div', 'acts');
  // on a phone, and in a window narrow enough that the sidebar is a strip of icons, Nova's Update pill shows here
  // instead of beside its name (app.css shows it on those widths only)
  if (typeof updPillShown === 'function' && updPillShown(S.update)) acts.append(updatePill('home'));
  if (contexts().length) acts.append(focusControl());
  acts.append(btn('New task', 'primary', newTask, 'plus'));
  t.replaceChildren(date, counts, acts);
}
/**
 * Focus, in one control: follow the contexts' work hours, on for one context whatever its hours, or off. While it is on,
 * the other contexts' routine news waits for the next brief; decisions and failures still reach the owner at once. While the
 * brief is paused, nothing waits for it, and the line says so.
 */
function focusControl() {
  const box = el('div', 'focus'), sel = el('select', 'input');
  sel.setAttribute('aria-label', 'Focus');
  for (const [v, l] of [['', 'Focus: follow work hours'], ...contexts().map(c => [c.key, `Focus on ${c.label}`]), ['off', 'Focus off']]) {
    const o = el('option', null, l); o.value = v; o.selected = (S.focusSet ?? '') === v; sel.append(o);
  }
  sel.onchange = async () => {
    try { await post('/api/focus', { context: sel.value || null }); } catch (e) { toast('bad', "Couldn't change Focus", e.message); }
    refresh();
  };
  const now = S.focus ? `On ${S.focus.label}, ${S.focus.why === 'hours' ? 'by its work hours' : 'as you set it'}: ${S.briefPaused ? 'your brief is paused, so nothing is held' : "the others' news waits for the brief"}` : S.focusSet === 'off' ? 'Nothing is held' : 'No work hours now';
  box.append(sel, el('span', 'faint', now));
  return box;
}

// ---------- Needs you ----------
const needSig = it => [it.key, it.kind, it.a?.status, it.o?.id, it.o?.news?.flags, it.r?.headOid, it.d?.body, it.c?.chosen, it.j?.status, it.j?.result, it.u?.status, it.u?.noProgram, it.u?.signIn?.command, it.conn?.where.status, it.waiting?.length, it.card?.statusLine];
/** What an objective made from a newsletter idea touches of Nova's safety, in words: none for any other objective. */
const newsAreas = o => (o?.news?.flags?.length ? (o.news.labels?.length ? o.news.labels : o.news.flags) : []);
/** The red chip for an objective from the newsletter that touches safety: rules, sandbox, approvals, logins and so on. */
function safetyChip(o) {
  const areas = newsAreas(o); if (!areas.length) return null;
  const c = pill('bad safety', `Touches safety: ${areas.join(', ')}`); c.prepend(icon('shield', 'ic sm'));
  c.title = 'It came from the newsletter, and Nova found it would change how Nova is kept safe. Read its goal before you start it.';
  return c;
}
/** A yes-or-no dialog for a step that needs a second look, with what it touches in a warning box. No is the default. */
function askFirst({ title, text, body, warn, items = [], yes, no = 'No' }) {
  return new Promise(resolve => {
    const back = el('div', 'modal-back'), m = el('div', 'modal'); m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true'); m.setAttribute('aria-label', title);
    m.append(el('h3', null, title));
    if (text) m.append(el('p', null, text));
    if (body) m.append(body);
    if (warn) { const box = el('div', 'failed-box'); box.append(el('b', null, warn)); if (items.length) { const ul = el('ul'); for (const x of items) ul.append(el('li', null, x)); box.append(ul); } m.append(box); }
    const row = el('div', 'row'), n = btn(no), y = btn(yes, 'primary');
    const done = v => { back.remove(); document.removeEventListener('keydown', esc, true); resolve(v); };
    const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
    n.onclick = () => done(false); y.onclick = () => done(true); back.onclick = e => { if (e.target === back) done(false); };
    document.addEventListener('keydown', esc, true);
    row.append(n, y); m.append(row); back.append(m); document.body.append(back); n.focus();
  });
}
const NEED_ICON = { approval: 'shield', start: 'play', merge: 'merge', question: 'ask', draft: 'comment', failure: 'wrench', signin: 'key', waiting: 'clock', other: 'alert' };
function drawNeeds(items) {
  const box = $('needsBox');
  $('needsN').textContent = items.length ? String(items.length) : '';
  const orders = (S.mergeOrders || []).filter(o => ['waiting', 'merging'].includes(o.status));
  const parts = [];
  // on the phone, while its notifications are off: the tap that turns them on
  const notice = PHONE_APP ? pushNotice() : null;
  if (notice) parts.push(notice);
  if (!items.length) {
    const calm = el('div', 'needs-calm'); const k = el('div', 'k'); k.append(icon('check'));
    calm.append(k, el('span', null, 'Nothing needs you. Approvals, work waiting to start, green pull requests and Nova\'s questions land here.'));
    parts.push(calm);
  } else {
    const list = el('div', 'needs-list'), cut = needsAll || items.length <= 8 ? items.length : 7;
    // a row that can't be drawn is left out, never the whole list
    list.append(...items.slice(0, cut).flatMap(it => { try { return [needRow(it)]; } catch (e) { console.error('Needs you: no row for', it.key, e); return []; } }));
    if (cut < items.length) { const m = el('button', 'nmore'); m.type = 'button'; m.textContent = `Show ${items.length - cut} more`; m.onclick = () => { needsAll = true; drawn.needs = null; render(); }; list.append(m); }
    parts.push(list);
  }
  if (orders.length) {
    const o = el('div', 'orders');
    for (const x of orders) {
      const line = el('div', 'order-line');
      line.append(icon('clock', 'ic sm'), el('span', null, `#${x.pr} on ${x.label} ${x.status === 'merging' ? 'is merging now' : x.auto ? 'merges by itself in auto mode once its gate passes' : 'merges by itself once it is green'}`), el('span', 'faint', x.auto ? `· ${x.reason ? `it waits: ${x.reason}` : 'auto mode'}` : `· your words: “${x.words}”`));
      if (x.status === 'waiting') { const b = btn('Cancel', 'xs'); b.onclick = () => cancelOrder(x, b); line.append(b); }
      o.append(line);
    }
    parts.push(o);
  }
  box.replaceChildren(...parts);
}
/**
 * What an approval lets run. A command shows in full, exactly as it will run (newlines, heredoc input and all), in a
 * block that scrolls when long or wide: the summary is cut at 400 characters, and the owner approves what they see. A GitHub
 * write through Nova's github tool shows the same way, as the gh command line Nova runs. Anything else shows its
 * summary. Text only, never HTML: a command can carry anything.
 */
function approvalCall(a) {
  if ((a.tool !== 'Bash' && a.tool !== 'mcp__nova__github') || typeof a.exact !== 'string') return el('code', null, a.summary);
  const pre = el('pre', 'exact', a.exact);
  // a block that scrolls is reachable by keyboard too
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', 'The exact command');
  return pre;
}
/** One decision in two lines: what it is and what it's about, then the detail, with its action on the right. */
function needRow(it) {
  const r = el('div', 'nrow ' + (it.kind === 'waiting' ? 'info' : '')); r.dataset.key = it.key;
  const k = el('div', 'k'); k.append(icon(NEED_ICON[it.kind] ?? 'alert'));
  const body = el('div', 'body'), t = el('div', 't'), acts = el('div', 'acts');
  const meta = (...bits) => { const m = el('span', 'meta'); if (it.project) m.append(pdot(it.project), el('span', null, projLabel(it.project))); for (const b of bits.filter(Boolean)) m.append(el('span', null, (m.childElementCount ? '· ' : '') + b)); return m; };
  const title = text => { if (it.thread) { const b = el('button', 'open', text); b.type = 'button'; b.title = 'Open its thread'; b.onclick = () => openThread(it.thread); return b; } return el('b', null, text); };
  const what = (...nodes) => { const w = el('div', 'what'); w.append(...nodes.filter(Boolean)); return w; };
  const faint = text => el('span', 'faint', text);
  const more = (label, block) => { block.classList.add('more'); block.hidden = true; r.append(block); const b = el('button', 'linkbtn', label); b.type = 'button'; b.style.marginLeft = '8px'; b.onclick = () => { block.hidden = !block.hidden; b.textContent = block.hidden ? label : 'Less'; }; return b; };
  r.append(k, body, acts);
  const gone = () => r.classList.add('gone');
  if (it.kind === 'approval') {
    const a = it.a;
    t.append(title(`Approve #${a.id}`), meta(addrName(a.agent), agoLong(a.at)));
    body.append(t, what(approvalCall(a), faint(`  ${a.reason.replace(/^it /, 'It ')}`)));
    acts.append(btn('Approve', 'primary sm', () => decide(a.id, true, gone)), btn('Reject', 'sm', () => decide(a.id, false, gone)));
  } else if (it.kind === 'start') {
    const o = it.o, chip = safetyChip(o);
    t.append(title(o.title), meta(`objective #${o.id}`, o.news ? 'from the newsletter' : null, agoLong(o.at)));
    if (chip) t.append(chip);
    const d = el('div');
    const dl = el('dl', 'kv'); const kv = (x, ...y) => { const dd = el('dd'); dd.append(...y); dl.append(el('dt', null, x), dd); };
    kv('Goal', document.createTextNode(o.objective));
    if (o.why) kv('Why', document.createTextNode(o.why));
    if (o.done_when?.length) { const ul = el('ul'); ul.style.cssText = 'margin:0;padding-left:16px'; for (const x of o.done_when) ul.append(el('li', null, x)); kv('Done when', ul); }
    if (o.repo) kv('Repository', link(`github.com/${o.repo}`, `https://github.com/${o.repo}/tree/${o.base.split('/').map(encodeURIComponent).join('/')}`));
    d.append(dl);
    if (o.design) { const ds = rich(o.design); ds.style.marginTop = '10px'; d.append(ds); }
    body.append(t, what(document.createTextNode(`${o.repo ?? "the project's git remote"} · ${o.pr ? `your #${o.pr} into ${o.base}` : `new branch from ${o.base}`} · an expert on ${o.accountLabel}`), more('Details', d)));
    acts.append(btn(chip ? 'Start…' : 'Start', 'primary sm', () => decideObjective(o.id, true, gone), 'play'), btn("Don't start", 'sm', () => decideObjective(o.id, false, gone)));
  } else if (it.kind === 'merge') {
    const x = it.r;
    t.append(title(x.title), meta(`#${x.number}`, x.nova ? `Nova${x.jobId ? `, job ${x.jobId}` : ''}` : 'yours'));
    body.append(t, what(el('code', null, x.headOid.slice(0, 7)), faint(`  ${x.head} → ${x.base} · ${x.checkCount ? `${x.checkCount} check${x.checkCount === 1 ? '' : 's'} passed` : 'no CI checks'} · lands as ${METHOD_WORDS[x.method] ?? x.method}`)));
    // auto mode holds it: why, so the owner can merge it now or let it wait
    if (x.held) body.append(el('div', 'auto-held', `Auto mode holds it: ${x.held}.`));
    acts.append(btn(`Merge into ${x.base}`, 'primary sm', () => mergeDialog(x.project, { number: x.number, title: x.title, base: x.base, headOid: x.headOid, checkList: x.checkList }, x.method), 'merge'),
      btn('Not now', 'sm', async () => { gone(); await post(`/api/pulls/${x.project}/${x.number}/later`, { head: x.headOid }).catch(() => {}); refresh(); }));
  } else if (it.kind === 'question' && it.c) {
    // Nova's question as this page's chat holds it; one only the board knows of is drawn below and opens its thread
    const c = it.c, q = c.choices;
    t.append(title(q.question), meta('Nova asks', time(c.at)));
    body.append(t);
    r.append(questionOptions(c, gone));
  } else if (it.kind === 'draft') {
    const d = it.d;
    t.append(title(`Comment on ${d.author || 'a contributor'}'s #${d.pr}`), meta('drafted by the git watcher', agoLong(d.at)));
    const ta = el('textarea', 'input'); ta.value = d.body; ta.rows = 5; ta.setAttribute('aria-label', 'The comment');
    const box = el('div'); box.append(rich(d.body), ta); ta.hidden = true;
    const toggle = more('Read it', box);
    body.append(t, what(document.createTextNode(d.title ? `“${d.title}”` : ''), d.why ? faint(`  ${d.why}`) : null, toggle));
    const edit = btn('Edit', 'sm', () => { box.hidden = false; ta.hidden = !ta.hidden; box.firstChild.hidden = !ta.hidden; edit.textContent = ta.hidden ? 'Edit' : 'Preview'; toggle.textContent = 'Less'; if (!ta.hidden) ta.focus(); });
    const postB = btn('Post', 'primary sm', async () => { postB.disabled = true; try { await post(`/api/drafts/${d.id}/post`, { body: ta.value }); toast('live', 'Comment posted', `On #${d.pr}.`); gone(); } catch (e) { toast('bad', 'Not posted', e.message); postB.disabled = false; } refresh(); });
    acts.append(postB, edit, btn('Discard', 'sm', async () => { gone(); await post(`/api/drafts/${d.id}/discard`).catch(() => {}); refresh(); }));
  } else if (it.kind === 'failure') {
    const j = it.j;
    t.append(title(`Job ${j.id} failed: ${j.title}`), meta(`at ${stageName(j).toLowerCase()}`, agoLong(j.updated_at)));
    body.append(t, what(document.createTextNode(plainText(j.result || 'It stopped without a result.'))));
    acts.append(btn('Fix…', 'primary sm', () => openThread(it.thread, { draft: `Job ${j.id} failed${j.result ? `: ${plainText(j.result)}` : '.'} Please look into why and fix it.` }), 'wrench'), btn('Dismiss', 'ghost sm', () => dismiss(it.key)));
  } else if (it.kind === 'signin' && it.u) {
    const u = it.u, jobs = it.waiting.map(j => `Job ${j.id}, ${j.title}`).join('; ');
    t.append(title(cantRunTitle(u)), meta(it.waiting.length ? `${it.waiting.length} job${it.waiting.length === 1 ? '' : 's'} waiting` : null));
    if (u.noProgram) {
      body.append(t, what(document.createTextNode(u.noProgram)));
      if (PHONE_APP) acts.append(el('span', 'faint', 'Fix it on your Mac'));
      else acts.append(btn('Open Settings', 'sm', () => go('settings/general')), checkSignInBtn(u, 'primary sm'));
    } else if (u.status === 'no-key') {
      body.append(t, what(document.createTextNode(jobs ? `${jobs} can't start until it has one.` : 'Nothing can run on this account until it has one.')));
      // the key stays on the Mac: the phone's Settings only says whether there is one
      if (PHONE_APP) acts.append(el('span', 'faint', 'Add it in Settings on your Mac'));
      else acts.append(btn('Add its key', 'primary sm', openAccounts, 'key'));
    } else {
      body.append(t, what(document.createTextNode(jobs ? `${jobs} can't start until it is signed in.` : 'This account is signed out, so nothing can run on it.')));
      // a sign-in happens in the person's own terminal app, outside Nova, never in Nova's: so the words, and no Terminal button
      if (PHONE_APP) acts.append(el('span', 'faint', 'Sign in on your Mac'));
      else { body.append(what(signInLine(u))); acts.append(copySignInBtn(u), checkSignInBtn(u, 'primary sm')); }
    }
  } else if (it.kind === 'signin' && it.conn) {
    const { service: sv, where: w } = it.conn;
    t.append(title(`Sign in to ${sv.label} on ${w.accountLabel}`), meta(`checked ${agoLong(w.at)}`));
    body.append(t, what(document.createTextNode(`You switched ${sv.label} on, but ${w.accountLabel} needs to sign in again before an agent can use it.`)));
    if (!PHONE_APP) acts.append(btn('Sign in', 'primary sm', () => connSignIn(w.account, 'claude', `Claude is starting in the ${w.accountLabel} terminal: type /mcp, pick ${sv.label}, then Authenticate.`), 'key'));
    else acts.append(el('span', 'faint', 'Sign in on your Mac'));
    acts.append(btn('Dismiss', 'ghost sm', () => dismiss(it.key)));
  } else if (it.kind === 'waiting') {
    const j = it.j;
    t.append(title(`Job ${j.id} waits: ${j.title}`), meta(agoLong(j.updated_at)));
    body.append(t, what(document.createTextNode(plainText(j.result || 'on you'))));
    acts.append(btn('Open', 'sm', () => openThread(it.thread)));
  } else {
    const c = it.card, n = it.n;
    t.append(title(c.title), meta(n.kind === 'question' ? 'Nova asks' : null, agoLong(c.lastAt)));
    body.append(t, what(document.createTextNode(plainText(n.text || c.statusLine))));
    acts.append(btn('Open', 'primary sm', () => openThread(c.key)));
  }
  if (it.dismissable && it.kind === 'question') acts.append(btn('Dismiss', 'ghost sm', () => dismiss(it.key)));
  return r;
}
/** Nova's choices as buttons, and a line for the owner's own words. */
function questionOptions(c, gone) {
  const q = c.choices, box = el('div', 'opts');
  const answer = async (text, b) => {
    text = text.trim(); if (!text) return;
    box.querySelectorAll('button, input').forEach(x => (x.disabled = true)); b?.classList.add('picked');
    try { await post(`/api/chat/${c.id}/choose`, { answer: text }); gone?.(); toast('live', 'Answered', text); }
    catch (e) { toast('bad', 'Not sent', e.message); box.querySelectorAll('button, input').forEach(x => (x.disabled = false)); b?.classList.remove('picked'); return; }
    refresh();
  };
  q.options.forEach((o, i) => {
    const b = el('button', 'btn sm' + (i === 0 && q.recommended ? ' primary' : '')); b.type = 'button';
    b.append(el('span', 'n', String(i + 1)), document.createTextNode(o.label));
    if (o.description) b.title = o.description;
    b.onclick = () => answer(o.label, b);
    box.append(b);
  });
  const f = el('form'); const i = el('input', 'input'); i.placeholder = 'Or in your own words'; i.setAttribute('aria-label', `Your own answer to: ${q.question}`);
  f.onsubmit = e => { e.preventDefault(); answer(i.value); };
  f.append(i); box.append(f);
  return box;
}
async function decide(id, approve, gone) {
  try {
    gone?.();
    await post(`/api/approvals/${id}`, { approve });
    toast(approve ? 'live' : 'none', approve ? `Approved #${id}` : `Rejected #${id}`, approve ? 'It runs once, exactly as shown.' : 'It will not run.');
  } catch (e) { toast('bad', 'Could not decide', e.message); }
  refresh();
}
/** Start or Don't start. Starting one from the newsletter that touches safety asks first, wherever Start was pressed:
 *  its row, its thread, or ⌘K. */
async function decideObjective(id, start, gone) {
  const o = (S?.objectives || []).find(x => x.id === id), areas = newsAreas(o);
  if (start && areas.length && !(await askFirst({
    title: `Start objective #${id}?`,
    text: `“${o.title}” came from the newsletter: an idea written from outside text, which you picked. Read its goal before it starts.`,
    warn: 'It touches safety:', items: areas, yes: 'Yes, start it',
  }))) return;
  try {
    gone?.();
    await post(`/api/objectives/${id}/${start ? 'start' : 'drop'}`);
    toast(start ? 'live' : 'none', start ? `Started objective #${id}` : `Dropped objective #${id}`, start ? 'Its expert starts on it now.' : 'Nothing was started.');
  } catch (e) { toast('bad', 'Could not do that', e.message); }
  refresh();
}
async function cancelOrder(o, b) {
  if (b) b.disabled = true;
  try { await post(`/api/orders/${o.id}/cancel`); toast('none', `#${o.pr} won't merge by itself`, 'The order is cancelled.'); }
  catch (e) { toast('bad', 'Could not cancel', e.message); }
  refresh(); if (page === 'pulls') { await loadPulls(); drawn.pulls = null; render(); }
}
/** What a signed-out account's chip opens: how it signs in, outside Nova, and the press that checks it. */
async function signInDialog(u) {
  if (!await askFirst({ title: `${u.label} is not signed in`, body: signInHelp(u), yes: 'Check sign-in', no: 'Close' })) return;
  toast('nova', `Checking ${u.label}`, 'Nova is asking Claude.');
  await checkSignIn(u);
}

// ---------- the board ----------
const BUCKET_DOT = { 'needs-you': 'needs', working: 'working', 'in-review': 'review', done: 'done', failed: 'failed', stopped: 'ring' };
function renderBoard() {
  boardScope();
  const cols = boardColumns(boardCards());
  once('board', [cols.working, cols.review, cols.done, cols.ended].map(l => l.map(c => [c.key, c.bucket, c.title, c.statusLine, c.lastLine, c.unread, c.pr, c.needsYou?.kind, c.jobs.map(j => [j.status, j.steps.map(s => s.status + (s.line || ''))]), c.lead ?? null])).concat([THREAD?.key, Math.floor(Date.now() / 60000), projects().map(p => [p.key, p.context]), boardProject, (S.readyToMerge || []).map(r => r.number)]), () => drawBoard(cols));
}
function drawBoard(cols) {
  // the project filter: all, or one
  const chips = el('div', 'chips');
  for (const [k, l] of scopeChips()) {
    const b = el('button', 'chip', l); b.type = 'button'; b.setAttribute('aria-pressed', String(boardProject === k));
    b.onclick = () => { boardProject = k; store.set('nova-board-project', k); drawn.board = drawn.topline = null; render(); };
    chips.append(b);
  }
  $('boardProjects').replaceWith(Object.assign(chips, { id: 'boardProjects' }));
  $('boardN').textContent = String(cols.working.length + cols.review.length + cols.done.length);
  // each part folds to its header and stays as the owner left it: the live columns open at first, what ended folded away
  const seen = list => ({ needs: list.some(c => c.needsYou), unread: list.some(c => c.unread) });
  const col = (key, title, cls, list, none) => foldSection('board:' + key, title, list.length, list.length ? list.map(c => boardCard(c)) : [el('div', 'empty', none)],
    { open: true, cls: 'col', head: 'col-h', tag: 'h3', lead: dot(cls), ...seen(list) });
  $('board').replaceChildren(
    col('working', 'Working', 'working', cols.working, 'Nothing running. Press N to give Nova a task.'),
    col('review', 'In review', 'review', cols.review, 'No pull request is waiting.'),
    col('done', 'Done today', 'done', cols.done, 'Nothing finished yet today.'));
  const ended = $('ended');
  if (!cols.ended.length) { ended.replaceChildren(); return; }
  const g = el('div', 'ended-grid'); g.append(...cols.ended.map(c => boardCard(c, true)));
  ended.replaceChildren(foldSection('board:ended', 'Ended', cols.ended.length, [g], { head: 'sect-h', tag: 'h2', ...seen(cols.ended) }));
}
function boardCard(c, ended) {
  const b = el('button', 'bcard' + (c.needsYou ? ' needs' : '') + (c.unread ? ' unread' : '') + (ended ? ' ended' : '')); b.type = 'button';
  b.setAttribute('aria-current', String(THREAD?.key === c.key));
  b.setAttribute('aria-label', `${c.title}, ${c.label}: ${c.statusLine}${c.unread ? ', unread' : ''}`);
  const top = el('div', 'top'); top.append(pdot(c.project), el('span', 'pl', c.label));
  const age = el('span', 'age'); if (c.unread) age.append(el('span', 'udot')); age.append(document.createTextNode(ago(c.lastAt))); top.append(age);
  const status = el('div', 'status'); status.append(dot(c.needsYou ? 'needs' : BUCKET_DOT[c.bucket]), el('span', null, plainText(c.statusLine)));
  b.append(top, el('div', 'title', c.title), status);
  // what it is doing this minute: an agent's live line when one is at work, else the latest thing said about it
  const at = c.jobs.filter(active).flatMap(j => j.steps).find(s => s.live === 'working' && s.line);
  if (at && !ended) { const l = el('div', 'last'); l.append(el('b', null, `${at.role}: `), document.createTextNode(plainText(at.line))); b.append(l); }
  else if (c.lastLine && !ended) b.append(el('div', 'last', plainText(c.lastLine)));
  const live = c.jobs.filter(active).flatMap(j => j.steps.filter(s => !['done', 'pending', 'cancelled'].includes(s.status)));
  const queued = c.jobs.filter(active).flatMap(j => j.steps.filter(s => s.status === 'pending')).length;
  if (live.length || queued) {
    const ag = el('div', 'agents');
    for (const s of live.slice(0, 4)) { const r = el('span', 'rchip'); r.title = s.line || ''; r.append(dot(s.tone || stepTone(s.status)), el('span', null, `${s.role} · ${s.state || STEP_WORDS[s.status] || s.status}`)); ag.append(r); }
    if (queued) ag.append(el('span', 'rchip more', `+${queued} queued`));
    b.append(ag);
  }
  // a lead's card: a line per slice, so each of its pull requests shows
  if (c.lead?.slices.length && !ended) b.append(sliceLines(c));
  else if (c.pr) {
    const f = el('div', 'foot'); f.append(prChip(c.pr));
    b.append(f);
  }
  b.onclick = () => openThread(c.key);
  return b;
}

// ---------- a lead's slices (src/lead-view.ts), on its card and in its thread: the lead's words, drawn as text ----------
const SLICE_WORDS = { 'not-started': 'not started', 'at-work': 'at work', 'pr-open': 'pull request open', merged: 'merged', closed: 'closed without merging', 'no-pr': 'no pull request', failed: 'failed', cancelled: 'cancelled', dropped: 'dropped' };
const SLICE_TONE = { 'not-started': 'ring', 'at-work': 'working', 'pr-open': 'review', merged: 'done', failed: 'failed' };
/** A slice's pull request waiting only for the owner's merge: its ready-to-merge entry. */
const sliceReady = (project, pr) => (pr?.state === 'open' && (S.readyToMerge || []).find(r => r.project === project && r.number === pr.number)) || null;
const sliceChip = (project, pr) => prChip({ ...pr, state: pr.state.toUpperCase(), ready: !!sliceReady(project, pr) });
/** Each slice in a line, with its pull request or where it stands, then the order to merge them. */
function sliceLines(c) {
  const box = el('div', 'slices');
  for (const s of c.lead.slices) {
    const r = el('div', 'slice-line');
    r.append(dot(SLICE_TONE[s.state] ?? ''), el('b', 'sk', s.key), el('span', 'st', s.title), s.pr ? sliceChip(c.project, s.pr) : el('span', 'faint', SLICE_WORDS[s.state] ?? s.state));
    box.append(r);
  }
  const prs = new Map(c.lead.slices.filter(s => s.pr).map(s => [s.key, s.pr.number]));
  if (c.lead.mergeOrder.length) box.append(el('div', 'merge-line', `Merge order: ${c.lead.mergeOrder.map(k => (prs.has(k) ? `#${prs.get(k)}` : k)).join(' → ')}`));
  return box;
}
function prChip(pr) {
  // a draft is never ready to merge: it says Draft until the owner marks it ready
  const st = pr.state === 'MERGED' ? 'pr-merged' : pr.state === 'CLOSED' ? '' : pr.draft ? 'pr-draft' : pr.checks === 'success' ? 'pr-ok' : pr.checks === 'failure' ? 'pr-bad' : pr.checks === 'pending' ? 'pr-run' : '';
  const s = el('span', 'prchip ' + st); s.append(icon(pr.state === 'MERGED' ? 'merge' : 'pr', 'ic'), document.createTextNode(`#${pr.number}`));
  const word = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : pr.draft ? 'Draft' : pr.ready ? 'ready' : pr.checks === 'success' ? 'checks passed' : pr.checks === 'failure' ? 'checks failing' : pr.checks === 'pending' ? 'checks running' : pr.checks === 'none' ? 'no checks' : '';
  if (word) s.append(el('span', null, word));
  return s;
}
