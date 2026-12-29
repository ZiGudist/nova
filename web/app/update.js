// Part 14b: Nova's own updates. The Update pill beside Nova's name, with how many pull requests main has that Nova
// doesn't run; the panel it opens: what Nova runs, what came in with titles, the packages that change, whether the Mac
// app changed and how to rebuild it, what is at work, Update, Update now, Cancel and Roll back to a kept release; and
// the same in Settings → General. Each works from the phone too, after a confirm, as merges do: an update runs only
// code the owner merged, built by Nova from GitHub's main, and a rollback only a release Nova kept.
'use strict';
/** The open panel, if any. */
let UPD = null;
const UPD_STEPS = [['download', 'Download'], ['unpack', 'Unpack'], ['install', 'Install'], ['typecheck', 'Typecheck'], ['trial start', 'Trial start'], ['waiting', 'Wait until nothing is at work'], ['restarting', 'Restart']];
const updShort = sha => (sha ? sha.slice(0, 7) : 'your checkout');
/** A list said as a sentence: "a, b and c", its first letter capital. */
const updSentence = list => { const s = list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] ?? ''; return s.charAt(0).toUpperCase() + s.slice(1); };
const updWhen = ms => (ms ? when(ms) : '');

/** Where an update or rollback under way is, in a few words. */
function updPhase(job) {
  if (job.phase === 'waiting') return job.cancelled ? 'cancelling' : 'waiting until nothing is at work';
  if (job.phase === 'restarting') return 'restarting';
  return job.step ? `${job.step}` : 'starting';
}

/**
 * The pill beside Nova's name (and on a phone's Home, whose sidebar is its menu): while main has merges Nova doesn't
 * run, with their count; while an update or rollback is under way; and after one failed.
 */
function updatePill(where) {
  const u = S?.update, job = u?.job, a = u?.available;
  const b = el('button', 'upd-pill' + (job ? ' busy' : u?.failure && !a ? ' bad' : '')); b.type = 'button'; b.dataset.where = where;
  b.append(icon('refresh', 'ic sm'), el('span', 'upd-t', job ? (job.kind === 'rollback' ? 'Rolling back' : 'Updating') : u?.failure && !a ? 'Update failed' : 'Update'));
  if (a?.count && !job) b.append(el('span', 'n', String(a.count)));
  b.title = job ? `${job.kind === 'rollback' ? 'Going back to' : 'Updating to'} ${job.short}: ${updPhase(job)}`
    : a ? (a.count ? `main has ${a.count} ${a.prs.length ? (a.count === 1 ? 'pull request' : 'pull requests') : (a.count === 1 ? 'commit' : 'commits')} Nova doesn't run yet` : `Move Nova onto a release of main (${a.short})`)
    : u?.failure ? `The last ${u.failure.kind} stopped at the ${u.failure.step} step` : '';
  b.setAttribute('aria-label', b.title || 'Update Nova');
  b.onclick = () => openUpdate();
  return b;
}
const updPillShown = u => !!(u && (u.job || u.available || u.failure));
function renderUpdatePill() {
  const box = $('updPillBox');
  if (!box) return;
  const u = S?.update;
  box.hidden = !updPillShown(u);
  once('updPill', [u?.job, u?.available?.sha, u?.available?.count, u?.failure?.at], () => box.replaceChildren(...(updPillShown(u) ? [updatePill('side')] : [])));
  if (UPD) drawUpdate();
}

// ---------- the panel ----------

function openUpdate() {
  if (UPD) return;
  const back = el('div', 'modal-back'), m = el('div', 'modal upd-dlg');
  m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true'); m.setAttribute('aria-label', 'Update Nova');
  const close = () => { back.remove(); document.removeEventListener('keydown', esc, true); UPD = null; };
  // a confirm opened over the panel takes Escape first
  const esc = e => { const backs = document.querySelectorAll('.modal-back'); if (e.key === 'Escape' && backs[backs.length - 1] === back) { e.stopPropagation(); close(); } };
  back.onclick = e => { if (e.target === back) close(); };
  document.addEventListener('keydown', esc, true);
  back.append(m); document.body.append(back);
  UPD = { back, m, close, sig: null, busy: false };
  drawUpdate();
  const u = S?.update;
  if (u && (!u.checkedAt || Date.now() - u.checkedAt > 60_000)) void updCheck();
}
async function updCheck() {
  if (UPD) { UPD.busy = true; drawUpdate(); }
  try { await post('/api/update/check'); } catch (e) { toast('bad', "Couldn't read GitHub", e.message); }
  if (UPD) UPD.busy = false;
  refresh();
}
function drawUpdate() {
  if (!UPD) return;
  const u = S?.update, sig = JSON.stringify([u, UPD.busy]);
  if (sig === UPD.sig) return;
  UPD.sig = sig;
  const keep = document.activeElement && UPD.m.contains(document.activeElement) ? document.activeElement.dataset.act : null;
  UPD.m.replaceChildren(...updateBody(u, { panel: true }));
  if (keep) UPD.m.querySelector(`[data-act="${keep}"]`)?.focus();
}

/** What Nova runs, in a line. */
function updRunning(u) {
  const r = u.running;
  return r.release ? `Nova runs ${updShort(r.sha)}${r.builtAt ? `, built ${updWhen(r.builtAt)}` : ''}.`
    : `Nova runs from your checkout${r.sha ? `, at ${updShort(r.sha)}` : ''} (${r.root}). Its first update moves it onto a release of its own.`;
}

/** The panel's content, and Settings' version section's: the same parts. */
function updateBody(u, o = {}) {
  const out = [];
  if (o.panel) out.push(el('h3', null, 'Update Nova'));
  if (!u) { out.push(el('p', null, "This Nova can't update itself from here."), updButtons(null, o)); return out; }
  out.push(el('p', 'upd-run', updRunning(u)));
  if (u.blocked) { const w = el('div', 'failed-box pending'); w.append(el('b', null, u.blocked)); out.push(w); }
  const j = u.job, a = u.available;
  if (j) out.push(updProgress(j));
  if (u.failure && !j) {
    const f = el('div', 'failed-box');
    f.append(el('b', null, `The last ${u.failure.kind} to ${updShort(u.failure.sha)} stopped at the ${u.failure.step} step, so Nova kept running what it ran.`), el('div', 'upd-err', u.failure.text));
    out.push(f);
  }
  if (a) {
    const box = el('div', 'upd-sect');
    const n = a.prs.length;
    box.append(el('b', null, n ? `main is at ${a.short}: ${n} ${n === 1 ? 'pull request' : 'pull requests'} came in` : a.commits ? `main is at ${a.short}: ${a.commits} ${a.commits === 1 ? 'commit' : 'commits'} came in` : `main is at ${a.short}`));
    if (n) { const ul = el('ul', 'upd-list'); for (const p of a.prs) { const li = el('li'); li.append(el('span', 'no', `#${p.number}`), document.createTextNode(' ' + p.title)); ul.append(li); } box.append(ul); }
    if (a.note) box.append(el('small', 'faint', a.note));
    out.push(box);
    out.push(updDeps(a));
    if (a.mac) {
      const mac = el('div', 'upd-sect');
      mac.append(el('b', null, 'The Mac app changed too'), el('span', 'muted', 'Once Nova runs this update, rebuild the app:'), el('code', 'mono upd-cmd', u.macRebuild));
      out.push(mac);
    }
  } else if (!j) {
    out.push(el('p', 'muted', u.checkError ? `Nova couldn't read GitHub: ${u.checkError}` : u.checkedAt ? `Nova runs main's latest commit. Checked ${agoLong(u.checkedAt)}.` : 'Nova hasn\'t read GitHub yet.'));
  }
  const work = el('div', 'upd-sect');
  work.append(el('b', null, 'At work now'), el('span', 'muted', u.atWork.length ? `${updSentence(u.atWork)}. An update waits until they are done; Update now stops them.` : 'Nothing: an update switches as soon as it is ready.'));
  out.push(work);
  out.push(updButtons(u, o));
  if (u.kept.some(r => !r.running) || !o.panel) out.push(updKept(u));
  return out;
}

/** The packages the update adds, removes and changes, from the lockfile's diff. */
function updDeps(a) {
  const box = el('div', 'upd-sect');
  const d = a.deps;
  if (!d) { box.append(el('b', null, 'Packages'), el('span', 'muted', 'No package changes: Nova clones the packages it runs.')); return box; }
  const all = [...d.added.map(x => `added ${x}`), ...d.removed.map(x => `removed ${x}`), ...d.changed.map(x => x)];
  box.append(el('b', null, all.length ? `Packages: ${d.added.length} added, ${d.removed.length} removed, ${d.changed.length} changed` : 'Packages'));
  if (!all.length) box.append(el('span', 'muted', 'package.json changed, but nothing it installs: npm ci installs them afresh.'));
  else { const ul = el('ul', 'upd-list mono'); for (const x of all.slice(0, 12)) ul.append(el('li', null, x)); if (all.length > 12) ul.append(el('li', 'faint', `and ${all.length - 12} more`)); box.append(ul, el('small', 'faint', 'npm ci installs them, in folders of Nova\'s own.')); }
  return box;
}

/** An update under way: its steps, done, on now and to come. */
function updProgress(j) {
  const box = el('div', 'upd-sect');
  box.append(el('b', null, `${j.kind === 'rollback' ? 'Going back to' : 'Updating to'} ${j.short}${j.now ? ', at once' : ''}${j.cancelled ? ' (cancelled: nothing switches)' : ''}`));
  const steps = j.kind === 'rollback' ? UPD_STEPS.slice(5) : UPD_STEPS;
  const at = j.phase === 'building' ? steps.findIndex(([k]) => k === j.step) : steps.findIndex(([k]) => k === j.phase);
  const ol = el('ol', 'upd-steps');
  steps.forEach(([, label], i) => { const li = el('li', i < at ? 'done' : i === at ? 'cur' : '', label); if (i === at) li.setAttribute('aria-current', 'step'); ol.append(li); });
  box.append(ol);
  return box;
}

function updButtons(u, o) {
  const row = el('div', 'row upd-acts');
  const act = (label, cls, name, fn) => { const b = btn(label, cls, fn); b.dataset.act = name; return b; };
  if (u) {
    const j = u.job, a = u.available;
    if (j && !j.cancelled && j.phase !== 'restarting') {
      row.append(act('Cancel', '', 'cancel', updCancel));
      if (j.kind === 'update' && !j.now) row.append(act('Update now…', 'primary', 'now', () => updUpdate(true)));
    } else if (a && !j && !u.blocked) row.append(act('Update', '', 'update', () => updUpdate(false)), act('Update now…', 'primary', 'now', () => updUpdate(true)));
    row.prepend(act(UPD?.busy ? 'Checking…' : 'Check again', 'ghost', 'check', () => void updCheck()));
    if (UPD?.busy) row.querySelector('[data-act="check"]').disabled = true;
  }
  if (o.panel) row.append(act('Close', 'ghost', 'close', () => UPD?.close()));
  else row.append(act('Open the update panel', 'sm', 'open', openUpdate));
  return row;
}

/** The releases Nova keeps, each with a Roll back unless Nova won't go back to it, and why. */
function updKept(u) {
  const box = el('div', 'upd-sect');
  box.append(el('b', null, 'Kept releases'));
  const rows = u.kept.filter(r => !r.running);
  if (!rows.length) { box.append(el('span', 'muted', u.running.release ? 'None besides the one Nova runs yet.' : 'None yet: the first update builds one.')); return box; }
  const list = el('div', 'upd-kept');
  for (const r of rows) {
    const row = el('div', 'upd-krow');
    const t = el('div', 't');
    t.append(el('span', 'mono', r.short), el('span', 'muted', ` built ${updWhen(r.builtAt)}`));
    if (r.prs?.length) t.append(el('small', 'faint', r.prs.map(p => `#${p.number} ${p.title}`).join(' · ')));
    if (r.bad) t.append(el('small', 'bad', 'It kept stopping after a switch.'));
    const b = btn('Roll back…', 'sm', () => updRollback(r)); b.dataset.act = 'rollback-' + r.short;
    if (r.refusal || u.job || u.blocked) { b.disabled = true; b.title = r.refusal || u.blocked || 'An update is under way.'; }
    row.append(t, b);
    list.append(row);
  }
  box.append(list);
  return box;
}

async function updUpdate(now) {
  const u = S?.update, a = u?.available, j = u?.job;
  const sha = j?.kind === 'update' ? j.sha : a?.sha;
  if (!sha) return;
  const stops = u.atWork.length ? `${updSentence(u.atWork)}. They stop now, and Nova picks the jobs up again when it starts; a missed automation runs once then.` : null;
  const yes = await askFirst(now
    ? { title: 'Update Nova now?', text: `Nova restarts on ${updShort(sha)} as soon as it is built and checked, without waiting.`, warn: stops, yes: 'Update now' }
    : { title: `Update Nova to ${updShort(sha)}?`, text: 'Nova builds it from GitHub\'s main, installs, type-checks and trial-starts it, then switches once nothing is at work.', yes: 'Update' });
  if (!yes) return;
  try { const r = await post('/api/update', { sha, now }); toast('live', now ? 'Updating now' : 'Updating', r.text); }
  catch (e) { toast('bad', 'Nova updated nothing', e.message); }
  refresh();
}
async function updCancel() {
  try { const r = await post('/api/update/cancel'); toast('none', 'Cancelled', r.text); } catch (e) { toast('bad', "Couldn't cancel", e.message); }
  refresh();
}
async function updRollback(r) {
  const u = S?.update;
  const yes = await askFirst({
    title: `Roll back Nova to ${r.short}?`,
    text: `Nova goes back to ${r.short}, built ${updWhen(r.builtAt)}, ${u?.atWork?.length ? 'once nothing is at work' : 'now: nothing is at work'}. Its settings and your role choices stay as they are.`,
    warn: u?.atWork?.length ? `At work now: ${updSentence(u.atWork)}. Nova waits for them.` : null,
    yes: 'Roll back',
  });
  if (!yes) return;
  try { const x = await post('/api/releases/rollback', { sha: r.sha }); toast('live', 'Rolling back', x.text); } catch (e) { toast('bad', 'Nova rolled nothing back', e.message); }
  refresh();
}

// ---------- Settings → General ----------

/** Nova's version, its update and the kept releases, with the auto-update switch on the draft (it saves with the others). */
function updateCard(d) {
  const u = S?.update, card = el('div', 'card');
  card.append(srow('Update by itself', 'After one of your own pull requests merges into main, Nova builds it and switches once nothing is at work, as Update does. Anyone else\'s merge, a rebase merge or a direct push waits for your Update, and a line says so. Off, it always waits.',
    selectInput([['false', 'No, I press Update'], ['true', 'Yes, after my own merges']], String(d.selfUpdate ?? true), v => { d.selfUpdate = v === 'true'; markDirty(); })));
  const body = el('div', 'upd-card');
  body.append(...updateBody(u, { panel: false }));
  card.append(body);
  return card;
}
