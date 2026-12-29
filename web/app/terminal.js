// Part 15: the owner's own shell for each account, with that account's Claude login, kept running in Nova so the page can
// leave and come back. It runs as the owner: Nova's agent rules don't apply here. Carried over from the old page.
'use strict';
// commands that only read run at once; the rest are typed for the owner to finish and press Enter
const TERM_CHIPS = [
  ['Signed in as', 'claude auth status', true],
  ['Installed plugins', 'claude plugin list', true],
  ['Marketplaces', 'claude plugin marketplace list', true],
  ['Add a marketplace', 'claude plugin marketplace add ', false],
  ['Install a plugin', 'claude plugin install ', false],
  ['My skills', 'ls -1 "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"', true],
];
const TERM_THEME = { background: '#0b0b0e', foreground: '#e6e6ec', cursor: '#8b93ff', cursorAccent: '#0b0b0e', selectionBackground: 'rgba(139, 147, 255, .3)',
  black: '#1b1b21', red: '#f76e6e', green: '#3dd68c', yellow: '#f5b047', blue: '#8b93ff', magenta: '#b48cff', cyan: '#5ac8fa', white: '#d6d6de',
  brightBlack: '#6e6e7a', brightRed: '#ff9a9a', brightGreen: '#74e8b0', brightYellow: '#ffd27e', brightBlue: '#b0b6ff', brightMagenta: '#d2b8ff', brightCyan: '#9ee0ff', brightWhite: '#ffffff' };
let termAcct = null, xtermReady = null;
const TERMS = {};
function loadXterm() {
  if (xtermReady) return xtermReady;
  const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = '/vendor/xterm.css'; document.head.append(css);
  const load = src => new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = src; sc.onload = res; sc.onerror = () => rej(new Error(`Couldn't load ${src}. Restart Nova so it serves the terminal.`)); document.head.append(sc); });
  xtermReady = load('/vendor/xterm.js').then(() => load('/vendor/addon-fit.js')).then(() => document.fonts?.ready).catch(e => { xtermReady = null; throw e; });
  return xtermReady;
}
const termLabel = a => S?.accounts?.[a] || a;
function termFor(account) {
  if (TERMS[account]) return TERMS[account];
  const pane = el('div', 'term-pane'); pane.hidden = true; $('termBox').append(pane);
  const x = new Terminal({ fontFamily: '"SF Mono", ui-monospace, "JetBrains Mono", Menlo, monospace', fontSize: 13, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, macOptionIsMeta: true, theme: TERM_THEME });
  const fit = new FitAddon.FitAddon(); x.loadAddon(fit); x.open(pane);
  const t = { account, pane, x, fit, live: false, ended: false, pid: null, ctrl: null, sending: Promise.resolve(), queue: '', timer: null, note: null };
  x.onData(d => termSend(t, d));
  x.onResize(({ cols, rows }) => { if (t.live) api(`/api/terminals/${account}/resize`, { method: 'POST', body: JSON.stringify({ cols, rows }) }).catch(() => {}); });
  TERMS[account] = t;
  return t;
}
// keystrokes go out in order, a few milliseconds' worth at a time
function termSend(t, d) {
  t.queue += d;
  if (t.timer) return;
  t.timer = setTimeout(() => {
    const data = t.queue; t.queue = ''; t.timer = null;
    t.sending = t.sending.then(() => api(`/api/terminals/${t.account}/input`, { method: 'POST', body: JSON.stringify({ data }) })).catch(e => termNote(t, e.message, true));
  }, 8);
}
async function termConnect(t) {
  if (t.ctrl) return;
  const ctrl = new AbortController(); t.ctrl = ctrl;
  try { t.fit.fit(); } catch {}
  try {
    const r = await fetch(`/api/terminals/${t.account}/stream?cols=${t.x.cols}&rows=${t.x.rows}`, { headers: authHeaders(), signal: ctrl.signal });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const reader = r.body.getReader(), dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) { termEvent(t, buf.slice(0, i)); buf = buf.slice(i + 2); }
    }
  } catch (e) {
    if (!ctrl.signal.aborted) termNote(t, `Lost the connection to Nova: ${e.message}`);
  } finally { if (t.ctrl === ctrl) t.ctrl = null; }
  t.live = false; drawTermHead();
  // Nova went away (a restart): come back to it, unless the shell itself ended
  if (!t.ended) setTimeout(() => { if (page === 'term') termConnect(t); else t.away = true; }, 2000);
}
function termEvent(t, block) {
  let ev = 'message', data = '';
  for (const line of block.split('\n')) { if (line.startsWith('event: ')) ev = line.slice(7); else if (line.startsWith('data: ')) data += line.slice(6); }
  if (!data) return;
  const d = JSON.parse(data);
  if (ev === 'init') {
    const fresh = t.pid && d.info.pid !== t.pid;
    t.x.reset(); t.live = true; t.ended = false; t.pid = d.info.pid; termNote(t, null);
    if (fresh) t.x.write('\x1b[2m(Nova restarted, so this is a new shell.)\x1b[0m\r\n');
    t.x.write(d.output);
    drawTermHead();
  } else if (ev === 'data') t.x.write(d);
  else if (ev === 'exit') { t.live = false; t.ended = true; termNote(t, 'This shell ended.', true); drawTermHead(); }
}
function termNote(t, text, offerNew) {
  t.note?.remove(); t.note = null;
  if (!text) return;
  const n = el('div', 'term-note'); n.append(el('span', null, text));
  if (offerNew) { const b = el('button', 'btn sm primary', 'Start a new shell'); b.onclick = () => { termNote(t, null); t.ended = false; termConnect(t); }; n.append(b); }
  t.pane.append(n); t.note = n;
}
function drawTermHead() {
  if (!S || page !== 'term') return;
  const busy = S.terminalBusy || [];
  $('termTabs').replaceChildren(...Object.keys(S.accounts).map(a => {
    const t = TERMS[a], b = el('button', 'term-tab'); b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', a === termAcct ? 'true' : 'false');
    const on = busy.some(x => x.endsWith(`in the ${termLabel(a)} terminal`)) ? ' busy' : t?.live ? ' on' : '';
    b.append(el('span', 'live' + on), el('span', null, termLabel(a)));
    b.title = t?.live ? (on === ' busy' ? 'Something is running in this shell' : 'Shell open') : 'Opens a shell with this account\'s login';
    b.onclick = () => openTerminal(a);
    return b;
  }));
  const dir = SET?.config?.accounts?.[termAcct]?.configDir;
  const keyed = (S.usage || []).find(u => u.account === termAcct)?.auth === 'apiKey';
  const where = $('termWhere'); where.replaceChildren(el('span', null, keyed ? `Runs as you. ${termLabel(termAcct)} runs on an API key, and a key saved in Settings stays out of this shell. Nova's agent rules don't apply here; the shell closes when Nova restarts.` : `Runs as you, with ${termLabel(termAcct)}'s Claude login. Nova's agent rules don't apply here; the shell closes when Nova restarts.`),
    el('code', null, dir ? `CLAUDE_CONFIG_DIR=${dir}` : keyed ? 'the default Claude folder (~/.claude)' : 'the default Claude login (~/.claude)'));
  if (!$('termChips').childElementCount) $('termChips').append(...TERM_CHIPS.map(([label, cmd, run]) => {
    const c = el('button', 'chip', label); c.type = 'button'; c.title = run ? `Runs: ${cmd}` : `Types: ${cmd}  (finish it and press Enter)`;
    c.onclick = () => { const t = TERMS[termAcct]; if (!t?.live) return; termSend(t, cmd + (run ? '\r' : '')); t.x.focus(); };
    return c;
  }));
  // a sign-in isn't for this shell: it would pass through Nova and stay in its output, so the words send the person to their own terminal app
  const u = S.usage.find(x => x.account === termAcct), signIn = u?.auth !== 'apiKey' ? u?.signIn : null;
  once('termSignIn', [termAcct, u?.label, signIn], () => $('termSignIn').replaceChildren(...(signIn ? [el('b', null, 'To sign this account in'), signInLine(u), copySignInBtn(u), checkSignInBtn(u)] : [])));
}
function openTerminal(account) {
  if (account) termAcct = account;
  if (page !== 'term') return go('term');
  showTerminal();
}
async function showTerminal() {
  if (!S) return;
  if (!termAcct || !S.accounts[termAcct]) termAcct = S.novaAccount || Object.keys(S.accounts)[0];
  if (!SET) loadSettings().then(drawTermHead).catch(() => {});
  drawTermHead(); drawn.sideAccts = null; renderSide();
  try { await loadXterm(); } catch (e) { $('termBox').replaceChildren(empty(e.message)); return; }
  const t = termFor(termAcct);
  for (const o of Object.values(TERMS)) o.pane.hidden = o !== t;
  requestAnimationFrame(() => { try { t.fit.fit(); } catch {} t.x.focus(); });
  if (!t.live && !t.ctrl && !t.ended) { t.away = false; termConnect(t); }
}
$('termRestart').onclick = async () => {
  const t = TERMS[termAcct]; if (!t) return;
  if (t.live && !confirm(`End the ${termLabel(termAcct)} shell and start a fresh one? Anything running in it stops.`)) return;
  t.ended = true; try { await api(`/api/terminals/${termAcct}/close`, { method: 'POST' }); } catch {}
  setTimeout(() => { t.ended = false; termNote(t, null); termConnect(t); }, 300);
};
new ResizeObserver(() => { const t = TERMS[termAcct]; if (t && !t.pane.hidden) try { t.fit.fit(); } catch {} }).observe($('termBox'));

