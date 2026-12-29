// The Pull requests page holds Nova's API token, and on a public repository anyone writes what it shows. A stranger's title,
// login, branch name and check name stay words, and a link goes only to an http or https address, as the browser reads it.
// The page's own scripts run in a VM on test/page-dom.ts's document, which refuses HTML anywhere but core.js's icons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { Doc, type El } from './page-dom.ts';

const BAD = '<img src=x onerror=alert(1)>';
const read = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');
function page(PULLS: unknown = null) {
  const doc = new Doc();
  const meta = doc.createElement('meta'); meta.setAttribute('name', 'nova-token'); meta.content = 'test-token'; doc.documentElement.prepend(meta);
  for (const id of ['toasts', 'pulls', 'pullsSub']) { const e = doc.createElement('div'); e.id = id; doc.body.append(e); }
  const sandbox: Record<string, any> = {
    document: doc, console, URL, location: { search: '', pathname: '/', hash: '', href: 'http://127.0.0.1:4747/' }, history: { replaceState() {} }, matchMedia: () => ({ matches: false }),
    setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0,
    localStorage: { getItem: () => 'true', setItem() {} },
    // avatars never load here
    Image: class { set src(_v: string) { queueMicrotask(() => (this as any).onerror?.()); } },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  runInContext(read('app/core.js'), sandbox, { filename: 'web/app/core.js' });
  runInContext(`'use strict';\nvar S = { mergeOrders: [] }, PULLS = ${JSON.stringify(PULLS)}; function boardCards() { return []; } function openThread() {} function render() {} async function loadPulls() {} function cancelOrder() {}`, sandbox, { filename: 'stubs.js' });
  runInContext(read('app/pulls.js'), sandbox, { filename: 'web/app/pulls.js' });
  return { doc, run: (code: string) => runInContext(code, sandbox), $: (id: string) => doc.getElementById(id) as El, sandbox };
}
const check = (over: Record<string, unknown>) => ({ name: 'lint', kind: 'run', state: 'failure', url: null, detail: null, ...over });
const pr = (number: number, over: Record<string, unknown> = {}) => ({
  number, title: `Change ${number}`, url: `https://github.com/owner/name/pull/${number}`, author: 'me', draft: false, updatedAt: new Date().toISOString(),
  base: 'main', head: `feat/${number}`, headOid: 'h' + number, fork: false, mergeable: 'MERGEABLE', review: null, checks: 'failure', checkList: [],
  files: ['a.txt'], additions: 1, deletions: 0, changedFiles: 1, ours: true, trusted: true, nova: false, jobId: null, behindBy: 0, ...over,
});
const pulls = (open: unknown[]) => ({ pollMinutes: 5, projects: [{ project: 'demo', label: 'Demo', repo: 'owner/name', base: 'main', at: Date.now(), mergeMethod: 'MERGE', orders: [], noise: [], error: null, open, recent: [] }] });
/** Every element under one. */
const walk = (root: El): El[] => { const out: El[] = []; const go = (e: El) => { for (const c of e.children) { out.push(c); go(c); } }; go(root); return out; };

test("a title, login, branch name and check name holding <img src=x onerror=alert(1)> make 0 elements in the Pull requests view: they read as words", () => {
  const stranger = pr(20, { title: `title ${BAD}`, author: `login${BAD}`, head: `branch${BAD}`, fork: true, ours: false, trusted: false, files: [`file${BAD}`], changedFiles: 1,
    checkList: [check({ name: `check${BAD}`, detail: `detail${BAD}` })] });
  const p = page(pulls([pr(8), stranger]));
  p.run('renderPulls()');
  const box = p.$('pulls');
  const before = walk(box);
  assert.ok(before.length > 10, 'the view drew');
  assert.deepEqual(box.querySelectorAll('img, script, iframe, svg[onload], object, embed'), [], '0 elements from those words, and nothing with a handler');
  assert.ok(!before.some(e => [...e.attrs.keys()].some(k => /^on/i.test(k))), 'no element has an on… attribute');
  for (const part of [`title ${BAD}`, `branch${BAD}`, `check${BAD}`, `file${BAD}`, `login${BAD}`]) assert.ok(box.textContent.includes(part), `${part} shows as written`);
  // the row of the stranger's: every tag on it is what the page builds itself, the same as a plain row's
  const rows = box.querySelectorAll('.pr-row'), tags = (r: El) => new Set(walk(r).map(e => e.tagName));
  assert.equal(rows.length, 2);
  const plain = page(pulls([pr(8), pr(20, { fork: true, ours: false, trusted: false, files: ['other.txt'], checkList: [check({})] })]));
  plain.run('renderPulls()');
  assert.deepEqual([...tags(rows[1])].sort(), [...tags(plain.$('pulls').querySelectorAll('.pr-row')[1])].sort());
  assert.equal(walk(rows[1]).length, walk(plain.$('pulls').querySelectorAll('.pr-row')[1]).length, 'and as many of them');
});

test('the same words as a check, on the owner\'s own row and in its merge dialog, stay words too', () => {
  const p = page(pulls([pr(8, { title: `title ${BAD}`, head: `branch${BAD}`, checkList: [check({ name: `check${BAD}`, detail: `detail${BAD}` })] })]));
  p.run('renderPulls()');
  p.run(`mergeDialog('demo', PULLS.projects[0].open[0], 'merge')`);
  assert.deepEqual(p.doc.body.querySelectorAll('img, script, iframe'), []);
  assert.ok(p.doc.querySelector('.modal')!.textContent.includes(`check${BAD}: failed`));
});

for (const [what, url] of [
  ['javascript:', 'javascript:alert(1)'], ['mixed case', 'JaVaScRiPt:alert(1)'], ['a leading space', ' javascript:alert(1)'], ['a tab inside the word', 'java\tscript:alert(1)'],
  ['a line break inside the word', 'java\nscript:alert(1)'], ['data:', 'data:text/html,<script>alert(1)</script>'], ['vbscript:', 'vbscript:msgbox(1)'], ['file:', 'file:///etc/passwd'], ['blob:', 'blob:http://x/y'],
] as const) {
  test(`a check URL with ${what} makes no link: the check's name stays plain text`, () => {
    const p = page(pulls([pr(20, { fork: true, ours: false, trusted: false, url, checkList: [check({ name: 'lint', url })] })]));
    p.run('renderPulls()');
    const box = p.$('pulls'), row = box.querySelector('.ck')!;
    assert.deepEqual(row.querySelectorAll('a').map(a => a.href), [], 'no link on the check');
    assert.ok(row.querySelectorAll('span').some(s => s.textContent === 'lint'), 'its name, as text');
    for (const a of box.querySelectorAll('a')) assert.match(String(a.href), /^https?:/, 'and no link anywhere that goes elsewhere: not its title either');
    assert.ok(box.querySelector('.t')!.textContent.includes('Change 20'), 'its title stays, as text');
  });
}

test('link: only what the browser reads as http or https is a link, opening in its own tab; a refused one gives its words, with its class', () => {
  const { run } = page();
  const make = (href: unknown, cls = 'c') => run(`link('words', ${JSON.stringify(href)}, ${JSON.stringify(cls)})`) as El;
  for (const href of ['https://github.com/owner/name/pull/1', 'http://example.com/', 'HTTPS://GitHub.com/x', '/relative/path', '#here']) {
    const a = make(href);
    assert.deepEqual([a.tagName, a.href, a.target, a.rel, a.className, a.textContent], ['A', href, '_blank', 'noopener', 'c', 'words'], href);
  }
  for (const href of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', '\tjavascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///x', 'about:blank', 'http://[bad', null, 7]) {
    const s = make(href);
    assert.deepEqual([s.tagName, s.href, s.className, s.textContent], ['SPAN', undefined, 'c', 'words'], String(href));
  }
  // what callers then add to it goes in all the same
  const chip = make('javascript:alert(1)', 'achip'); chip.append(run(`el('b', null, '#7')`));
  assert.equal(chip.textContent, 'words#7');
});

test('a fork on a nova/ branch reads by its login on the panel, and pulls.js sets no HTML', () => {
  const p = page(pulls([pr(20, { author: 'stranger', fork: true, ours: false, trusted: false, nova: false, head: 'nova/x' })]));
  p.run('renderPulls()');
  assert.ok(p.$('pulls').querySelector('.owner')!.textContent.includes('stranger'));
  for (const f of ['app/pulls.js']) assert.doesNotMatch(read(f), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, f);
});
