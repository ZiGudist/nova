import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Elem, Text, all, loadRich } from './rich-dom.ts';

// Holes found attacking job 45's renderer (web/app/rich.js) within its threat model: "a 1 MB line ... renders in
// near-linear time without freezing the page". A quote is drawn by calling richBlocks again on its lines less one '>',
// once per level, so a message of nested quotes runs the page out of stack and rich() throws. In the dock that throw
// comes out of drawChat before box.replaceChildren (web/app/dock.js), so one such line freezes the whole panel, and
// the same line breaks a thread, Activity and the phone wherever it is drawn. It takes only ~9 KB of "> ".

/** The deepest chain of elements under the nodes. */
function depth(nodes: (Elem | Text)[]) {
  let most = 0;
  const stack: [Elem | Text, number][] = nodes.map(n => [n, 1]);
  while (stack.length) { const [n, d] = stack.pop()!; if (n instanceof Elem) { most = Math.max(most, d); for (const c of n.children) stack.push([c, d + 1]); } }
  return most;
}
// as generous as rich-markdown-attack.test.ts's bounds: a quadratic walk or a crash fails them either way
const BOUND = 5000, BOUND_MB = 10_000;

/** Renders text, failing with the error rather than throwing out of the test, and says how long it took. */
function render(page: ReturnType<typeof loadRich>, text: string) {
  const t0 = performance.now();
  let nodes: (Elem | Text)[] = [];
  let error = '';
  try { nodes = page.render(text); } catch (e) { error = (e as Error).message; }
  return { nodes, error, ms: performance.now() - t0 };
}

test('BREAK: deeply nested quotes render without running the page out of stack, and their words stay on the page', () => {
  const page = loadRich({ dashboard: true });
  for (const [label, text] of [
    ['5,000 quote marks on one line (10 KB)', '> '.repeat(5000) + 'the words'],
    ['20,000 quote marks with no spaces', '>'.repeat(20_000) + ' the words'],
    ['1,000 lines, each quoted one level deeper, then one 10,000 deep', Array.from({ length: 1000 }, (_, i) => '>'.repeat(i + 1) + ' a').join('\n') + '\n' + '>'.repeat(10_000) + ' the words'],
  ] as const) {
    const { nodes, error, ms } = render(page, text);
    assert.equal(error, '', `${label}: rich() threw`);
    assert.ok(ms < BOUND, `${label} took ${Math.round(ms)} ms`);
    assert.ok(all(nodes).some(n => n instanceof Text && n.data.includes('the words')), `${label}: the words are lost`);
    // a page can't lay out thousands of nested boxes either: nesting stops somewhere sensible, as emphasis does
    assert.ok(depth(nodes) < 100, `${label}: elements ${depth(nodes)} deep`);
  }
});

test('BREAK: a 1 MB line of > renders in near-linear time', () => {
  const page = loadRich({ dashboard: true });
  for (const unit of ['>', '> ']) {
    const { nodes, error, ms } = render(page, unit.repeat(Math.ceil(1_000_000 / unit.length)) + 'x');
    assert.equal(error, '', `1 MB of ${JSON.stringify(unit)}: rich() threw`);
    assert.ok(ms < BOUND_MB, `1 MB of ${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
    assert.ok(depth(nodes) < 100, `1 MB of ${JSON.stringify(unit)}: elements ${depth(nodes)} deep`);
  }
});
