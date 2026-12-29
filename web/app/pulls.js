// Part 9: pull requests. Read from GitHub by plain code; Merge, Update branch, Ready and Draft run only on the owner's click,
// and a merge names the exact commit and every failed or running check before it goes. Ready and Draft switch only the
// owner's own pull requests, never a teammate's or a fork's. One compact row per pull request,
// grouped by project; others' and recently closed ones fold away, and stay as the owner left them (foldSection, in core.js).
'use strict';
const METHOD_WORDS = { merge: 'a merge commit', squash: 'one squashed commit', rebase: 'rebased commits' };
const mergeable = p => !p.draft && p.mergeable === 'MERGEABLE';
const unsettled = p => (p.checkList || []).filter(c => !c.notCounted && (c.state === 'failure' || c.state === 'pending'));

/** The merge dialog: the exact commit, how it lands, and every failed or running check by name. No does nothing. */
function mergeDialog(project, p, method) {
  const open = unsettled(p), uncounted = (p.checkList || []).filter(c => c.notCounted);
  const back = el('div', 'modal-back'), m = el('div', 'modal'); m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true'); m.setAttribute('aria-label', `Merge #${p.number}`);
  m.append(el('h3', null, `Merge #${p.number} into ${p.base}?`), el('p', null, `“${p.title}” at ${p.headOid.slice(0, 7)}, as ${METHOD_WORDS[method] || method}.`));
  if (open.length) {
    const failedN = open.filter(c => c.state === 'failure').length, box = el('div', 'failed-box' + (failedN ? '' : ' pending'));
    box.append(el('b', null, failedN ? `It merges with ${failedN === 1 ? 'this check' : 'these checks'} failed${open.length > failedN ? ' or still running' : ''}:` : 'Its checks are still running:'));
    const ul = el('ul'); for (const c of open) { const li = el('li'); li.append(document.createTextNode(`${c.name}: ${c.state === 'failure' ? 'failed' : 'still running'}`)); if (c.detail) li.append(el('small', 'muted', ` · ${c.detail}`)); ul.append(li); }
    box.append(ul); m.append(box);
  }
  if (uncounted.length) m.append(el('small', 'faint', `Not counted: ${uncounted.map(c => `${c.name} (${c.notCounted})`).join('; ')}.`));
  const row = el('div', 'row'), no = btn('No'), yes = btn(open.length ? 'Yes, merge anyway' : 'Yes, merge', 'primary');
  const close = () => { back.remove(); document.removeEventListener('keydown', esc, true); };
  const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  no.onclick = close; back.onclick = e => { if (e.target === back) close(); }; document.addEventListener('keydown', esc, true);
  yes.onclick = async () => {
    yes.disabled = no.disabled = true;
    try { const r = await post(`/api/pulls/${project}/${p.number}/merge`, { head: p.headOid, accept: open.map(c => c.name) }); toast('live', `Merged #${p.number}`, r.text); }
    catch (e) { toast('bad', 'Not merged', e.message); }
    close(); await loadPulls(); drawn.pulls = null; refresh();
  };
  row.append(no, yes); m.append(row); back.append(m); document.body.append(back); no.focus();
}

/**
 * Under Nova's answer to a typed "merge N" on the phone: the button that opens that pull request's merge dialog, read
 * from GitHub as it is now, so the owner sees the commit, how it lands and every failing check before it merges. A pull
 * request no longer open, or not theirs, says so and merges nothing.
 */
function mergeOffer(m) {
  const box = el('div', 'merge-offer');
  const b = btn(`Merge #${m.pr}…`, 'primary sm', async () => {
    b.disabled = true;
    try {
      await loadPulls();
      const x = PULLS?.projects?.find(y => y.project === m.project), p = x?.open.find(q => q.number === m.pr && q.ours);
      if (!p) { toast('none', `#${m.pr} isn't open to merge`, 'It merged, closed or isn\'t yours. Nothing was merged.'); return; }
      mergeDialog(m.project, p, (x.mergeMethodSet || x.mergeMethod || 'MERGE').toLowerCase());
    } finally { b.disabled = false; }
  }, 'merge');
  box.append(b);
  return box;
}

const CHECK_WORD = { success: 'passed', failure: 'failed', pending: 'running', skipped: 'skipped' };
/** Every check of a pull request: a summary, and the list on hover, tap or focus. */
function checksPill(p) {
  const list = p.checkList || [];
  if (!list.length) return pill('', p.checks === 'none' ? 'no CI checks' : `checks ${p.checks}`);
  const counted = list.filter(c => !c.notCounted), uncountedN = list.length - counted.length;
  const count = st => counted.filter(c => c.state === st).length;
  const summary = [...['success', 'pending', 'failure', 'skipped'].filter(st => count(st)).map(st => `${count(st)} ${CHECK_WORD[st]}`), ...(uncountedN ? [`${uncountedN} not counted`] : [])].join(' · ');
  const w = el('span', 'pops'); w.tabIndex = 0; w.setAttribute('aria-label', `Checks: ${summary}`);
  const pl = pill(p.checks === 'failure' ? 'failed' : p.checks === 'pending' ? 'working' : p.checks === 'none' ? '' : 'done', summary);
  pl.prepend(el('span', 'dot'));
  w.append(pl);
  const pop = el('div', 'pop'); pop.setAttribute('role', 'tooltip');
  const order = { failure: 0, pending: 1, success: 2, skipped: 3 };
  for (const c of [...list].sort((a, b) => (a.notCounted ? 1 : 0) - (b.notCounted ? 1 : 0) || order[a.state] - order[b.state] || a.name.localeCompare(b.name))) {
    const r = el('div', 'ck ' + c.state + (c.notCounted ? ' uncounted' : '')); if (c.detail || c.notCounted) r.title = [c.detail, c.notCounted && `not counted: ${c.notCounted}`].filter(Boolean).join(' · ');
    r.append(el('span', 'i', { success: '✓', failure: '✗', pending: '●', skipped: '–' }[c.state]), c.url ? link(c.name, c.url) : el('span', null, c.name), el('span', 's', c.notCounted ? 'not counted' : CHECK_WORD[c.state]));
    pop.append(r);
  }
  w.append(pop);
  return w;
}
/** The files it changes, on hover or focus; ones the owner's own pull requests change too come first. */
function filesPill(p, mine) {
  const n = p.changedFiles || p.files.length, label = `${n} file${n === 1 ? '' : 's'}`;
  const w = el('span', 'pops'); w.tabIndex = 0; w.setAttribute('aria-label', `Files: ${label}`);
  w.append(pill('', label));
  if (!p.files.length) return w;
  const shared = new Set(mine ? p.files.filter(f => mine.has(f)) : []);
  const pop = el('div', 'pop'); pop.setAttribute('role', 'tooltip');
  for (const f of [...shared, ...p.files.filter(f => !shared.has(f))]) { const r = el('div', 'fl' + (shared.has(f) ? ' shared' : '')); r.append(el('span', null, f)); if (shared.has(f)) r.append(el('span', 'k', 'yours too')); pop.append(r); }
  if (n > p.files.length) pop.append(el('div', 'fl', `and ${n - p.files.length} more`));
  w.append(pop);
  return w;
}
function prState(p, overlap) {
  const out = [];
  if (p.draft) { const d = pill('outline draft', 'Draft'); d.title = 'A draft: it is not ready to merge until you mark it ready'; out.push(d); }
  if (p.mergeable === 'CONFLICTING') out.push(pill('failed', `conflicts with ${p.base}`));
  else if (p.mergeable === 'UNKNOWN') out.push(pill('', 'GitHub is checking for conflicts'));
  if (p.behindBy) out.push(pill('needs', `${p.behindBy} behind ${p.base}`));
  if (p.review === 'APPROVED') out.push(pill('done', 'approved'));
  else if (p.review === 'CHANGES_REQUESTED') out.push(pill('needs', 'changes requested'));
  if (p.fork) out.push(pill('', 'from a fork'));
  if (overlap != null) out.push(overlap ? pill('needs', `touches ${overlap} of your files`) : pill('', 'no overlap with yours'));
  if (!out.length && p.mergeable === 'MERGEABLE') out.push(pill('', 'no conflicts'));
  return out;
}
// GitHub pictures, with the initial until one loads (or for good, if it can't)
const AVATAR_OK = new Set(), AVATAR_TRY = new Map();
const isBot = login => /\[bot\]$/.test(login) || ['dependabot', 'renovate', 'github-actions'].includes(login);
const avatarImg = (login, onload, onerror) => { const i = new Image(); i.alt = ''; i.referrerPolicy = 'no-referrer'; i.onload = onload; i.onerror = onerror; i.src = `https://avatars.githubusercontent.com/${encodeURIComponent(login.replace(/\[bot\]$/, ''))}?s=64`; return i; };
function avatar(login, small) {
  const a = el('span', 'av' + (small ? ' sm' : '')); a.setAttribute('aria-hidden', 'true');
  let hue = 0; for (const ch of login) hue = (hue * 31 + ch.charCodeAt(0)) % 360; a.style.setProperty('--h', hue);
  if (AVATAR_OK.has(login)) { a.append(avatarImg(login)); return a; }
  a.textContent = (login.replace(/^\W+/, '')[0] || '?').toUpperCase();
  // the phone's page connects nowhere but the Mac: its pictures stay initials
  if (PHONE_APP) return a;
  if (!AVATAR_TRY.has(login)) AVATAR_TRY.set(login, new Promise(done => avatarImg(login, () => { AVATAR_OK.add(login); done(true); }, () => done(false))));
  AVATAR_TRY.get(login).then(ok => { if (ok) a.replaceChildren(avatarImg(login)); });
  return a;
}
const profileUrl = login => (isBot(login) ? `https://github.com/apps/${login.replace(/\[bot\]$/, '')}` : `https://github.com/${login}`);

function prRow(x, p, overlap, mine) {
  const r = el('div', 'pr-row');
  r.append(el('span', 'no', `#${p.number}`));
  const main = el('div', 'main-c'), t = el('div', 't');
  t.append(el('span', 'no-m', `#${p.number}`), link(p.title, p.url));
  const own = el('span', 'owner'); const login = p.author || 'ghost';
  own.append(avatar(login, true), link(p.nova ? (p.jobId ? `Nova · job ${p.jobId}` : 'Nova') : p.ours ? 'you' : login, profileUrl(login)));
  if (!p.ours && isBot(login)) own.append(pill('', 'bot'));
  const facts = el('div', 'facts');
  facts.append(own, el('span', 'br', `${p.head} → ${p.base}`), el('span', 'add', `+${p.additions}`), el('span', 'del', `−${p.deletions}`), filesPill(p, mine), checksPill(p), ...prState(p, overlap));
  const order = (x.orders || []).find(o => o.pr === p.number);
  // an automatic order is auto mode's: it merges once its gate passes, and its title says what holds it now
  if (order) { const op = pill('working', order.status === 'merging' ? 'merging now' : order.auto ? 'merges by itself (auto mode)' : `merges when green${order.allowed.length ? `, ${order.allowed.join(', ')} may fail` : ''}`); op.title = order.auto ? `Auto mode: ${order.reason ? `it waits: ${order.reason}` : 'it merges once its gate passes'}` : `Your words: “${order.words}”`; facts.append(op); }
  facts.append(el('span', null, `updated ${agoLong(p.updatedAt)}`));
  main.append(t, facts);
  const acts = el('div', 'acts');
  if (p.ours) {
    const method = (x.mergeMethodSet || x.mergeMethod || 'MERGE').toLowerCase();
    const m = btn('Merge', 'sm' + (mergeable(p) ? ' primary' : ''), () => mergeDialog(x.project, p, method), 'merge');
    if (!mergeable(p)) { m.setAttribute('aria-disabled', 'true'); m.title = p.draft ? 'It is a draft' : p.mergeable === 'CONFLICTING' ? 'It has conflicts' : 'GitHub is still checking whether it merges cleanly'; }
    acts.append(m);
    if (p.behindBy && p.mergeable !== 'CONFLICTING') acts.append(btn(`Update from ${p.base}`, 'sm', e => prAction(x.project, p, 'update', e.currentTarget)));
    // a draft is marked ready only here or by the owner's word; any of their own turns into a draft
    if (!p.fork) acts.append(p.draft ? btn('Ready', 'sm', e => prSwitch(x.project, p, 'ready', e.currentTarget)) : btn('Draft', 'ghost sm', e => prSwitch(x.project, p, 'draft', e.currentTarget)));
    if (order?.status === 'waiting') acts.append(btn('Cancel auto-merge', 'sm', e => cancelOrder({ ...order, label: x.label }, e.currentTarget)));
    const card = boardCards().find(c => c.project === x.project && c.pr?.number === p.number);
    if (card) acts.append(btn('Thread', 'ghost sm', () => openThread(card.key), 'chat'));
  }
  r.append(main, acts);
  return r;
}
async function prAction(project, p, action, b) {
  if (b) b.disabled = true;
  try { const r = await post(`/api/pulls/${project}/${p.number}/${action}`, { head: p.headOid }); toast('live', `Updating #${p.number}`, r.text); }
  catch (e) { toast('bad', 'Not updated', e.message); }
  await loadPulls(); drawn.pulls = null; render();
}
/** Ready or Draft on one of the owner's pull requests: GitHub is read again first, and the chat says what changed. */
async function prSwitch(project, p, to, b) {
  if (b) b.disabled = true;
  try { const r = await post(`/api/pulls/${project}/${p.number}/${to}`, {}); toast('live', to === 'ready' ? `#${p.number} is ready for review` : `#${p.number} is a draft`, r.text); }
  catch (e) { toast('bad', to === 'ready' ? 'Not marked ready' : 'Not made a draft', e.message); }
  await loadPulls(); drawn.pulls = null; render();
}
async function refreshPulls(project) {
  try { await post(`/api/pulls/refresh${project ? `?project=${encodeURIComponent(project)}` : ''}`); } catch (e) { toast('bad', 'GitHub did not answer', e.message); }
  await loadPulls(); drawn.pulls = null; render();
}

function renderPulls() {
  const box = $('pulls');
  if (!PULLS) { box.replaceChildren(empty('Asking GitHub…', 'refresh')); return; }
  const mineN = PULLS.projects.reduce((s, x) => s + x.open.filter(p => p.ours).length, 0);
  $('pullsSub').textContent = `${mineN} open from you and Nova across ${PULLS.projects.length} project${PULLS.projects.length === 1 ? '' : 's'}. GitHub is read every ${PULLS.pollMinutes ?? 5} minutes.`;
  const sections = PULLS.projects.map(x => {
    const s = el('section', 'pr-proj'), h = el('div', 'pr-proj-h');
    h.append(pdot(x.project), el('h2', null, x.label));
    if (x.repo) h.append(link(`github.com/${x.repo}`, `https://github.com/${x.repo}/pulls`, 'faint'));
    h.append(el('span', 'sub', `into ${x.base} · checked ${agoLong(x.at)}`));
    const right = el('div', 'right'); right.append(btn('Check now', 'ghost sm', e => { e.currentTarget.disabled = true; refreshPulls(x.project); }, 'refresh')); h.append(right);
    s.append(h);
    const list = el('div', 'pr-list');
    if (x.error) { const n = el('div', 'noise'); n.append(pill('needs', x.error)); list.append(n); }
    for (const n of x.noise || []) {
      const row = el('div', 'noise'); row.append(el('span', null, 'Not counted:'), el('b', null, n.name), el('span', 'faint', `${n.reason} · the git watcher's call, ${agoLong(n.at)}`));
      row.append(btn('Count it again', 'xs', async () => { await post(`/api/pulls/${x.project}/count-again`, { name: n.name }).catch(e => toast('bad', 'Could not', e.message)); await loadPulls(); drawn.pulls = null; render(); }));
      list.append(row);
    }
    if (x.error && !x.open.length && !x.recent.length) { s.append(list); return s; }
    const ours = x.open.filter(p => p.ours);
    const mine = new Set(ours.filter(p => p.base === x.base).flatMap(p => p.files));
    const others = x.open.filter(p => !p.ours && p.base === x.base).map(p => [p, p.files.filter(f => mine.has(f)).length]).sort((a, b) => b[1] - a[1]);
    list.append(...(ours.length ? ours.map(p => prRow(x, p)) : [el('div', 'pr-none', 'No open pull requests from you or Nova.')]));
    // others' and recently closed ones fold away per project, and stay as the owner left them; others start open when a few
    // of them touch the owner's files
    if (others.length) {
      const touch = others.filter(([, n]) => n).length;
      list.append(foldSection(`pulls:${x.project}:others`, `Others into ${x.base}`, others.length, others.slice(0, 12).map(([p, n]) => prRow(x, p, n, mine)),
        { open: touch > 0 && others.length <= 3, cls: 'pr-more', sep: ' · ', note: touch ? ` · ${touch} touch your files` : '' }));
    }
    const recent = x.recent.filter(p => p.ours).slice(0, 6);
    if (recent.length) {
      const rows = recent.map(p => {
        const r = el('div', 'pr-row'); r.append(el('span', 'no', `#${p.number}`));
        const mc = el('div', 'main-c'), t = el('div', 't'); t.append(link(p.title, p.url));
        const f = el('div', 'facts'); f.append(pill(p.state === 'MERGED' ? 'review' : '', p.state === 'MERGED' ? `merged into ${p.base}` : 'closed'), el('span', null, agoLong(p.at)));
        mc.append(t, f); r.append(mc, el('span'));
        return r;
      });
      list.append(foldSection(`pulls:${x.project}:recent`, 'Recently merged or closed', recent.length, rows, { cls: 'pr-more', sep: ' · ' }));
    }
    s.append(list);
    return s;
  });
  box.replaceChildren(...(sections.length ? sections : [empty('No projects yet.', 'folder')]));
}
