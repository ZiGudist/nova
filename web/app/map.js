// Part 11: the Map. Nova, the experts at work on each project's tasks and the agents beside them, and every message
// between them as it moves; pick anyone to read what they said and write to them. A lead from before team mode was cut
// still shows by its old mail, and is read only. The lanes wrap into rows so the drawing fits its card.
'use strict';
/** The dot for an address: Nova, the code, the owner, an agent by its job's account, an old lead by its account. */
function addrClass(addr) {
  if (addr === 'nova') return 'nova';
  if (addr === 'harness') return 'code';
  if (addr === 'ziad') return 'ziad';
  // a project called "nova" has agents of its own (nova/job9/expert, an old lead nova/lead.personal): they come first
  let m = /^([^/]+)\/lead\.(.+)$/.exec(addr); if (m) return acctClass(m[2]);
  m = /^([^/]+)\/job(\d+)\//.exec(addr); if (m && S) { const j = S.jobs.find(x => x.id === Number(m[2])); if (j) return acctClass(j.account); }
  if (addr.startsWith('nova/')) return 'nova';
  return addr.startsWith('remote/') ? 'a3' : 'none';
}
const MAP_WINDOWS = [['hour', 'Last hour', 'in the last hour'], ['day', 'Last 24 hours', 'in the last 24 hours'], ['all', 'All recent', 'in recent mail']];
let mapWin = store.get('nova-map-window') || 'day', mapProject = store.get('nova-map-project') || 'all', mapDone = store.get('nova-map-done') === '1';
if (!MAP_WINDOWS.some(w => w[0] === mapWin)) mapWin = 'day';
// what the side panel shows: a node's id, 'job:<id>' for a team, or 'a|b' for the two at either end of a line
let mapSel = null, mapG = null, mapL = null, mapHover = null, mapSeenMail = 0, mapSeenChat = 0;
const sv = (tag, attrs, parent) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs || {})) if (v != null) e.setAttribute(k, v); if (parent) parent.append(e); return e; };
// what a message is for: someone stuck (a question or a failure), the code reporting on its own, or the work itself
const MAP_FEED = new Set(['pr-watch', 'step-done', 'gate', 'job-done', 'notice']);
const mapFamily = kind => (kind === 'question' || kind === 'failure' ? 'needs' : MAP_FEED.has(kind) ? 'feed' : 'work');
const STEP_SHORT = { ...STEP_WORDS, pending: 'queued', waiting_approval: 'needs your yes', conflict: 'conflict' };
const ROLE_LETTER = { researcher: 'R', builder: 'B', tester: 'T', writer: 'W', operator: 'O', reviewer: 'V', expert: 'E' };
const MAP_HELPERS = { scouts: ["Nova's look-ups", 'research', 'Read-only researchers Nova sent out to look things up, before it did that itself.'], errands: ['Errands', 'connectors', 'Agents that used your connectors for one task, before Nova used them itself.'], automations: ['Automations', 'on a schedule', 'Work Nova does on a schedule, like the newsletter.'], remote: ['Remote', 'off this Mac', 'Work running somewhere other than this Mac.'], other: ['Other', 'unknown', 'Addresses Nova does not recognise.'] };
const mapWindowName = () => MAP_WINDOWS.find(w => w[0] === mapWin)[2];


/** Who is on the map and who has written to whom, from the mail and the chat in the time window. */
function buildMap() {
  const since = mapWin === 'all' ? 0 : Date.now() - (mapWin === 'hour' ? 1 : 24) * 3_600_000;
  const projects = S.projects.filter(p => inScope(mapProject, p.key));
  const shown = new Set(projects.map(p => p.key));
  const nodes = new Map(), edges = new Map(), folded = new Map();
  const add = (id, n) => nodes.get(id) || nodes.set(id, { id, sent: 0, got: 0, unread: 0, edges: [], ...n }).get(id);
  add('ziad', { kind: 'ziad', name: 'You', short: 'You', sub: ownerName() });
  add('nova', { kind: 'nova', addr: 'nova', name: 'Nova', short: 'Nova', sub: S.nova?.thinking ? 'thinking' : 'routing', busy: !!S.nova?.thinking });
  add('harness', { kind: 'harness', name: 'Harness', short: 'Harness', sub: 'checks · PR feed' });
  // a lead from before team mode was cut shows only by its old mail: Nova starts each task's expert itself
  const lead = (id, project, account) => add(id, { kind: 'lead', addr: id, project, account, name: addrName(id), short: `${cut(projLabel(project), 12)} lead`, sub: 'team mode, gone' });
  // a team for every job still going, and for the ones that finished in the window when Finished teams is on
  const teams = S.jobs.filter(j => shown.has(j.project) && (active(j) || (mapDone && j.updated_at >= since)));
  const inTeam = new Set(teams.map(j => j.id));
  const agent = (addr, j, key, s) => add(addr, { kind: 'agent', addr, project: j.project, job: j.id, key, name: addrName(addr), short: cut(key, 13), role: s?.role ?? (key === 'reviewer' ? 'reviewer' : 'agent'), status: s?.status ?? (key === 'reviewer' && j.phase === 'review' && active(j) ? 'running' : 'done'), title: s?.title ?? '' });
  for (const j of teams) for (const s of j.steps) agent(`${j.project}/job${j.id}/${s.key}`, j, s.key, s);
  const nodeOf = addr => {
    let m;
    if (addr === 'ziad' || addr === 'nova' || addr === 'harness') return addr;
    if ((m = /^([^/]+)\/lead\.([^/]+)$/.exec(addr))) return shown.has(m[1]) ? lead(addr, m[1], m[2]).id : null;
    // a git watcher's old mail, from before plain code took over the pull requests: no node to draw it to
    if (/^[^/]+\/watcher$/.test(addr)) return null;
    if ((m = /^([^/]+)\/job(\d+)\/(.+)$/.exec(addr))) {
      if (!shown.has(m[1])) return null;
      const id = Number(m[2]), j = S.jobs.find(x => x.id === id);
      if (j && inTeam.has(id)) return agent(addr, j, m[3], j.steps.find(s => s.key === m[3])).id;
      // finished teams fold into one node per project, so the map doesn't grow with every job ever run
      if (!folded.has(m[1])) folded.set(m[1], new Set());
      folded.get(m[1]).add(id);
      return add(`done:${m[1]}`, { kind: 'done', project: m[1], name: `${projLabel(m[1])}: finished teams`, short: 'Finished' }).id;
    }
    if (mapProject !== 'all') return null;
    const k = addr === 'nova/research' ? 'scouts' : addr.startsWith('nova/errand-') ? 'errands' : addr.startsWith('automation/') ? 'automations' : addr.startsWith('nova/') ? 'nova' : addr.startsWith('remote/') ? 'remote' : 'other';
    return k === 'nova' ? 'nova' : add(k, { kind: 'helper', helper: k, name: MAP_HELPERS[k][0], short: MAP_HELPERS[k][0], sub: MAP_HELPERS[k][1] }).id;
  };
  const link = (a, b, it) => {
    const [x, y] = a < b ? [a, b] : [b, a], key = `${x}|${y}`;
    let e = edges.get(key);
    if (!e) { e = { key, a: x, b: y, n: 0, unread: 0, needsUnread: 0, work: 0, needs: 0, feed: 0, last: 0, items: [] }; edges.set(key, e); nodes.get(x).edges.push(key); nodes.get(y).edges.push(key); }
    e.n++; e[it.family]++; e.items.push(it); e.last = Math.max(e.last, it.at);
    nodes.get(a).sent++; nodes.get(b).got++;
    if (it.unread) { e.unread++; nodes.get(b).unread++; if (it.family === 'needs') e.needsUnread++; }
  };
  // an agent whose job is over never reads its mail again, and nor does a lead from before team mode was cut, so what
  // either missed is nothing to follow up
  const stillReads = addr => { if (addrKind(addr) === 'lead') return false; const m = /^[^/]+\/job(\d+)\//.exec(addr), j = m && S.jobs.find(x => x.id === Number(m[1])); return !m || (!!j && active(j)); };
  for (const m of MAIL || []) {
    if (m.at < since) continue;
    // an expert's news reaches Nova through the harness, and the owner's words through Nova: the line is from who handed it over
    const a = nodeOf(m.handed_by || m.from_addr), b = nodeOf(m.to_addr);
    if (!a || !b || a === b) continue;
    // with one project picked, only the mail that touches it
    if (mapProject !== 'all' && !inScope(mapProject, nodes.get(a).project) && !inScope(mapProject, nodes.get(b).project)) continue;
    link(a, b, { id: m.id, at: m.at, from: a, to: b, family: mapFamily(m.kind), unread: !m.read_at && m.to_addr !== 'ziad' && stillReads(m.to_addr), m });
  }
  // the owner and Nova talk in the chat
  for (const c of S.chat) {
    if (c.at < since || !inScope(mapProject, c.project)) continue;
    if (c.who === 'ziad' || c.who === 'nova') link(c.who, c.who === 'ziad' ? 'nova' : 'ziad', { id: c.id, at: c.at, from: c.who, to: c.who === 'ziad' ? 'nova' : 'ziad', family: 'work', c });
  }
  for (const [p, ids] of folded) Object.assign(nodes.get(`done:${p}`), { jobs: [...ids].sort((a, b) => b - a), sub: `${ids.size} team${ids.size === 1 ? '' : 's'}` });
  return { projects, teams, nodes, edges };
}

/** Where everything sits: you, then Nova and its helpers, then a lane per project with its tasks (and an old lead seen in its mail). */
function layoutMap(G, avail) {
  const R = { ziad: 18, nova: 26, lead: 20, harness: 16, helper: 13, agent: 15, done: 15 };
  const SLOT = 112, CELL = 92, GAP = 26, PAD = 20, Y = { ziad: 36, nova: 150, lane: 272, lead: 376, team: 466 };
  const all = [...G.nodes.values()], pos = new Map(), lanes = [], boxes = [];
  const cols = G.projects.map(p => {
    const order = a => { const i = p.accounts.indexOf(a); return i < 0 ? 99 : i; };
    const leads = all.filter(n => n.kind === 'lead' && n.project === p.key).sort((a, b) => order(a.account) - order(b.account));
    const lix = j => { const i = leads.findIndex(n => n.id === j.lead); return i < 0 ? 99 : i; };
    const teams = G.teams.filter(j => j.project === p.key).sort((a, b) => lix(a) - lix(b) || a.id - b.id).map(j => {
      const members = all.filter(n => n.kind === 'agent' && n.job === j.id), per = Math.min(4, Math.max(1, members.length));
      return { j, members, per, w: Math.max(180, per * CELL + 20), h: 126 + (Math.max(1, Math.ceil(members.length / 4)) - 1) * 84 };
    });
    const done = G.nodes.get(`done:${p.key}`);
    const row = leads.length * SLOT;
    const tw = teams.reduce((s, t) => s + t.w, 0) + Math.max(0, teams.length - 1) * 12 + (done ? 110 : 0);
    return { p, leads, teams, done, row, tw, w: Math.max(row, tw, 220) + 20 };
  });
  const helpers = ['scouts', 'errands', 'automations', 'remote', 'other'].filter(k => G.nodes.has(k));
  // lanes wrap into rows no wider than the card holds at 86%, so the map fits instead of scrolling sideways
  const minW = Math.max(520, 2 * (230 + helpers.length * 112)), maxRow = Math.max(minW, avail || Infinity) - PAD * 2;
  const rows = [];
  for (const c of cols) { const r = rows.at(-1); if (r && r.reduce((s, x) => s + x.w + GAP, 0) + c.w > maxRow) rows.push([c]); else if (r) r.push(c); else rows.push([c]); }
  const rowW = r => r.reduce((s, c) => s + c.w, 0) + Math.max(0, r.length - 1) * GAP;
  const W = Math.max(Math.max(0, ...rows.map(rowW)) + PAD * 2, minW);
  const cx = W / 2;
  pos.set('ziad', { x: cx, y: Y.ziad }); pos.set('nova', { x: cx, y: Y.nova }); pos.set('harness', { x: cx + 180, y: Y.nova });
  helpers.forEach((k, i) => pos.set(k, { x: cx - 165 - i * 112, y: Y.nova }));
  let top = Y.lane, H = Y.lead + 80;
  for (const row of rows) {
    const leadY = top + (Y.lead - Y.lane), teamY = top + (Y.team - Y.lane);
    let x = (W - rowW(row)) / 2, bottom = leadY + 80;
    const mine = [];
    for (const c of row) {
      const left = x + (c.w - c.row) / 2, ln = { p: c.p, x, w: c.w, y: top };
      lanes.push(ln); mine.push(ln);
      c.leads.forEach((n, i) => pos.set(n.id, { x: left + SLOT * (i + .5), y: leadY }));
      let tx = x + (c.w - c.tw) / 2;
      for (const t of c.teams) {
        boxes.push({ ...t, x: tx, y: teamY });
        t.members.forEach((n, i) => {
          const inRow = Math.min(4, t.members.length - Math.floor(i / 4) * 4);
          pos.set(n.id, { x: tx + t.w / 2 + ((i % 4) - (inRow - 1) / 2) * CELL, y: teamY + 38 + Math.floor(i / 4) * 84 });
        });
        bottom = Math.max(bottom, teamY + t.h + 24);
        tx += t.w + 12;
      }
      if (c.done) { pos.set(c.done.id, { x: tx + 55, y: teamY + 38 }); bottom = Math.max(bottom, teamY + 112); }
      x += c.w + GAP;
    }
    for (const ln of mine) ln.h = bottom - top - 14;
    H = bottom; top = bottom + 22;
  }
  for (const [id, p] of pos) p.r = R[G.nodes.get(id)?.kind] ?? 14;
  return { W, H, pos, lanes, boxes, Y };
}

/** A line from p down to q, as cubic Bézier points: straight between neighbours on one row, an arch over anyone between them. */
function mapCurve(p, q, neighbours) {
  if (Math.abs(p.y - q.y) < 24) {
    const dir = Math.sign(q.x - p.x) || 1;
    if (neighbours) {
      const s = { x: p.x + dir * (p.r + 3), y: p.y }, e = { x: q.x - dir * (q.r + 3), y: q.y };
      return [s, { x: s.x + (e.x - s.x) / 3, y: s.y }, { x: s.x + (e.x - s.x) * 2 / 3, y: e.y }, e];
    }
    // kept low enough to pass under a lane's name
    const lift = 24 + Math.min(36, Math.abs(q.x - p.x) * .1);
    const s = { x: p.x + dir * p.r * .55, y: p.y - p.r * .84 }, e = { x: q.x - dir * q.r * .55, y: q.y - q.r * .84 };
    return [s, { x: s.x + dir * 10, y: s.y - lift }, { x: e.x - dir * 10, y: e.y - lift }, e];
  }
  // a line going down leaves from under the name and the line below it, so it never runs through them
  // and turns early, so it crosses over the lanes' tops rather than along them
  const s = { x: p.x, y: p.y + p.r + 34 }, e = { x: q.x, y: q.y - q.r - 3 }, my = s.y + (e.y - s.y) * .32;
  if (e.y - s.y < 230) return [s, { x: s.x, y: my }, { x: e.x, y: my }, e];
  // one that skips a row (you to a lead, Nova to a worker) swings out sideways first, clear of whoever sits under it
  const dx = e.x - s.x || 1;
  return [{ x: s.x + Math.sign(dx) * (p.r + 4), y: p.y + p.r * .6 }, { x: s.x + dx * .6, y: s.y + 10 }, { x: e.x, y: e.y - 90 }, e];
}
const mapAt = (P, t) => { const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t; return { x: a * P[0].x + b * P[1].x + c * P[2].x + d * P[3].x, y: a * P[0].y + b * P[1].y + c * P[2].y + d * P[3].y }; };
const mapD = P => 'M' + P.map((p, i) => `${i === 1 ? 'C' : ''}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
const mapDot = n => (n.kind === 'ziad' ? 'ziad' : n.kind === 'harness' ? 'code' : n.kind === 'agent' ? stepTone(n.status) : n.addr ? addrClass(n.addr) : 'none');
// a lead from before team mode was cut reads no mail any more, so no one writes to it
const mapWritable = n => n.kind === 'nova' || (n.kind === 'agent' && !['done', 'failed', 'cancelled'].includes(n.status) && active(S.jobs.find(j => j.id === n.job) || { status: 'done' }));
function mapAbout(n) {
  if (n.kind === 'ziad') return 'You. Nova and the agents write to you when they need you.';
  if (n.kind === 'nova') return 'Gives each task an expert of its own, answers its questions, and tells you what comes back.';
  if (n.kind === 'harness') return "Nova's own code: it runs the checks and gates, and watches the pull requests, sending a failing one of Nova's back to its expert.";
  if (n.kind === 'lead') return `${projLabel(n.project)}'s lead on the ${S.accounts[n.account] || n.account} account, from before team mode was cut: its old mail, read only.`;
  if (n.kind === 'agent') return `${n.role[0].toUpperCase() + n.role.slice(1)} on job ${n.job}${n.title ? `: ${n.title}` : ''}`;
  if (n.kind === 'done') return 'Teams whose jobs are over. Turn on Finished teams to see each one.';
  return MAP_HELPERS[n.helper]?.[2] ?? '';
}
const mapAria = n => `${n.name}${n.kind === 'agent' ? `, ${n.role}, ${STEP_WORDS[n.status] || n.status}` : n.busy ? ', working' : ''}: ${n.sent + n.got} message${n.sent + n.got === 1 ? '' : 's'}${n.unread ? `, ${n.unread} not read yet` : ''}`;

function mapSig() {
  return [(MAIL || []).map(m => [m.id, m.read_at ? 1 : 0]), S.chat.map(c => c.id), S.jobs.map(j => [j.id, j.status, j.phase, j.steps.map(s => s.status)]), S.nova?.thinking, S.projects, S.accounts,
    mapWin, mapProject, mapDone, mapSel, $('mapCanvas').clientWidth, Math.floor(Date.now() / 60000)];
}
// away from the map, nothing is shown moving: the next look starts from what is there
function mapAway() { mapSeenMail = mapSeenChat = 0; }
const mapChip = (label, on, fn) => { const b = el('button', 'chip', label); b.type = 'button'; b.setAttribute('aria-pressed', String(on)); b.onclick = fn; return b; };

function renderMap() {
  if (!scopeChips().some(([k]) => k === mapProject)) mapProject = 'all';
  $('mapWins').replaceChildren(...MAP_WINDOWS.map(([k, l]) => mapChip(l, mapWin === k, () => { mapWin = k; store.set('nova-map-window', k); render(); })));
  $('mapProjects').replaceChildren(
    ...scopeChips().map(([k, l]) => mapChip(l, mapProject === k, () => { mapProject = k; store.set('nova-map-project', k); render(); })),
    mapChip('Finished teams', mapDone, () => { mapDone = !mapDone; store.set('nova-map-done', mapDone ? '1' : '0'); render(); }));
  const canvas = $('mapCanvas'), svg = $('mapSvg');
  const G = buildMap(), L = layoutMap(G, $('mapCanvas').clientWidth / 0.86);
  mapG = G; mapL = L; mapHover = null;
  const focused = document.activeElement?.closest?.('#mapSvg [data-id], #mapSvg [data-key], #mapSvg [data-job]');
  const refocus = focused && Object.entries(focused.dataset)[0];
  // what was picked may have left the map with a new window or project
  if (mapSel && !(G.edges.has(mapSel) || G.nodes.has(mapSel) || mapJob())) mapSel = null;
  $('mapGrid').classList.toggle('open', !!mapSel);
  $('mapSide').hidden = !mapSel;
  // shrink to fit the card's width
  const fit = Math.min(1, canvas.clientWidth / L.W);
  svg.style.width = Math.round(L.W * fit) + 'px'; svg.style.height = Math.round(L.H * fit) + 'px'; svg.setAttribute('viewBox', `0 0 ${L.W} ${L.H}`);
  svg.classList.remove('focus');
  const back = $('mapBack'), lines = $('mapEdges'), tags = $('mapTags'), dots = $('mapNodes');
  [back, lines, tags, dots].forEach(g => g.replaceChildren());

  for (const ln of L.lanes) {
    sv('rect', { class: 'mlane', x: ln.x, y: ln.y, width: ln.w, height: ln.h, rx: 18 }, back);
    // a lane's name sits on a chip above the lines, so a line into the lane passes under it
    const name = cut([ln.p.label, ln.p.repo || ln.p.base].join(' · ') + (ln.p.paused ? ' · paused' : ''), Math.floor((ln.w - 40) / 7.4)).toUpperCase();
    const t = sv('g', { class: 'mlane-tag', transform: `translate(${ln.x + 12},${ln.y + 10})` }, tags);
    sv('rect', { width: name.length * 7.4 + 18, height: 20, rx: 10 }, t);
    sv('text', { x: 9, y: 13.5 }, t).textContent = name;
  }
  for (const b of L.boxes) {
    const j = b.j, g = sv('g', { class: `mteam${active(j) ? '' : ' over'}${mapSel === 'job:' + j.id ? ' sel' : ''}`, 'data-job': j.id, tabindex: 0, role: 'button', 'aria-label': `Job ${j.id}: ${j.title}, ${stageName(j)}` }, back);
    sv('rect', { class: 'box', x: b.x, y: b.y, width: b.w, height: b.h, rx: 14 }, g);
    sv('text', { class: 't', x: b.x + 14, y: b.y + b.h - 28 }, g).textContent = cut(`Job ${j.id} · ${j.title}`, Math.floor((b.w - 28) / 6.8));
    const working = b.members.filter(n => n.status === 'running').length, stage = stageName(j);
    sv('text', { class: 'ph', x: b.x + 14, y: b.y + b.h - 12 }, g).textContent = j.status === 'done' ? 'done'
      : ['failed', 'cancelled'].includes(j.status) ? `${j.status} at ${stage}`
      : `${stage} stage${working ? ` · ${working} working` : ''}${j.status === 'waiting' ? ' · waiting' : j.phase === 'awaiting-lead' ? ' · waits for Nova' : ''}${b.members.length ? '' : ' · starting its expert'}`;
  }
  const now = Date.now(), placed = [...L.pos.values()];
  const neighbours = (p, q) => !placed.some(o => Math.abs(o.y - p.y) < 2 && o.x > Math.min(p.x, q.x) + 1 && o.x < Math.max(p.x, q.x) - 1);
  for (const e of G.edges.values()) {
    const pa = L.pos.get(e.a), pb = L.pos.get(e.b);
    if (!pa || !pb) continue;
    e.top = pa.y <= pb.y ? e.a : e.b;
    e.P = mapCurve(L.pos.get(e.top), L.pos.get(e.top === e.a ? e.b : e.a), neighbours(pa, pb));
    const fam = e.needsUnread ? 'needs' : e.work >= e.feed ? 'work' : 'feed', age = now - e.last;
    const A = G.nodes.get(e.a), B = G.nodes.get(e.b);
    const g = sv('g', { class: `medge f-${fam}${age < 600_000 ? ' fresh' : age > 3_600_000 ? ' old' : ''}${mapSel === e.key ? ' sel' : ''}`, 'data-key': e.key, tabindex: 0, role: 'button', 'aria-label': `${A.name} and ${B.name}: ${e.n} message${e.n === 1 ? '' : 's'}${e.unread ? `, ${e.unread} not read yet` : ''}` }, lines);
    const d = mapD(e.P);
    sv('path', { class: 'hit', d }, g);
    // thicker for more messages, on a log scale so one busy pair doesn't drown the rest
    sv('path', { class: 'line', d, 'stroke-width': (1.3 + Math.min(3.6, Math.log2(1 + e.n) * .85)).toFixed(1) }, g);
    const mid = mapAt(e.P, .5), label = String(e.n), w = 12 + label.length * 6.4;
    const c = sv('g', { class: 'mcount', transform: `translate(${mid.x.toFixed(1)},${mid.y.toFixed(1)})` }, g);
    sv('rect', { x: -w / 2, y: -8.5, width: w, height: 17, rx: 8.5 }, c);
    sv('text', { y: 3.6 }, c).textContent = label;
    if (e.unread) sv('circle', { class: 'u', cx: w / 2 - 1, cy: -7, r: 3.6 }, c);
  }
  for (const n of G.nodes.values()) {
    const p = L.pos.get(n.id);
    if (!p) continue;
    const moving = n.busy || n.status === 'running';
    const g = sv('g', { class: `mnode k-${n.kind}${n.kind === 'lead' ? ' a-' + acctClass(n.account) : ''}${n.kind === 'agent' ? ' s-' + stepTone(n.status) : ''}${moving ? ' busy' : ''}${mapSel === n.id ? ' sel' : ''}`, transform: `translate(${p.x.toFixed(1)},${p.y.toFixed(1)})`, 'data-id': n.id, tabindex: 0, role: 'button', 'aria-label': mapAria(n) }, dots);
    sv('circle', { class: 'hit', r: p.r + 14 }, g);
    if (moving) sv('circle', { class: 'halo', r: p.r + 5 }, g);
    if (n.kind === 'harness') sv('rect', { class: 'core', x: -p.r, y: -p.r, width: p.r * 2, height: p.r * 2, rx: 7 }, g);
    else sv('circle', { class: 'core', r: p.r }, g);
    mapGlyph(n, g);
    sv('text', { class: 'lbl', y: p.r + 16 }, g).textContent = n.short;
    const sub = n.kind === 'agent' ? STEP_SHORT[n.status] || n.status : n.sub;
    if (sub) sv('text', { class: 'sub', y: p.r + 29 }, g).textContent = cut(sub, 22);
    if (n.unread) {
      const u = sv('g', { class: 'unread', transform: `translate(${(p.r * .74).toFixed(1)},${(-p.r * .74).toFixed(1)})` }, g);
      sv('circle', { r: 8.5 }, u);
      sv('text', { y: 3.4 }, u).textContent = n.unread > 9 ? '9+' : String(n.unread);
    }
  }
  if (refocus) svg.querySelector(`[data-${refocus[0]}="${CSS.escape(refocus[1])}"]`)?.focus({ preventScroll: true });
  // a map wider than its card (once it has finished resizing) starts centred on Nova, and keeps what was picked in sight
  setTimeout(() => {
    if (canvas.scrollWidth <= canvas.clientWidth) return;
    if (canvas.dataset.w !== String(canvas.clientWidth)) { canvas.dataset.w = canvas.clientWidth; canvas.scrollLeft = (canvas.scrollWidth - canvas.clientWidth) / 2; }
    const t = mapSel?.startsWith('job:') ? svg.querySelector(`[data-job="${CSS.escape(mapSel.slice(4))}"]`) : mapSel && svg.querySelector(`[data-id="${CSS.escape(mapSel)}"], [data-key="${CSS.escape(mapSel)}"]`);
    if (!t) return;
    const r = t.getBoundingClientRect(), c = canvas.getBoundingClientRect();
    if (r.left < c.left || r.right > c.right) canvas.scrollLeft += r.left + r.width / 2 - (c.left + c.width / 2);
  }, REDUCED ? 0 : 320);

  canvas.querySelector('.map-empty')?.remove();
  if (!S.projects.length) {
    const m = el('div', 'map-empty'); const b = el('button', 'btn sm', 'Add a project'); b.type = 'button'; b.onclick = () => go('projects');
    m.append(el('span', null, 'No projects yet, so Nova has no experts to talk to.'), b); canvas.append(m);
  }
  const said = [...G.edges.values()].reduce((s, e) => s + e.n, 0), unread = [...G.edges.values()].reduce((s, e) => s + e.unread, 0);
  $('mapSum').textContent = said ? `${said} message${said === 1 ? '' : 's'} ${mapWindowName()}${unread ? ` · ${unread} not read yet` : ''}` : mapWin === 'all' ? 'Nothing said yet' : `Nothing said ${mapWindowName()}`;
  renderMapLegend();
  renderMapSide();
  renderMapList();

  // mail that arrived since the last draw moves along its line, from sender to receiver
  const topMail = (MAIL || []).reduce((x, m) => Math.max(x, m.id), 0), topChat = S.chat.reduce((x, c) => Math.max(x, c.id), 0);
  if (mapSeenMail || mapSeenChat) {
    const fresh = [];
    for (const e of G.edges.values()) for (const it of e.items) if (it.m ? it.id > mapSeenMail : it.id > mapSeenChat) fresh.push([e, it]);
    fresh.sort((x, y) => x[1].at - y[1].at).slice(-12).forEach(([e, it], i) => mapPulse(e, it, i * 200));
  }
  mapSeenMail = Math.max(mapSeenMail, topMail); mapSeenChat = Math.max(mapSeenChat, topChat);
}

function mapGlyph(n, g) {
  const icon = d => sv('path', { class: 'glyph', d }, g);
  if (n.kind === 'ziad') { sv('circle', { class: 'glyph', cy: -4, r: 4 }, g); icon('M-7.5 9c1.2-4.6 3.8-6.6 7.5-6.6s6.3 2 7.5 6.6'); }
  else if (n.kind === 'nova') { icon('M0-11L2-2L11 0L2 2L0 11L-2 2L-11 0L-2-2Z'); for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; sv('circle', { class: 'visor', cx: (Math.cos(a) * 15.5).toFixed(1), cy: (Math.sin(a) * 15.5).toFixed(1), r: 1.3 }, g); } }
  else if (n.kind === 'lead') icon('M-5 8V-8M-5-7h10l-2.6 3.6L5-.2H-5');
  else if (n.kind === 'harness') icon('M-3.5-6l-5 6 5 6M3.5-6l5 6-5 6');
  else if (n.kind === 'done') icon('M-6 0l4 4.2 8-8.4');
  else sv('text', { class: 'gl', y: 4.2 }, g).textContent = n.kind === 'agent' ? ROLE_LETTER[n.role] || '•' : n.short[0];
}

function mapPulse(e, it, delay) {
  const ping = () => { const t = $('mapNodes').querySelector(`[data-id="${CSS.escape(it.to)}"]`); if (!t) return; t.classList.remove('ping'); void t.getBoundingClientRect(); t.classList.add('ping'); };
  if (!e.P) return;
  if (REDUCED) return setTimeout(ping, delay);
  const fwd = it.from === e.top, pts = [];
  for (let i = 0; i <= 40; i++) pts.push(mapAt(e.P, fwd ? i / 40 : 1 - i / 40));
  const d = sv('circle', { class: 'mpulse f-' + it.family, r: 4.5, cx: pts[0].x, cy: pts[0].y, opacity: 0 }, $('mapPulses'));
  const start = performance.now() + delay, dur = 1100;
  const step = now => {
    const t = (now - start) / dur;
    if (t < 0) return requestAnimationFrame(step);
    if (t >= 1) { d.remove(); ping(); return; }
    const k = t < .5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2, f = k * 40, i = Math.min(39, Math.floor(f)), r = f - i;
    d.setAttribute('cx', (pts[i].x + (pts[i + 1].x - pts[i].x) * r).toFixed(1)); d.setAttribute('cy', (pts[i].y + (pts[i + 1].y - pts[i].y) * r).toFixed(1));
    d.setAttribute('opacity', Math.min(1, t * 6, (1 - t) * 6).toFixed(2));
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function renderMapLegend() {
  const item = (mark, text) => { const s = el('span', 'mleg'); s.append(mark, document.createTextNode(text)); return s; };
  const line = cls => el('i', 'ln ' + cls);
  $('mapLegend').replaceChildren(item(dot('ziad'), 'you'), item(dot('nova'), 'Nova'),
    ...Object.entries(S.accounts).map(([k, label]) => item(dot(acctClass(k)), `agent on ${label}`)), item(dot('code'), 'harness'),
    item(dot('w'), 'working'), item(dot('alert'), 'waiting on someone'), item(dot('live'), 'done'), item(dot('bad'), 'stuck'),
    item(line('work'), 'work'), item(line('needs'), 'a question or failure not read yet'), item(line('feed'), 'automatic report'),
    el('span', 'mleg', 'E expert; on an older task, T tester · V reviewer; on an old team from before team mode was cut, B builder · R researcher · W writer · O operator. A thicker line is more messages; a moving light is one on its way.'));
}

// ---- the side panel: what was said, and a way to write back ----
/** Picks what the side panel shows (null closes it), and brings the panel into view when it opened off screen. */
function mapPick(sel) {
  mapSel = sel; render();
  if (!sel) return;
  requestAnimationFrame(() => {
    const s = $('mapSide'), r = s.getBoundingClientRect();
    if (!s.hidden && (r.top > innerHeight - 120 || r.bottom < 60)) s.scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'start' });
  });
}
function mapHead(dotCls, title, sub) {
  const h = el('div', 'card-h mside-h'), t = el('div', 'mside-t');
  t.append(el('h2', null, title)); if (sub) t.append(el('div', 'sub', sub));
  const x = el('button', 'icon-btn'); x.append(icon('x')); x.type = 'button'; x.title = 'Close (Esc)'; x.setAttribute('aria-label', 'Close'); x.onclick = () => mapPick(null);
  h.append(dot(dotCls), t, x);
  return h;
}
function mapItem(it, side) {
  const box = el('div', `mmsg${side ? ' ' + side : ''} f-${it.family}${it.unread ? ' unread' : ''}`);
  const from = it.m ? it.m.handed_by || it.m.from_addr : it.from, to = it.m ? it.m.to_addr : it.to;
  const top = el('div', 'row-top');
  top.append(dot(it.m ? addrClass(from) : from === 'ziad' ? 'ziad' : from === 'nova' ? 'nova' : 'none'), el('span', 'row-who', addrName(from)), el('span', null, '→'), el('span', 'row-who', addrName(to)), el('span', 'row-time', time(it.at)));
  box.append(top);
  if (it.m) {
    const meta = el('div', 'meta');
    meta.append(el('span', 'pill' + (it.family === 'needs' ? ' warn' : ''), it.m.kind));
    if (it.m.job_id) meta.append(el('span', null, 'job ' + it.m.job_id));
    if (it.unread) meta.append(el('span', 'pill warn', 'not read yet'));
    const open = el('button', 'linkbtn', 'Open in Activity'); open.type = 'button';
    open.onclick = () => { actOpen = 'm' + it.m.id; actKind = 'all'; go('activity'); };
    meta.append(open);
    box.append(el('div', 'mmsg-subj', it.m.subject), meta);
  }
  const body = el('p', 'mmsg-body', peopleText(it.m ? it.m.body : plainText(it.c.text)));
  body.title = 'Show all of it'; body.onclick = () => body.classList.toggle('open');
  box.append(body);
  return box;
}
function mapReply(targets, jobId, subject) {
  const f = el('form', 'reply mside-f');
  let to = targets[targets.length - 1];
  const hint = () => (to.kind === 'nova' ? 'Tell Nova…' : `Write to ${to.name} as yourself…`);
  const ta = el('textarea'); ta.setAttribute('aria-label', 'Your message');
  const b = el('button', 'btn sm primary'); b.type = 'submit';
  const label = () => { ta.placeholder = hint(); b.textContent = `Send to ${to.name}`; };
  if (targets.length > 1) {
    const s = el('select'); s.setAttribute('aria-label', 'Write to');
    targets.forEach((t, i) => { const o = el('option', null, `To ${t.name}`); o.value = String(i); s.append(o); });
    s.value = String(targets.length - 1); s.onchange = () => { to = targets[Number(s.value)]; label(); };
    f.append(s);
  }
  label(); f.append(ta, b);
  f.onsubmit = async ev => {
    ev.preventDefault();
    const text = ta.value.trim(); if (!text) return;
    ta.value = '';
    if (to.kind === 'nova') return send(text);
    // an expert hears the owner as its thread's words do: now, or back at work on its task, or in a follow-up task
    const task = to.kind === 'agent' && to.role === 'expert' ? S.jobs.find(j => j.id === to.job)?.objective_id : null;
    if (task) {
      try { const r = await post(`/api/objectives/${task}/say`, { text }); toast('live', 'Sent', r?.told ?? 'Its expert has it.'); refresh(); } catch (err) { ta.value = text; toast('bad', 'Could not send', err.message); }
      return;
    }
    try {
      await api('/api/mail', { method: 'POST', body: JSON.stringify({ to: to.addr, subject: subject || `From ${ownerName()}`, body: text, job_id: to.job ?? jobId ?? undefined }) });
      toast('live', 'Sent', 'It reaches them at their next step.');
      refresh();
    } catch (err) { ta.value = text; toast('bad', 'Could not send', err.message); }
  };
  return f;
}
/** Every pair that talked in the window, latest first: the map as a list, under it. */
function renderMapList() {
  const G = mapG, rows = [...G.edges.values()].sort((a, b) => b.last - a.last).slice(0, 60);
  $('mapListSub').textContent = rows.length ? `${rows.length} pair${rows.length === 1 ? '' : 's'} talking ${mapWindowName()}, latest first` : '';
  $('mapList').replaceChildren(...(rows.length ? rows.map(e => {
    const A = G.nodes.get(e.a), B = G.nodes.get(e.b), last = e.items.reduce((x, y) => (y.at > x.at ? y : x));
    const r = el('button', 'mrow' + (e.unread ? ' unread' : '')); r.type = 'button'; r.setAttribute('aria-selected', String(mapSel === e.key));
    const top = el('div', 'row-top');
    top.append(dot(mapDot(A)), el('span', 'row-who', A.name), el('span', null, '⇄'), dot(mapDot(B)), el('span', 'row-who', B.name), el('span', 'row-time', ago(e.last)));
    const meta = el('div', 'meta');
    meta.append(el('span', 'pill', `${e.n} message${e.n === 1 ? '' : 's'}`));
    if (e.unread) meta.append(el('span', 'pill warn', `${e.unread} not read yet`));
    r.append(top, el('div', 'row-subj', last.m ? last.m.subject : plainText(last.c.text).slice(0, 160)), meta);
    r.onclick = () => mapPick(e.key);
    return r;
  }) : [empty(`Nobody has written to anyone ${mapWin === 'all' ? 'yet' : mapWindowName()}.`)]));
}
function mapPairPanel(e) {
  const G = mapG, A = G.nodes.get(e.a), B = G.nodes.get(e.b), body = el('div', 'mside-b'), list = el('div', 'mthread chrono');
  // oldest first, like a chat: one side on the left, the other on the right
  for (const it of [...e.items].sort((x, y) => x.at - y.at).slice(-60)) list.append(mapItem(it, it.from === e.a ? 'l' : 'r'));
  body.append(list);
  const parts = [mapHead(mapDot(A), `${A.name} ⇄ ${B.name}`, `${e.n} message${e.n === 1 ? '' : 's'} ${mapWindowName()}${e.unread ? ` · ${e.unread} not read yet` : ''}`), body];
  // write to the most specific one of the two you can reach: an agent before Nova
  const rank = { nova: 0, agent: 1 }, can = [A, B].filter(mapWritable).sort((x, y) => rank[x.kind] - rank[y.kind]);
  const lastMail = [...e.items].reverse().find(it => it.m)?.m;
  if (can.length) parts.push(mapReply(can, lastMail?.job_id, lastMail ? `Re: ${lastMail.subject}`.slice(0, 200) : null));
  return parts;
}
function mapTeamPanel(j) {
  const G = mapG, body = el('div', 'mside-b'), acts = el('div', 'chips');
  const o = el('button', 'btn sm', `Open job ${j.id}`); o.type = 'button'; o.onclick = () => openThread(threadKeyOfJob(j.id)); acts.append(o);
  if (j.pr_url?.startsWith('http')) { const a = el('a', 'btn sm', 'Pull request'); a.href = j.pr_url; a.target = '_blank'; a.rel = 'noopener'; acts.append(a); }
  const expert = j.kind === 'expert';
  body.append(acts, el('h4', 'mside-sec', expert ? 'Its expert and checkers' : 'Team'));
  const members = [...G.nodes.values()].filter(n => n.kind === 'agent' && n.job === j.id);
  if (!members.length) body.append(el('p', 'muted mside-hint', expert ? 'Its expert is starting.' : 'No member of this old team is on the map.'));
  for (const n of members) {
    const r = el('button', 'mrow'); r.type = 'button';
    const t = el('div', 'row-top'); t.append(dot(mapDot(n)), el('span', 'row-who', n.key), el('span', null, n.role), el('span', 'row-time', STEP_WORDS[n.status] || n.status));
    r.append(t); if (n.title) r.append(el('div', 'row-subj', n.title));
    r.onclick = () => mapPick(n.id);
    body.append(r);
  }
  const items = [...G.edges.values()].flatMap(e => e.items).filter(it => it.m?.job_id === j.id).sort((a, b) => b.at - a.at).slice(0, 40);
  body.append(el('h4', 'mside-sec', items.length ? 'Latest about this job' : `Nothing said about this job ${mapWindowName()}`));
  const list = el('div', 'mthread'); items.forEach(it => list.append(mapItem(it))); body.append(list);
  // an expert's task is written to through its expert; an old lead's job, from before team mode was cut, is read only
  const to = expert ? members.find(n => n.role === 'expert') : null;
  const parts = [mapHead(expert ? acctClass(j.account) : addrClass(j.lead), `Job ${j.id} · ${j.title}`, `${projLabel(j.project)} · ${expert ? 'an expert\'s task · ' : ''}${j.status === 'done' ? 'done' : stageName(j) + (j.status === 'running' ? '' : ' · ' + j.status)}`), body];
  if (to && mapWritable(to)) parts.push(mapReply([to], j.id, `About job ${j.id}`));
  return parts;
}
function mapNodePanel(n) {
  const G = mapG, body = el('div', 'mside-b'), facts = el('dl', 'facts'), rows = [];
  if (n.kind === 'agent') { const j = S.jobs.find(x => x.id === n.job); rows.push(['Role', n.role], ['Now', STEP_WORDS[n.status] || n.status], ['Job', j ? `${j.id} · ${j.title}` : String(n.job)]); }
  if (n.kind === 'lead') rows.push(['Account', S.accounts[n.account] || n.account], ['Now', 'gone: team mode was cut, so it reads no mail']);
  if (n.kind === 'nova') rows.push(['Now', S.nova?.thinking ? 'thinking' : 'waiting for you']);
  rows.push(['Messages', `${n.sent} sent · ${n.got} received, ${mapWindowName()}`]);
  if (n.unread) rows.push(['Not read yet', `${n.unread} sent to them`]);
  for (const [k, v] of rows) facts.append(el('dt', null, k), el('dd', null, v));
  body.append(facts);
  const acts = el('div', 'chips');
  for (const id of n.kind === 'agent' ? [n.job] : n.kind === 'done' ? n.jobs.slice(0, 8) : []) {
    const j = S.jobs.find(x => x.id === id), b = el('button', 'btn sm', j ? cut(`Job ${id} · ${j.title}`, 40) : `Job ${id}`); b.type = 'button';
    b.onclick = () => openThread(threadKeyOfJob(id)); acts.append(b);
  }
  if (acts.children.length) body.append(acts);
  // who they talk with, busiest first: each opens that conversation
  const pairs = n.edges.map(k => G.edges.get(k)).sort((a, b) => b.n - a.n);
  if (pairs.length) {
    const w = el('div', 'chips mside-with');
    for (const e of pairs) { const o = G.nodes.get(e.a === n.id ? e.b : e.a), c = el('button', 'chip', `${o.name} · ${e.n}`); c.type = 'button'; c.prepend(dot(mapDot(o))); c.onclick = () => mapPick(e.key); w.append(c); }
    body.append(el('h4', 'mside-sec', 'Talks with'), w);
  }
  const items = pairs.flatMap(e => e.items).sort((a, b) => b.at - a.at).slice(0, 40);
  body.append(el('h4', 'mside-sec', items.length ? 'Latest' : `Nothing said ${mapWindowName()}`));
  const list = el('div', 'mthread'); items.forEach(it => list.append(mapItem(it))); body.append(list);
  const parts = [mapHead(mapDot(n), n.name, mapAbout(n)), body];
  if (mapWritable(n)) parts.push(mapReply([n], n.job, n.kind === 'agent' ? `About ${n.key}` : null));
  return parts;
}
const mapJob = () => (mapSel?.startsWith('job:') ? S.jobs.find(j => j.id === Number(mapSel.slice(4))) : null);
function renderMapSide() {
  const side = $('mapSide'), a = document.activeElement;
  if (!mapSel) { side.replaceChildren(); side.dataset.sel = ''; return; }
  // never redraw under a message being written
  if (side.contains(a) && (a.tagName === 'TEXTAREA' ? a.value : a.tagName === 'SELECT')) return;
  const same = side.dataset.sel === String(mapSel), keep = same ? side.querySelector('.mside-b')?.scrollTop : null;
  const job = mapJob();
  const parts = mapG.edges.has(mapSel) ? mapPairPanel(mapG.edges.get(mapSel)) : job ? mapTeamPanel(job) : mapNodePanel(mapG.nodes.get(mapSel));
  side.replaceChildren(...parts);
  side.dataset.sel = String(mapSel);
  const b = side.querySelector('.mside-b');
  if (b && keep != null) b.scrollTop = keep;
  else if (b && side.querySelector('.mthread.chrono')) b.scrollTop = b.scrollHeight;
}

// ---- pointing, clicking and the keyboard on the map ----
function mapTip(t, at) {
  const G = mapG, tip = $('mapTip'), parts = [];
  if (t.dataset.id) {
    const n = G.nodes.get(t.dataset.id); if (!n) return;
    parts.push(el('b', null, String(n.sent + n.got)), document.createTextNode(` message${n.sent + n.got === 1 ? '' : 's'} ${mapWindowName()}`), el('div', 'tip-name', n.name), el('div', 'muted', n.kind === 'agent' ? `${n.role} · ${STEP_WORDS[n.status] || n.status}` : mapAbout(n)));
    if (n.unread) parts.push(el('div', 'tip-warn', `${n.unread} sent to them, not read yet`));
  } else if (t.dataset.key) {
    const e = G.edges.get(t.dataset.key); if (!e) return;
    const A = G.nodes.get(e.a), B = G.nodes.get(e.b), last = e.items.reduce((x, y) => (y.at > x.at ? y : x)), ab = e.items.filter(i => i.from === e.a).length;
    parts.push(el('b', null, String(e.n)), document.createTextNode(` message${e.n === 1 ? '' : 's'} ${mapWindowName()}`), el('div', 'tip-name', `${A.name} ⇄ ${B.name}`), el('div', 'muted', `${ab} from ${A.name}, ${e.n - ab} from ${B.name}`), el('div', 'muted', `Last ${ago(last.at)}: ${cut(last.m ? last.m.subject : plainText(last.c.text), 90)}`));
    if (e.unread) parts.push(el('div', 'tip-warn', `${e.unread} not read yet`));
  } else if (t.dataset.job) {
    const j = S.jobs.find(x => x.id === Number(t.dataset.job)); if (!j) return;
    parts.push(el('div', 'tip-name', `Job ${j.id} · ${j.title}`), el('div', 'muted', `${projLabel(j.project)} · ${j.status === 'done' ? 'done' : stageName(j)}. Pick it for ${j.kind === 'expert' ? 'its expert' : 'the team'} and its mail.`));
  }
  tip.replaceChildren(...parts); tip.hidden = false;
  const c = $('mapCanvas'), x = Math.max(c.scrollLeft + 8, Math.min(at.x + 14, c.scrollLeft + c.clientWidth - tip.offsetWidth - 8));
  tip.style.left = x + 'px';
  tip.style.top = (at.y + 18 + tip.offsetHeight > c.clientHeight ? Math.max(4, at.y - tip.offsetHeight - 12) : at.y + 18) + 'px';
}
function mapLight(t) {
  const svg = $('mapSvg'), G = mapG;
  if (t === mapHover) return;
  mapHover = t;
  svg.querySelectorAll('.hot').forEach(x => x.classList.remove('hot'));
  const ids = new Set(), keys = new Set();
  if (t?.dataset.id && G.nodes.has(t.dataset.id)) { ids.add(t.dataset.id); for (const k of G.nodes.get(t.dataset.id).edges) { const e = G.edges.get(k); keys.add(k); ids.add(e.a); ids.add(e.b); } }
  else if (t?.dataset.key && G.edges.has(t.dataset.key)) { const e = G.edges.get(t.dataset.key); keys.add(e.key); ids.add(e.a); ids.add(e.b); }
  svg.classList.toggle('focus', ids.size > 0);
  svg.querySelectorAll('[data-id]').forEach(x => ids.has(x.dataset.id) && x.classList.add('hot'));
  svg.querySelectorAll('[data-key]').forEach(x => keys.has(x.dataset.key) && x.classList.add('hot'));
}
{
  const svg = $('mapSvg'), canvas = $('mapCanvas');
  const hit = ev => ev.target.closest?.('[data-id], [data-key], [data-job]');
  const at = ev => { const r = canvas.getBoundingClientRect(); return { x: ev.clientX - r.left + canvas.scrollLeft, y: ev.clientY - r.top }; };
  const pick = t => mapPick(t.dataset.id || t.dataset.key || 'job:' + t.dataset.job);
  const quiet = () => { $('mapTip').hidden = true; mapLight(null); };
  svg.addEventListener('pointermove', ev => { const t = hit(ev); if (!t || !mapG) return quiet(); mapLight(t); mapTip(t, at(ev)); });
  svg.addEventListener('pointerleave', quiet);
  svg.addEventListener('click', ev => { const t = hit(ev); if (t) pick(t); else if (mapSel) mapPick(null); });
  svg.addEventListener('keydown', ev => {
    const t = hit(ev);
    if (t && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); pick(t); }
    else if (ev.key === 'Escape' && mapSel) mapPick(null);
  });
  // Esc closes the side panel too, unless it would throw away a message being written
  $('mapSide').addEventListener('keydown', ev => { if (ev.key === 'Escape' && !(ev.target.tagName === 'TEXTAREA' && ev.target.value)) mapPick(null); });
  svg.addEventListener('focusin', ev => {
    const t = hit(ev); if (!t || !mapG) return;
    const r = t.getBoundingClientRect(), c = canvas.getBoundingClientRect();
    mapLight(t); mapTip(t, { x: r.left - c.left + canvas.scrollLeft + r.width / 2, y: r.bottom - c.top });
  });
  svg.addEventListener('focusout', quiet);
  if (window.ResizeObserver) new ResizeObserver(() => { if (page === 'map') render(); }).observe(canvas);
}

