// Nova's control center, part 1 of 17: what every other part uses. The parts are plain scripts that share one
// global scope, loaded in order from index.html: helpers here, then rich text, the model, the shell, each page, and
// boot.js, which starts it. Nothing here touches the network except api().
'use strict';
// The same page runs on the Mac and, from the phone listener, on the owner's iPhone (web/app/phone.js). The Mac's carries
// the main token; the phone's carries none, and uses the token its pairing gave it, kept on the phone.
const PHONE_APP = document.querySelector('meta[name="nova-where"]')?.content === 'phone';
const PHONE_TOKEN_KEY = 'nova-phone-token';
let TOKEN = PHONE_APP ? (() => { try { return localStorage.getItem(PHONE_TOKEN_KEY) || ''; } catch { return ''; } })() : document.querySelector('meta[name="nova-token"]').content;
/** Every request's credential: the main token on the Mac, this phone's own token on the phone. Never both. */
const authHeaders = () => (PHONE_APP ? { authorization: `Bearer ${TOKEN}` } : { 'x-nova-token': TOKEN });
// a one-time link from `nova open` is spent once this page has loaded: keep its code out of the address bar
if (location.search) history.replaceState(null, '', location.pathname + location.hash);
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------- the DOM ----------
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svgEl = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
/** An icon from the sprite in index.html. */
const icon = (name, cls = 'ic') => svgEl(`<svg class="${cls}" aria-hidden="true"><use href="#${name.includes('-') ? name : 'i-' + name}"/></svg>`);
const btn = (label, cls, onClick, iconName) => { const b = el('button', 'btn' + (cls ? ' ' + cls : '')); b.type = 'button'; if (iconName) b.append(icon(iconName)); if (label) b.append(document.createTextNode(label)); if (onClick) b.onclick = onClick; return b; };
/** Whether an address is http or https, as the browser reads it: strangers write what the Pull requests page links to. */
const webUrl = href => { try { return typeof href === 'string' && ['http:', 'https:'].includes(new URL(href, location.href).protocol); } catch { return false; } };
/** A link in a tab of its own; to any other kind of address, only its words. */
const link = (text, href, cls) => { if (!webUrl(href)) return el('span', cls, text); const a = el('a', cls, text); a.href = href; a.target = '_blank'; a.rel = 'noopener'; return a; };
const prLink = link;
const pill = (cls, text) => el('span', 'pill' + (cls ? ' ' + cls : ''), text);
const dot = cls => el('span', 'dot ' + (cls || ''));
const empty = (text, iconName = 'check', cls = '') => { const e = el('div', 'empty' + (cls ? ' ' + cls : '')); e.append(icon(iconName), el('span', null, text)); return e; };
const sectH = (title, n, ...right) => { const h = el('div', 'sect-h'); h.append(el('h2', null, title)); if (n != null) h.append(el('span', 'n', String(n))); if (right.length) { const r = el('div', 'right'); r.append(...right); h.append(r); } return h; };
// ---------- folds: a section that folds to its header, and stays as the owner left it on this device ----------
/** Whether the section `key` ('board:ended') is open: as the owner last left it on this device, else `dflt`. */
const foldIsOpen = (key, dflt) => { const v = store.json('nova-fold:' + key, null); return typeof v === 'boolean' ? v : !!dflt; };
/** Keeps the section `key` open or folded on this device. */
const foldSet = (key, open) => store.put('nova-fold:' + key, !!open);
/**
 * A section that folds to its header: a chevron, the title and the count, and while it is folded a dot when something
 * in it needs the owner or is unread, so folding never hides what waits on them. The header is a button: a click, Enter or
 * Space opens or folds it, aria-expanded says which, and this device keeps it under nova-fold:<page>:<section>; until
 * then `open` is the default. `force` draws it open or folded whatever was kept (the newsletter's search), and a toggle
 * then isn't kept. The rest fits it to its page: the section's and the header row's classes (`cls`, `head`), a heading
 * around the button (`tag`), a mark before the title (`lead`), words between the title and the count (`sep`) and after
 * it (`note`), and the page's own controls after the button (`extra`). Folded, its children stay, out of sight.
 */
function foldSection(key, title, count, children, o = {}) {
  const forced = typeof o.force === 'boolean', id = 'fold-' + key.replace(/[^\w-]/g, '-');
  const box = el('section', 'fold' + (o.cls ? ' ' + o.cls : '')), head = el('div', 'fold-h' + (o.head ? ' ' + o.head : ''));
  box.dataset.fold = key;
  const b = el('button', 'fold-btn'); b.type = 'button'; b.setAttribute('aria-controls', id);
  b.append(icon('right', 'ic sm chev'), ...(o.lead ? [o.lead] : []), el('span', 'fold-t', title));
  if (count != null) { if (o.sep) b.append(el('span', 'fold-sep', o.sep)); b.append(el('span', 'n', String(count))); }
  if (o.note) b.append(el('span', 'fold-note', o.note));
  // what waits inside, on the header while it is folded: a dot and its words
  const dots = el('span', 'fold-dots');
  for (const [on, kind, words] of [[o.needs, 'needs', 'needs you'], [o.unread, 'unread', 'unread']]) {
    if (!on) continue;
    const d = el('span', 'fold-dot ' + kind); d.setAttribute('role', 'img'); d.setAttribute('aria-label', words); d.title = `Something in here ${kind === 'needs' ? 'needs you' : 'is unread'}`;
    dots.append(d);
  }
  b.append(dots);
  let hd = b;
  if (o.tag) { hd = el(o.tag, 'fold-hd'); hd.append(b); }
  head.append(hd, ...[o.extra ?? []].flat());
  const body = el('div', 'fold-b'); body.id = id; body.append(...children);
  box.append(head, body);
  let open = forced ? o.force : foldIsOpen(key, o.open);
  const show = () => { b.setAttribute('aria-expanded', String(open)); body.hidden = !open; dots.hidden = open || !dots.childElementCount; box.classList.toggle('folded', !open); };
  show();
  // a click anywhere on the header row folds it (Enter and Space on its button come here as a click too), except on the
  // page's own controls in it
  head.onclick = e => {
    const hit = e.target?.closest?.('button, a, input, select, textarea, label');
    if (hit && hit !== b && head.contains(hit)) return;
    open = !open; if (!forced) foldSet(key, open); show();
  };
  // drawn afresh while its old header had the focus: the new one takes it, once the old one is off the page
  const had = document.activeElement;
  if (had?.classList?.contains('fold-btn') && had.closest?.('[data-fold]')?.dataset.fold === key) Promise.resolve().then(() => { if (!had.isConnected && b.isConnected) b.focus({ preventScroll: true }); });
  return box;
}
/** True while the owner is typing into something: the page never redraws under them. */
const typing = () => !!document.activeElement?.closest?.('input, textarea, select, [contenteditable="true"]');
const cut = (s, n) => (s = String(s ?? ''), s.length > n ? s.slice(0, n - 1) + '…' : s);

// ---------- time ----------
const time = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const when = ms => new Date(ms).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const dayStart = (ms = Date.now()) => new Date(new Date(ms).setHours(0, 0, 0, 0)).getTime();
const dayLabel = ms => { const d = dayStart(ms), t = dayStart(); return d === t ? 'Today' : d === t - 86400_000 ? 'Yesterday' : new Date(ms).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' }); };
const ago = at => {
  const ms = typeof at === 'number' ? at : Date.parse(at); if (!ms) return '';
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? 'now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
};
const agoLong = at => { const a = ago(at); return a === 'now' ? 'just now' : `${a} ago`; };
const pct = x => (typeof x === 'number' ? Math.round(x * 100) + '%' : '–');
/** The owner's time zone as the page uses it: Nova's setting (S.timeZone), else this browser's own. */
const ownerZone = () => S?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
/** A time zone's city, for a label: "Africa/Nairobi" reads "Nairobi", "America/New_York" "New York". */
const zoneCity = (tz = ownerZone()) => String(tz || 'UTC').split('/').pop().replace(/_/g, ' ');
/** What Nova calls the owner, for words an agent reads, such as a mail's subject. */
const ownerName = () => S?.owner || 'Owner';
/** A moment on the owner's clock, like "Mon 3 Nov, 09:00". */
const zoned = at => new Intl.DateTimeFormat('en-GB', { timeZone: ownerZone(), weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));

// ---------- the server ----------
const api = (path, opts = {}) => fetch(path, { ...opts, headers: { ...authHeaders(), 'content-type': 'application/json', ...(opts.headers || {}) } })
  .then(async r => {
    const b = await r.json().catch(() => ({}));
    if (!r.ok) {
      // a phone Nova no longer knows (cut off on the Mac, or forgotten) goes back to pairing
      if (r.status === 401 && PHONE_APP) phoneUnpaired('Nova no longer knows this phone. Pair it again with a new code from your Mac.');
      const e = new Error(b.error || r.statusText); e.status = r.status; throw e;
    }
    return b;
  });
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body ?? {}) });
// per-browser conveniences only; anything that must persist lives in Nova
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  json(k, fallback) { try { return JSON.parse(localStorage.getItem(k) ?? 'null') ?? fallback; } catch { return fallback; } },
  put(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ---------- drawing only what changed ----------
const drawn = {};
/** Runs fn when `data` differs from the last time `key` was drawn. */
function once(key, data, fn) { const sig = JSON.stringify(data); if (drawn[key] === sig) return false; drawn[key] = sig; fn(); return true; }

// ---------- toasts: live events, each opening its place ----------
function toast(kind, title, body, onClick) {
  const t = el('div', 'toast'); t.setAttribute('role', 'status');
  t.append(dot({ nova: 'nova', live: 'done', alert: 'needs', bad: 'failed', none: '' }[kind] ?? kind));
  const d = el('div'); d.append(el('b', null, title)); if (body) d.append(el('span', null, plainText(body))); t.append(d);
  const close = () => { t.classList.add('out'); setTimeout(() => t.remove(), REDUCED ? 0 : 200); };
  t.onclick = () => { onClick?.(); close(); };
  $('toasts').append(t);
  while ($('toasts').children.length > 4) $('toasts').firstChild.remove();
  setTimeout(close, 7000);
}

// ---------- projects and accounts ----------
const projects = () => S?.projects ?? [];
const projLabel = k => projects().find(p => p.key === k)?.label ?? k;
const projIndex = k => Math.max(0, projects().findIndex(p => p.key === k));
const projColor = k => (k ? `var(--p${projIndex(k) % 6})` : 'var(--text-3)');
const pdot = k => { const d = el('span', 'pdot'); d.style.setProperty('--pc', projColor(k)); return d; };
const acctKeys = () => (S ? Object.keys(S.accounts) : []);
const acctClass = acc => ['a0', 'a1', 'a2', 'a3'][Math.max(0, acctKeys().indexOf(acc)) % 4];
const acctLabel = a => S?.accounts?.[a] ?? a;
// ---------- a Claude account's sign-in: in the person's own terminal app, outside Nova; the phone sends them to the Mac ----------
// The words are the server's (src/signin.ts), on each account in the state.
/** The words on one line, for a tooltip or ⌘K. */
const signInText = u => u.signIn.words.split(`\`${u.signIn.command}\``).join(u.signIn.command);
/** The words as a line to read, the command as code. */
function signInLine(u) {
  const { command, words } = u.signIn, [before, after = ''] = words.split(`\`${command}\``), line = el('span', 'signin-words');
  line.append(document.createTextNode(before), el('code', null, command), document.createTextNode(after));
  return line;
}
const copySignInBtn = u => btn('Copy', 'sm', () => navigator.clipboard.writeText(u.signIn.command).then(() => toast('live', 'Copied', 'Run it in your own terminal app, then come back.'), () => toast('alert', 'Could not copy', 'Select the command and copy it.')));
/** The words and Copy, in a box of their own. */
function signInHelp(u) { const box = el('div', 'signin'); box.append(signInLine(u), copySignInBtn(u)); return box; }
/** Claude says an account is signed in, but the read of its limits failed, so the mark from the last read stands. */
const SIGN_IN_UNREAD = "Nova couldn't read its limits yet. It tries again within 5 minutes. Until then it can still show as not signed in, and its jobs can wait.";
/** Whether nothing can run on an account until the person does something: there is no Claude program, it is signed out, or its key is missing. */
const cantRun = u => !!u.noProgram || u.status === 'signed-out' || u.status === 'no-key';
/** What Needs you and ⌘K call such an account's row. */
const cantRunTitle = u => (u.noProgram ? `No Claude program for ${u.label}` : u.status === 'no-key' ? `${u.label} has no API key yet` : `${u.label} is not signed in`);
/** What ⌘K says to do about it, on one line. */
const cantRunWords = u => (u.noProgram || (u.status === 'no-key' ? (PHONE_APP ? 'Add it in Settings on your Mac' : 'Add it in Settings, under Projects & accounts') : PHONE_APP ? 'Sign in on your Mac' : signInText(u)));
/** Nova asks Claude about the account and reads its limits again, so someone who just signed in outside Nova doesn't wait for its next look. */
async function checkSignIn(u) {
  try {
    const a = await post(`/api/accounts/${u.account}/auth`);
    // Claude couldn't be asked, so signing in again would change nothing
    if (a.error) toast('bad', 'Could not check the sign-in', a.error);
    else if (!a.loggedIn) toast('alert', `${u.label} is not signed in`, signInText(u));
    else if (!a.status || a.status === 'signed-out' || a.status === 'unknown') toast('alert', `${u.label} is signed in`, SIGN_IN_UNREAD);
    else toast('live', `${u.label} is signed in`, a.email || '');
  } catch (e) { toast('bad', 'Could not check the sign-in', e.message); }
  await refresh();
}
/** The Check sign-in button: a read that hangs takes half a minute, and the button says it is at work. `after` runs once Nova has answered. */
function checkSignInBtn(u, cls = 'sm', after) {
  const b = btn('Check sign-in', cls, async () => {
    b.disabled = true; b.textContent = 'Checking…';
    await checkSignIn(u); await after?.();
    b.disabled = false; b.textContent = 'Check sign-in';
  });
  return b;
}
// ---------- contexts: the owner's sides of work, each with its projects; none until they set them ----------
const contexts = () => S?.contexts ?? [];
/** The context a project belongs to, or null. */
const ctxOf = k => projects().find(p => p.key === k)?.context ?? null;
/**
 * A page's filter chips: all, each context of two or more projects ('ctx:<key>'), then each project. A context of one
 * project would only rename it, so it shows as its project.
 */
function scopeChips() {
  const big = contexts().filter(c => projects().filter(p => p.context === c.key).length >= 2);
  return [['all', 'All projects'], ...big.map(c => ['ctx:' + c.key, c.label]), ...projects().map(p => [p.key, p.label])];
}
/** Whether a filter value ('all', a project, or 'ctx:<context>') takes in a project. */
const inScope = (scope, project) => scope === 'all' || project === scope || (scope.startsWith('ctx:') && !!project && ctxOf(project) === scope.slice(4));
/** Whether news about a project waits for the brief: the owner is focused on another context, and a brief is coming. */
const heldNow = project => !!S?.focus && !S.briefPaused && !!ctxOf(project) && ctxOf(project) !== S.focus.context;
const active = j => !['done', 'failed', 'cancelled'].includes(j.status);

// ---------- people: Nova's internal addresses, as the owner would say them ----------
const ROLE_OF_KEY = { build: 'builder', test: 'tester', research: 'researcher', docs: 'writer', write: 'writer', deploy: 'operator', review: 'reviewer', reviewer: 'reviewer', expert: 'expert', attack: 'tester' };
/** The role of the agent at `project/jobN/key`: from its step, else read from the key. */
function stepRole(jobId, key) {
  const j = S?.jobs?.find(x => x.id === jobId), s = j?.steps?.find(x => x.key === key);
  return s?.role ?? ROLE_OF_KEY[key] ?? ROLE_OF_KEY[key.split('-')[0]] ?? key;
}
/** What kind of party an address is: ziad, nova, step, watcher, system, other, or a lead from before team mode was cut. */
function addrKind(addr) {
  if (addr === 'ziad') return 'ziad';
  if (addr === 'nova') return 'nova';
  if (addr === 'harness') return 'system';
  if (/^[^/]+\/lead\.[^/]+$/.test(addr)) return 'lead';
  if (/^[^/]+\/watcher$/.test(addr)) return 'watcher';
  if (/^[^/]+\/job\d+\//.test(addr)) return 'step';
  return 'other';
}
/** A name for an address: "You", "Nova", "expert · job 12", "My app watcher", an old lead's "Nova lead". */
function addrName(addr, sentence = false) {
  let m;
  if (!addr) return '';
  if (addr === 'ziad') return sentence ? 'you' : 'You';
  if (addr === 'nova') return 'Nova';
  if (addr === 'harness') return "Nova's checks";
  if (addr === 'nova/research') return "Nova's look-up";
  if ((m = /^nova\/errand-(\d+)$/.exec(addr))) return `errand ${m[1]}`;
  if ((m = /^automation\/(\d+)$/.exec(addr))) return `automation ${m[1]}`;
  if ((m = /^([^/]+)\/lead\.([^/]+)$/.exec(addr))) {
    const several = (projects().find(p => p.key === m[1])?.accounts.length ?? 0) > 1;
    return `${sentence ? 'the ' : ''}${projLabel(m[1])} lead${several ? ` on ${acctLabel(m[2])}` : ''}`;
  }
  if ((m = /^([^/]+)\/watcher$/.exec(addr))) return `${sentence ? 'the ' : ''}${projLabel(m[1])} watcher`;
  if ((m = /^([^/]+)\/job(\d+)\/(.+)$/.exec(addr))) return `${stepRole(Number(m[2]), m[3])} · job ${m[2]}`;
  if (addr.startsWith('remote/')) return `${addr.slice(7)} (remote)`;
  return addr;
}
/** Prose with any internal address in it said as a person: "nova/lead.personal is planning it" → "the Nova lead is planning it". */
function peopleText(text) {
  const keys = projects().map(p => p.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!keys.length) return text;
  const re = new RegExp(`(^|[^\\w/.-])((?:${keys.join('|')})/(?:lead\\.[\\w.-]+|watcher|job\\d+/[\\w-]+))(?![\\w/])`, 'g');
  return String(text).replace(re, (all, pre, addr) => pre + addrName(addr.replace(/[.,]$/, ''), true) + (/[.,]$/.test(addr) ? addr.slice(-1) : ''));
}
/** A message as plain words: no markdown marks, addresses as people. For toasts, previews and one-line statuses. Code
 *  blocks are left out, an unclosed one to the end of the message as rich() draws it; a table reads as its cells' words. */
const plainText = s => peopleText(plainMarks(plainTables(String(s ?? '').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' ').replace(/^[ \t]*(?:```|~~~)[\s\S]*/m, ' ')
  .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, ''))).replace(/\s+/g, ' ').trim());
/** A table's lines without its delimiter row and the pipes between its cells; an escaped \| stays for plainMarks. */
function plainTables(t) {
  const lines = t.split('\n');
  const delim = l => l.includes('|') && l.includes('-') && /^[ \t|:-]+$/.test(l) && l.trim().replace(/^\||\|$/g, '').split('|').every(c => /^\s*:?-+:?\s*$/.test(c));
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes('|') || !delim(lines[i + 1])) continue;
    let j = i + 2;
    while (j < lines.length && lines[j].trim() && lines[j].includes('|')) j++;
    for (let k = i; k < j; k++) lines[k] = k === i + 1 ? '' : lines[k].replace(/\\\||\|/g, p => (p === '|' ? ' ' : p));
    i = j - 1;
  }
  return lines.join('\n');
}
/** Emphasis marks out (*, _, ~~ where they open or close one, as rich() reads them), backticks out, and an escape's
 *  backslash: snake_case_words, a lone * and 2 * 3 stay as written. */
const plainMarks = t => t.replace(/\\([!-/:-@[-`{-~])|`+|\*+|_+|~+/g, (m, esc, at, s) => {
  if (esc != null) return esc;
  if (m[0] === '`') return '';
  if (m[0] === '~' && m.length !== 2) return m;
  const before = s[at - 1] ?? '', after = s[at + m.length] ?? '';
  const blank = c => !c || /\s/.test(c), punct = c => !!c && /[\p{P}\p{S}]/u.test(c);
  // inside a word a run is the word's own; with blanks both sides it is a lone star
  if (!blank(before) && !punct(before) && !blank(after) && !punct(after)) return m;
  return blank(before) && blank(after) ? m : '';
});

/** An icon for who said something, the same in the thread, the dock and Activity. */
function whoIcon(kind, role) {
  const w = el('span', 'who-ic ' + kind);
  if (kind === 'ziad') w.textContent = 'Z';
  else if (kind === 'nova') { const mk = el('nova-mark'); mk.setAttribute('still', ''); w.append(mk); }
  else if (kind === 'lead') w.append(icon('r-lead'));
  else if (kind === 'watcher') w.append(icon('eye'));
  else if (kind === 'step') w.append(icon('r-' + (ROLE_ICONS.has(role) ? role : 'builder')));
  else w.append(icon('cog'));
  return w;
}
const ROLE_ICONS = new Set(['researcher', 'builder', 'tester', 'writer', 'operator', 'hands', 'reviewer', 'lead', 'expert']);
const roleTag = r => { const s = el('span', 'role'); s.append(icon('r-' + (ROLE_ICONS.has(r) ? r : 'builder')), el('span', null, r)); return s; };

/** What a mail or an event is, in words. */
const KIND_WORDS = { say: 'update', 'agent-start': 'started', 'agent-end': 'finished', 'agent-error': 'error', denied: 'blocked', 'job-done': 'job done', 'job-failed': 'job failed', 'job-planned': 'planned', 'step-done': 'step done', 'from-ziad': 'from you', 'pr-watch': 'PR watch', 'pr-issue': 'PR issue', 'usage-error': 'usage error', 'automation-error': 'automation error', 'order-error': 'merge order error' };
const kindWord = k => KIND_WORDS[k] ?? String(k || '').replace(/-/g, ' ');

// ---------- jobs: where one stands ----------
// a lead's team job and quick fix, from before team mode was cut: their old rows still read as they ran
const STAGES = ['Plan', 'Team', 'Verify', 'Review', 'Sign-off', 'Publish', 'Done'];
const QUICK = ['Plan', 'Hands', 'Verify', 'Review', 'Publish', 'Done'];
// an expert's task: the expert, its checks, the critic's reads, its pull request. A task from before that, which a
// tester attacked, keeps its attack and review in its track
const EXPERT = ['Expert', 'Verify', 'Critic', 'Publish', 'Done'];
/** Whether the critic is reading an expert's task now: its checks passed, and its line says so (src/harness.ts criticGate). */
const criticReading = j => j.phase === 'verify' && /a critic reads its change/.test(j.statusLine ?? j.status_line ?? '');
const EXPERT_ATTACKED = ['Expert', 'Verify', 'Attack', 'Review', 'Publish', 'Done'];
/** Whether an expert's task is being attacked now: its tester has work open. */
const attacking = j => (j.steps || []).some(s => s.role === 'tester' && !['done', 'cancelled', 'failed'].includes(s.status));
/** The stages a job goes through, as its track draws them. */
const stagesOf = j => (j.kind === 'quick' ? QUICK : j.kind === 'expert' ? ((j.steps || []).some(s => s.role === 'tester') ? EXPERT_ATTACKED : EXPERT) : STAGES);
function stageIndex(j) {
  const names = stagesOf(j);
  if (j.status === 'done') return names.length - 1;
  if (j.kind === 'expert') {
    // a time limit or a conflict waits at verify; the attack happens in the team phase, between verify and review
    const name = j.phase === 'team' ? (attacking(j) ? 'Attack' : 'Expert') : criticReading(j) ? 'Critic' : { verify: 'Verify', 'awaiting-lead': 'Verify', review: 'Review', signoff: 'Review', publish: 'Publish', done: 'Done' }[j.phase] ?? 'Expert';
    // a review left waiting when the reviewer went goes on to publish, as the harness sends it
    const at = names.indexOf(name);
    return at >= 0 ? at : names.indexOf(name === 'Review' ? 'Publish' : 'Expert');
  }
  let i = { prepare: 0, plan: 0, team: 1, 'awaiting-lead': 1, verify: 2, review: 3, signoff: 4, publish: 5, done: 6 }[j.phase] ?? 1;
  if (j.kind === 'quick') i = [0, 1, 2, 3, 4, 4, 5][i];
  return i;
}
const stageName = j => stagesOf(j)[stageIndex(j)];
const PHASE_WORDS = { prepare: 'getting ready', plan: 'planning', team: 'the team is on it', 'awaiting-lead': 'waiting for its lead', verify: 'checks running', review: 'independent review', signoff: "at the lead's sign-off", publish: 'opening the pull request', done: 'done' };
const EXPERT_WORDS = { ...PHASE_WORDS, team: 'the expert is on it', 'awaiting-lead': 'waiting for Nova' };
/** A job's phase in words, as an expert's task has it, or an old lead's job had it. */
const phaseWords = j => (j.kind === 'expert' ? (j.phase === 'team' && attacking(j) ? 'an attacker is on it' : EXPERT_WORDS[j.phase]) : PHASE_WORDS[j.phase]) ?? j.phase;
/** A small track of the stages, for a job's header. */
function track(j) {
  const names = stagesOf(j), at = stageIndex(j);
  const t = el('span', 'stage-track'); t.setAttribute('role', 'img'); t.setAttribute('aria-label', `Stage: ${names[at]}${j.status === 'failed' ? ' (failed)' : ''}`); t.title = names.map((n, i) => (i === at ? `[${n}]` : n)).join(' → ');
  names.forEach((n, i) => {
    const s = el('i');
    if (i < at || j.status === 'done') s.classList.add('done');
    if (i === at && j.status !== 'done') { s.classList.add('cur'); if (['failed', 'cancelled'].includes(j.status)) s.classList.add('fail'); if (j.status === 'waiting' || j.phase === 'awaiting-lead') s.classList.add('wait'); }
    t.append(s);
  });
  return t;
}
const STEP_WORDS = { running: 'working', pending: 'queued', question: 'has a question', waiting_approval: 'waits for your yes', blocked: 'blocked', conflict: 'has a conflict', done: 'done', failed: 'failed', cancelled: 'cancelled' };
const stepTone = s => (s === 'running' ? 'working' : s === 'done' ? 'done' : ['question', 'waiting_approval'].includes(s) ? 'needs' : ['blocked', 'conflict', 'failed', 'cancelled'].includes(s) ? 'failed' : 'ring');

// ---------- search ----------
/** How well `q` matches `s`: the whole of it first, else its letters in order; -1 when they aren't all there. */
function fuzzy(q, s) {
  q = q.toLowerCase(); s = (s || '').toLowerCase();
  if (!q) return 0;
  const at = s.indexOf(q); if (at >= 0) return 100 - Math.min(at, 50) + (at === 0 || '/-_. #'.includes(s[at - 1]) ? 20 : 0);
  let i = 0, score = 0, last = -2;
  for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) { score += (j === last + 1 ? 5 : 1) + (j === 0 || '/-_. '.includes(s[j - 1]) ? 4 : 0); last = j; i++; }
  return i === q.length ? score : -1;
}
/** Each word of `q` matched on its own, in any order: -1 when one of them isn't there. */
function fuzzyWords(q, s) {
  let total = 0;
  // a longer word must be there as it is, or nearly so: scattered letters match too much ("stripe" in "Start the review in a pipeline…")
  for (const w of q.trim().split(/\s+/)) { const n = fuzzy(w, s); if (n < 0 || (w.length >= 3 && n < 100 && n < w.length * 4)) return -1; total += n; }
  return total;
}
