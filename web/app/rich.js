// Part 2: words as the owner reads them. A small markdown: paragraphs, **bold**, *italic*, ~~struck~~, `inline code`, fenced
// code with Copy, lists (nested, with ☐ and ☑ task marks), quotes, headings sized by level, pipe tables, [links](…),
// <links> and bare links, and backslash escapes. It builds DOM nodes, never HTML strings, so nothing in a message can
// run in the page, and nothing in one makes the page fetch: an image is drawn as a link to it. Internal addresses in the
// prose come out as people. richStream() draws a reply that is still being written, the same way.
// The phone loads this same file (src/phone.ts serves it as /rich.js), so the renderer needs nothing from core.js:
// where core.js is there too, as on the dashboard, addresses in the prose are said as people.
'use strict';
const ITEM = /^(\s*)([-*•]|\d{1,3}[.)])\s+(.*)$/;
const HEAD = /^[ \t]{0,3}(#{1,6})[ \t]+(?=\S)/;
const QUOTE = /^\s{0,3}>/;
// quotes nest this deep; a deeper ">" shows as written, so no message can run the page out of stack
const RT_QUOTES = 12;
const indentOf = l => /^\s*/.exec(l)[0].replace(/\t/g, '  ').length;
const rtEl = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/** `text` as a block of rich text. opts.people = false keeps addresses as they are (code, logs). A message the
 *  renderer can't draw is shown as written, so no one message can stop a page drawing the rest. */
function rich(text, opts = {}) {
  const box = rtEl('div', 'rt' + (opts.cls ? ' ' + opts.cls : ''));
  const s = String(text ?? '').replace(/\r\n?/g, '\n');
  try { richBlocks(s.split('\n'), opts, box); }
  catch (e) {
    globalThis.console?.error?.('rich(): a message drawn as written', e);
    box.replaceChildren(rtEl('p', null, s));
  }
  return box;
}
/** The blocks of `lines`, each appended to `into` as it is made: a message may have hundreds of thousands of them, more
 *  than an engine takes as one call's arguments. */
function richBlocks(lines, opts, into, quotes = 0) {
  let i = 0;
  const quote = l => quotes < RT_QUOTES && QUOTE.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (fenceOpen(line)) { const [cb, j] = fenceBlock(lines, i); into.append(cb); i = j; continue; }
    if (ITEM.test(line)) { const [list, j] = listBlock(lines, i, opts); into.append(list); i = j; continue; }
    let m, t;
    // #, ## and ### are a step larger than the words, smallest last; #### and below are a bold line
    if ((m = HEAD.exec(line))) { const n = m[1].length, h = rtEl('p', n <= 3 ? 'h h' + n : 'h'); h.append(inline(headingText(line.slice(m[0].length)), opts)); into.append(h); i++; continue; }
    if (quote(line)) {
      const q = []; while (i < lines.length && QUOTE.test(lines[i])) q.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
      const bq = rtEl('blockquote'); richBlocks(q, opts, bq, quotes + 1); into.append(bq); continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { into.append(rtEl('hr')); i++; continue; }
    if ((t = rtTableAt(lines, i))) { const [tb, j] = rtTable(lines, i, t, opts); into.append(tb); i = j; continue; }
    // a paragraph: this line, whatever it is, then the lines that start nothing else (a table may follow it straight on)
    const para = [lines[i++].trim()];
    while (i < lines.length && lines[i].trim() && !fenceOpen(lines[i]) && !ITEM.test(lines[i]) && !HEAD.test(lines[i]) && !quote(lines[i]) && !rtTableAt(lines, i)) para.push(lines[i++].trim());
    const p = rtEl('p'); p.append(inline(para.join('\n'), opts)); into.append(p);
  }
}

// ---------- fenced code ----------
/** A fence's opening line, or null. A backtick fence has no backtick after it, so ```ls``` on its own line is inline code. */
function fenceOpen(line) {
  const m = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m || (m[2][0] === '`' && m[3].includes('`'))) return null;
  // the language is the first word: "```bash title=x" is bash
  return { indent: m[1].length, mark: m[2], lang: m[3].trim().split(/\s+/)[0].slice(0, 32) };
}
/** Closed by a line of the same mark, at least as long, with nothing after it. */
function fenceCloses(line, f) {
  const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1][0] === f.mark[0] && m[1].length >= f.mark.length;
}
// a fence indented inside a list takes that indent off its lines, so the code copies as it is meant to run
const dedent = (line, n) => { let i = 0; while (i < n && (line[i] === ' ' || line[i] === '\t')) i++; return line.slice(i); };
// a list item's content indent is in columns, as its marker is no blank: a tab reaches the next multiple of 4
const rtTabStop = (col, ch) => (ch === '\t' ? col + 4 - (col % 4) : col + 1);
const rtWidth = s => [...s].reduce(rtTabStop, 0);
/** Up to n columns of blanks off a line, never more than it has; a tab that reaches past n goes whole. */
const dedentColumns = (line, n) => { let i = 0, col = 0; while (col < n && (line[i] === ' ' || line[i] === '\t')) col = rtTabStop(col, line[i++]); return line.slice(i); };
/** The code block a fence opens on line i, and the line after it. A fence on a list item's own line ("1. ```bash")
 *  comes as f, with how to take the item's indent off each code line. */
function fenceBlock(lines, i, f = fenceOpen(lines[i]), unindent = l => dedent(l, f.indent)) {
  const code = [];
  let closed = false;
  for (i++; i < lines.length; i++) {
    if (fenceCloses(lines[i], f)) { closed = true; i++; break; }
    code.push(unindent(lines[i]));
  }
  // an unclosed fence runs to the end of the message, less the message's own blank lines at its end; a closed one is
  // kept exactly as written, trailing spaces and blank lines too
  if (!closed) while (code.length && !code[code.length - 1].trim()) code.pop();
  return [codeBlock(f.lang, code.join('\n')), i];
}
function codeBlock(lang, code) {
  const box = rtEl('div', 'codeblock'), h = rtEl('div', 'cb-h');
  const copy = rtEl('button', 'btn xs cb-copy', 'Copy');
  copy.type = 'button';
  copy.title = lang ? `Copy the ${lang} code` : 'Copy the code';
  const pre = rtEl('pre'), c = rtEl('code', null, code);
  // whitespace kept, a long line scrolls sideways (app.css, phone/app.css), and the keyboard can scroll it too
  pre.tabIndex = 0;
  pre.append(c);
  let timer = 0;
  const say = (label, cls, ms) => {
    copy.textContent = label; copy.className = 'btn xs cb-copy' + (cls ? ' ' + cls : '');
    clearTimeout(timer); timer = setTimeout(() => { copy.textContent = 'Copy'; copy.className = 'btn xs cb-copy'; }, ms);
  };
  // the code as written between the fences: no fences, nothing added, never the text drawn on the page
  copy.onclick = e => {
    e?.stopPropagation?.();
    return copyText(code).then(() => say('Copied', 'done', 1400), () => {
      // nothing could copy it: the code is selected, to copy by hand
      try { document.getSelection().selectAllChildren(c); } catch { /* nothing to select with */ }
      say('Select and copy', 'failed', 4000);
    });
  };
  h.append(rtEl('span', 'cb-lang', lang || 'code'), copy);
  box.append(h, pre);
  return box;
}
/** Copies with the clipboard, else a hidden text box: the clipboard is missing off https and may refuse in a WebView. */
function copyText(text) {
  const clip = globalThis.navigator?.clipboard;
  // both start while the press is still on, which Safari asks of either
  if (!clip?.writeText) return new Promise(res => res(copyByBox(text)));
  return new Promise(res => res(clip.writeText(text))).catch(() => copyByBox(text));
}
function copyByBox(text) {
  const t = rtEl('textarea', 'cb-clip'), was = document.activeElement;
  t.value = text; t.readOnly = true; t.setAttribute('aria-hidden', 'true');
  document.body.append(t);
  t.select(); t.setSelectionRange?.(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  t.remove(); was?.focus?.();
  if (!ok) throw new Error('copy refused');
}

// lists nest this deep; a deeper item is an item of the deepest list, so no message nests more boxes than a page can lay out
const RT_LISTS = 12;
function listBlock(lines, i, opts, depth = 0) {
  const base = indentOf(lines[i]), first = ITEM.exec(lines[i]), ordered = /\d/.test(first[2]);
  const list = rtEl(ordered ? 'ol' : 'ul');
  if (ordered && parseInt(first[2], 10) !== 1) list.start = parseInt(first[2], 10);
  let li = null;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { if (i + 1 < lines.length && ITEM.test(lines[i + 1]) && indentOf(lines[i + 1]) >= base) { i++; continue; } break; }
    const m = ITEM.exec(line);
    if (m) {
      const ind = indentOf(line);
      if (ind < base) break;
      if (ind > base && li && depth + 1 < RT_LISTS) { const [sub, j] = listBlock(lines, i, opts, depth + 1); li.append(sub); i = j; continue; }
      if (/\d/.test(m[2]) !== ordered) break;
      li = rtEl('li'); list.append(li);
      // a fence on the item's own line opens a block in the item; its code lines lose the item's content indent,
      // the width of everything before the fence ("1. " is 3)
      const f = fenceOpen(m[3]);
      if (f) {
        const n = rtWidth(line.slice(0, line.length - m[3].length));
        const [cb, j] = fenceBlock(lines, i, f, l => dedentColumns(l, n));
        li.append(cb); i = j; continue;
      }
      // a task item ("- [ ] …", "- [x] …"): its mark, ☐ or ☑, which is only a mark, never a box to press
      const task = RT_TASK.exec(m[3]);
      if (task) { const done = task[1] !== ' '; li.className = 'task'; li.append(rtEl('span', done ? 'tk done' : 'tk', done ? '☑' : '☐'), ' '); }
      li.append(inline(task ? m[3].slice(task[0].length) : m[3], opts)); i++; continue;
    }
    if (li && indentOf(line) > base) {
      if (fenceOpen(line)) { const [cb, j] = fenceBlock(lines, i); li.append(cb); i = j; continue; }
      li.append(rtEl('br'), inline(line.trim(), opts)); i++; continue;
    }
    break;
  }
  return [list, i];
}

// trimmed with loops: a pattern ending in $ is slow on a long run of the same character
const trimTrail = (s, chars) => { let e = s.length; while (e > 0 && chars.includes(s[e - 1])) e--; return s.slice(0, e); };
/** A heading's words: "## Title ##" loses its closing hashes, "# C#" keeps its own. */
function headingText(s) {
  s = trimTrail(s, ' \t');
  const bare = trimTrail(s, '#');
  return bare === '' || /[ \t]$/.test(bare) ? trimTrail(bare, ' \t') : s;
}

// ---------- inline: code, links, marks and escapes ----------
// A backslash escapes ASCII punctuation: the character shows without it and is only itself. It never opens or closes a
// mark, a link, a code span or a table cell, so outside text that inert() escaped (src/newsideas.ts) draws no link.
const RT_ESC = /[!-/:-@[-`{-~]/;
const RT_PUNCT = /[\p{P}\p{S}]/u, RT_SPACE = /\s/u;
// the words up to the next character that may start something
const RT_PLAIN = /[^\\`<h*_~![\]]+/y;
// a link is only ever http or https: bare, in <…> or a [label](…)'s. Each is bounded or stops at the next <, so a long
// run of them can't stall the page
const RT_URL = /https?:\/\/[^\s<>"'`)\]]+/y;
const RT_AUTO = /<(https?:\/\/[^\s<>"'`]{1,2000})>/y;
const RT_DEST = /\((https?:\/\/[^\s<>"'`)]{1,2000})\)/y;
// a task item's mark: "[ ]", "[x]" or "[X]", then a space or nothing
const RT_TASK = /^\[([ xX])\](?:[ \t]+|$)/;
// marks nest this deep as elements; deeper ones show as the characters they were written with
const RT_DEPTH = 12;
// the character before i and the one at j, whole even when it is an emoji's two halves; '' at the line's ends
const rtBefore = (s, i) => (i <= 0 ? '' : i >= 2 && /[\udc00-\udfff]/.test(s[i - 1]) && /[\ud800-\udbff]/.test(s[i - 2]) ? s.slice(i - 2, i) : s[i - 1]);
const rtAfter = (s, j) => (j >= s.length ? '' : String.fromCodePoint(s.codePointAt(j)));
const rtBlank = c => !c || RT_SPACE.test(c);
const rtPunct = c => !!c && RT_PUNCT.test(c);
// CommonMark's rule of three: a run that may both open and close pairs with one whose length makes a multiple of 3 with
// its own only when both are multiples of 3, so "*a**b*" is one em and not two broken marks
const rtOdd = (o, c) => (c.open || o.close) && c.orig % 3 !== 0 && (o.orig + c.orig) % 3 === 0;
const rtLink = (text, href) => { const a = rtEl('a', null, text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; };

/** One line or paragraph, line by line: code spans, links, marks and escapes, as CommonMark reads them. */
function inline(text, opts = {}) {
  const out = document.createDocumentFragment();
  String(text).split('\n').forEach((line, n) => {
    if (n) out.append('\n');
    rtDraw(rtParse(line, opts), out, opts);
  });
  return out;
}
/** Where the run of exactly n backticks after `from` starts, or -1: a code span closes only on a run as long as the one
 *  that opened it, and one with none stays as text. Asked in order along the line, so one pass over its runs serves all. */
function rtTicks(s) {
  const byLen = new Map(), seen = new Map();
  for (let i = s.indexOf('`'); i >= 0; i = s.indexOf('`', i)) {
    const at = i; while (s[i] === '`') i++;
    if (!byLen.has(i - at)) byLen.set(i - at, []);
    byLen.get(i - at).push(at);
  }
  return (n, from) => {
    const at = byLen.get(n); if (!at) return -1;
    let k = seen.get(n) ?? 0;
    while (k < at.length && at[k] < from) k++;
    seen.set(n, k);
    return k < at.length ? at[k] : -1;
  };
}
/** The bare link at i, less the punctuation that ends a sentence or a mark after it; '' when there is none. */
function rtBareUrl(s, i) {
  if (!s.startsWith('http', i)) return '';
  RT_URL.lastIndex = i;
  const m = RT_URL.exec(s), u = m ? trimTrail(m[0], '.,;:!?*_~') : '';
  // "https://," in a sentence is a word, not a link to nowhere
  return /^https?:\/\/$/.test(u) ? '' : u;
}
/**
 * One line as a list of inline nodes: words, code, links, and the runs of *, _ and ~~ between them paired up as
 * CommonMark pairs emphasis (flanking, the rule of three, links' words first). Linear: each run is looked at a bounded
 * number of times, and nothing recurses.
 */
function rtParse(s, opts) {
  const head = { kind: 'head', next: null };
  let tail = head, buf = '';
  const add = n => { n.prev = tail; n.next = null; tail.next = n; return (tail = n); };
  const unlink = n => { n.prev.next = n.next; if (n.next) n.next.prev = n.prev; else tail = n.prev; };
  const flush = () => { if (buf) { add({ kind: 'text', s: buf }); buf = ''; } };
  // the runs that may still pair, a list in order (top is the last); the brackets still open; and once a link is made,
  // the brackets opened before it make no other, as links don't nest
  let top = null, pos = 0, floor = -1;
  const brackets = [], ticks = rtTicks(s);
  const drop = d => { if (d.dprev) d.dprev.dnext = d.dnext; if (d.dnext) d.dnext.dprev = d.dprev; if (top === d) top = d.dprev; };
  // pairs the runs after position `bottom`, then forgets them: what is left of them is words
  const pair = bottom => {
    let c = top;
    while (c && c.dprev && c.dprev.pos > bottom) c = c.dprev;
    if (!c || c.pos <= bottom) return;
    // a closer that found no opener raises the floor for its kind, so no search walks the same runs twice
    const floors = new Map();
    while (c) {
      if (!c.close) { c = c.dnext; continue; }
      const key = c.ch === '~' ? '~' : c.ch + (c.open ? 1 : 0) + (c.orig % 3), stop = floors.get(key) ?? bottom;
      let o = c.dprev;
      while (o && o.pos > stop && !(o.ch === c.ch && o.open && (c.ch === '~' || !rtOdd(o, c)))) o = o.dprev;
      if (!o || o.pos <= stop) {
        floors.set(key, c.dprev ? c.dprev.pos : bottom);
        const next = c.dnext;
        if (!c.open) drop(c);
        c = next; continue;
      }
      const use = c.ch === '~' ? 2 : o.n >= 2 && c.n >= 2 ? 2 : 1;
      o.n -= use; c.n -= use;
      // what lies between them is the mark's words; the runs among them pair no more
      if (o.next !== c) {
        const w = { kind: 'wrap', tag: c.ch === '~' ? 'del' : use === 2 ? 'strong' : 'em', mark: c.ch.repeat(use), first: o.next, last: c.prev };
        w.first.prev = null; w.last.next = null; o.next = w; w.prev = o; w.next = c; c.prev = w;
      }
      o.dnext = c; c.dprev = o;
      if (!o.n) { unlink(o); drop(o); }
      if (!c.n) { const next = c.dnext; unlink(c); drop(c); c = next; }
    }
    let t = top;
    while (t && t.pos > bottom) t = t.dprev;
    top = t;
    if (t) t.dnext = null;
  };
  for (let i = 0; i < s.length;) {
    RT_PLAIN.lastIndex = i;
    const plain = RT_PLAIN.exec(s);
    if (plain) { buf += plain[0]; i += plain[0].length; continue; }
    const c = s[i];
    if (c === '\\') {
      if (RT_ESC.test(s[i + 1] ?? '')) { buf += s[i + 1]; i += 2; } else { buf += c; i++; }
      continue;
    }
    if (c === '`') {
      let n = 1; while (s[i + n] === '`') n++;
      const close = ticks(n, i + n);
      if (close < 0) { buf += s.slice(i, i + n); i += n; continue; }
      let code = s.slice(i + n, close);
      // one space each side is padding, so a span can start or end with a backtick: `` `x` ``
      if (code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ' && code.trim()) code = code.slice(1, -1);
      // in a table cell, \| is how a pipe gets into code
      if (opts.cell) code = code.replace(/\\\|/g, '|');
      flush(); add({ kind: 'code', s: code }); i = close + n; continue;
    }
    if (c === '<') {
      RT_AUTO.lastIndex = i;
      const m = RT_AUTO.exec(s);
      if (m) { flush(); add({ kind: 'url', href: m[1] }); i = RT_AUTO.lastIndex; } else { buf += c; i++; }
      continue;
    }
    if (c === 'h') {
      const u = rtBareUrl(s, i);
      if (u) { flush(); add({ kind: 'url', href: u }); i += u.length; } else { buf += c; i++; }
      continue;
    }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      flush(); brackets.push(add({ kind: 'open', img: c === '!', at: i, below: pos })); i += c === '!' ? 2 : 1; continue;
    }
    if (c === ']') {
      const o = brackets.pop();
      RT_DEST.lastIndex = i + 1;
      const m = o && o.at > floor ? RT_DEST.exec(s) : null;
      flush();
      // a link needs words to show: [](…) and [ ](…) stay as written. An image is a link to it, never loaded
      if (!m || !o.next || (o.next.kind === 'text' && !o.next.next && !o.next.s.trim())) { buf += c; i++; continue; }
      pair(o.below);
      const a = { kind: 'link', href: m[1], first: o.next, last: tail, prev: o.prev, next: null };
      a.first.prev = null; o.prev.next = a; tail = a;
      floor = i; i = RT_DEST.lastIndex; continue;
    }
    if (c === '!') { buf += c; i++; continue; }
    // a run of *, _ or ~: marks when it may open or close one (~ only as ~~), else the characters as written. A _
    // inside a word is the word's (snake_case), and a run with blanks both sides is a lone star (2 * 3)
    let j = i + 1; while (s[j] === c) j++;
    const n = j - i, before = rtBefore(s, i), after = rtAfter(s, j);
    const left = !rtBlank(after) && (!rtPunct(after) || rtBlank(before) || rtPunct(before));
    const right = !rtBlank(before) && (!rtPunct(before) || rtBlank(after) || rtPunct(after));
    const open = c === '_' ? left && (!right || rtPunct(before)) : left;
    const close = c === '_' ? right && (!left || rtPunct(after)) : right;
    if ((c === '~' && n !== 2) || (!open && !close)) { buf += s.slice(i, j); i = j; continue; }
    flush();
    const d = add({ kind: 'delim', ch: c, n, orig: n, open, close, pos: ++pos, dprev: top, dnext: null });
    if (top) top.dnext = d;
    top = d; i = j;
  }
  flush();
  pair(0);
  return head.next;
}
/**
 * Inline nodes onto `out`: words as text (addresses said as people where core.js is there), and code, links and marks as
 * elements. A mark nested deeper than RT_DEPTH shows as the characters it was written with, and a link inside a link's
 * words is words. A loop with a stack of its own, so no message can run the page out of stack.
 */
function rtDraw(first, out, opts) {
  const words = t => document.createTextNode(opts.people === false || typeof peopleText !== 'function' ? t : peopleText(t));
  const stack = [];
  let n = first, at = out, depth = 0, inLink = false, buf = '';
  const flush = () => { if (buf) { at.append(words(buf)); buf = ''; } };
  for (;;) {
    if (!n) {
      flush();
      if (!stack.length) return;
      ({ n, at, depth, inLink } = stack.pop());
      continue;
    }
    const next = n.next;
    if (n.kind === 'text') buf += n.s;
    else if (n.kind === 'delim') buf += n.ch.repeat(n.n);
    else if (n.kind === 'open') buf += n.img ? '![' : '[';
    else if (n.kind === 'code') { flush(); at.append(rtEl('code', null, n.s)); }
    else if (n.kind === 'url') { if (inLink) buf += n.href; else { flush(); at.append(rtLink(n.href, n.href)); } }
    else {
      if (n.kind === 'wrap' && depth >= RT_DEPTH) {
        buf += n.mark;
        stack.push({ n: { kind: 'text', s: n.mark, next }, at, depth, inLink });
      } else {
        flush();
        const e = n.kind === 'link' ? rtLink(null, n.href) : rtEl(n.tag);
        at.append(e);
        stack.push({ n: next, at, depth, inLink });
        at = e; depth++; inLink = inLink || n.kind === 'link';
      }
      n = n.first;
      continue;
    }
    n = next;
  }
}

// ---------- tables ----------
// A pipe table: a header row, then a delimiter row (|---|:-:|--:|) that sets each column's alignment, then its rows. Up
// to RT_COLS columns and RT_CELLS cells: past them, its lines stay as written.
const RT_COLS = 200, RT_CELLS = 50_000;
/** A row's cells, split on each pipe that isn't escaped or inside `code`, its outer pipes dropped; and its pipe count. */
function rtCells(line) {
  const s = line.trim(), cells = [], ticks = rtTicks(s);
  let at = s[0] === '|' ? 1 : 0, pipes = at;
  for (let i = at; i < s.length;) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') { let n = 1; while (s[i + n] === '`') n++; const close = ticks(n, i + n); i = close < 0 ? i + n : close + n; continue; }
    if (c === '|') { cells.push(s.slice(at, i).trim()); at = ++i; pipes++; continue; }
    i++;
  }
  if (at < s.length) cells.push(s.slice(at).trim());
  return { cells, pipes };
}
/** A delimiter row's alignments, one a column, 'l', 'c', 'r' or '' as its colons say; null when the line isn't one. */
function rtAligns(line) {
  if (!line.includes('|') || !line.includes('-') || !/^[ \t|:-]+$/.test(line)) return null;
  const { cells, pipes } = rtCells(line);
  if (!pipes || !cells.length || !cells.every(c => /^:?-+:?$/.test(c))) return null;
  return cells.map(c => (c.length > 1 && c[0] === ':' && c.endsWith(':') ? 'c' : c[0] === ':' ? 'l' : c.endsWith(':') ? 'r' : ''));
}
/** The table whose header row is line i, as { cells, aligns }; null unless the next line is its delimiter row, as wide. */
function rtTableAt(lines, i) {
  if (i + 1 >= lines.length || !lines[i].includes('|')) return null;
  const aligns = rtAligns(lines[i + 1]);
  if (!aligns || aligns.length > RT_COLS) return null;
  const head = rtCells(lines[i]);
  return head.pipes && head.cells.length === aligns.length ? { cells: head.cells, aligns } : null;
}
/**
 * The table that starts on line i, and the line after it. A row with fewer cells than the header gets empty ones and one
 * with more loses the rest; the table ends at a blank line, a line with no pipe, or one that starts something else.
 */
function rtTable(lines, i, t, opts) {
  // a table wider than the panel scrolls sideways in its own box, as a code area does, and the keyboard can scroll it
  const box = rtEl('div', 'tablebox'), table = rtEl('table'), head = rtEl('thead'), cols = t.aligns.length;
  box.tabIndex = 0;
  head.append(rtRow(t.cells, 'th', t.aligns, opts));
  table.append(head);
  let body = null, j = i + 2;
  for (let cells = cols; j < lines.length; j++) {
    const line = lines[j];
    if (!line.trim() || !line.includes('|') || fenceOpen(line) || HEAD.test(line) || QUOTE.test(line) || ITEM.test(line)) break;
    // past its cell budget, the rest of its rows are words as written
    if ((cells += cols) > RT_CELLS) break;
    const row = rtCells(line);
    if (!row.pipes) break;
    if (!body) { body = rtEl('tbody'); table.append(body); }
    body.append(rtRow(row.cells, 'td', t.aligns, opts));
  }
  box.append(table);
  return [box, j];
}
function rtRow(cells, tag, aligns, opts) {
  const tr = rtEl('tr'), inCell = { ...opts, cell: true };
  aligns.forEach((al, k) => {
    const c = rtEl(tag, al ? 'al-' + al : null);
    if (cells[k]) c.append(inline(cells[k], inCell));
    tr.append(c);
  });
  return tr;
}

// ---------- a reply while it is written ----------
// each node's reply: the text it should show, the text it shows, when it was last drawn and how long that took
const RT_STREAMS = new WeakMap();
// a clock that only goes forward: the wall clock may be set back, which would hold a redraw for as long
const rtNow = () => performance.now();
// the blocks the caret goes down through to where the words end
const RT_BLOCKS = new Set(['P', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'DIV', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'PRE']);
/**
 * Draws `text`, a reply still being written, into `node` as rich() draws a finished one, with a caret where its words
 * end; half-written marks show as written until they close. However fast the text comes, it is drawn at most once every
 * opts.every ms (100, or four times as long as the last draw took when that is longer), and the latest text always
 * lands. Blocks already drawn the same stay as they are, so nothing flickers, and the table or code still growing keeps
 * where the owner scrolled it sideways. opts.scroller, the box that scrolls, stays at its bottom when it was there.
 */
function richStream(node, text, opts = {}) {
  let st = RT_STREAMS.get(node);
  if (!st) RT_STREAMS.set(node, (st = { text: '', drawn: null, at: -Infinity, cost: 0, timer: 0, caret: null, opts }));
  st.text = String(text ?? '');
  st.opts = opts;
  if (st.timer) return;
  const wait = st.at + Math.max(opts.every ?? 100, st.cost * 4) - rtNow();
  if (wait <= 0) rtStreamDraw(node, st);
  // a node off the page by then, as when the finished line has taken its place, is left alone
  else st.timer = setTimeout(() => { st.timer = 0; if (node.isConnected !== false) rtStreamDraw(node, st); }, wait);
}
function rtStreamDraw(node, st) {
  if (st.drawn === st.text) return;
  const t0 = rtNow(), sc = st.opts.scroller;
  const pinned = !!sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
  const fresh = rich(st.text, st.opts), box = node.firstChild;
  st.caret?.remove();
  if (box && box.nodeType === 1 && box.className === fresh.className) {
    // the leading blocks drawn the same stay; the rest are drawn anew
    const was = Array.from(box.children), now = Array.from(fresh.children);
    let k = 0;
    while (k < was.length && k < now.length && was[k].isEqualNode(now[k])) k++;
    // the first block drawn anew is most often the one still growing: a table or code area keeps its sideways scroll
    const same = k < was.length && k < now.length && was[k].className === now[k].className;
    const left = same ? rtSideways(was[k])?.scrollLeft ?? 0 : 0;
    for (const b of was.slice(k)) b.remove();
    for (let j = k; j < now.length; j++) box.append(now[j]);
    if (left) { const to = rtSideways(now[k]); if (to) to.scrollLeft = left; }
  } else node.replaceChildren(fresh);
  st.caret = rtEl('span', 'rt-caret');
  st.caret.setAttribute('aria-hidden', 'true');
  rtTail(node.firstChild).append(st.caret);
  st.drawn = st.text; st.at = rtNow(); st.cost = st.at - t0;
  if (pinned) sc.scrollTop = sc.scrollHeight;
}
/** The part of a block that scrolls sideways: a table's own box, or a code area's code; null for any other block. */
const rtSideways = b => (b.className === 'tablebox' ? b : b.className === 'codeblock' ? b.lastChild : null);
/** Where the words end: down through lists, quotes, tables and code areas to the last block that holds words. */
function rtTail(n) {
  for (let last = n.lastChild; last && last.nodeType === 1; last = n.lastChild) {
    if (!RT_BLOCKS.has(last.tagName) && !(last.tagName === 'CODE' && n.tagName === 'PRE')) break;
    n = last;
  }
  return n;
}

// ---------- the dashboard only: links Nova or a watcher mentions, one press opens them in the Nova browser ----------
const shortUrl = u => { try { const x = new URL(u); return (x.host + x.pathname).replace(/\/$/, '').slice(0, 56); } catch { return String(u).slice(0, 56); } };
function linkChips(text) {
  // the Nova browser lives in Nova.app on the Mac: on the phone a link in the text opens as any link does
  if (typeof PHONE_APP !== 'undefined' && PHONE_APP) return null;
  const urls = [...new Set((String(text).match(/https?:\/\/[^\s<>"'`)\]]+/g) || []).map(u => trimTrail(u, '.,;:!?')).filter(u => !/^https?:\/\/$/.test(u)))].slice(0, 3);
  if (!urls.length) return null;
  const row = el('div', 'nblinks');
  for (const u of urls) {
    const b = el('button', 'nbchip'); b.type = 'button'; b.title = `Open ${u} in the Nova browser`;
    b.append(icon('globe', 'ic sm'), el('span', null, shortUrl(u)));
    b.onclick = () => openInNovaBrowser(u);
    row.append(b);
  }
  return row;
}
async function openInNovaBrowser(url) {
  // inside Nova.app the page asks the app itself; in any other browser it goes through Nova, which reaches the app
  const app = window.webkit?.messageHandlers?.novaBrowser;
  if (app) { app.postMessage(url); return; }
  try { await post('/api/browser/open', { url }); toast('live', 'Opened in the Nova browser', shortUrl(url)); }
  catch { toast('alert', "The Nova browser isn't open", 'It lives in Nova.app: open the app, then try again.'); }
}
