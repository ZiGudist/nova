// What agents act through in the Nova browser. Nova.app injects this into every page, in a script world of its own:
// the page shares the DOM with it but can't see its variables, so a page can't read or fake what agents are shown.
// It builds snapshots (the page's elements, each with a handle like @e3) and carries out clicks, fills and keys.
// Password and payment fields are the owner's: agents never type into them, on any site.
(() => {
  if (globalThis.__novaAgent) return;

  // ---------- fields that stay the owner's ----------
  const SECRET_WORDS = /pass(word|code|phrase)|\bpin\b|one.?time.?code|\botp\b|card.?(number|num)|cc.?(num|number|csc|exp)|\bcvv\b|\bcvc\b|\bcsc\b|security.?code|expir|\biban\b|routing.?number|account.?number|sort.?code/i;
  /** Whether a field with these attributes is a password or payment field, which only the owner fills in. */
  function ownersFieldAttrs(a) {
    const type = String(a.type || '').toLowerCase(), auto = String(a.autocomplete || '').toLowerCase();
    if (type === 'password') return true;
    if (/(^|\s)(cc-|current-password|new-password|one-time-code)/.test(auto)) return true;
    return [a.name, a.id, a.label, a.placeholder, a.autocomplete].some(v => v && SECRET_WORDS.test(String(v)));
  }

  // ---------- handles: one per element, stable across snapshots of the same page ----------
  const refOf = new WeakMap(), byRef = new Map();
  let next = 1;
  const handle = el => { let r = refOf.get(el); if (!r) { r = `e${next++}`; refOf.set(el, r); byRef.set(r, new WeakRef(el)); } return r; };
  function resolve(ref) {
    const el = byRef.get(String(ref || '').replace(/^@/, ''))?.deref();
    if (!el || !el.isConnected) throw fail('browser_stale_ref', `${ref} is not on the page any more: take a new snapshot and use its handles`);
    return el;
  }
  function fail(code, message) { const e = new Error(message); e.code = code; return e; }
  const guard = fn => (...args) => { try { return { ok: true, ...fn(...args) }; } catch (e) { return { ok: false, code: e.code || 'browser_error', message: String(e.message || e) }; } };

  // ---------- what an element is and what it's called ----------
  const text = (s, n = 80) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  function visible(el) {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && el.getAttribute('aria-hidden') !== 'true';
  }
  function labelOf(el) {
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(/\s+/).map(id => document.getElementById(id)?.innerText || '').join(' '); if (t.trim()) return text(t); }
    if (el.getAttribute('aria-label')) return text(el.getAttribute('aria-label'));
    if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l) return text(l.innerText); }
    const wrap = el.closest('label'); if (wrap && wrap !== el) return text(wrap.innerText);
    return text(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '');
  }
  function nameOf(el) {
    if (el.matches('input[type=submit],input[type=button],input[type=reset]')) return text(el.value || el.getAttribute('aria-label'));
    return labelOf(el) || text(el.innerText || el.textContent);
  }
  function ownersField(el) {
    if (!el.matches || !el.matches('input,textarea,[contenteditable=""],[contenteditable=true]')) return false;
    return ownersFieldAttrs({ type: el.getAttribute('type'), autocomplete: el.getAttribute('autocomplete'), name: el.getAttribute('name'), id: el.id, label: labelOf(el), placeholder: el.getAttribute('placeholder') });
  }
  const TEXT_INPUT = 'input:not([type]),input[type=text],input[type=email],input[type=search],input[type=url],input[type=tel],input[type=number],input[type=password],input[type=date],input[type=time],input[type=datetime-local],input[type=month],input[type=week]';
  function role(el) {
    const r = el.getAttribute('role');
    if (r) return r;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button' || el.matches('input[type=submit],input[type=button],input[type=reset],summary')) return 'button';
    if (el.matches('input[type=checkbox]')) return 'checkbox';
    if (el.matches('input[type=radio]')) return 'radio';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea' || el.matches(TEXT_INPUT)) return 'textbox';
    if (el.isContentEditable) return 'editable';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    return null;
  }
  const ACTIONABLE = new Set(['link', 'button', 'checkbox', 'radio', 'combobox', 'textbox', 'editable', 'tab', 'menuitem', 'option', 'switch', 'searchbox', 'slider', 'listbox', 'treeitem', 'menuitemcheckbox', 'menuitemradio', 'spinbutton']);

  // ---------- snapshot: the page as agents read it ----------
  function snapshot({ limit = 400 } = {}) {
    const lines = [];
    const seenText = new Set();
    // scripts, styles and drawings hold nothing to read or act on, nor do their children
    const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS']);
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT, { acceptNode: n => (skip.has(n.tagName.toUpperCase()) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    for (let el = walker.currentNode; el && lines.length < limit; el = walker.nextNode()) {
      const r = role(el);
      if (r === 'heading') { if (visible(el)) lines.push(`heading "${text(el.innerText)}" [level=${el.tagName[1]}]`); continue; }
      if (r && ACTIONABLE.has(r)) {
        if (!visible(el)) continue;
        let line = `${r} "${nameOf(el)}" @${handle(el)}`;
        if (r === 'link') { const href = el.getAttribute('href') || ''; if (href && !href.startsWith('javascript:')) line += ` → ${text(href, 60)}`; }
        if (r === 'textbox' || r === 'editable' || r === 'searchbox') line += ownersField(el) ? ' [password or payment: the owner fills it]' : el.value ? ` value="${text(el.value, 60)}"` : '';
        if (r === 'combobox' && el.tagName === 'SELECT') line += ` = "${text(el.selectedOptions[0]?.text || '')}" (options: ${[...el.options].slice(0, 12).map(o => `"${text(o.text, 30)}"`).join(', ')}${el.options.length > 12 ? ', …' : ''})`;
        if ((r === 'checkbox' || r === 'radio') && el.checked) line += ' [checked]';
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' [disabled]';
        lines.push(line);
        continue;
      }
      // plain text worth reading: paragraphs, list items, table cells and labels that aren't inside something already listed
      if (/^(P|LI|TD|TH|DT|DD|BLOCKQUOTE|FIGCAPTION|LABEL|SPAN|DIV)$/.test(el.tagName) && !el.querySelector('p,li,td,div,h1,h2,h3,h4,h5,h6,a,button,input,select,textarea')) {
        const t = text(el.innerText, 160);
        if (t && !seenText.has(t) && visible(el)) { seenText.add(t); lines.push(`text: ${t}`); }
      }
    }
    if (lines.length >= limit) lines.push(`… more on the page; scroll and snapshot again to see it`);
    return { url: location.href, title: document.title, snapshot: lines.join('\n') };
  }

  // ---------- acting on the page ----------
  function center(el) { el.scrollIntoView({ block: 'center', inline: 'center' }); const b = el.getBoundingClientRect(); return { clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 }; }
  function mouse(el, types) { const at = center(el); for (const t of types) el.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { bubbles: true, cancelable: true, composed: true, view: window, button: 0, ...at })); }
  function click(ref) {
    const el = resolve(ref);
    if (el.disabled) throw fail('browser_disabled', `${ref} is disabled`);
    mouse(el, ['pointerover', 'mouseover', 'pointerdown', 'mousedown']);
    if (typeof el.focus === 'function') el.focus();
    mouse(el, ['pointerup', 'mouseup']);
    el.click();
    return { clicked: `${role(el) || el.tagName.toLowerCase()} "${nameOf(el)}"` };
  }
  function setValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function fill(ref, value) {
    const el = resolve(ref);
    if (ownersField(el)) throw fail('browser_field_is_owners', 'that is a password or payment field: the owner fills those in themselves');
    el.focus();
    if (el.isContentEditable) { document.execCommand('selectAll'); document.execCommand('insertText', false, String(value)); return { filled: nameOf(el) }; }
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw fail('browser_not_fillable', `${ref} is a ${role(el) || el.tagName.toLowerCase()}, not a text field`);
    setValue(el, String(value));
    return { filled: nameOf(el) };
  }
  function type(textValue, ref) {
    const el = ref ? resolve(ref) : document.activeElement;
    if (!el || el === document.body) throw fail('browser_no_focus', 'nothing has the focus: click or focus a field first, or pass its handle');
    if (ownersField(el)) throw fail('browser_field_is_owners', 'that is a password or payment field: the owner fills those in themselves');
    if (ref) el.focus();
    if (el.isContentEditable) { document.execCommand('insertText', false, String(textValue)); return { typed: String(textValue).length }; }
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw fail('browser_not_fillable', 'the focused element is not a text field');
    const start = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? el.value.length;
    setValue(el, el.value.slice(0, start) + String(textValue) + el.value.slice(end));
    return { typed: String(textValue).length };
  }
  function select(ref, value) {
    const el = resolve(ref);
    if (!(el instanceof HTMLSelectElement)) throw fail('browser_not_select', `${ref} is not a select box; click it instead`);
    const want = String(value).toLowerCase();
    const opt = [...el.options].find(o => o.value === value) || [...el.options].find(o => o.text.trim().toLowerCase() === want);
    if (!opt) throw fail('browser_no_option', `no option "${value}"; the options are ${[...el.options].map(o => `"${o.text.trim()}"`).join(', ')}`);
    el.value = opt.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { selected: opt.text.trim() };
  }
  function keypress(key) {
    const el = document.activeElement || document.body;
    const init = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, composed: true };
    const go = el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    // what the browser itself would do for a real key press
    if (go && key === 'Enter' && el.form && el.matches('input')) el.form.requestSubmit();
    if (go && key === 'Tab') {
      const all = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])')].filter(x => !x.disabled && visible(x));
      all[(all.indexOf(el) + 1) % all.length]?.focus();
    }
    return { pressed: key };
  }
  function hover(ref) { const el = resolve(ref); mouse(el, ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']); return { hovering: nameOf(el) }; }
  function scroll(direction = 'down', amount = 800) {
    const n = Number(amount) || 800;
    window.scrollBy({ top: direction === 'up' ? -n : direction === 'down' ? n : 0, left: direction === 'left' ? -n : direction === 'right' ? n : 0 });
    return { scrollY: Math.round(window.scrollY), height: document.documentElement.scrollHeight };
  }
  /** For wait: is what the agent waits for there yet. */
  function present(kind, value) {
    if (kind === 'text') return { met: (document.body?.innerText || '').includes(String(value)) };
    if (kind === 'url') return { met: location.href.includes(String(value)) };
    if (kind === 'selector') { try { return { met: !!document.querySelector(String(value)) }; } catch { throw fail('browser_bad_selector', `${value} is not a CSS selector`); } }
    return { met: document.readyState === 'complete' };
  }

  globalThis.__novaAgent = {
    ownersFieldAttrs,
    snapshot: guard(snapshot), click: guard(click), fill: guard(fill), type: guard(type), select: guard(select),
    keypress: guard(keypress), hover: guard(hover), scroll: guard(scroll), present: guard(present),
    info: guard(() => ({ url: location.href, title: document.title })),
  };
})();
