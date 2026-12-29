// Part 10: projects. One card per project: its repository and branch, its accounts and the experts at work on its tasks,
// and its open threads and pull requests; Active/Paused takes effect at
// once, as before. Adding a project picks one of the owner's GitHub repositories (gh reads them as the owner) and finds or makes
// their clone.
'use strict';
let projFocus = null, projAddOpen = false;
/** Shows or hides the add-a-project card; it reads GitHub only once it opens. */
function toggleProjectAdd(on = !projAddOpen) {
  projAddOpen = on;
  if (on) { renderProjectAdd(); $('projAdd').hidden = false; requestAnimationFrame(() => $('projAdd').scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'start' })); }
  else $('projAdd').hidden = true;
  $('projAddBtn').setAttribute('aria-pressed', String(on));
}
/**
 * Auto mode's switch on a project's card: Off by default. On shows its warning first (merges into the base branch then
 * happen without the owner, and CI on that branch may publish or deploy); Off takes effect at once.
 */
function autoSwitch(p) {
  const seg = el('div', 'seg auto-switch'); seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', `Auto mode for ${p.label}`);
  seg.title = 'Auto mode: plain code merges Nova\'s own pull requests by itself once a strict gate passes';
  seg.append(el('span', 'faint', 'Auto merge'));
  for (const [on, label] of [[false, 'Off'], [true, 'On']]) {
    const b = el('button', null, label); b.type = 'button'; b.setAttribute('aria-pressed', String(!!p.auto === on));
    b.onclick = async () => {
      if (!!p.auto === on) return;
      if (on && !(await askFirst({
        title: `Turn on auto mode for ${p.label}?`,
        text: `Nova's own pull requests on ${p.label} then merge into ${p.base} by themselves, each once a strict gate passes: your required checks, the critic, every "done when" point, GitHub's checks and review, and a wait in which you can say "cancel merge" and its number.`,
        warn: `Merges into ${p.base} then happen without you.`,
        items: [`CI on ${p.base} may publish or deploy what merges.`, 'Deploys, releases, spending, secrets and other people\'s pull requests stay yours.', `Say "auto off ${p.key}" or press Off to stop it at once.`],
        yes: 'Turn it on', no: 'Keep it off',
      }))) return;
      try { await post(`/api/projects/${p.key}/auto`, { auto: on }); toast(on ? 'live' : 'none', `Auto mode is ${on ? 'on' : 'off'} for ${p.label}`, on ? `Nova's own pull requests merge into ${p.base} by themselves once its gate passes.` : 'You merge every pull request there.'); }
      catch (e) { toast('bad', 'Auto mode stays as it was', e.message); }
      refresh();
    };
    seg.append(b);
  }
  return seg;
}
function renderProjects() {
  const cards = boardCards();
  $('projects').replaceChildren(...projects().map(p => {
    const c = el('article', 'card proj' + (p.paused ? ' paused' : '')); c.dataset.key = p.key;
    const h = el('div', 'card-h'), t = el('h2'); t.append(pdot(p.key), document.createTextNode(p.label)); h.append(t);
    // paused: Nova proposes and starts nothing here and stops reading its pull requests; running jobs finish
    const seg = el('div', 'seg'); seg.style.marginLeft = 'auto';
    for (const [paused, label] of [[false, 'Active'], [true, 'Paused']]) {
      const b = el('button', null, label); b.type = 'button'; b.setAttribute('aria-pressed', String(!!p.paused === paused));
      b.onclick = async () => { if (!!p.paused === paused) return; try { await post(`/api/projects/${p.key}/pause`, { paused }); toast(paused ? 'none' : 'live', `${p.label} ${paused ? 'paused' : 'resumed'}`, paused ? 'Nova takes no new work there and stops watching its pull requests. Jobs already running finish.' : 'Nova can work on it again.'); } catch (e) { toast('bad', 'Could not change it', e.message); } refresh(); };
      seg.append(b);
    }
    h.append(seg, autoSwitch(p)); c.append(h);
    const b = el('div', 'card-b');
    if (p.repo) b.append(link(`github.com/${p.repo} · ${p.base}`, `https://github.com/${p.repo}/tree/${p.base.split('/').map(encodeURIComponent).join('/')}`, 'repo'));
    else b.append(el('span', 'repo', `branch ${p.base} · no GitHub repository set`));
    const mine = cards.filter(x => x.project === p.key);
    const pr = (S.pulls || []).find(x => x.project === p.key);
    const st = el('div', 'stats');
    const stat = (n, label, fn, att, tip) => { const s = el(fn ? 'button' : 'div'); if (fn) { s.type = 'button'; s.onclick = fn; } if (tip) s.title = tip; s.append(el('b', att ? 'att' : null, String(n)), el('span', null, label)); st.append(s); };
    const showBoard = () => { boardProject = p.key; store.set('nova-board-project', p.key); drawn.board = null; go('board'); };
    stat(mine.filter(x => x.bucket === 'working' || (x.bucket === 'needs-you' && x.needsYou?.kind !== 'start')).length, 'working', showBoard);
    stat(needsYou().filter(n => n.project === p.key).length, 'need you', goNeeds);
    stat(pr?.ours ?? 0, 'open PRs', () => go('pulls'), !!pr?.attention, pr?.attention ? `${pr.attention} of them fail, conflict or fell behind` : null);
    stat(mine.filter(x => x.bucket === 'done' && x.lastAt >= dayStart()).length, 'done today', showBoard);
    b.append(st);
    // each task gets an expert of its own, on whichever of the project's accounts has the most room
    const leads = el('div', 'leads');
    leads.append(el('div', 'caps', 'Experts, one per task'));
    for (const a of p.accounts) {
      const u = S.usage.find(x => x.account === a);
      const l = el('div', 'lead'); l.append(dot(acctClass(a)), el('span', null, `${acctLabel(a)} account`));
      const out = u?.status === 'signed-out' || u?.status === 'no-key';
      l.append(el('span', 'st' + (out ? ' bad' : ''), u?.status === 'no-key' ? 'no API key yet' : u?.auth === 'apiKey' ? 'API key' : out ? 'not signed in' : `wk ${pct(u?.sevenDay)}`));
      leads.append(l);
    }
    const going = S.jobs.filter(j => j.project === p.key && j.kind === 'expert' && active(j)).length;
    const l = el('div', 'lead'); l.append(icon('r-expert', 'ic sm'), el('span', null, going ? `${going} at work now` : 'None at work now'));
    leads.append(l);
    b.append(leads);
    const foot = el('div', 'foot');
    foot.append(btn('Settings', 'sm', () => { projOpen = p.key; go('settings/accounts'); }, 'settings'), btn('Board', 'ghost sm', showBoard), btn('Pull requests', 'ghost sm', () => go('pulls')), btn('Map', 'ghost sm', () => { mapProject = p.key; store.set('nova-map-project', p.key); go('map'); }));
    b.append(foot); c.append(b);
    return c;
  }));
  if (!projects().length) $('projects').replaceChildren(empty('No projects yet. Add one of your GitHub repositories below.', 'folder', 'box'));
  if (projFocus) {
    const card = $('projects').querySelector(`[data-key="${CSS.escape(projFocus)}"]`); projFocus = null;
    if (card) { card.scrollIntoView({ block: 'center', behavior: REDUCED ? 'auto' : 'smooth' }); card.style.borderColor = 'var(--accent)'; setTimeout(() => (card.style.borderColor = ''), 1600); }
  }
}

// Adding a project: pick one of your GitHub repositories (gh reads them as you), or type owner/name. Nova finds your
// clone next to your other projects, or clones it for you. Built once, outside the live-redrawn cards.
let projAddBuilt = false, ghPoll = null;
function renderProjectAdd() {
  if (projAddBuilt || !S) return; projAddBuilt = true; clearInterval(ghPoll);
  const card = el('div', 'card'); const h = el('div', 'card-h'); h.append(el('h2', null, 'Add a project'), el('span', 'sub', 'Pick one of your GitHub repositories. Nova can work on it once it is added; pause it any time.'));
  const b = el('div', 'card-b form');
  const auth = el('div', 'ghstat');
  const search = el('input', 'input'); search.type = 'search'; search.placeholder = 'Search your repositories'; Object.assign(search, { spellcheck: false, autocomplete: 'off' }); search.setAttribute('aria-label', 'Search your GitHub repositories');
  const list = el('div', 'repolist'); list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', 'Your GitHub repositories');
  const typeBtn = el('button', 'linkbtn', 'Or type owner/name'); typeBtn.type = 'button';
  const picker = el('div', 'form'); picker.append(search, list, typeBtn);
  // what is filled in once a repository is chosen
  const details = el('div', 'form'); details.hidden = true;
  const chosenLine = el('div', 'ghstat'); const branchBox = el('div', 'field'); const typedBox = el('div', 'form');
  const name = el('input', 'input'); name.placeholder = 'short name, e.g. my-app';
  const label = el('input', 'input'); label.placeholder = 'shown as (optional)';
  const folder = el('input', 'input'); folder.placeholder = '~/code/…'; folder.style.fontFamily = 'var(--mono)';
  const folderHint = el('small'); const folderField = field('Repository folder', folder); folderField.append(folderHint);
  const typed = {}; name.oninput = () => (typed.name = true); folder.oninput = () => { typed.folder = true; drawClone(); };
  const parent = S.projects[0]?.path?.replace(/\/[^/]+\/?$/, '') || '';
  const picked = new Set([S.novaAccount]);
  const accts = el('div', 'chips');
  const drawAccts = () => accts.replaceChildren(...Object.entries(S.accounts).map(([k, l]) => { const c = el('button', 'chip', l); c.type = 'button'; c.setAttribute('aria-pressed', String(picked.has(k))); c.onclick = () => { picked.has(k) ? picked.delete(k) : picked.add(k); if (!picked.size) picked.add(k); drawAccts(); }; return c; }));
  drawAccts();
  const clone = el('input'); clone.type = 'checkbox'; clone.checked = true;
  const cloneRow = el('label', 'chk'); cloneRow.append(clone, el('span', null, "Clone it from GitHub into that folder if it isn't there yet"));
  let repos = null, chosen = null, mode = 'pick', sel = 0, shown = [], loggedIn = false, branchOf = () => 'main';
  const np = { repo: '', base: 'main' };

  // ---- signed in or not: gh's browser sign-in shows its one-time code and link here, and Nova never sees a token ----
  function drawAuth(a) {
    loggedIn = !!a.loggedIn;
    if (a.loggedIn) {
      const again = el('button', 'btn sm', 'Read again'); again.type = 'button'; again.onclick = () => loadRepos(true);
      auth.replaceChildren(pill('ok', `GitHub: ${a.login}`), el('span', null, repos ? `${repos.repos.length} repositories, read ${agoLong(repos.at)}` : 'Nova reads your repositories through the GitHub CLI, as you.'), again);
      return;
    }
    if (a.flow && !a.flow.done) return drawFlow(a.flow);
    const go = el('button', 'btn sm primary', 'Log in to GitHub'); go.type = 'button';
    go.onclick = async () => { go.disabled = true; try { await api('/api/github/login', { method: 'POST' }); watchLogin(); } catch (e) { toast('bad', 'Could not start the sign-in', e.message); go.disabled = false; } };
    auth.replaceChildren(pill('warn', a.error || "GitHub isn't signed in on this Mac"), ...(a.error && /not installed/.test(a.error) ? [] : [go]), el('span', null, 'Nova reads your repositories through the GitHub CLI, as you. It never sees your password or token.'));
    list.replaceChildren(el('p', 'muted repohint', 'Log in to pick from your repositories, or type owner/name below.'));
    search.hidden = true;
  }
  function drawFlow(f) {
    const code = el('code', 'devcode', f.code || '····-····');
    const copy = el('button', 'btn sm', 'Copy code'); copy.type = 'button'; copy.disabled = !f.code;
    copy.onclick = () => navigator.clipboard.writeText(f.code).then(() => toast('live', 'Copied', 'Paste it on the GitHub page.'), () => toast('alert', 'Could not copy', 'Type the code instead.'));
    const open = el('a', 'btn sm primary', 'Open github.com/login/device'); open.href = f.url || 'https://github.com/login/device'; open.target = '_blank'; open.rel = 'noopener';
    const stop = el('button', 'btn sm', 'Cancel'); stop.type = 'button'; stop.onclick = async () => { clearInterval(ghPoll); await api('/api/github/login', { method: 'DELETE' }).catch(() => {}); drawAuth(await api('/api/github/auth').catch(() => ({ loggedIn: false }))); };
    auth.replaceChildren(el('span', null, 'Enter this one-time code on GitHub:'), code, copy, open, el('span', null, 'Waiting for you to approve it there…'), stop);
  }
  function watchLogin() {
    clearInterval(ghPoll);
    const tick = async () => {
      const a = await api('/api/github/auth').catch(() => null); if (!a) return;
      if (a.loggedIn) { clearInterval(ghPoll); toast('live', `Signed in to GitHub as ${a.login}`, 'Reading your repositories.'); drawAuth(a); loadRepos(true); }
      else if (a.flow && !a.flow.done) drawFlow(a.flow);
      else { clearInterval(ghPoll); drawAuth(a); if (a.flow?.failed && a.flow.failed !== 'cancelled') toast('bad', 'GitHub sign-in stopped', a.flow.failed); }
    };
    tick(); ghPoll = setInterval(tick, 2500);
  }

  // ---- the list: most recently pushed first, narrowed as you type ----
  async function loadRepos(refresh = false) {
    list.replaceChildren(el('p', 'muted repohint', 'Reading your repositories from GitHub…'));
    search.hidden = false;
    try { repos = await api('/api/github/repos' + (refresh ? '?refresh=1' : '')); drawList(); drawAuth({ loggedIn: true, login: repos.login }); }
    catch (e) { list.replaceChildren(pill('bad', e.message)); }
  }
  function drawList() {
    if (!repos) return;
    const q = search.value.trim();
    shown = repos.repos.map(r => { const n = fuzzy(q, r.repo); const d = n < 0 ? fuzzy(q, r.description) : -1; return [n >= 0 ? n : d >= 0 ? d / 4 : -1, r]; }).filter(([n]) => n >= 0).sort((x, y) => y[0] - x[0]).slice(0, 60).map(([, r]) => r);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.replaceChildren(...(shown.length ? shown.map((r, i) => repoRow(r, i)) : [el('p', 'muted repohint', `None of your ${repos.repos.length} repositories matches “${q}”.`)]));
  }
  function repoRow(r, i) {
    const row = el('button', 'repo-row'); row.type = 'button'; row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(i === sel));
    const [owner, nm] = r.repo.split('/'); const n = el('span', 'nm'); n.append(document.createTextNode(owner + '/'), el('b', null, nm));
    const tags = el('span', 'tags');
    if (r.project) tags.append(pill('info', `in Nova as ${projLabel(r.project)}`)); else if (r.checkout) tags.append(pill('ok', 'cloned here'));
    if (!r.canPush) tags.append(pill('warn', 'read-only'));
    tags.append(pill('', r.private ? 'private' : 'public'), el('span', 'when', r.pushedAt ? agoLong(r.pushedAt) : ''));
    row.append(n, tags); if (r.description) row.append(el('span', 'ds', r.description));
    row.onclick = () => choose(r);
    return row;
  }
  search.oninput = () => { sel = 0; drawList(); };
  search.onkeydown = e => {
    if (!shown.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length; drawList(); list.children[sel]?.scrollIntoView({ block: 'nearest' }); }
    if (e.key === 'Enter') { e.preventDefault(); choose(shown[sel]); }
  };

  // ---- one repository chosen: its branch, and where it lives on this Mac ----
  function fillFrom(repo, checkout) {
    const short = repo.split('/')[1].replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 40);
    if (!typed.name) name.value = short;
    if (!typed.folder) folder.value = checkout?.path || (parent ? `${parent}/${short}` : '');
    drawClone();
  }
  function drawClone() {
    const own = chosen?.checkout && folder.value.trim() === chosen.checkout.path;
    cloneRow.hidden = !!own; if (own) clone.checked = false; else if (!typed.cloneOff) clone.checked = true;
    folderHint.textContent = own ? `Your clone of it, found through its remote ${chosen.checkout.remote}. Nova never edits it; jobs work in their own copies.` : mode === 'pick' ? 'No clone of it was found next to your projects. Nova clones it here unless the folder already holds it.' : 'Your checkout of it. Nova never edits it; jobs work in their own copies.';
  }
  clone.onchange = () => (typed.cloneOff = !clone.checked);
  async function choose(r) {
    chosen = r; mode = 'pick'; picker.hidden = true; details.hidden = false; typedBox.replaceChildren(); typedBox.hidden = true;
    const link = el('a', 'pill ok', `github.com/${r.repo}`); link.href = `https://github.com/${r.repo}`; link.target = '_blank'; link.rel = 'noopener';
    const other = el('button', 'btn sm', 'Choose another'); other.type = 'button'; other.onclick = () => { chosen = null; details.hidden = true; picker.hidden = false; search.focus(); };
    chosenLine.replaceChildren(link, pill('', r.private ? 'private' : 'public'), r.canPush ? pill('ok', 'you can push') : pill('warn', "read-only for you: Nova can't push here"), ...(r.project ? [pill('info', `already in Nova as ${projLabel(r.project)}`)] : []), other);
    chosenLine.hidden = false;
    fillFrom(r.repo, r.checkout);
    // the default branch is filled in at once; the list offers the most recently changed, and typing searches all of them on GitHub
    const bIn = el('input', 'input'); bIn.value = r.defaultBranch || 'main'; bIn.style.fontFamily = 'var(--mono)'; Object.assign(bIn, { spellcheck: false, autocomplete: 'off' });
    const dl = el('datalist'); dl.id = 'br-' + Math.random().toString(36).slice(2); bIn.setAttribute('list', dl.id);
    const bHint = el('small', null, 'Jobs start from it and their pull requests go back into it. Reading its branches…');
    const offer = names => dl.replaceChildren(...names.map(n => { const o = el('option'); o.value = n; return o; }));
    branchOf = () => bIn.value.trim();
    branchBox.replaceChildren(el('span', null, 'Branch'), bIn, dl, bHint);
    let recent = [], total = 0, t;
    bIn.oninput = () => { clearTimeout(t); t = setTimeout(async () => {
      const want = bIn.value.trim(); if (!want) return offer(recent);
      const m = await api(`/api/github/branches?repo=${encodeURIComponent(r.repo)}&q=${encodeURIComponent(want)}`).catch(e => ({ error: e.message }));
      if (chosen !== r || bIn.value.trim() !== want) return;
      if (m.error) return (bHint.textContent = m.error);
      offer(m.branches);
      bHint.textContent = m.exact ? `${want} is on GitHub. Jobs start from it and their pull requests go back into it.` : m.branches.length ? `No branch is called exactly ${want}; pick one of the ${m.branches.length} that match.` : `${r.repo} has no branch matching ${want}.`;
    }, 300); };
    try {
      const br = await api(`/api/github/branches?repo=${encodeURIComponent(r.repo)}`);
      if (chosen !== r) return;
      recent = br.branches; total = br.total; offer(recent);
      if (bIn.value.trim() === (r.defaultBranch || 'main')) bHint.textContent = `Jobs start from it and their pull requests go back into it. ${total} branch${total === 1 ? '' : 'es'}: the list shows the default and the most recently changed; type to find any other.`;
    } catch (e) { if (chosen === r) bHint.textContent = `Couldn't read its branches: ${e.message}`; }
  }
  typeBtn.onclick = () => {
    chosen = null; mode = 'typed'; picker.hidden = true; details.hidden = false; chosenLine.hidden = true;
    const gh = repoFields(np, null, info => { if (!typed.base && info.defaultBranch && np.base !== info.defaultBranch) { np.base = gh.base.value = info.defaultBranch; gh.check(); } }, false);
    gh.repo.placeholder = 'owner/name, or paste its link';
    gh.repo.addEventListener('input', () => { if (GITHUB_RE.test(np.repo || '')) fillFrom(np.repo, null); });
    gh.base.addEventListener('input', () => (typed.base = true));
    branchOf = () => np.base;
    const back = el('button', 'linkbtn', loggedIn ? 'Pick from your repositories instead' : 'Back'); back.type = 'button';
    back.onclick = () => { details.hidden = true; picker.hidden = false; typedBox.hidden = true; };
    typedBox.replaceChildren(field('GitHub repository', gh.repo), field('Branch', gh.base, 'Jobs start here; pull requests go here.'), gh.box, gh.list, back); typedBox.hidden = false;
    branchBox.replaceChildren(); drawClone(); gh.repo.focus();
  };

  const btn = el('button', 'btn primary', 'Add project');
  btn.onclick = async () => {
    const repo = mode === 'pick' ? chosen?.repo : slugOf(np.repo), base = branchOf();
    if (!base) return toast('alert', 'Pick a branch', 'Jobs start from it and their pull requests go back into it.');
    btn.disabled = true; btn.textContent = clone.checked && repo ? 'Adding (cloning if needed)…' : 'Adding…';
    try {
      const r = await api('/api/projects', { method: 'POST', body: JSON.stringify({ key: name.value.trim(), label: label.value.trim(), repo, base, path: folder.value.trim(), accounts: [...picked], clone: clone.checked }) });
      toast('live', `${name.value.trim()} added`, [r.cloned ? 'Cloned from GitHub.' : '', ...(r.warnings || [])].filter(Boolean).join(' ') || 'Nova can work on it now.');
      projAddBuilt = false; $('projAdd').replaceChildren(); renderProjectAdd(); refresh();
    } catch (e) { toast('bad', 'Not added', e.message); }
    btn.disabled = false; btn.textContent = 'Add project';
  };
  const r1 = el('div', 'field-row'); r1.append(branchBox, field('Name', name), field('Shown as', label));
  details.append(chosenLine, typedBox, r1, folderField, cloneRow, field('Accounts', accts, 'Each task goes to the one of these accounts with the most room.'), btn);
  b.append(auth, picker, details);
  card.append(h, b); $('projAdd').replaceChildren(card); $('projAdd').hidden = !projAddOpen;
  api('/api/github/auth').then(a => { drawAuth(a); if (a.flow && !a.flow.done) watchLogin(); else if (a.loggedIn) loadRepos(); }, e => drawAuth({ loggedIn: false, error: e.message }));
}
