// A small document for the dashboard's page tests: elements, text nodes, selectors, focus and events, enough for
// web/app's scripts to run in a VM as they do in a browser. It refuses innerHTML on anything but a <template> (core.js's
// icons), and like a browser it takes the focus away from a node that is taken off the page or moved. Moved here from
// lead-panel-page.test.ts so the experts' screens can be tested on the same page.
import assert from 'node:assert/strict';

export type Node0 = El | Txt;
export class Txt {
  nodeType = 3;
  parentNode: El | null = null;
  data: string;
  constructor(data: string) { this.data = data; }
  get textContent() { return this.data; }
  set textContent(v: string) { this.data = String(v); }
  remove() { this.parentNode?.drop(this); }
  isEqualNode(o: unknown): boolean { return o instanceof Txt && o.data === this.data; }
}
const kebab = (k: string) => k.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
const camel = (k: string) => k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
export class El {
  [prop: string]: any;
  nodeType = 1;
  parentNode: El | null = null;
  childNodes: Node0[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, ((ev: any) => void)[]>();
  tagName: string;
  ownerDocument: Doc;
  style: Record<string, unknown> = { setProperty() {} };
  scrollTop = 0; scrollLeft = 0; scrollWidth = 0; scrollHeight = 0; clientWidth = 0; clientHeight = 0; offsetWidth = 0; offsetHeight = 0;
  constructor(doc: Doc, tag: string) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    const attrs = this.attrs, key = (k: string | symbol) => 'data-' + kebab(String(k));
    this.dataset = new Proxy({}, {
      get: (_, k) => (typeof k === 'string' ? attrs.get(key(k)) : undefined),
      set: (_, k, v) => { attrs.set(key(k), String(v)); return true; },
      deleteProperty: (_, k) => { attrs.delete(key(k)); return true; },
      has: (_, k) => attrs.has(key(k)),
      ownKeys: () => [...attrs.keys()].filter(a => a.startsWith('data-')).map(a => camel(a.slice(5))),
      getOwnPropertyDescriptor: (_, k) => (attrs.has(key(k)) ? { value: attrs.get(key(k)), enumerable: true, configurable: true, writable: true } : undefined),
    });
    const list = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (c: string) => list().includes(c),
      add: (...cs: string[]) => { this.className = [...new Set([...list(), ...cs])].join(' '); },
      remove: (...cs: string[]) => { this.className = list().filter(c => !cs.includes(c)).join(' '); },
      toggle: (c: string, force?: boolean) => { const on = force ?? !list().includes(c); if (on) this.classList.add(c); else this.classList.remove(c); return on; },
    };
  }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(v: string) { this.attrs.set('class', String(v)); }
  get id() { return this.attrs.get('id') ?? ''; }
  set id(v: string) { this.attrs.set('id', String(v)); }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  hasAttribute(k: string) { return this.attrs.has(k); }
  /** Only a <template> takes HTML, as core.js's icons use it: the page builds everything else from nodes. */
  set innerHTML(html: string) {
    if (this.tagName !== 'TEMPLATE') throw new Error(`innerHTML on <${this.tagName.toLowerCase()}>: the page builds its nodes, never HTML`);
    const m = /^<svg class="([^"]*)" aria-hidden="true"><use href="([^"]*)"\/><\/svg>$/.exec(html);
    assert.ok(m, `a template holds an icon, not ${html}`);
    const svg = new El(this.ownerDocument, 'svg'), use = new El(this.ownerDocument, 'use');
    svg.className = m[1]; use.setAttribute('href', m[2]); svg.append(use);
    this.content = { firstElementChild: svg };
  }
  get children() { return this.childNodes.filter((n): n is El => n instanceof El); }
  get childElementCount() { return this.children.length; }
  get firstChild(): Node0 | null { return this.childNodes[0] ?? null; }
  get lastChild(): Node0 | null { return this.childNodes.at(-1) ?? null; }
  get firstElementChild(): El | null { return this.children[0] ?? null; }
  get lastElementChild(): El | null { return this.children.at(-1) ?? null; }
  get previousSibling(): Node0 | null { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) - 1] ?? null : null; }
  get previousElementSibling(): El | null { const p = this.parentNode; return p ? p.children[p.children.indexOf(this) - 1] ?? null : null; }
  get textContent(): string { return this.childNodes.map(n => n.textContent).join(''); }
  set textContent(v: string) { this.replaceChildren(...(String(v) === '' ? [] : [String(v)])); }
  drop(n: Node0) {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    // like a browser: a node taken off the page, or moved, takes the focus with it
    const f = this.ownerDocument.focused;
    if (f && n instanceof El && n.contains(f)) this.ownerDocument.focused = null;
  }
  insertBefore(n: Node0, ref: Node0 | null): Node0 {
    if (n instanceof El && n.tagName === '#FRAGMENT') { for (const c of [...n.childNodes]) this.insertBefore(c, ref); return n; }
    n.parentNode?.drop(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, n);
    n.parentNode = this;
    return n;
  }
  append(...xs: (Node0 | string)[]) { for (const x of xs) this.insertBefore(typeof x === 'string' ? new Txt(x) : x, null); }
  prepend(...xs: (Node0 | string)[]) { const first = this.childNodes[0] ?? null; for (const x of xs) this.insertBefore(typeof x === 'string' ? new Txt(x) : x, first); }
  replaceChildren(...xs: (Node0 | string)[]) { for (const n of [...this.childNodes]) this.drop(n); this.append(...xs); }
  replaceWith(...xs: (Node0 | string)[]) { const p = this.parentNode; if (!p) return; for (const x of xs) p.insertBefore(typeof x === 'string' ? new Txt(x) : x, this); this.remove(); }
  remove() { this.parentNode?.drop(this); }
  get isConnected() { let n: El = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument.documentElement; }
  contains(n: Node0 | null) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  focus() { if (this.isConnected) this.ownerDocument.focused = this; }
  blur() { if (this.ownerDocument.focused === this) this.ownerDocument.focused = null; }
  matches(sel: string) { return parse(sel).some(chain => matchChain(this, chain)); }
  closest(sel: string) { for (let x: El | null = this; x; x = x.parentNode) if (x.matches(sel)) return x; return null; }
  querySelectorAll(sel: string): El[] { const out: El[] = []; const walk = (e: El) => { for (const c of e.children) { if (c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  addEventListener(type: string, f: (ev: any) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]); }
  removeEventListener() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  scrollIntoView() {}
  scrollTo() {}
  /** As a browser compares nodes: tag, attributes (and the ones a browser reflects, kept here as properties) and children. */
  isEqualNode(o: unknown): boolean {
    if (!(o instanceof El) || o.tagName !== this.tagName || o.attrs.size !== this.attrs.size || o.childNodes.length !== this.childNodes.length) return false;
    for (const [k, v] of this.attrs) if (o.attrs.get(k) !== v) return false;
    for (const k of ['href', 'title', 'type', 'tabIndex', 'start', 'target', 'rel']) if (this[k] !== o[k]) return false;
    return this.childNodes.every((c, i) => c.isEqualNode(o.childNodes[i]));
  }
}
type Part = { tag?: string; id?: string; classes: string[]; attrs: [string, string | undefined][] };
function parse(sel: string): Part[][] {
  return sel.split(',').map(s => s.trim().split(/\s+/).map(token => {
    const p: Part = { classes: [], attrs: [] }, re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="((?:\\.|[^"\\])*)")?\]/y;
    for (let m; re.lastIndex < token.length && (m = re.exec(token));) {
      if (m[1]) p.tag = m[1].toUpperCase(); else if (m[2]) p.id = m[2]; else if (m[3]) p.classes.push(m[3]);
      else p.attrs.push([m[4], m[5]?.replace(/\\(.)/g, '$1')]);
    }
    assert.equal(re.lastIndex, token.length, `the fake document reads the selector ${sel}`);
    return p;
  }));
}
const matchPart = (e: El, p: Part) => (!p.tag || e.tagName === p.tag) && (!p.id || e.id === p.id)
  && p.classes.every(c => e.classList.contains(c)) && p.attrs.every(([k, v]) => e.getAttribute(k) !== null && (v === undefined || e.getAttribute(k) === v));
function matchChain(e: El, chain: Part[]) {
  if (!matchPart(e, chain[chain.length - 1])) return false;
  let i = chain.length - 2;
  for (let x = e.parentNode; x && i >= 0; x = x.parentNode) if (matchPart(x, chain[i])) i--;
  return i < 0;
}
export class Doc {
  documentElement: El; body: El; focused: El | null = null; visibilityState = 'visible';
  /** The phone's page has its elements in its HTML: there, an id not yet seen is made on first ask. */
  autoIds = false;
  constructor() { this.documentElement = new El(this, 'html'); this.body = new El(this, 'body'); this.documentElement.append(this.body); }
  createElement(tag: string) { return new El(this, tag); }
  createElementNS(_ns: string, tag: string) { return new El(this, tag); }
  createTextNode(text: unknown) { return new Txt(String(text)); }
  createDocumentFragment() { return new El(this, '#fragment'); }
  getElementById(id: string) {
    let e = this.documentElement.querySelector('#' + id);
    if (!e && this.autoIds) { e = new El(this, 'div'); e.id = id; this.body.append(e); }
    return e;
  }
  querySelector(sel: string) { return this.documentElement.querySelector(sel); }
  querySelectorAll(sel: string) { return this.documentElement.querySelectorAll(sel); }
  // like a browser: an element taken off the page loses the focus to the body
  get activeElement() { return this.focused?.isConnected ? this.focused : this.body; }
  addEventListener() {}
  removeEventListener() {}
}
/** An event from `target`, up through its parents: their on<type> handlers and listeners. */
export function fire(target: El, type: string, extra: Record<string, unknown> = {}) {
  let stopped = false;
  const ev = { type, target, ...extra, preventDefault() {}, stopPropagation() { stopped = true; } };
  for (let x: El | null = target; x && !stopped; x = x.parentNode) {
    x['on' + type]?.call(x, ev);
    for (const f of x.listeners.get(type) ?? []) f.call(x, ev);
  }
}
export const click = (e: El) => fire(e, 'click');
/** Lets the page's fetches answer and what they draw be drawn. */
export const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
