// Part 17: the wiring, and the start: the first state, then the live stream, with a slow poll as a safety net.
'use strict';
document.querySelectorAll('.nav-item').forEach(b => (b.onclick = () => go(b.dataset.page)));
$('searchBtn').onclick = () => openCmdk();
$('sideMini').onclick = () => setMini(!$('app').classList.contains('side-mini'));
$('updateReload').onclick = reloadDashboard;

// the dock and its composer
$('dockClose').onclick = closeDock;
$('dockFab').onclick = () => openDock(true);
document.querySelectorAll('#quick [data-say]').forEach(b => (b.onclick = () => send(b.dataset.say)));
// "cancel my last request" acts on work, so it only fills the composer for the owner to send
document.querySelectorAll('#quick [data-fill]').forEach(b => (b.onclick = () => { const t = $('sayText'); t.value = b.dataset.fill; t.focus(); autosize(t); }));
$('say').onsubmit = e => { e.preventDefault(); const t = $('sayText'), v = t.value; t.value = ''; autosize(t, true); send(v); };
// hold to talk; with the keyboard, a press starts it and another stops it
$('micBtn').onpointerdown = e => { e.preventDefault(); void startHearing(); };
for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) $('micBtn').addEventListener(ev, () => { if (hearing) stopHearing(); });
$('micBtn').onclick = e => { if (e.detail === 0) { if (hearing) stopHearing(); else void startHearing(); } };
$('autoRead').onclick = toggleAutoRead;
$('callBtn').onclick = () => void startCall();
const callActs = e => { const a = e.target.closest('[data-act]')?.dataset.act; if (a === 'mute') muteCall(); else if (a === 'end') endCall(); else if (a === 'service') switchService(); };
$('callBar').onclick = callActs;
// the dock's switch: Nova, the owner's CTO, to talk with directly, or back to Nubla, their secretary
$('talkSwitch').onclick = () => void switchTalk();
// Home's sphere and Nubla's orb beside it: a tap on one talks with that one, Nova or Nubla, and calls it, or opens the
// chat; on a call, it takes the call over to that one, and the buttons under them are the dock bar's
$('novaSphere').addEventListener('tap', () => void tapBody('nova'));
$('nublaOrb').onclick = () => void tapBody('nubla');
// the Tasks page's New task
$('taskNew').onclick = () => openTask(null);
$('novaCall').onclick = callActs;
$('sayText').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('say').requestSubmit(); } });
autosize($('sayText'));

// a phone's bottom bar, and its menu
$('tabbar').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  const t = b.dataset.tab;
  if (t === 'home') { closeDock(); go('home'); }
  // on the phone, Talk opens the chat without the keyboard: the owner reads first
  else if (t === 'talk') dockVisible() ? closeDock() : openDock(!PHONE_APP);
  else if (t === 'needs') { closeDock(); goNeeds(); }
  else if (t === 'menu') { closeDock(); $('app').classList.contains('menu-open') ? closeMenu() : openMenu(); }
};
$('menuScrim').onclick = closeMenu;

$('drawerScrim').onclick = closeThread;

$('cmdkIn').addEventListener('input', () => { CMDK.sel = 0; renderCmdk(); });
$('cmdkIn').addEventListener('keydown', cmdkKey);
$('cmdk').addEventListener('mousedown', e => { if (e.target === $('cmdk')) closeCmdk(); });

document.querySelectorAll('#sTabs .tab').forEach(t => (t.onclick = () => {
  if (t.dataset.tab === settingsTab) return;
  settingsTab = t.dataset.tab; store.set('nova-settings-tab', settingsTab);
  history.replaceState(null, '', '#settings/' + settingsTab);
  if (settingsTab === 'phones') PHONES = null;
  drawn.settings = null; render();
  void pageLoads(true).then(() => { drawn.settings = null; render(); });
}));
$('save').onclick = saveSettings;
$('discard').onclick = () => { draft = structuredClone(SET.config); clearDirty(); redrawPane(); };
$('pullsRefresh').onclick = () => { const b = $('pullsRefresh'); b.disabled = true; refreshPulls().finally(() => (b.disabled = false)); };
$('projAddBtn').onclick = () => toggleProjectAdd();

document.addEventListener('keydown', onKey);
// the newsletter's reader steps with ← and →
document.addEventListener('keydown', e => {
  if (page !== 'news' || typing() || CMDK.open || THREAD || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'ArrowRight') { e.preventDefault(); stepNews(1); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); stepNews(-1); }
  else if (e.key === 'Escape' && NEWS_SEL != null && innerWidth < 1024) { NEWS_SEL = null; drawn.news = null; render(); }
});
addEventListener('hashchange', () => go(location.hash.slice(1), { push: false }));
addEventListener('beforeunload', e => { if (dirty || envDirty()) { e.preventDefault(); e.returnValue = ''; } });
let resizeTimer = null;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (wide()) $('app').classList.remove('dock-open'); drawn.talk = null; render(); }, 120); });

if (store.get('nova-side-mini') === '1') setMini(true);
if (store.get('nova-dock') === '0') $('app').classList.add('dock-off');
// what the Mac app calls: go() with a view name, from its menu and its notifications
window.__nova = { go, openThread, openCmdk, toggleDock };
let appStarted = false;
/** The first state, then the live stream, with a slow poll as a safety net. On the phone, once it is paired. */
function startApp() {
  if (appStarted) { refresh(); void stream(); return; }
  appStarted = true;
  go(location.hash.slice(1) || 'home', { push: false });
  refresh();
  void stream();
  setInterval(() => { if (online) refresh(); }, 30000);
  if (PHONE_APP) phoneStarted();
}
// a phone that isn't paired shows its pairing screen, and asks Nova for nothing until it is
if (!PHONE_APP || phoneReady()) startApp();
