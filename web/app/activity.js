// Part 13: Activity. The agents' mail and Nova's event log in one timeline, filtered by kind, project and words;
// tool calls stay out unless asked for. A message opens in place, and Nova or an agent can be written to from it.
'use strict';
let actKind = 'all', actProject = 'all', actQ = '', actOpen = null, actLimit = 150;
const seenMail = new Set(store.json('nova-seen', []));
const rememberMail = () => store.put('nova-seen', [...seenMail].slice(-4000));
const ACT_KINDS = [['all', 'All'], ['messages', 'Messages'], ['needs', 'Questions & failures'], ['gates', 'Checks & gates'], ['blocked', 'Blocked'], ['errors', 'Errors'], ['settings', 'Settings'], ['tools', 'Tool calls']];
const GATE_EVENTS = new Set(['check', 'flaky', 'review', 'setup', 'job-done', 'job-planned', 'job-failed', 'gate', 'objective']);
const GATE_MAIL = new Set(['step-done', 'gate', 'job-done']);
function actItems() {
  const out = [];
  for (const m of MAIL || []) out.push({ type: 'mail', id: 'm' + m.id, at: m.at, from: m.from_addr, to: m.to_addr, kind: m.kind, subject: m.subject, text: m.body, project: m.project, job: m.job_id, m, needs: m.boxes?.includes('needs') || ['question', 'failure'].includes(m.kind) });
  for (const e of ACT || []) out.push({ type: 'event', id: 'e' + e.id, at: e.at, from: e.agent || 'nova', kind: e.kind, text: e.text, project: e.project ?? null, job: e.job_id, e });
  return out.sort((a, b) => b.at - a.at);
}
function actMatch(it) {
  const k = it.kind;
  if (actKind === 'tools') { if (k !== 'tool') return false; }
  else if (k === 'tool') return false;
  else if (actKind === 'messages' && (it.type !== 'mail' || it.needs)) return false;
  else if (actKind === 'needs' && !(it.type === 'mail' && it.needs)) return false;
  else if (actKind === 'gates' && !(it.type === 'event' ? GATE_EVENTS.has(k) : GATE_MAIL.has(k))) return false;
  else if (actKind === 'blocked' && !['denied', 'waiting'].includes(k)) return false;
  else if (actKind === 'errors' && !(it.type === 'event' && /error|failed|warning/.test(k))) return false;
  else if (actKind === 'settings' && k !== 'settings') return false;
  if (actProject !== 'all' && it.project !== actProject) return false;
  if (actQ && !`${addrName(it.from)} ${it.to ? addrName(it.to) : ''} ${it.from} ${it.to ?? ''} ${it.kind} ${it.subject ?? ''} ${it.text}`.toLowerCase().includes(actQ)) return false;
  return true;
}
function renderActivity() {
  const f = $('actFilters');
  if (!f.childElementCount) {
    const chips = el('div', 'chips'); chips.id = 'actChips';
    const sel = el('select', 'input'); sel.id = 'actProject'; sel.setAttribute('aria-label', 'Project');
    sel.onchange = () => { actProject = sel.value; actLimit = 150; render(); };
    const q = el('input', 'input grow'); q.type = 'search'; q.placeholder = 'Filter by who or what was said'; q.setAttribute('aria-label', 'Filter activity');
    q.oninput = () => { actQ = q.value.trim().toLowerCase(); actLimit = 150; render(); };
    const all = btn('Mark all read', 'ghost sm', () => { for (const m of MAIL || []) seenMail.add(m.id); rememberMail(); drawn.activity = null; render(); }, 'check');
    f.append(chips, sel, q, all);
  }
  once('actFilters', [actKind, projects().map(p => p.key), actProject], () => {
    $('actChips').replaceChildren(...ACT_KINDS.map(([k, l]) => { const b = el('button', 'chip', l); b.type = 'button'; b.setAttribute('aria-pressed', String(k === actKind)); b.onclick = () => { actKind = k; actLimit = 150; render(); }; return b; }));
    $('actProject').replaceChildren(...[['all', 'All projects'], ...projects().map(p => [p.key, p.label])].map(([k, l]) => { const o = el('option', null, l); o.value = k; o.selected = k === actProject; return o; }));
  });
  const box = $('activity');
  if (box.contains(document.activeElement) && typing()) return;
  if (!MAIL && !ACT) { box.replaceChildren(empty('Reading the mail and the log…', 'activity')); return; }
  once('activity', [MAIL?.length && MAIL[0].id, ACT?.length && ACT[0].id, actKind, actProject, actQ, actOpen, actLimit, seenMail.size], () => {
    const items = actItems().filter(actMatch), shown = items.slice(0, actLimit);
    const list = el('div', 'act-list'); let day = null;
    for (const it of shown) {
      const d = dayLabel(it.at); if (d !== day) { day = d; list.append(el('div', 'day', d)); }
      list.append(actRow(it));
      if (actOpen === it.id) list.append(actDetail(it));
    }
    if (!shown.length) list.append(empty(actKind === 'tools' ? 'No tool calls in the recent log.' : 'Nothing here with these filters.', 'activity'));
    const parts = [list];
    if (items.length > shown.length) { const m = el('div', 'act-more'); m.append(btn(`Show ${Math.min(150, items.length - shown.length)} more`, 'sm', () => { actLimit += 150; render(); })); parts.push(m); }
    box.replaceChildren(...parts);
    if (actOpen) box.querySelector('.act-open')?.scrollIntoView({ block: 'nearest' });
  });
}
function actRow(it) {
  const unread = it.type === 'mail' && !seenMail.has(it.m.id);
  const r = el('button', 'act-row' + (unread ? ' unread' : '')); r.type = 'button'; r.setAttribute('aria-expanded', String(actOpen === it.id));
  const kind = addrKind(it.from), role = /^[^/]+\/job(\d+)\/(.+)$/.exec(it.from || '');
  const x = el('div', 'x'), l1 = el('div', 'l1');
  l1.append(el('b', null, addrName(it.from)));
  if (it.to) l1.append(el('span', 'to', `→ ${addrName(it.to)}`));
  const tone = it.needs ? 'needs' : /error|failed/.test(it.kind) ? 'failed' : it.kind === 'denied' ? 'needs' : it.kind === 'job-done' ? 'done' : '';
  l1.append(pill(tone, kindWord(it.kind)));
  if (it.project) { const p = el('span', 'faint'); p.textContent = projLabel(it.project) + (it.job ? ` · job ${it.job}` : ''); l1.append(p); }
  else if (it.job) l1.append(el('span', 'faint', `job ${it.job}`));
  x.append(l1, el('div', 'l2', plainText(it.type === 'mail' ? it.subject : it.text).slice(0, 220)));
  const right = el('div', 'r'); if (unread) right.append(el('span', 'udot'));
  r.append(el('time', null, time(it.at)), whoIcon(kind === 'other' ? 'system' : kind, role ? stepRole(Number(role[1]), role[2]) : null), x, right);
  r.onclick = () => {
    actOpen = actOpen === it.id ? null : it.id;
    if (it.type === 'mail' && !seenMail.has(it.m.id)) { seenMail.add(it.m.id); rememberMail(); }
    render();
  };
  return r;
}
function actDetail(it) {
  const d = el('div', 'act-open');
  const facts = el('div', 'facts');
  if (it.type === 'mail') {
    const m = it.m;
    if (m.subject) d.append(el('b', null, peopleText(m.subject)));
    d.append(Object.assign(rich(m.body), { className: 'rt body' }));
    facts.append(el('span', null, `Sent ${when(m.at)}`), el('span', null, m.read_at ? `read by ${addrName(m.to_addr, true)} ${agoLong(m.read_at)}` : `not read by ${addrName(m.to_addr, true)} yet`));
  } else d.append(Object.assign(rich(it.text, { people: it.kind !== 'tool' }), { className: 'rt body' }));
  if (it.project) facts.append(el('span', null, projLabel(it.project)));
  d.append(facts);
  const acts = el('div', 'chips');
  if (it.job) acts.append(btn('Open its thread', 'sm', () => openThread(threadKeyOfJob(it.job) ?? 'j' + it.job), 'chat'));
  if (acts.childElementCount) d.append(acts);
  if (it.type === 'mail') {
    const m = it.m, target = ['ziad', 'harness'].includes(m.from_addr) ? m.to_addr : m.from_addr, k = addrKind(target);
    // a lead from before team mode was cut reads no mail any more: its old mail is read only
    if (['step', 'nova'].includes(k)) {
      const f = el('form', 'composer'), ta = el('textarea'); ta.rows = 2; ta.placeholder = `Write to ${addrName(target, true)} as yourself…`; ta.setAttribute('aria-label', ta.placeholder);
      const s = el('button', 'btn primary sm', `Send to ${addrName(target, true)}`); s.type = 'submit';
      const bar = el('div', 'bar'); bar.append(el('span', 'hint faint', '⌘↵ send'), s); f.append(ta, bar);
      ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); f.requestSubmit(); } });
      f.onsubmit = async e => {
        e.preventDefault(); if (!ta.value.trim()) return;
        s.disabled = true;
        try { await post('/api/mail', { to: target, subject: ('Re: ' + m.subject).slice(0, 200), body: ta.value, job_id: m.job_id }); ta.value = ''; toast('live', 'Sent', 'It reaches them at their next step.'); refresh(); }
        catch (err) { toast('bad', 'Could not send', err.message); }
        s.disabled = false;
      };
      d.append(f);
    }
  }
  return d;
}
