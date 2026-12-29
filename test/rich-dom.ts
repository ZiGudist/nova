// The message renderer (web/app/rich.js) run against a small fake document that records what was built, for
// rich-text.test.ts and rich-text-edge.test.ts. The fake has no way to parse HTML: touching innerHTML or the like
// throws, so a render that works was built from elements and text nodes alone. It loads the renderer the two ways
// the pages do: alone, as the phone does (/rich.js), and after core.js, as the dashboard does.
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

export const richSource = readFileSync(new URL('../web/app/rich.js', import.meta.url), 'utf8');
export const coreSource = readFileSync(new URL('../web/app/core.js', import.meta.url), 'utf8');

const noHtml = () => { throw new Error('the renderer parsed HTML'); };
type Child = Elem | Text;

export class Text {
  nodeType = 3;
  data: string;
  parent: Elem | Frag | null = null;
  constructor(data: string) { this.data = data; }
  get textContent() { return this.data; }
  isEqualNode(o: unknown): boolean { return o instanceof Text && o.data === this.data; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
}
export class Frag {
  nodeType = 11;
  children: Child[] = [];
  append(...xs: (Child | Frag | string)[]) { append(this, xs); }
}
export class Elem {
  nodeType = 1;
  tag: string;
  children: Child[] = [];
  attrs: Record<string, string> = {};
  parent: Elem | Frag | null = null;
  [prop: string]: any;
  constructor(tag: string) { this.tag = tag; }
  get tagName() { return this.tag.toUpperCase(); }
  append(...xs: (Child | Frag | string)[]) { append(this, xs); }
  replaceChildren(...xs: (Child | Frag | string)[]) { for (const c of this.children) c.parent = null; this.children = []; append(this, xs); }
  /** As a browser compares nodes: the same tag, attributes and children, whatever handlers they carry. */
  isEqualNode(o: unknown): boolean {
    if (!(o instanceof Elem) || o.tag !== this.tag || o.children.length !== this.children.length) return false;
    const a = Object.entries(this.attrs), b = o.attrs;
    return a.length === Object.keys(b).length && a.every(([k, v]) => b[k] === v) && this.children.every((c, i) => c.isEqualNode(o.children[i]));
  }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  get className() { return this.attrs.class ?? ''; }
  set className(v: string) { this.attrs.class = String(v); }
  get textContent(): string { return this.children.map(c => c.textContent).join(''); }
  set textContent(v: string) { this.children = []; if (String(v) !== '') this.append(String(v)); }
  get firstChild(): Child | null { return this.children[0] ?? null; }
  get lastChild(): Child | null { return this.children.at(-1) ?? null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  select() {}
  setSelectionRange() {}
  focus() {}
  get innerHTML(): string { return noHtml(); }
  set innerHTML(_: string) { noHtml(); }
  get outerHTML(): string { return noHtml(); }
  set outerHTML(_: string) { noHtml(); }
  insertAdjacentHTML() { noHtml(); }
}
// properties a browser reflects as attributes: kept as attributes here, so a test sees all an element carries
for (const [prop, attr] of [['href', 'href'], ['target', 'target'], ['rel', 'rel'], ['type', 'type'], ['title', 'title'], ['tabIndex', 'tabindex'], ['start', 'start'], ['readOnly', 'readonly']]) {
  Object.defineProperty(Elem.prototype, prop, { get(this: Elem) { return this.attrs[attr]; }, set(this: Elem, v: unknown) { this.attrs[attr] = String(v); } });
}
function append(to: Elem | Frag, xs: (Child | Frag | string)[]) {
  for (const x of xs) {
    if (x instanceof Frag) { const moved = x.children; x.children = []; append(to, moved); continue; }
    const n = typeof x === 'string' ? new Text(x) : x;
    // a node moves: it leaves the parent it had
    if (n.parent && n.parent !== to) n.parent.children = n.parent.children.filter(c => c !== n);
    n.parent = to;
    to.children.push(n);
  }
}

/** What was built, as [tag, attributes, ...children], with text as plain strings and attributes only when there are some. */
export const shape = (n: Child): any => (n instanceof Text ? n.data : [n.tag, ...(Object.keys(n.attrs).length ? [n.attrs] : []), ...n.children.map(shape)]);
export const all = (nodes: Child[]): Child[] => nodes.flatMap(n => [n, ...(n instanceof Elem ? all(n.children) : [])]);
export const elems = (nodes: Child[], tag: string) => all(nodes).filter((n): n is Elem => n instanceof Elem && n.tag === tag);
export const byClass = (nodes: Child[], cls: string) => all(nodes).filter((n): n is Elem => n instanceof Elem && (n.attrs.class ?? '').split(' ').includes(cls));
/** Code spans: the code elements that aren't a code area's own. */
export const spans = (nodes: Child[]) => all(nodes).filter((n): n is Elem => n instanceof Elem && n.tag === 'code' && n.parent instanceof Elem && n.parent.tag !== 'pre');
/** The label a code area shows when its fence names no language. */
export const NONE = 'code';
/** Each code area: the language it shows, the code in it and its Copy button. */
export const blocks = (nodes: Child[]) => byClass(nodes, 'codeblock').map(b => ({
  lang: byClass([b], 'cb-lang')[0].textContent,
  code: elems([b], 'pre')[0].textContent,
  copy: byClass([b], 'cb-copy')[0],
}));
/** A code area as the renderer builds it. */
export const BLOCK = (lang: string | null, code: string) => ['div', { class: 'codeblock' },
  ['div', { class: 'cb-h' }, ['span', { class: 'cb-lang' }, lang ?? NONE], ['button', { class: 'btn xs cb-copy', type: 'button', title: lang ? `Copy the ${lang} code` : 'Copy the code' }, 'Copy']],
  ['pre', { tabindex: '0' }, ['code', ...(code ? [code] : [])]]];

export type Rich = (text: unknown, opts?: { people?: boolean; cls?: string }) => Elem;
/** The renderer in a fresh page. dashboard: core.js first, as the control center loads it (addresses said as people).
 *  source: the renderer's text, when it comes from elsewhere than the file (as the phone's server sends it). */
export function loadRich({ dashboard = false, source = richSource } = {}) {
  const created: string[] = [];
  const timers: (() => void)[] = [];
  const doc: any = {
    createElement: (tag: string) => { created.push(tag); return new Elem(tag); },
    createTextNode: (t: string) => new Text(String(t)),
    createDocumentFragment: () => new Frag(),
    querySelector: (sel: string) => (sel === 'meta[name="nova-token"]' ? { content: 'test-token' } : null),
    activeElement: null,
    write: noHtml,
    writeln: noHtml,
  };
  const sandbox: Record<string, any> = { document: doc, URL, setTimeout: (fn: () => void) => timers.push(fn), clearTimeout: () => {} };
  if (dashboard) Object.assign(sandbox, {
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }),
    // what model.js keeps: one project, so its lead's address reads as "the Nova lead"
    S: { projects: [{ key: 'nova', label: 'Nova', accounts: ['personal'] }], accounts: { personal: 'Personal' }, jobs: [] },
  });
  const ctx = createContext(sandbox);
  if (dashboard) runInContext(coreSource, ctx, { filename: 'web/app/core.js' });
  runInContext(source, ctx, { filename: 'web/app/rich.js' });
  const rich = sandbox.rich as Rich;
  // the box's own blocks: Array.from, as arrays made inside the sandbox have its own prototype
  const render = (text: unknown, opts?: { people?: boolean }) => Array.from(rich(text, opts).children);
  const plainText = dashboard ? (runInContext('plainText', ctx) as (s: unknown) => string) : null;
  return { rich, render, plainText, doc, sandbox, created, timers };
}
