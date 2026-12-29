// Part 4: the shell. Pages, the sidebar, the theme, the Nova dock's open/closed state, narrow layouts and the keys.
// The Mac app still calls window.__nova.go() with the old view names (overview, talk, needs, jobs, mail, news…);
// each lands where that thing lives now: its jobs on the Board.
'use strict';
const PAGES = { home: 'Home', board: 'Board', tasks: 'Tasks', pulls: 'Pull requests', projects: 'Projects', map: 'Map', news: 'Newsletter', activity: 'Activity', settings: 'Settings', term: 'Terminal' };
const PAGE_KEYS = ['home', 'board', 'tasks', 'pulls', 'projects', 'map', 'news', 'activity', 'settings'];
const LEGACY = { overview: 'home', jobs: 'board', mail: 'activity', auto: 'settings/auto', conn: 'settings/conn', terminal: 'term' };
const wide = () => innerWidth >= 1200;
const phone = () => innerWidth < 760;

/** Shows a page: 'pulls', 'settings/conn', or an old view name. */
function go(target, opts = {}) {
  target = String(target || 'home');
  // on the phone the chat opens without the keyboard
  if (target === 'talk') { openDock(!PHONE_APP); return; }
  if (target === 'needs') { goNeeds(); return; }
  target = LEGACY[target] ?? target;
  let [p, sub] = target.split('/');
  // the terminal is the Mac's: on the phone there is no such page
  if (!PAGES[p] || (PHONE_APP && p === 'term')) p = 'home';
  if (page === 'settings' && p !== 'settings' && dirty && !confirm('You have unsaved settings. Leave without saving?')) return;
  const changed = p !== page;
  page = p;
  if (p === 'settings' && sub) { settingsTab = sub; store.set('nova-settings-tab', sub); }
  if (opts.push !== false) history.replaceState(null, '', '#' + (p === 'settings' ? `settings/${settingsTab}` : p));
  document.querySelectorAll('.page').forEach(s => s.classList.toggle('on', s.dataset.page === p));
  document.querySelectorAll('.nav-item').forEach(b => b.setAttribute('aria-current', b.dataset.page === p ? 'page' : 'false'));
  closeMenu();
  if (changed && THREAD && !opts.keepThread) closeThread();
  if (changed) document.querySelector(`.page[data-page="${p}"]`)?.scrollTo(0, 0);
  void onPage(p);
  render();
}
/** What a page needs the first time it shows. */
async function onPage(p) {
  if (p === 'activity') { const [a, m] = await Promise.all([api('/api/activity').catch(() => ACT), api('/api/mail').catch(() => MAIL)]); ACT = a; MAIL = m; }
  if (p === 'map' && !MAIL) MAIL = await api('/api/mail').catch(() => MAIL);
  if (p === 'pulls') await loadPulls();
  if (p === 'term') { setTimeout(showTerminal, 30); return; }
  await pageLoads(true);
  render();
}
/** Page data refreshed with every change; `first` when the page just opened. */
async function pageLoads(first) {
  if (page === 'news') await loadNews();
  // Tasks opening: Nova reads Linear again when its copy is over a minute old (tasks.js, a later part)
  if (page === 'tasks' && first && typeof tasksOpened === 'function') tasksOpened();
  if (page === 'settings') {
    if (!dirty || first) await loadSettings().catch(() => {});
    // a new draft means new objects behind the inputs: the pane is drawn again from it, never left bound to the old one
    if (first) { freshDraft(); drawn.settings = null; }
    if (settingsTab === 'phones') await loadPhones();
    if (settingsTab === 'auto') await loadAutos();
    if (settingsTab === 'conn' && (first || Date.now() - CONN_AT > 20_000)) await loadConn();
    if (settingsTab === 'ways') await loadWays();
  }
}
function goNeeds() {
  if (page !== 'home') go('home');
  if (THREAD) closeThread();
  requestAnimationFrame(() => $('needsHead')?.scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'start' }));
}
/**
 * Needs you, at one decision's row ('a12' is approval #12): brought into view, marked for a moment, and focused on what
 * it would run (an approval's whole command, else its summary), never on its Approve button, so a held or repeated
 * Enter decides nothing. A row past "Show N more" is drawn first. It decides nothing itself. False when the row isn't
 * there to open (decided meanwhile, or the owner stayed where they were): then it is plain Needs you.
 */
function openNeedRow(key) {
  goNeeds();
  if (page !== 'home') return false;
  const rows = () => [...($('needsBox')?.querySelectorAll('.nrow') ?? [])].filter(r => r.dataset.key === key);
  if (!rows().length && !needsAll && needsYou().some(it => it.key === key)) { needsAll = true; drawn.needs = null; render(); }
  // a row marked gone was just decided on itself
  const live = () => rows().find(r => !r.classList.contains('gone'));
  if (!live()) return false;
  requestAnimationFrame(() => {
    const row = live();
    if (!row) return;
    row.scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'center' });
    const at = row.querySelector('pre.exact') ?? row.querySelector('.what code') ?? row;
    if (at.tabIndex < 0) at.setAttribute('tabindex', '-1');
    at.focus({ preventScroll: true });
    row.classList.add('spot');
    setTimeout(() => row.classList.remove('spot'), 1600);
  });
  return true;
}

// ---------- everything visible draws from S ----------
function render() {
  if (!S) return;
  renderSide();
  renderDock();
  if (page === 'home') renderHome();
  else if (page === 'board') renderBoard();
  else if (page === 'tasks') renderTasks();
  else if (page === 'pulls') once('pulls', [PULLS, S.mergeOrders], renderPulls);
  else if (page === 'projects') { once('projects', [S.projects, S.usage, S.jobs.map(j => [j.id, j.status]), S.pulls, boardCards().map(c => [c.key, c.bucket, c.project])], renderProjects); if (projAddOpen) renderProjectAdd(); }
  else if (page === 'map') once('map', mapSig(), renderMap);
  else if (page === 'news') once('news', [NEWS, NEWS_ERR, NEWS_SEL, newsQ], renderNews);
  else if (page === 'activity') renderActivity();
  else if (page === 'settings') renderSettingsPage();
  else if (page === 'term') drawTermHead();
  if (page !== 'map') mapAway();
  if (THREAD) renderThread();
  if (CMDK.open) renderCmdk();
  if (PHONE_APP) phoneRender();
  const n = needsYou().length;
  document.title = n ? `(${n}) Nova` : 'Nova';
}

// ---------- the sidebar ----------
/** On a phone: which of the bottom bar's buttons is where the owner is. */
function syncTabbar() {
  const now = $('app').classList.contains('menu-open') ? 'menu' : phone() && dockVisible() ? 'talk' : page === 'home' ? 'home' : '';
  document.querySelectorAll('#tabbar button').forEach(b => b.setAttribute('aria-current', String(b.dataset.tab === now)));
}
function renderSide() {
  syncTabbar();
  const n = needsYou().length;
  const badge = (id, v) => { const b = $(id); if (!b) return; b.textContent = v > 99 ? '99+' : String(v); b.classList.toggle('zero', !v); };
  badge('bHome', n); badge('bTab', n);
  // the owner's tasks whose due day has passed, with the Linear issues assigned to the owner
  badge('bTasks', (S.tracker?.tasks || []).filter(t => t.late).length + Object.values(S.tracker?.linear || {}).reduce((n, L) => n + (L?.issues || []).filter(i => i.mine && i.late).length, 0));
  $('dockFab').classList.toggle('unread', novaUnread && !dockVisible());
  // a pull request of the owner's that fails, conflicts or fell behind
  badge('bPulls', (S.pulls || []).reduce((s, x) => s + x.attention, 0));
  // Nova's own update: the pill beside its name, and the panel when it is open (update.js, a later part)
  if (typeof renderUpdatePill === 'function') renderUpdatePill();
  $('bNews').hidden = !(S.news?.unread);
  $('bNews').title = S.news?.unread ? `${S.news.unread} unread` : '';
  once('sideAccts', [S.usage, page === 'term' && termAcct], () => $('sideAccts').replaceChildren(...S.usage.map(u => {
    if (u.auth === 'apiKey') return keyRow(u);
    // on the phone an account's row shows its usage and opens nothing: its terminal is the Mac's
    const b = el(PHONE_APP ? 'div' : 'button', 'acct-row'); if (!PHONE_APP) b.type = 'button';
    const load = Math.max(u.fiveHour ?? 0, u.sevenDay ?? 0), tone = load >= 0.95 ? 'bad' : load >= 0.85 ? 'warn' : '';
    const out = u.status === 'signed-out', noProgram = !!u.noProgram;
    b.append(dot(acctClass(u.account)), el('span', 'nm', u.label), el('span', 'pc' + (out || noProgram ? ' warn' : ' ' + tone), noProgram ? 'no program' : out ? 'not signed in' : u.status === 'rejected' ? 'at limit' : `wk ${pct(u.sevenDay)}`));
    const bar = el('span', 'bar'), f = el('i', tone); f.style.width = Math.min(100, (u.sevenDay || 0) * 100) + '%'; bar.append(f); b.append(bar);
    b.title = noProgram ? u.noProgram : out ? `${u.label} is not signed in. ${PHONE_APP ? 'Sign in on your Mac.' : signInText(u)}` : `${u.label}: this week ${pct(u.sevenDay)}, this session ${pct(u.fiveHour)}.${PHONE_APP ? '' : ' Opens a terminal with its Claude login.'}`;
    if (page === 'term' && u.account === termAcct) b.style.background = 'var(--surface-3)';
    // a signed-out account's row shows how to sign in, outside Nova: a sign-in never starts in Nova's Terminal
    if (!PHONE_APP) b.onclick = () => (noProgram ? go('settings/general') : out ? signInDialog(u) : openTerminal(u.account));
    return b;
  })));
}

/** An API-key account's row in the sidebar: no limits to show. Its terminal, on the Mac, is any account's. */
function keyRow(u) {
  const b = el(PHONE_APP ? 'div' : 'button', 'acct-row'); if (!PHONE_APP) b.type = 'button';
  const none = u.status === 'no-key';
  b.append(dot(acctClass(u.account)), el('span', 'nm', u.label), el('span', 'pc' + (none ? ' warn' : ''), none ? 'no key' : 'API key'));
  b.title = `${u.label}: ${none ? 'no API key yet: add it in Settings.' : 'an API key, so its usage is billed to your key.'}${PHONE_APP || none ? '' : ' Opens a terminal.'}`;
  if (page === 'term' && u.account === termAcct) b.style.background = 'var(--surface-3)';
  if (!PHONE_APP) b.onclick = () => (none ? openAccounts() : openTerminal(u.account));
  return b;
}

// ---------- theme: dark by default, light from the system or Settings ----------
const theme = () => store.get('nova-theme') || 'system';
function setTheme(t) {
  store.set('nova-theme', t);
  if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  drawn.settings = null; drawn.map = null; render();
  toast('none', `Theme: ${t === 'system' ? (PHONE_APP ? 'follows your phone' : 'follows your Mac') : t}`, '');
}

// ---------- the Nova dock ----------
const dockVisible = () => (wide() ? !$('app').classList.contains('dock-off') : $('app').classList.contains('dock-open'));
function openDock(focus) {
  if (wide()) { $('app').classList.remove('dock-off'); store.set('nova-dock', '1'); }
  else { $('app').classList.add('dock-open'); closeMenu(); }
  novaUnread = false; $('dockFab').classList.remove('unread');
  drawn.talk = null; renderDock(); syncTabbar();
  setTimeout(() => { if (focus) $('sayText').focus(); scrollChat(); }, 30);
}
function closeDock() {
  if (wide()) { $('app').classList.add('dock-off'); store.set('nova-dock', '0'); }
  else $('app').classList.remove('dock-open');
  syncTabbar();
}
const toggleDock = () => (dockVisible() ? closeDock() : openDock(true));

// ---------- the sidebar's width, and the menu on a phone ----------
function setMini(on) { $('app').classList.toggle('side-mini', on); store.set('nova-side-mini', on ? '1' : '0'); $('sideMini').title = on ? 'Expand the sidebar' : 'Collapse the sidebar'; }
function closeMenu() { $('app').classList.remove('menu-open'); $('menuScrim').hidden = true; syncTabbar(); }
function openMenu() { $('app').classList.add('menu-open'); $('menuScrim').hidden = false; syncTabbar(); }

// ---------- keys ----------
function onKey(e) {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); CMDK.open ? closeCmdk() : openCmdk(); return; }
  if (mod && (e.key === '/' || e.code === 'Slash')) { e.preventDefault(); toggleDock(); return; }
  if (e.key === 'Escape') {
    if (CMDK.open || document.querySelector('.modal-back')) return;
    if ($('app').classList.contains('menu-open')) { closeMenu(); return; }
    if (THREAD && !e.target.closest?.('.dock, .envpanel')) { if (!(e.target.matches?.('textarea') && e.target.value)) { closeThread(); e.preventDefault(); } return; }
    if (!wide() && dockVisible() && !$('envPanel').contains(e.target)) { closeDock(); return; }
    return;
  }
  if (typing() || mod || e.altKey || CMDK.open) return;
  if (/^[1-9]$/.test(e.key)) { e.preventDefault(); go(PAGE_KEYS[Number(e.key) - 1]); return; }
  // on the Tasks page, C adds a task, as in Linear
  if (e.key === 'c' && page === 'tasks' && !document.querySelector('.modal-back')) { e.preventDefault(); openTask(null); return; }
  if (e.key === '/') { e.preventDefault(); openCmdk(); return; }
  if (e.key === 'n') { e.preventDefault(); newTask(); }
}
/** "New task": straight to Nova's composer. */
function newTask() { openDock(true); }
