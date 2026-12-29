// Part 8: ⌘K. Empty, it lists the threads that need the owner first, then the latest ones, with 1–6 to jump. Typed, it
// searches threads, pull requests (by number and title), projects, pages and actions.
'use strict';
const CMDK = { open: false, sel: 0, items: [], back: null };

function openCmdk(q = '') {
  CMDK.open = true; CMDK.sel = 0; CMDK.back = document.activeElement;
  $('cmdk').hidden = false; requestAnimationFrame(() => $('cmdk').classList.add('on'));
  const i = $('cmdkIn'); i.value = q; i.focus();
  if (!PULLS) loadPulls().then(() => CMDK.open && renderCmdk());
  renderCmdk();
}
function closeCmdk() {
  if (!CMDK.open) return;
  CMDK.open = false; $('cmdk').classList.remove('on');
  setTimeout(() => { if (!CMDK.open) $('cmdk').hidden = true; }, REDUCED ? 0 : 140);
  if (CMDK.back?.isConnected) CMDK.back.focus({ preventScroll: true });
}
const GROUPS = ['Needs you', 'Recent threads', 'Threads', 'Pull requests', 'Projects', 'Actions', 'Pages'];
function cmdkItems(q) {
  const cards = boardCards(), needs = needsYou();
  const needThreads = new Set(needs.map(n => n.thread).filter(Boolean));
  const word = c => ({ 'needs-you': 'needs you', working: 'working', 'in-review': 'in review', done: 'done', failed: 'failed', stopped: 'stopped' }[c.bucket] ?? c.bucket);
  const thread = (c, group) => ({ group, icon: 'chat', title: c.title, sub: `${c.label} · ${plainText(c.statusLine)}`, right: pill(c.needsYou ? 'needs' : { working: 'working', 'in-review': 'review', done: 'done', failed: 'failed' }[c.bucket] ?? '', word(c)), proj: c.project,
    keys: [c.title, c.label, c.words, c.objectiveId && `objective #${c.objectiveId}`, ...c.jobs.map(j => `job ${j.id}`), c.pr && `#${c.pr.number}`].filter(Boolean).join(' '), run: () => openThread(c.key) });
  const out = [];
  if (!q) {
    const first = cards.filter(c => needThreads.has(c.key)).sort((a, b) => b.lastAt - a.lastAt);
    const rest = cards.filter(c => !needThreads.has(c.key) && c.bucket !== 'stopped').sort((a, b) => b.lastAt - a.lastAt);
    [...first.map(c => thread(c, 'Needs you')), ...rest.map(c => thread(c, 'Recent threads'))].slice(0, Math.max(9, Math.min(first.length, 6) + 3)).forEach((it, i) => out.push(i < 6 ? { ...it, digit: i + 1 } : it));
    // decisions with no thread of their own (a draft, a sign-in) still show
    for (const n of needs.filter(n => !n.thread).slice(0, 4)) out.push({ group: 'Needs you', icon: NEED_ICON[n.kind] ?? 'alert', title: needTitle(n), sub: n.u ? cantRunWords(n.u) : 'On Home', whole: !!n.u, run: () => goNeeds() });
    out.push(...actions().slice(0, 4), ...pages().slice(0, PAGE_KEYS.length));
    return out;
  }
  out.push(...cards.map(c => thread(c, needThreads.has(c.key) ? 'Needs you' : 'Threads')));
  for (const x of PULLS?.projects ?? []) {
    const label = x.label ?? projLabel(x.project);
    const card = n => cards.find(c => c.project === x.project && c.pr?.number === n);
    for (const p of x.open) out.push({ group: 'Pull requests', icon: 'pr', title: `#${p.number} ${p.title}`, sub: `${label} · ${p.author}${p.ours ? ' · yours' : ''} · ${p.head} → ${p.base}`, keys: `#${p.number} ${p.number} ${p.title} ${label} ${p.author} ${p.head}`, right: pill(p.checks === 'success' ? 'done' : p.checks === 'failure' ? 'failed' : p.checks === 'pending' ? 'working' : '', p.checks === 'none' ? 'no checks' : p.checks), run: () => (card(p.number) ? openThread(card(p.number).key) : window.open(p.url, '_blank', 'noopener')) });
    for (const p of x.recent.filter(r => r.ours)) out.push({ group: 'Pull requests', icon: 'merge', title: `#${p.number} ${p.title}`, sub: `${label} · ${p.state === 'MERGED' ? 'merged' : 'closed'} ${agoLong(p.at)}`, keys: `#${p.number} ${p.number} ${p.title} ${label}`, run: () => window.open(p.url, '_blank', 'noopener') });
  }
  for (const p of projects()) out.push({ group: 'Projects', icon: 'folder', title: p.label, sub: `${p.repo ?? 'no repository'} · ${p.base}${p.paused ? ' · paused' : ''}`, keys: `${p.label} ${p.key} ${p.repo ?? ''}`, proj: p.key, run: () => { projFocus = p.key; go('projects'); } });
  out.push(...actions(), ...pages());
  return out.map(it => ({ ...it, score: fuzzyWords(q, `${it.title} ${it.keys ?? ''} ${it.sub ?? ''}`) })).filter(it => it.score >= 0).sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || b.score - a.score)
    .filter((it, i, all) => all.slice(0, i).filter(x => x.group === it.group).length < (it.group === 'Threads' ? 8 : 6));
}
function needTitle(n) {
  if (n.kind === 'draft') return `Comment on ${n.d.author}'s #${n.d.pr}`;
  if (n.kind === 'signin') return n.u ? cantRunTitle(n.u) : `Sign in to ${n.conn.service.label} on ${n.conn.where.accountLabel}`;
  if (n.kind === 'merge') return `Merge #${n.r.number} ${n.r.title}`;
  if (n.kind === 'question') return `Answer Nova: ${n.c.choices.question}`;
  return n.kind;
}
function actions() {
  const a = [{ group: 'Actions', icon: 'plus', title: 'New task', sub: 'Tell Nova what you want done', keys: 'new task ask nova talk', kbd: 'N', run: newTask }];
  for (const x of S?.approvals ?? []) {
    // approving happens on its row, which shows the whole command; from here it only opens that row
    a.push({ group: 'Actions', icon: 'shield', title: `Approve #${x.id}`, sub: `${x.tool === 'Bash' && typeof x.exact === 'string' ? 'Opens the whole command' : 'Opens its row'} · ${x.summary}`, keys: `approve ${x.id} #${x.id} ${x.summary}`, run: () => approveOnRow(x.id) });
    a.push({ group: 'Actions', icon: 'x', title: `Reject #${x.id}`, sub: x.summary, keys: `reject ${x.id} #${x.id} ${x.summary}`, run: () => decide(x.id, false) });
  }
  for (const r of S?.readyToMerge ?? []) a.push({ group: 'Actions', icon: 'merge', title: `Merge #${r.number}`, sub: `${r.label}: ${r.title}`, keys: `merge ${r.number} #${r.number} ${r.title} ${r.label}`, run: () => mergeDialog(r.project, { number: r.number, title: r.title, base: r.base, headOid: r.headOid, checkList: r.checkList }, r.method) });
  for (const o of S?.objectives ?? []) a.push({ group: 'Actions', icon: 'play', title: `Start objective #${o.id}`, sub: `${o.label}: ${o.title}`, keys: `start go objective ${o.id} #${o.id} ${o.title}`, run: () => decideObjective(o.id, true) });
  a.push({ group: 'Actions', icon: 'panel', title: dockVisible() ? 'Hide Nova' : 'Show Nova', sub: 'The Nova dock', keys: 'toggle nova dock chat talk', kbd: '⌘/', run: toggleDock },
    { group: 'Actions', icon: 'moon', title: 'Theme: dark', keys: 'theme dark mode', run: () => setTheme('dark') },
    { group: 'Actions', icon: 'sun', title: 'Theme: light', keys: 'theme light mode', run: () => setTheme('light') },
    { group: 'Actions', icon: 'settings', title: 'Theme: follow the system', keys: 'theme system auto', run: () => setTheme('system') },
    { group: 'Actions', icon: 'sidebar', title: $('app').classList.contains('side-mini') ? 'Expand the sidebar' : 'Collapse the sidebar', keys: 'sidebar collapse expand', run: () => setMini(!$('app').classList.contains('side-mini')) },
    { group: 'Actions', icon: 'refresh', title: 'Check pull requests now', keys: 'refresh github pull requests check', run: () => refreshPulls() });
  return a;
}
/**
 * "Approve #N": that approval's row on Home, with the whole command and its Approve button. The summary the palette
 * shows is cut, so the palette itself never approves.
 */
function approveOnRow(id) {
  const listed = (S?.approvals ?? []).some(a => a.id === id);
  if (listed && openNeedRow('a' + id)) return;
  if (!listed) goNeeds();
  // the owner stayed where they were (unsaved settings): nothing to say
  if (page !== 'home') return;
  // why its row isn't open: decided meanwhile (on the phone, or on its own row a moment ago, which marks it gone), or
  // still waiting with its row not drawn just now (Needs you is never drawn again under the owner's typing)
  const decided = !listed || [...($('needsBox')?.querySelectorAll('.nrow') ?? [])].some(r => r.dataset.key === 'a' + id && r.classList.contains('gone'));
  toast('none', decided ? `Approval #${id} isn't waiting any more` : `Approval #${id} still waits for you`, 'Nothing was approved.');
}
const PAGE_ICONS = { home: 'home', board: 'board', tasks: 'tasks', pulls: 'pr', projects: 'folder', map: 'map', news: 'news', activity: 'activity', settings: 'settings' };
const PAGE_WORDS = { board: 'jobs cards working review done ended', tasks: 'todo to-do issues tracker plate due backlog', activity: 'mail events log' };
function pages() {
  // each page with the key the sidebar shows for it
  const p = PAGE_KEYS.map((k, i) => ({ group: 'Pages', icon: PAGE_ICONS[k], title: PAGES[k], keys: [k, PAGE_WORDS[k]].filter(Boolean).join(' '), kbd: String(i + 1), run: () => go(k) }));
  for (const [k, t] of [['general', 'General'], ['accounts', 'Projects & accounts'], ['roles', 'Roles & models'], ['conn', 'Connectors'], ['auto', 'Automations'], ['phones', 'Phones'], ['ways', 'How you work']]) p.push({ group: 'Pages', icon: 'settings', title: `Settings: ${t}`, keys: `settings ${t} ${k}`, run: () => go(`settings/${k}`) });
  // the terminals are the Mac's
  if (!PHONE_APP) for (const a of acctKeys()) p.push({ group: 'Pages', icon: 'terminal', title: `Terminal: ${acctLabel(a)}`, keys: `terminal shell ${acctLabel(a)} ${a}`, run: () => openTerminal(a) });
  return p;
}
function renderCmdk() {
  const q = $('cmdkIn').value.trim();
  CMDK.items = S ? cmdkItems(q) : [];
  CMDK.sel = Math.min(CMDK.sel, Math.max(0, CMDK.items.length - 1));
  const list = $('cmdkList'), nodes = [];
  let group = null;
  CMDK.items.forEach((it, i) => {
    if (it.group !== group) { group = it.group; nodes.push(el('div', 'cmdk-g', group)); }
    const b = el('button', 'cmdk-it'); b.type = 'button'; b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(i === CMDK.sel)); b.id = 'ck' + i;
    const tx = el('span', 'tx'); tx.append(el('b', null, it.title)); if (it.sub) tx.append(el('small', it.whole ? 'whole' : null, it.sub));
    const r = el('span', 'r'); if (it.right) r.append(it.right); if (it.digit) r.append(el('kbd', null, String(it.digit))); else if (it.kbd) r.append(el('kbd', null, it.kbd));
    const ic = it.proj ? pdot(it.proj) : icon(it.icon || 'right');
    if (it.proj) ic.style.margin = '0 5px';
    b.append(ic, tx, r);
    b.onmousemove = () => { if (CMDK.sel !== i) { CMDK.sel = i; list.querySelectorAll('.cmdk-it').forEach((x, k) => x.setAttribute('aria-selected', String(k === i))); } };
    b.onclick = () => runCmdk(i);
    nodes.push(b);
  });
  if (!nodes.length) nodes.push(empty(q ? `Nothing matches “${q}”. Press ↵ to ask Nova.` : 'Nothing yet.', 'search'));
  list.replaceChildren(...nodes);
  $('cmdkIn').setAttribute('aria-activedescendant', CMDK.items.length ? 'ck' + CMDK.sel : '');
  list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}
function runCmdk(i) {
  const it = CMDK.items[i];
  const q = $('cmdkIn').value.trim();
  closeCmdk();
  if (it) it.run(); else if (q) { openDock(true); $('sayText').value = q; }
}
function cmdkKey(e) {
  if (!CMDK.open) return;
  const n = CMDK.items.length;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCmdk(); }
  else if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) { e.preventDefault(); CMDK.sel = n ? (CMDK.sel + 1) % n : 0; renderCmdk(); }
  else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) { e.preventDefault(); CMDK.sel = n ? (CMDK.sel - 1 + n) % n : 0; renderCmdk(); }
  else if (e.key === 'Enter') { e.preventDefault(); runCmdk(CMDK.sel); }
  else if (/^[1-6]$/.test(e.key) && (e.metaKey || e.ctrlKey || !$('cmdkIn').value)) {
    const i = CMDK.items.findIndex(x => x.digit === Number(e.key));
    if (i >= 0) { e.preventDefault(); runCmdk(i); }
  }
}
