// Part 4b: the phone. The same control center runs on the owner's iPhone, served by the phone listener (src/phone.ts), in
// its narrow layout. What only a phone has lives here: pairing with a code from the Mac (typed, or from the QR code's
// #pair= link, with the Add to Home Screen steps in a Safari tab), notifications (the service worker /sw.js, turning
// them on and off, a test, a tap opening the page it is about, the Home Screen badge), saying while Nova is on screen so
// nothing is pushed meanwhile, forgetting this phone, the screen kept awake during a call, and the page fitted above the
// keyboard. Every request carries this phone's own token (core.js's authHeaders). On the Mac none of it runs.
'use strict';
let PAIR_LINK = null, pushState = 'unavailable', swReg = null, phoneSetUp = false, unpairedNow = false, presenceSaid = false;
// an iPhone's Safari tab rather than the Home Screen app, whose storage is its own
const safariTab = () => navigator.standalone === false;
const fmtCode = c => { const s = String(c).toUpperCase().replace(/[^0-9A-Z]/g, ''); return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s; };

/** A QR code from the Mac opens this page with its code after #pair=: kept, and out of the address bar and history. */
function takePairLink() {
  if (!PHONE_APP || !location.hash.startsWith('#pair=')) return false;
  PAIR_LINK = decodeURIComponent(location.hash.slice(6));
  history.replaceState(null, '', location.pathname);
  return true;
}

/** At the start, on the phone: true when it is paired and the control center may start; else the pairing screen shows. */
function phoneReady() {
  takePairLink();
  // the link opened on a page that was already here
  addEventListener('hashchange', () => { if (takePairLink() && !TOKEN) showPair(); });
  if (TOKEN) return true;
  showPair();
  return false;
}

function showPair(note) {
  document.documentElement.classList.add('unpaired');
  $('pair').hidden = false;
  $('pairErr').textContent = note || '';
  $('pairInstall').hidden = !safariTab(); $('pairForm').hidden = safariTab();
  if (PAIR_LINK) { $('pairCodeShow').hidden = false; $('pairCodeText').textContent = fmtCode(PAIR_LINK); $('pairCode').value = fmtCode(PAIR_LINK); }
  $('pairPaste').hidden = !navigator.clipboard?.readText;
  setOnline(false);
  $('connText').textContent = 'Not paired';
}

/**
 * Nova no longer knows this phone: cut off on the Mac, forgotten here, or its token gone. Its token is dropped, its
 * call hangs up here too (the Mac ended it already), and the pairing screen comes back with why.
 */
function phoneUnpaired(note) {
  if (!PHONE_APP) return;
  if (unpairedNow) { if (note) $('pairErr').textContent = note; return; }
  unpairedNow = true;
  TOKEN = '';
  try { localStorage.removeItem(PHONE_TOKEN_KEY); } catch {}
  try { if (typeof call !== 'undefined' && call) endCall(); } catch {}
  showPair(note);
}

async function pairNow(e) {
  e.preventDefault();
  const go = $('pairGo'); go.disabled = true; $('pairErr').textContent = '';
  try {
    // the one request without a token: the code from the Mac is what gives this phone one
    const r = await fetch('/api/pair', { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: $('pairCode').value, name: $('pairName').value }) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(b.error || r.statusText);
    TOKEN = b.token;
    try { localStorage.setItem(PHONE_TOKEN_KEY, TOKEN); } catch {}
    PAIR_LINK = null; $('pairCode').value = '';
    unpairedNow = false;
    $('pair').hidden = true;
    document.documentElement.classList.remove('unpaired');
    startApp();
  } catch (err) {
    $('pairErr').textContent = err instanceof TypeError ? "Can't reach Nova. Is the Mac awake, with Tailscale on here and there?" : err.message;
  }
  go.disabled = false;
}
if (PHONE_APP) {
  $('pairForm').onsubmit = pairNow;
  $('pairHere').onclick = () => { $('pairInstall').hidden = true; $('pairForm').hidden = false; $('pairCode').focus(); };
  $('pairCopy').onclick = async () => { try { await navigator.clipboard.writeText(fmtCode(PAIR_LINK)); toast('live', 'Copied', 'Now add Nova to your Home Screen.'); } catch { toast('alert', "Couldn't copy it", 'Type it in instead.'); } };
  $('pairPaste').onclick = async () => { try { $('pairCode').value = fmtCode((await navigator.clipboard.readText()).trim()); } catch {} };
}

/** Once the control center has started on a paired phone: notifications, presence, the screen during calls, the keyboard. */
function phoneStarted() {
  if (!PHONE_APP || phoneSetUp) return;
  phoneSetUp = true;
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then(r => { swReg = r; void checkPush(); }, () => {});
    // a tapped notification opens the page it is about
    navigator.serviceWorker.addEventListener('message', e => phoneGo(e.data?.go));
  }
  document.addEventListener('visibilitychange', () => { presence(document.visibilityState === 'visible'); if (document.visibilityState === 'visible') void keepAwake(); });
  addEventListener('pagehide', () => presence(false));
  setInterval(() => { if (document.visibilityState === 'visible') presence(true); }, 20_000);
  presence(document.visibilityState === 'visible');
  setInterval(() => void keepAwake(), 1000);
  fitKeyboard();
}

/** Where a tapped notification sends the owner: Talk, Needs you, or a page. Talk opens without the keyboard. */
function phoneGo(view) {
  if (typeof view !== 'string' || !TOKEN) return;
  if (view === 'talk') { openDock(false); return; }
  closeDock();
  go(view);
}

/** Drawn with every state: the Home Screen icon's count, and whether notifications are on here. */
function phoneRender() {
  if (!PHONE_APP || !S) return;
  // the Home Screen icon counts what waits on the owner, as the notifications' badge does
  const n = (S.approvals?.length ?? 0) + (S.objectives?.length ?? 0);
  if (navigator.setAppBadge) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
  // the first state says whether this Mac sends notifications: from then on the phone says while Nova is on its screen
  if (!presenceSaid && S.push) { presenceSaid = true; presence(document.visibilityState === 'visible'); }
  void checkPush();
}

// ---------- notifications ----------
// The service worker shows them; it is registered at start, so a tap on "Turn on" can subscribe at once, as Safari
// wants permission asked straight from a tap.
const PUSH_TEXT = {
  off: 'Get a notification on this phone when something needs you, and when Nova or a job has news.',
  blocked: "Notifications are blocked for Nova. Allow them in the iPhone's Settings → Notifications → Nova.",
  unavailable: "Notifications aren't possible here: open Nova from your Home Screen.",
};
const fromB64 = s => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, c => c.charCodeAt(0)); };
let reattached = false, checking = false;
/** Where notifications stand on this phone: on, off, blocked in the iPhone's settings, or not possible here. */
async function checkPush() {
  if (checking) return;
  checking = true;
  let next = 'unavailable';
  try {
    if (TOKEN && S?.push && swReg && 'PushManager' in window && 'Notification' in window) {
      if (Notification.permission === 'denied') next = 'blocked';
      else {
        const sub = await swReg.pushManager.getSubscription().catch(() => null);
        // a phone paired again keeps its subscription: Nova only needs it once more
        if (sub && !S.push.on && Notification.permission === 'granted' && !reattached) { reattached = true; await post('/api/push', { subscription: sub.toJSON() }).then(() => { S.push.on = true; }, () => {}); }
        next = sub && S.push.on ? 'on' : 'off';
      }
    }
  } finally { checking = false; }
  if (next !== pushState) { pushState = next; drawn.needs = null; drawn.settings = null; render(); }
}
/** Called straight from a tap: subscribing asks the iPhone's permission first. */
function turnOnPush() {
  if (!swReg || !S?.push) { toast('alert', 'Notifications', PUSH_TEXT.unavailable); return; }
  const key = fromB64(S.push.key);
  const subscribing = swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  void (async () => {
    try {
      const sub = await subscribing.catch(async e => {
        // one made with another key of Nova's is replaced
        if (e?.name !== 'InvalidStateError') throw e;
        await (await swReg.pushManager.getSubscription())?.unsubscribe();
        return swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      });
      await post('/api/push', { subscription: sub.toJSON() });
      S.push.on = true; toast('live', 'Notifications are on', 'Nova tells this phone when something needs you.');
    } catch (e) { toast('bad', "Notifications didn't turn on", Notification.permission === 'denied' ? PUSH_TEXT.blocked : e.message); }
    await checkPush();
  })();
}
async function turnOffPush() {
  try { await api('/api/push', { method: 'DELETE' }); await (await swReg?.pushManager.getSubscription())?.unsubscribe(); S.push.on = false; toast('none', 'Notifications are off', ''); }
  catch (e) { toast('bad', 'Could not', e.message); }
  await checkPush();
}
async function testPush() {
  try { const r = await post('/api/push/test'); toast(r.sent ? 'live' : 'bad', r.sent ? 'Sent' : 'Not sent', r.sent ? 'It arrives in a moment.' : "The Mac's Activity page says why."); }
  catch (e) { toast('bad', 'Not sent', e.message); }
}
/** On Home, above Needs you, while notifications are off here: the one tap that turns them on. */
function pushNotice() {
  if (!PHONE_APP || (pushState !== 'off' && pushState !== 'blocked')) return null;
  const n = el('div', 'push-notice');
  n.append(icon('alert', 'ic sm'), el('span', null, PUSH_TEXT[pushState]));
  if (pushState === 'off') n.append(btn('Turn on notifications', 'primary sm', turnOnPush));
  return n;
}

// While Nova is on screen, it says so, and gets no pushes; a phone that stops saying so gets them again within 45 s.
function presence(visible) {
  if (!TOKEN || !S?.push) return;
  fetch('/api/presence', { method: 'POST', keepalive: true, cache: 'no-store', headers: { ...authHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ visible }) }).catch(() => {});
}

// ---------- this phone ----------
/** Settings → Phones, on the phone: this phone's name, its notifications, and forgetting it. Pairing another is the Mac's. */
function thisPhoneCard() {
  const c = el('div', 'card'), b = el('div', 'card-b form');
  b.append(el('p', 'label', 'This phone'));
  const name = S?.phone?.name ?? 'This phone';
  b.append(el('p', null, `${name} is paired with Nova. Notifications: ${pushState === 'on' ? 'on' : pushState === 'off' ? 'off' : pushState === 'blocked' ? 'blocked in the iPhone\'s settings' : 'not possible here (open Nova from your Home Screen)'}.`));
  const acts = el('div', 'chips');
  if (pushState === 'on') acts.append(btn('Send a test notification', 'sm', testPush), btn('Turn off notifications', 'sm', () => void turnOffPush()));
  else if (pushState === 'off') acts.append(btn('Turn on notifications', 'primary sm', turnOnPush));
  acts.append(btn('Forget this phone', 'sm danger', () => void forgetPhone()));
  b.append(acts, el('small', 'muted', 'Forgetting this phone cuts it off at once; pairing it again needs a new code from your Mac. Pairing another phone happens on your Mac.'));
  c.append(b);
  return c;
}
async function forgetPhone() {
  if (!(await askFirst({ title: 'Forget this phone?', text: 'Nova stops answering it at once, and its notifications stop. Pairing it again needs a new code from your Mac.', yes: 'Forget it' }))) return;
  try { await post('/api/unpair'); } catch {}
  await (await swReg?.pushManager.getSubscription().catch(() => null))?.unsubscribe().catch(() => {});
  phoneUnpaired('This phone is forgotten. To use Nova here again, pair it with a new code from your Mac.');
}

// ---------- the screen during a call, and the keyboard ----------
/** The screen stays on during a call, where the phone can keep it so: an iPhone takes the microphone away when it locks. */
let wakeLock = null;
async function keepAwake() {
  let on = false;
  try { on = typeof call !== 'undefined' && !!call; } catch {}
  if (!on) { if (wakeLock) { const l = wakeLock; wakeLock = null; void l.release?.().catch?.(() => {}); } return; }
  if ((wakeLock && !wakeLock.released) || !navigator.wakeLock?.request || document.visibilityState !== 'visible') return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
/** The keyboard shrinks what is visible without telling the layout on iOS: while the owner types, the page is sized to what is left. */
function fitKeyboard() {
  const vv = window.visualViewport, root = document.documentElement;
  const fit = () => { root.style.setProperty('--vv-h', `${Math.round(vv ? vv.height : innerHeight)}px`); if (vv && document.body.classList.contains('typing')) window.scrollTo(0, 0); };
  document.addEventListener('focusin', () => { if (typing()) document.body.classList.add('typing'); fit(); });
  document.addEventListener('focusout', () => setTimeout(() => { if (!typing()) document.body.classList.remove('typing'); fit(); }, 60));
  vv?.addEventListener('resize', fit);
  addEventListener('resize', fit);
  fit();
}
