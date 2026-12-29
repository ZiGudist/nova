import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filesVersion, LINK_MS, loadToken, startServer, wellFormedJson } from '../src/server.ts';

// a free port first: the server checks the Host header against the port it was given
const port = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); }); });
const home = mkdtempSync(join(tmpdir(), 'nova-server-test-'));
const token = loadToken(home);
const server = startServer({ home, cfg: { projects: {}, accounts: {} } } as any, {} as any, {} as any, port);
await new Promise(resolve => server.once('listening', resolve));
after(() => server.close());

const base = `http://127.0.0.1:${port}`;
const get = async (path: string, headers: Record<string, string> = {}) => { const r = await fetch(base + path, { headers }); return { status: r.status, body: await r.text() }; };
const link = async () => (await (await fetch(`${base}/api/links`, { method: 'POST', headers: { 'x-nova-token': token } })).json()).url as string;

test("GET / without the token gets the locked page, never the token: an agent's fetch of the dashboard comes away empty", async () => {
  for (const headers of [{}, { 'x-nova-token': 'wrong' }, { 'x-nova-token': token.slice(0, -1) }] as Record<string, string>[]) {
    const r = await get('/', headers);
    assert.equal(r.status, 401);
    assert.ok(!r.body.includes(token));
    assert.match(r.body, /nova open/);
  }
  assert.equal((await get('/api/state')).status, 401);
});

test('Nova.app gets the control center by sending the token as a header', async () => {
  const r = await get('/', { 'x-nova-token': token });
  assert.equal(r.status, 200);
  assert.ok(r.body.includes(`<meta name="nova-token" content="${token}">`));
});

test("a browser's one-time link works once, and only with the token to make it", async () => {
  assert.equal((await fetch(`${base}/api/links`, { method: 'POST' })).status, 401);
  const url = await link();
  assert.match(url, new RegExp(`^${base}/\\?link=[0-9a-f]{48}$`));
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('referrer-policy'), 'no-referrer');
  assert.ok((await first.text()).includes(token));
  const again = await get(new URL(url).pathname + new URL(url).search);
  assert.equal(again.status, 401);
  assert.ok(!again.body.includes(token));
  assert.equal((await get('/?link=' + 'a'.repeat(48))).status, 401);
});

test('a one-time link stops working after two minutes', async t => {
  const url = await link();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + LINK_MS + 1 });
  const r = await fetch(url);
  t.mock.timers.reset();
  assert.equal(r.status, 401);
});

test("the page's scripts and libraries still load without the token", async () => {
  assert.equal((await get('/env-lines.js')).status, 200);
});

test('a response is well-formed JSON whatever its strings hold, so the Mac app can always decode it', () => {
  // a lone half of a character pair, in a value and a key: Swift's JSONDecoder rejects the whole body over one
  const body = { text: 'broken \ud83d reply', ['k\udc00']: ['\ud800', 'end \udfff'], nested: { label: 'x\ud83dy' } };
  const out = wellFormedJson(body);
  assert.doesNotMatch(out, /\\ud[89a-f][0-9a-f]{2}/i);
  assert.deepEqual(JSON.parse(out), { text: 'broken \ufffd reply', 'k\ufffd': ['\ufffd', 'end \ufffd'], nested: { label: 'x\ufffdy' } });
  // whole characters, text that only reads like an escape, and the backslashes before a real one are kept
  const kept = { emoji: '😀 👨\u200d👩\u200d👧', text: 'a \\ud83d b', slashes: '\\\ud83d', both: '\\\\ud800 \\\\\udc00' };
  assert.deepEqual(JSON.parse(wellFormedJson(kept)), { ...kept, slashes: '\\\ufffd', both: '\\\\ud800 \\\\\ufffd' });
  assert.equal(wellFormedJson({ a: 1, b: [true, null] }), JSON.stringify({ a: 1, b: [true, null] }));
});

test('the control center serves its message renderer, the one the phone loads too, after core.js and before the parts that draw messages', async () => {
  const r = await fetch(`${base}/app/rich.js`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /^application\/javascript/);
  assert.equal(await r.text(), readFileSync(new URL('../web/app/rich.js', import.meta.url), 'utf8'));
  const page = (await get('/', { 'x-nova-token': token })).body;
  const at = (part: string) => page.indexOf(`<script src="/app/${part}.js"></script>`);
  assert.ok(at('core') >= 0 && at('core') < at('rich'), 'after core.js, whose helpers it uses for addresses and link chips');
  for (const part of ['home', 'thread', 'dock', 'news', 'activity']) assert.ok(at('rich') < at(part), part);
  // PR #3's second renderer is gone
  assert.equal((await get('/rich-text.js')).status, 404);
  assert.ok(!page.includes('rich-text.js'));
});

test("the dashboard's approvals carry the whole command, newlines and heredoc included, and approving still lets exactly that run once", async () => {
  process.env.NOVA_NO_AGENTS = '1';
  const own = mkdtempSync(join(tmpdir(), 'nova-server-approvals-'));
  process.env.NOVA_HOME = own;
  const { parseConfig } = await import('../src/config.ts');
  const { Store } = await import('../src/db.ts');
  const { Harness } = await import('../src/harness.ts');
  const { approvalKey } = await import('../src/approvals.ts');
  const p = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  const h = new Harness(parseConfig({ port: p, novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const srv = startServer(h, { status: () => 'idle', thinking: false } as any, {} as any, p);
  await new Promise(resolve => srv.once('listening', resolve));
  try {
    const t = loadToken(own);
    const agent = 'orbit/job12/builder';
    const command = `bash /m/scripts/ops.sh --stdin dev sql <<'SQL'\n${Array.from({ length: 40 }, (_, i) => `select ${i} from identity.users;`).join('\n')}\nSQL`;
    const a = h.approvals.request({ agent, tool: 'Bash', input: { command }, reason: 'ops.sh --stdin dev sql' });
    const state = await (await fetch(`http://127.0.0.1:${p}/api/state`, { headers: { 'x-nova-token': t } })).json() as any;
    const shown = state.approvals.find((x: any) => x.id === a.id);
    assert.equal(shown.exact, command, 'the command in full');
    assert.ok(command.length > 1000 && shown.summary.length === 400, 'while the summary is cut');
    assert.match(shown.exact, /\nselect 39 from identity\.users;\nSQL$/);
    const r = await fetch(`http://127.0.0.1:${p}/api/approvals/${a.id}`, { method: 'POST', headers: { 'x-nova-token': t, 'content-type': 'application/json' }, body: JSON.stringify({ approve: true }) });
    assert.equal(r.status, 200);
    assert.equal(h.approvals.consumeGrant(agent, approvalKey('Bash', { command: command.replace('select 39', 'select 40') })), false, 'another command is not approved');
    assert.equal(h.approvals.consumeGrant(agent, approvalKey('Bash', { command })), true, 'that very command, once');
    assert.equal(h.approvals.consumeGrant(agent, approvalKey('Bash', { command })), false, 'and only once');
  } finally {
    srv.close();
    srv.closeAllConnections();
  }
});

test("the state says which dashboard is on disk, and that changes when one of its files does, so open pages offer a reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-ui-version-'));
  const a = join(dir, 'a.js'), b = join(dir, 'b.js');
  writeFileSync(a, 'one'); writeFileSync(b, 'two');
  const first = filesVersion([a, b]);
  assert.match(first, /^[0-9a-f]{12}$/);
  assert.equal(filesVersion([a, b]), first, 'the same files on disk, the same fingerprint');
  const later = new Date(Date.now() + 60_000);
  utimesSync(b, later, later);
  assert.notEqual(filesVersion([a, b]), first, 'a file changed on disk, another fingerprint');
  assert.notEqual(filesVersion([a, join(dir, 'gone.js')]), filesVersion([a]), 'a missing file counts too');

  process.env.NOVA_NO_AGENTS = '1';
  const own = mkdtempSync(join(tmpdir(), 'nova-server-ui-'));
  process.env.NOVA_HOME = own;
  const { parseConfig } = await import('../src/config.ts');
  const { Store } = await import('../src/db.ts');
  const { Harness } = await import('../src/harness.ts');
  const p = await new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
  const h = new Harness(parseConfig({ port: p, novaAccount: 'personal', accounts: { personal: { label: 'P' } }, projects: {} }), new Store(':memory:'));
  const srv = startServer(h, { status: () => 'idle', thinking: false } as any, {} as any, p);
  await new Promise(resolve => srv.once('listening', resolve));
  try {
    const t = loadToken(own);
    const ui = async () => ((await (await fetch(`http://127.0.0.1:${p}/api/state`, { headers: { 'x-nova-token': t } })).json()) as any).ui;
    const now = await ui();
    assert.match(now, /^[0-9a-f]{12}$/);
    assert.equal(await ui(), now, 'steady while nothing changes');
  } finally {
    srv.close();
    srv.closeAllConnections();
  }
});
