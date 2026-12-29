// Part 12: the newsletter, as a reading layout: the cards on the left (saved, this edition, past editions with a
// search), the card being read on the right, ← and → to step. Read later keeps a card past the next edition.
'use strict';
let NEWS = null, NEWS_ERR = null, newsQ = '', NEWS_SEL = null, newsSearchTimer = null;
const CAT_CLASS = { 'claude-code tip': 'c1', 'skill/plugin/MCP': 'c2', 'tool/library': 'c3', 'agentic engineering': 'c4', 'AI engineering news': 'c5' };
const STAR = '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
async function loadNews() {
  try { NEWS = await api('/api/news' + (newsQ ? `?q=${encodeURIComponent(newsQ)}` : '')); NEWS_ERR = null; }
  catch (e) { NEWS_ERR = /not found/i.test(e.message) ? 'The newsletter turns on when Nova restarts with this version.' : `Couldn't load the newsletter: ${e.message}`; }
}
async function newsAct(id, action) {
  try { await post(`/api/news/${id}/${action}`); } catch (e) { toast('bad', 'Could not', e.message); }
  await loadNews(); drawn.news = null; render(); refresh();
}
const catChip = c => el('span', 'ncat ' + (CAT_CLASS[c.category] || 'c5'), c.category);
const hostOf = url => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };
const readMinutes = c => Math.max(1, Math.round(`${c.summary} ${c.why || ''} ${c.body || ''}`.split(/\s+/).length / 220));
const newsById = id => NEWS && [...NEWS.saved, ...NEWS.current, ...NEWS.archive].find(c => c.id === id);
/** The cards in reading order: saved, this edition, then the past ones. ← and → walk them all, folded or not. */
const newsOrder = () => (NEWS ? [...NEWS.saved, ...NEWS.current, ...NEWS.archive].map(c => c.id) : []);
/** The list's parts that fold, and whether each starts open: what is saved for later and what is past start folded. */
const NEWS_FOLDS = { saved: false, current: true, past: false };
/** The part of the list a card is in: 'saved', 'current' or 'past'. */
const newsPart = id => (!NEWS ? null : NEWS.saved.some(c => c.id === id) ? 'saved' : NEWS.current.some(c => c.id === id) ? 'current' : NEWS.archive.some(c => c.id === id) ? 'past' : null);
/** Whether a part of the list is open: Past editions always is while a search is typed, to show what matches. */
const newsOpen = part => (part === 'past' && !!newsQ) || foldIsOpen('news:' + part, NEWS_FOLDS[part]);
function starButton(c) {
  const b = el('button', 'nstar' + (c.saved ? ' on' : '')); b.type = 'button'; b.append(svgEl(STAR));
  b.title = c.saved ? 'Saved for later: it stays when the next edition comes in, until you mark it read' : 'Read later: keep it when the next edition comes in';
  b.setAttribute('aria-label', c.saved ? 'Saved for later' : 'Read later'); b.setAttribute('aria-pressed', String(!!c.saved));
  b.onclick = e => { e.stopPropagation(); newsAct(c.id, c.saved ? 'unsave' : 'save'); };
  return b;
}
/** Opens a card in the reader. A card in a folded part opens that part, as a press on its header would, and it stays open. */
function newsPick(id) {
  NEWS_SEL = id;
  const part = newsPart(id);
  if (part && !newsOpen(part)) foldSet('news:' + part, true);
  drawn.news = null; render(); $('reader').scrollTop = 0;
}
function stepNews(d) { const o = newsOrder(), i = o.indexOf(NEWS_SEL), next = o[i + d]; if (next != null) newsPick(next); }

function renderNews() {
  const ed = NEWS?.summary?.edition, about = 'What is new in Claude Code and AI engineering';
  // a paused newsletter, as a new Nova's is until the person resumes it, gets no edition at its times
  const paused = NEWS?.summary?.paused ? 'The newsletter is paused: press Run now, or resume it in Automations.' : null;
  // Run now's toast promises cards: a run that fails after it says so here, until the next one
  const failed = NEWS?.summary?.failed ? ` The last run failed: ${NEWS.summary.failed.replaceAll('`', '')}` : '';
  $('newsSub').textContent = (ed ? `This edition: ${zoned(ed.at)} ${zoneCity()} · ${ed.card_count} new card${ed.card_count === 1 ? '' : 's'}. ${paused ?? 'Editions come at 12:00 and 20:00.'}` : !NEWS ? `${about}.` : paused ? `${about}. ${paused}` : `${about}, twice a day: 12:00 and 20:00 ${zoneCity()} time.`) + failed;
  // "Run now" costs a run of the scout, so it is not the loudest button on the page
  if (!$('newsActs').childElementCount) {
    const run = btn('Run now', 'sm', async () => { if (!NEWS?.digestId) return; run.disabled = true; try { await post(`/api/automations/${NEWS.digestId}/run`); toast('live', 'The scout is reading', 'New cards land here in a few minutes.'); } catch (e) { toast('bad', 'Could not start it', e.message); } finally { run.disabled = false; } }, 'play');
    $('newsActs').append(run, btn('Automations', 'ghost sm', () => go('settings/auto'), 'clock'));
  }
  const list = $('newsList'), reader = $('reader');
  if (!list.querySelector('.search-row')) {
    const sr = el('div', 'search-row'), i = el('input', 'input'); i.type = 'search'; i.placeholder = 'Search past editions'; i.setAttribute('aria-label', 'Search past editions');
    i.oninput = () => { clearTimeout(newsSearchTimer); newsSearchTimer = setTimeout(async () => { newsQ = i.value.trim(); await loadNews(); drawn.news = null; render(); }, 300); };
    sr.append(i); list.replaceChildren(sr, el('div'));
  }
  const items = list.lastChild;
  if (NEWS_ERR || !NEWS) { items.replaceChildren(empty(NEWS_ERR || 'Loading the newsletter…', 'news')); reader.replaceChildren(); return; }
  // the reader opens by itself only on a card in sight, never on one folded away
  const inSight = part => (newsOpen(part) ? (part === 'saved' ? NEWS.saved : NEWS.current) : []);
  if (NEWS_SEL == null || !newsById(NEWS_SEL)) NEWS_SEL = wide() || innerWidth >= 1024 ? (inSight('current').find(c => !c.read_at) ?? inSight('saved')[0] ?? inSight('current')[0])?.id ?? null : null;
  // each part folds to its header and stays as the owner left it; folded, it says when a card in it is unread
  const group = (part, title, cards, none, o = {}) => {
    const g = [];
    if (!cards.length && none) g.push(el('div', 'empty', none));
    for (const c of cards) {
      const b = el('button', 'nitem' + (c.read_at ? '' : ' unread')); b.type = 'button'; b.setAttribute('aria-current', String(c.id === NEWS_SEL));
      const nm = el('div', 'nm'); if (!c.read_at) nm.append(el('span', 'udot')); nm.append(catChip(c), el('span', null, [c.source, `${readMinutes(c)} min`].filter(Boolean).join(' · ')));
      b.append(el('div', 'nt', c.title), nm, starButton(c));
      b.onclick = () => newsPick(c.id);
      g.push(b);
    }
    return foldSection('news:' + part, title, cards.length, g, { open: NEWS_FOLDS[part], head: 'grp', sep: ' · ', unread: cards.some(c => !c.read_at), ...o });
  };
  items.replaceChildren(
    ...(NEWS.saved.length ? [group('saved', 'Saved for later', NEWS.saved)] : []),
    group('current', 'This edition', NEWS.current, paused ? 'Nothing new yet.' : `Nothing new yet. Run now, or wait for 12:00 or 20:00 ${zoneCity()} time.`),
    // a search opens the past editions on what matches, and leaves how the owner folded them for after it
    group('past', newsQ ? `Past editions matching “${newsQ}”` : 'Past editions', NEWS.archive, newsQ ? 'Nothing in past editions matches.' : 'Cards move here when a new edition comes in.', newsQ ? { force: true } : {}));
  $('newsLayout').classList.toggle('reading', NEWS_SEL != null);
  const c = newsById(NEWS_SEL);
  if (!c) { reader.replaceChildren(el('div', 'reader-empty', 'Pick a card to read it.')); return; }
  const order = newsOrder(), i = order.indexOf(c.id);
  const ib = (name, label, fn, disabled) => { const b = el('button', 'icon-btn'); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label); b.append(icon(name)); b.onclick = fn; b.disabled = !!disabled; if (disabled) b.style.opacity = '.35'; return b; };
  const bar = el('div', 'reader-bar');
  bar.append(el('span', 'rcount', `${i + 1} of ${order.length}`), ib('left', 'Previous card (←)', () => stepNews(-1), i <= 0), ib('right', 'Next card (→)', () => stepNews(1), i >= order.length - 1), starButton(c));
  if (!(innerWidth >= 1024)) bar.append(ib('x', 'Back to the list (Esc)', () => { NEWS_SEL = null; drawn.news = null; render(); }));
  const doc = el('article', 'reader-doc');
  const top = el('div', 'ntop'); top.append(catChip(c), el('span', null, [c.source, c.published, `${readMinutes(c)} min read`].filter(Boolean).join(' · ')));
  doc.append(top, el('h1', null, c.title));
  const lead = el('p', 'rlead'); lead.append(inline(c.summary)); doc.append(lead);
  if (c.why) { const w = el('div', 'why'); w.append(el('b', null, 'Why it matters to you'), inline(c.why)); doc.append(w); }
  if (c.body) doc.append(rich(c.body));
  if (c.links?.length) {
    const ls = el('div', 'rlinks');
    for (const l of c.links) { const a = link('', l.url); a.append(el('span', null, l.label || hostOf(l.url)), el('small', null, hostOf(l.url)), icon('ext')); ls.append(a); }
    doc.append(el('h2', null, 'Sources'), ls);
  }
  const acts = el('div', 'reader-acts');
  if (!c.read_at) acts.append(btn(c.saved ? 'Done: mark read' : 'Mark read', 'primary sm', async () => { await newsAct(c.id, 'read'); stepNews(1); }, 'check'));
  else acts.append(el('span', 'faint', 'Read'));
  if (i < order.length - 1) acts.append(btn('Next card', 'sm', () => stepNews(1), 'right'));
  doc.append(acts);
  reader.replaceChildren(bar, doc);
}
