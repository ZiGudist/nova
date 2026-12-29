// The new dashboard's Needs-you row: a Bash approval shows the whole command as it will run (newlines, heredoc input and
// all), built as text, from what /api/state sends. The page's own scripts run here in a VM on a small document of
// elements and text nodes, the way test/envfiles.test.ts runs env-lines.js.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

process.env.NOVA_NO_AGENTS = '1';
const home = mkdtempSync(join(tmpdir(), 'nova-needs-row-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { GITHUB_TOOL, ghCommandLine } = await import('../src/github.ts');

// ---------- a document of elements and text nodes, with a record of every innerHTML set ----------
class Text {
  nodeType = 3;
  data: string;
  constructor(data: string) { this.data = data; }
  get textContent(): string { return this.data; }
}
const htmlSet: { tag: string; value: string }[] = [];
class Element {
  nodeType = 1;
  tagName: string;
  children: (Element | Text)[] = [];
  className = '';
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  style: Record<string, unknown> = { setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v; } };
  tabIndex = -1;
  hidden = false;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get childElementCount(): number { return this.children.filter(c => c instanceof Element).length; }
  append(...nodes: (Element | Text | string)[]) { for (const n of nodes) this.children.push(typeof n === 'string' ? new Text(n) : n); }
  get textContent(): string { return this.children.map(c => c.textContent).join(''); }
  set textContent(v: string) { this.children = v === '' ? [] : [new Text(String(v))]; }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => names().includes(c),
      add: (...cs: string[]) => { this.className = [...new Set([...names(), ...cs])].join(' '); },
      remove: (...cs: string[]) => { this.className = names().filter(n => !cs.includes(n)).join(' '); },
      toggle: (c: string) => { const on = !names().includes(c); this.className = on ? [...names(), c].join(' ') : names().filter(n => n !== c).join(' '); return on; },
    };
  }
  // the page sets HTML only for the icon sprite's <template>; the test checks that nothing else does
  set innerHTML(v: string) { htmlSet.push({ tag: this.tagName, value: v }); }
  get content() { return { firstElementChild: new Element('svg') }; }
  /** This element and every element under it. */
  *all(): Generator<Element> { yield this; for (const c of this.children) if (c instanceof Element) yield* c.all(); }
}
const document = {
  createElement: (tag: string) => new Element(tag),
  createTextNode: (s: string) => new Text(String(s)),
  querySelector: () => ({ content: 'test-token' }),
  getElementById: () => null,
  activeElement: null,
};

// the dashboard's own scripts, in index.html's order, up to the one that draws Needs you
const page: Record<string, unknown> = { document, location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} }, matchMedia: () => ({ matches: true }), console };
createContext(page);
for (const f of ['core', 'model', 'home']) runInContext(readFileSync(new URL(`../web/app/${f}.js`, import.meta.url), 'utf8'), page, { filename: `web/app/${f}.js` });
/** The Needs-you rows the page draws for this /api/state, approvals only. */
function approvalRows(state: unknown): Element[] {
  page.__state = state;
  runInContext('S = __state;', page);
  return [...(runInContext("needsYou().filter(it => it.kind === 'approval').map(needRow)", page) as Element[])];
}

// ---------- a real Nova server, for the approvals exactly as /api/state sends them ----------
const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
const server = startServer(h, { status: () => 'idle', thinking: false } as any, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => { server.close(); server.closeAllConnections(); });
const state = async () => (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-nova-token': loadToken(home) } })).json() as Promise<any>;

// over 1,000 characters with a heredoc, and markup that must stay text
const command = `bash /m/scripts/ops.sh --stdin dev sql <<'SQL'\n-- <img src=x onerror=alert(1)> <script>alert(2)</script>\n${Array.from({ length: 40 }, (_, i) => `select ${i} from identity.users;`).join('\n')}\nSQL`;

test('a Bash approval on the Needs-you row shows the whole command, as it will run, while the summary is cut', async () => {
  const a = h.approvals.request({ agent: 'orbit/job12/builder', tool: 'Bash', input: { command }, reason: 'ops.sh --stdin dev sql' });
  const st = await state();
  const sent = st.approvals.find((x: any) => x.id === a.id);
  assert.ok(command.length > 1000 && sent.summary.length === 400, 'the summary /api/state sends is cut at 400 characters');
  assert.equal(sent.exact, command, '/api/state still sends the exact call');

  const row = approvalRows(st).find(r => r.dataset.key === `a${a.id}`);
  assert.ok(row, 'the approval has its row');
  const blocks = [...row.all()].filter(e => e.tagName === 'PRE');
  assert.equal(blocks.length, 1, 'one block for the command');
  const [pre] = blocks;
  assert.ok(pre.classList.contains('exact'));
  assert.equal(pre.textContent, command, 'the command byte for byte: every line, the heredoc and its end');
  assert.match(pre.textContent, /\nselect 39 from identity\.users;\nSQL$/);
  assert.equal(pre.tabIndex, 0, 'a block that scrolls is reachable by keyboard');
  assert.equal(pre.getAttribute('aria-label'), 'The exact command');
  assert.ok(![...row.all()].some(e => e.tagName === 'CODE' && e.textContent === sent.summary), 'the cut summary is not what the row shows');
  // built as text: the only HTML the page sets is its own icon sprite, and none of the command is in it
  assert.ok(htmlSet.length > 0 && htmlSet.every(x => x.tag === 'TEMPLATE' && x.value.startsWith('<svg')), 'innerHTML only for icons');
  assert.ok(!htmlSet.some(x => /onerror|select \d|identity\.users|<script/.test(x.value)), 'no part of the command goes in as HTML');
  assert.ok([...pre.children].every(c => c instanceof Text), 'the block holds text, not elements');
  h.approvals.decide(a.id, false);
});

test("a GitHub write through Nova's github tool shows on the row as the gh command line Nova runs", async () => {
  // a body over several lines, with a quote and markup, as the tool stores it: gh's arguments and the repository
  const call = { args: ['issue', 'comment', '7', '--body', "It's fixed in #8.\n<b>Thanks</b> <script>alert(1)</script>"], repo: 'owner/name' };
  const line = ghCommandLine(call);
  assert.equal(line, "gh issue comment -R owner/name 7 --body 'It'\\''s fixed in #8.\n<b>Thanks</b> <script>alert(1)</script>'");
  const a = h.approvals.request({ agent: 'orbit/job12/builder', tool: GITHUB_TOOL, input: call, reason: 'a GitHub write', summary: line });
  const st = await state();
  const sent = st.approvals.find((x: any) => x.id === a.id);
  assert.equal(sent.exact, line, "/api/state sends the gh command line, not the tool's JSON input");

  const row = approvalRows(st).find(r => r.dataset.key === `a${a.id}`);
  assert.ok(row, 'the approval has its row');
  const blocks = [...row.all()].filter(e => e.tagName === 'PRE');
  assert.equal(blocks.length, 1, 'one block for the command, as for a Bash approval');
  const [pre] = blocks;
  assert.ok(pre.classList.contains('exact'));
  assert.equal(pre.textContent, line, 'the gh command line byte for byte, every line of the body');
  assert.equal(pre.getAttribute('aria-label'), 'The exact command');
  assert.ok([...pre.children].every(c => c instanceof Text), 'the block holds text, not elements');
  assert.ok(!htmlSet.some(x => /Thanks|alert\(1\)/.test(x.value)), 'no part of the command goes in as HTML');
  h.approvals.decide(a.id, false);
});

test("an approval that isn't a shell command keeps its summary on the row", async () => {
  const input = { channel: '#orbit-dev', text: 'The release notes for version 3 are ready.' };
  const a = h.approvals.request({ agent: 'orbit/lead.orbit-a', tool: 'mcp__slack__send_message', input, reason: 'it changes something in slack' });
  const st = await state();
  const sent = st.approvals.find((x: any) => x.id === a.id);
  const row = approvalRows(st).find(r => r.dataset.key === `a${a.id}`);
  assert.ok(row, 'the approval has its row');
  assert.ok(![...row.all()].some(e => e.tagName === 'PRE'), 'no command block');
  assert.ok([...row.all()].some(e => e.tagName === 'CODE' && e.textContent === sent.summary), 'its summary, as before');
  h.approvals.decide(a.id, false);
});

test("an older Nova's /api/state, without exact, still shows the summary", () => {
  const rows = approvalRows({ approvals: [{ id: 901, at: Date.now(), agent: 'nova', tool: 'Bash', input: '{}', summary: 'git status', reason: 'x', status: 'pending', job_id: null }], jobs: [], chat: [], projects: [], accounts: {} });
  assert.equal(rows.length, 1);
  assert.ok(![...rows[0].all()].some(e => e.tagName === 'PRE'));
  assert.ok([...rows[0].all()].some(e => e.tagName === 'CODE' && e.textContent === 'git status'));
});

test('the command block keeps every line and scrolls inside the row, in the monospace font', () => {
  const css = readFileSync(new URL('../web/app.css', import.meta.url), 'utf8');
  const rule = /\.nrow \.what pre\.exact\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /white-space:\s*pre\s*;/, 'lines kept as written, not wrapped');
  assert.match(rule, /overflow:\s*auto/, 'scrolls when long or wide');
  assert.match(rule, /max-height:\s*\d+px/, 'a long command stays a block, not the whole page');
  assert.match(css, /^\.mono, code, kbd, pre \{ font-family: var\(--mono\); \}$/m, 'pre is monospace');
});
