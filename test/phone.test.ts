import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createDecipheriv, createECDH, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { blocks, loadRich } from './rich-dom.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-phone-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { PAIR_MS, PAIR_TRIES, PHONE_CSP, Phones, startPhoneServer } = await import('../src/phone.ts');
const { Push } = await import('../src/push.ts');
const { liveState } = await import('../src/runtime.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type Step = import('../src/steps.ts').Step;
type Side = import('../src/call.ts').Side;
const { exactCall } = await import('../src/approvals.ts');
const { GITHUB_TOOL, ghCommandLine } = await import('../src/github.ts');

// two free ports at once, so they can't be the same one
const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-phone-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } }, phone: { port: phonePort, hosts: ['Mac.Tail1234.ts.net'] } }), new Store(':memory:'));
(h as any).tick = async () => {};
const nova = new Nova(h);
nova.runAgent = async () => ({ sessionId: 's', text: 'On it.', structured: null, isError: false, usageLimited: false, costUsd: 0 });
const phones = new Phones(h.store);
const main = startServer(h, nova, {} as any, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort);
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const mainToken = loadToken(home);

// a phone's push keys, and a push service that reads what it is sent the way the phone would (RFC 8291)
const ua = createECDH('prime256v1'); ua.generateKeys();
const uaAuth = randomBytes(16);
const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: uaAuth.toString('base64url') };
function open(body: Buffer): any {
  const salt = body.subarray(0, 16), idlen = body[20], theirs = body.subarray(21, 21 + idlen), sealed = body.subarray(21 + idlen);
  const ikm = Buffer.from(hkdfSync('sha256', ua.computeSecret(theirs), uaAuth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), theirs]), 32));
  const d = createDecipheriv('aes-128-gcm', Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)), Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)));
  d.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2, 'one record, ending in its delimiter');
  return JSON.parse(plain.subarray(0, -1).toString());
}
const push = new Push(h);
push.gather = 20;
const outbox: { url: string; headers: Record<string, string>; payload: any }[] = [];
const answers = new Map<string, number>();
push.post = async (url, init) => { outbox.push({ url, headers: init.headers as Record<string, string>, payload: open(Buffer.from(init.body as Uint8Array)) }); return new Response(null, { status: answers.get(url) ?? 201 }); };
phones.push = push;
push.watch();

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asMac = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: { 'x-nova-token': mainToken, ...json, ...(init.headers as any) } });
const asPhone = (token: string, path: string, init: RequestInit = {}) => fetch(P + path, { ...init, headers: { authorization: `Bearer ${token}`, ...json, ...(init.headers as any) } });
const post = (token: string, path: string, body: unknown) => asPhone(token, path, { method: 'POST', body: JSON.stringify(body) });
const pairWith = (code: string, name = 'Test iPhone') => fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name }) });
const newCode = async () => (await (await asMac('/api/phones/pair', { method: 'POST' })).json()) as { code: string; url: string; qr: string[]; until: number };
const paired = async (name = 'Test iPhone') => { const r = await pairWith((await newCode()).code, name); assert.equal(r.status, 200); return (await r.json()).token as string; };
const state = async (token: string) => (await asPhone(token, '/api/state')).json() as Promise<any>;
const settle = async () => { for (let i = 0; i < 100 && nova.thinking; i++) await new Promise(r => setTimeout(r, 10)); };
/** What the runtime does with a run's steps (runtime.ts), for a stand-in run: its row starts afresh, then each step is kept there and announced. */
const runSteps = (spec: RunSpec) => { const live = liveState(h.store, spec); live.start(); return (s: Step) => { live.step(s); spec.onStep?.(s); }; };
/** The same code with its first letter changed. */
const wrong = (code: string) => (code[0] === 'A' ? 'B' : 'A') + code.slice(1);

test("the phone's page and files load without a token, carry none, and the page allows no inline script", async () => {
  // the control center's own page and files, as the Mac has them, and the Home Screen app's
  for (const path of ['/', '/app.css', '/theme.js', '/app/core.js', '/app/rich.js', '/app/phone.js', '/app/dock.js', '/app/boot.js', '/nova-mark.js', '/nova-mark.png', '/manifest.webmanifest', '/icon-180.png', '/icon-512.png', '/sw.js']) {
    const r = await fetch(P + path);
    assert.equal(r.status, 200, path);
    assert.ok(!Buffer.from(await r.arrayBuffer()).toString('latin1').includes(mainToken), path);
  }
  const csp = (await fetch(P + '/')).headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal((await fetch(P + '/phone.ts')).status, 404);
});

test("the phone runs the dashboard's own message renderer, loaded before the chat, and it draws a code block there on its own", async () => {
  const r = await fetch(P + '/app/rich.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /^application\/javascript/);
  const served = await r.text();
  assert.equal(served, readFileSync(new URL('../web/app/rich.js', import.meta.url), 'utf8'), 'the same file as the dashboard: one renderer');
  // a file of the page's own origin, so the page's script-src 'self' lets it run; scripts run in order
  const page = await (await fetch(P + '/')).text();
  assert.ok(page.includes('<script src="/app/rich.js"></script>'));
  assert.ok(page.indexOf('/app/rich.js') < page.indexOf('/app/dock.js'), 'the renderer is there before the chat');
  // the bytes the phone got, run without the dashboard's core.js: a fenced block becomes a code area with Copy
  const { render } = loadRich({ source: served });
  const [b] = blocks(render('Run:\n```bash\nnpm test  \n```'));
  assert.deepEqual([b.lang, b.code, b.copy.textContent], ['bash', 'npm test  ', 'Copy']);
  // the chat draws its messages with it, and has no renderer of its own
  const dock = await (await fetch(P + '/app/dock.js')).text();
  assert.match(dock, /m\.append\(rich\(/);
  assert.doesNotMatch(dock, /(function|const|let) rich\b/);
  // nothing but the control center's own files: no source, no terminal library, no old phone app
  for (const path of ['/app.js', '/rich.js', '/rich-text.js', '/index.html', '/phone/app.js', '/src/server.ts', '/vendor/xterm.js', '/characters/johnny.json']) assert.equal((await fetch(P + path)).status, 404, path);
});

test("every route but pairing needs a paired phone's token, and the main token never works there", async () => {
  const routes: [string, string][] = [['GET', '/api/state'], ['GET', '/api/events'], ['POST', '/api/say'], ['POST', '/api/approvals/1'], ['POST', '/api/objectives/1/start'], ['POST', '/api/chat/1/choose'], ['POST', '/api/unpair']];
  for (const [method, path] of routes) {
    for (const headers of [{}, { authorization: `Bearer ${mainToken}` }, { 'x-nova-token': mainToken }, { authorization: `Bearer nvp_${'A'.repeat(43)}` }] as Record<string, string>[]) {
      const r = await fetch(P + path, { method, headers: { ...json, ...headers }, body: method === 'POST' ? '{"text":"hi","approve":true,"answer":"x"}' : undefined });
      assert.equal(r.status, 401, `${method} ${path} with ${Object.keys(headers).join() || 'nothing'}`);
      await r.body?.cancel();
    }
  }
});

test("a phone reaches the control center's routes but what stays on the Mac, and its token opens nothing on the main port", async () => {
  const t = await paired();
  for (const path of ['/api/phones', '/api/mail', '/api/pulls', '/api/activity']) assert.equal((await asPhone(t, path)).status, 200, path);
  for (const [method, path] of [['GET', '/api/terminals'], ['GET', '/api/env?project=demo'], ['POST', '/api/links'], ['POST', '/api/phones/pair'], ['POST', '/api/terminals/personal/input']]) {
    const r = await asPhone(t, path, method === 'POST' ? { method, body: '{}' } : {});
    assert.equal(r.status, 403, path);
    assert.match((await r.json()).error, /^That stays on your Mac: /, path);
  }
  // a merge needs the commit he saw, from the phone as on the Mac
  assert.equal((await post(t, '/api/pulls/demo/1/merge', {})).status, 400);
  for (const headers of [{ 'x-nova-token': t }, { authorization: `Bearer ${t}` }] as Record<string, string>[]) {
    assert.equal((await fetch(M + '/api/state', { headers })).status, 401);
    assert.equal((await fetch(M + '/', { headers })).status, 401);
  }
});

test('only the main token makes a pairing code, and its QR code opens the tailnet address', async () => {
  assert.equal((await fetch(M + '/api/phones/pair', { method: 'POST' })).status, 401);
  const { code, url, qr } = await newCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(url, `https://mac.tail1234.ts.net/#pair=${code}`);
  assert.equal(qr.length, 29);
  const list = await (await asMac('/api/phones')).json();
  assert.equal(list.on, true);
  assert.equal(list.address, 'https://mac.tail1234.ts.net');
  assert.ok(list.pairing && !JSON.stringify(list).includes(code), 'the list says a code is open, never which');
});

test('a pairing code works once, five wrong tries end it, and it runs out after five minutes', async t => {
  phones.cancelCode();
  assert.equal((await pairWith('ABCD2345')).status, 410, 'no code open');
  const { code } = await newCode();
  for (let i = 1; i < PAIR_TRIES; i++) {
    const r = await pairWith(wrong(code));
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, new RegExp(`${PAIR_TRIES - i} tr`));
  }
  assert.match((await (await pairWith(wrong(code))).json()).error, /Too many wrong tries/);
  assert.equal((await pairWith(code)).status, 410, 'the right code no longer works after five wrong ones');

  const second = (await newCode()).code;
  const ok = await pairWith(`${second.slice(0, 4).toLowerCase()} - ${second.slice(4)}`, 'Loose typing');
  assert.equal(ok.status, 200, 'case, spaces and the dash do not matter');
  assert.match((await ok.json()).token, /^nvp_[A-Za-z0-9_-]{43}$/);
  assert.equal((await pairWith(second)).status, 410, 'a code pairs one phone only');

  const third = (await newCode()).code;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + PAIR_MS + 1 });
  const late = await pairWith(third);
  t.mock.timers.reset();
  assert.equal(late.status, 410);
  assert.equal((await fetch(P + '/api/pair', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ code: third }) })).status, 415, 'JSON only: a plain form from another page needs no preflight');
});

test('the Mac keeps only a hash of each phone token', async () => {
  const t = await paired('Hash check');
  const rows = h.store.all<any>('SELECT * FROM phones');
  assert.ok(!JSON.stringify(rows).includes(t));
  assert.ok(rows.some(r => r.name === 'Hash check' && r.token_hash === createHash('sha256').update(t).digest('hex')));
  const list = await (await asMac('/api/phones')).json();
  assert.ok(!JSON.stringify(list).includes('token_hash'));
});

test("only this Mac's names for the phone listener are answered", async () => {
  const status = (host: string) => new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: phonePort, path: '/', headers: { host } }, res => { res.resume(); resolve(res.statusCode!); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await status('evil.example'), 403);
  assert.equal(await status(`127.0.0.1:${port}`), 403, "the dashboard's address is not the phone's");
  assert.equal(await status('mac.tail1234.ts.net'), 200);
  assert.equal(await status('MAC.TAIL1234.TS.NET'), 200);
  assert.equal(await status(`localhost:${phonePort}`), 200);
});

test("talking from the phone reaches Nova, and its state is the Mac's with this phone's own parts, and no token", async () => {
  const t = await paired();
  assert.equal((await post(t, '/api/say', { text: '  ' })).status, 400);
  assert.equal((await post(t, '/api/say', { text: 'how is demo doing?' })).status, 200);
  await settle();
  const s = await state(t), mac = await (await asMac('/api/state')).json();
  // the Mac's page runs on the phone, so it gets the Mac's state; of the terminals nothing, and this phone's own parts
  assert.deepEqual(Object.keys(s).sort(), [...Object.keys(mac).filter(k => k !== 'terminalBusy'), 'call', 'phone', 'push'].sort());
  // of live calls, whether they are set up, on which service, and whether the call on is this phone's, with whom
  assert.deepEqual(s.call, { ready: false, mine: false, as: null, provider: 'openai' });
  assert.deepEqual(s.chat.slice(-2).map((c: any) => [c.who, c.text]), [['ziad', 'how is demo doing?'], ['nova', 'On it.']]);
  assert.equal(s.chat.at(-2).about.projectLabel, 'Demo');
  const text = JSON.stringify(s);
  for (const secret of [mainToken, t]) assert.ok(!text.includes(secret));
});

test("the Mac's and the phone's state show Nova's steps live, then on its reply with how long it worked", async () => {
  const t = await paired();
  const before = nova.runAgent;
  let go!: () => void;
  const gate = new Promise<void>(r => (go = r));
  nova.runAgent = async spec => {
    const step = runSteps(spec);
    step({ at: Date.now(), kind: 'thought', label: 'Looking at the demo jobs' });
    step({ at: Date.now(), kind: 'step', label: 'Listing the jobs' });
    await gate;
    return { sessionId: 's', text: 'Demo has no jobs running.', structured: null, isError: false, usageLimited: false, costUsd: 0 };
  };
  try {
    await post(t, '/api/say', { text: 'what is demo doing?' });
    const mac = await (await asMac('/api/state')).json() as any, phone = await state(t);
    for (const s of [mac, phone]) {
      assert.equal(s.nova.thinking, true);
      assert.equal(typeof s.nova.live.since, 'number');
      assert.deepEqual(s.nova.live.steps.map((x: any) => [x.kind, x.label]), [['thought', 'Looking at the demo jobs'], ['step', 'Listing the jobs']]);
      assert.deepEqual(Object.keys(s.nova.live.steps[0]).sort(), ['at', 'kind', 'label']);
    }
    go();
    await settle();
    const after = [await (await asMac('/api/state')).json() as any, await state(t)];
    for (const s of after) {
      assert.deepEqual(s.nova, { thinking: false, live: null });
      const [said, answer] = s.chat.slice(-2);
      assert.deepEqual([said.who, said.steps, said.worked_ms], ['ziad', null, null]);
      assert.equal(answer.text, 'Demo has no jobs running.');
      assert.deepEqual(answer.steps.map((x: any) => x.label), ['Looking at the demo jobs', 'Listing the jobs']);
      assert.equal(typeof answer.worked_ms, 'number');
    }
  } finally {
    go();
    nova.runAgent = before;
    await settle();
  }
});

test("the Mac's and the phone's state stay well-formed JSON when a step or a chat line holds half a character pair", async () => {
  // Node writes a lone half as a "\ud83d" escape, Swift's JSONDecoder rejects the whole state over it, and the Mac app
  // then shows Nova as not running for as long as that line is in the chat
  const lone = /\\ud[89a-f][0-9a-f]{2}/i;
  const t = await paired();
  const before = nova.runAgent;
  let go!: () => void;
  const gate = new Promise<void>(r => (go = r));
  nova.runAgent = async spec => {
    // straight to the run's live state, past the labeller: what is kept and sent stays well-formed whatever comes in
    runSteps(spec)({ at: Date.now(), kind: 'step', label: 'Reading broken \ud83d name' });
    await gate;
    return { sessionId: 's', text: 'Done \udc00 here.', structured: null, isError: false, usageLimited: false, costUsd: 0 };
  };
  const bodies = async () => [await (await asMac('/api/state')).text(), await (await asPhone(t, '/api/state')).text()];
  try {
    await post(t, '/api/say', { text: 'what about \ud800 this?' });
    for (const body of await bodies()) {
      assert.doesNotMatch(body, lone);
      assert.equal(JSON.parse(body).nova.live.steps.at(-1).label, 'Reading broken \ufffd name');
    }
    go();
    await settle();
    for (const body of await bodies()) {
      assert.doesNotMatch(body, lone);
      const [said, answer] = JSON.parse(body).chat.slice(-2);
      assert.deepEqual([said.text, answer.text, answer.steps[0].label], ['what about \ufffd this?', 'Done \ufffd here.', 'Reading broken \ufffd name']);
    }
  } finally {
    go();
    nova.runAgent = before;
    await settle();
  }
});

test("an old reply stored before labels were cleaned still reaches the Mac's and the phone's state as well-formed JSON", async () => {
  // SQLite swaps a lone half of a character pair for U+FFFD as it stores text, so an old row can carry one only inside
  // the JSON it holds: steps and choices written by JSON.stringify as a "\ud83d" escape, which JSON.parse turns back
  const lone = /\\ud[89a-f][0-9a-f]{2}/i;
  const t = await paired();
  const oldSteps = '[{"at":1,"kind":"step","label":"Reading \\ud83d old.ts"},{"at":2,"kind":"thought","label":"\\udc00 half"},{"at":3,"kind":"step","label":"\\\\\\ud800 after a backslash"}]';
  const oldChoices = '{"question":"Pick \\ud800","options":[{"label":"Yes \\udfff","value":"y"}]}';
  // the text column as raw bytes: the three-byte form of U+D83D that no UTF-8 encoder writes
  const id = Number(h.store.run(`INSERT INTO chat (at, who, text, steps, worked_ms, choices) VALUES (?, 'nova', CAST(X'6F6C6420EDA0BD207265706C79' AS TEXT), ?, 1234, ?)`, Date.now(), oldSteps, oldChoices).lastInsertRowid);
  /** Every string in a parsed body, keys too. */
  const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...strings(x)]) : []);
  try {
    for (const r of [await asMac('/api/state'), await asPhone(t, '/api/state')]) {
      const bytes = Buffer.from(await r.arrayBuffer());
      // strict UTF-8, as Swift's JSONDecoder reads it, with no escape for half a pair
      const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      assert.doesNotMatch(body, lone);
      const parsed = JSON.parse(body);
      for (const s of strings(parsed)) assert.ok(s.isWellFormed(), JSON.stringify(s));
      const row = parsed.chat.find((c: { id: number }) => c.id === id);
      assert.ok(row, 'the old row is in the state');
      assert.deepEqual(row.steps.map((s: { label: string }) => s.label), ['Reading � old.ts', '� half', '\\� after a backslash']);
      assert.equal(row.worked_ms, 1234);
      assert.deepEqual(strings(row.choices), ['question', 'Pick �', 'options', 'label', 'Yes �', 'value', 'y']);
      assert.ok(row.text.startsWith('old ') && row.text.endsWith(' reply') && !row.text.slice(4, -6).includes('\ud83d'), JSON.stringify(row.text));
    }
  } finally {
    h.store.run('DELETE FROM chat WHERE id = ?', id);
  }
});

test('"merge 12" from the phone merges nothing: its answer offers the merge dialog instead', async () => {
  const t = await paired();
  const pulls = h.pulls as any, was = { all: pulls.all, merge: pulls.merge }, merged: unknown[] = [];
  pulls.all = () => [{ project: 'demo', repo: 'owner/name', base: 'main', open: [{ number: 12, title: 'Faster export', base: 'main', headOid: 'c'.repeat(40), ours: true, draft: false, fork: false, mergeable: 'MERGEABLE', checkList: [] }], recent: [], at: Date.now() }];
  pulls.merge = async (...a: unknown[]) => { merged.push(a); return 'merged'; };
  try {
    const r = await (await post(t, '/api/say', { text: 'merge 12 anyway' })).json();
    assert.match(r.reply, /^Merge #12 "Faster export" into main\? Open its merge dialog/);
    assert.equal(merged.length, 0);
  } finally { Object.assign(pulls, was); }
});

test("an approval shows the exact command, and the phone's answer is recorded under the phone's name", async () => {
  const t = await paired('Owner’s iPhone');
  const command = 'npm publish --access public && echo "published"';
  const a = h.approvals.request({ agent: 'demo/job1/operator', tool: 'Bash', input: { command }, reason: 'publishing needs Owner' });
  const shown = (await state(t)).approvals.find((x: any) => x.id === a.id);
  assert.equal(shown.exact, command);
  assert.equal((await post(t, `/api/approvals/${a.id}`, { approve: 'yes' })).status, 400, 'true or false, nothing looser');
  assert.equal((await post(t, `/api/approvals/${a.id}`, { approve: true })).status, 200);
  assert.equal(h.approvals.get(a.id)!.status, 'approved');
  assert.match(h.store.get<any>("SELECT text FROM chat WHERE who = 'system' ORDER BY id DESC LIMIT 1")!.text, new RegExp(`^Owner approved #${a.id} on Owner’s iPhone: npm publish`));
  assert.equal((await post(t, `/api/approvals/${a.id}`, { approve: false })).status, 409, 'decided once');
});

test("a GitHub write's approval reads as the gh command line Nova runs, in exactCall and on the phone", async () => {
  const t = await paired('GitHub phone');
  const call = { args: ['pr', 'comment', '12', '--body', 'Looks good.\nShip it once CI is green.'], repo: 'owner/name' };
  const line = ghCommandLine(call);
  assert.equal(line, "gh pr comment -R owner/name 12 --body 'Looks good.\nShip it once CI is green.'");
  const a = h.approvals.request({ agent: 'demo/job1/builder', tool: GITHUB_TOOL, input: call, reason: 'a GitHub write', summary: line });
  assert.equal(exactCall(a), line, "exactCall gives the gh command line, not the tool's JSON input");
  assert.equal(exactCall({ tool: 'Bash', input: JSON.stringify({ command: 'npm publish' }) }), 'npm publish', 'a Bash command as before');
  assert.equal(exactCall({ tool: 'mcp__slack__send_message', input: JSON.stringify({ text: 'hi' }) }), '{\n  "text": "hi"\n}', 'any other tool, everything it would be sent');
  // the phone draws a.exact on its Needs you row, as the Mac does (web/app/home.js approvalCall)
  const shown = (await state(t)).approvals.find((x: any) => x.id === a.id);
  assert.deepEqual([shown.tool, shown.exact], [GITHUB_TOOL, line]);
  h.approvals.decide(a.id, false);
});

test("Start and Don't start from the phone", async () => {
  const t = await paired('Starter');
  const one = await h.objectives.propose({ project: 'demo', title: 'Add CSV export', objective: 'Export the table as CSV.', done_when: ['a CSV downloads'] });
  const two = await h.objectives.propose({ project: 'demo', title: 'Dark mode', objective: 'x', done_when: ['d'] });
  const shown = (await state(t)).objectives.find((o: any) => o.id === one.id);
  assert.deepEqual([shown.title, shown.label, shown.done_when], ['Add CSV export', 'Demo', ['a CSV downloads']]);
  assert.equal((await post(t, `/api/objectives/${one.id}/start`, {})).status, 200);
  assert.deepEqual([h.objectives.get(one.id)!.status, h.objectives.get(one.id)!.decided_by], ['started', 'Owner, on Starter']);
  assert.equal((await post(t, `/api/objectives/${two.id}/drop`, {})).status, 200);
  assert.equal(h.objectives.get(two.id)!.status, 'cancelled');
  assert.equal((await post(t, `/api/objectives/${one.id}/drop`, {})).status, 409);
});

test("a press on one of Nova's buttons answers its question once", async () => {
  const t = await paired();
  const id = h.store.say('nova', 'Two ways to keep the exports.');
  h.store.setChoices(id, { question: 'Which store?', options: [{ label: 'Postgres' }, { label: 'S3 files' }], recommended: true });
  assert.equal((await post(t, `/api/chat/${id}/choose`, { answer: 'Postgres' })).status, 200);
  await settle();
  assert.equal(h.store.get<any>('SELECT chosen FROM chat WHERE id = ?', id)!.chosen, 'Postgres');
  assert.equal((await post(t, `/api/chat/${id}/choose`, { answer: 'S3 files' })).status, 409);
});

test("the phone's stream says when something changed, and revoking the phone cuts the stream and the token at once", async () => {
  const t = await paired('To cut');
  const r = await asPhone(t, '/api/events');
  const reader = r.body!.getReader(), dec = new TextDecoder();
  assert.match(dec.decode((await reader.read()).value), /data: hello/);
  h.store.changed('test');
  assert.match(dec.decode((await reader.read()).value), /data: changed/);

  const id = phones.list().find(p => p.name === 'To cut')!.id;
  assert.equal((await asMac(`/api/phones/${id}/revoke`, { method: 'POST' })).status, 200);
  let rest = '';
  for (;;) { const { value, done } = await reader.read(); if (done) break; rest += dec.decode(value); }
  assert.match(rest, /event: revoked/);
  assert.equal((await asPhone(t, '/api/state')).status, 401);
  assert.equal((await asMac(`/api/phones/${id}/revoke`, { method: 'POST' })).status, 404);
  assert.ok(!phones.list().some(p => p.id === id));
});

test('a phone can forget itself, and a number is never given to another phone', async () => {
  const t = await paired('Forgetful');
  const id = phones.list().find(p => p.name === 'Forgetful')!.id;
  assert.equal((await post(t, '/api/unpair', {})).status, 200);
  assert.equal((await asPhone(t, '/api/state')).status, 401);
  await paired('Next');
  assert.ok(phones.list().find(p => p.name === 'Next')!.id > id, "the activity log's #N always means one phone");
});

/** A paired phone with notifications on, at its own push address. */
const subscribed = async (name: string) => {
  const t = await paired(name), endpoint = `https://web.push.apple.com/QG-${name.replace(/\W/g, '')}`;
  assert.equal((await post(t, '/api/push', { subscription: { endpoint, keys } })).status, 200);
  return { t, endpoint, id: phones.list().find(p => p.name === name)!.id };
};
const pushed = (endpoint: string) => outbox.filter(o => o.url === endpoint);
const gathered = () => new Promise(r => setTimeout(r, 150));

test('a phone turns notifications on only with a real push service, and the first one opens on the phone', async () => {
  const t = await paired('Pusher');
  assert.deepEqual((await state(t)).push, { key: push.keys.publicKey, on: false });
  const endpoint = 'https://web.push.apple.com/QG-Pusher';
  assert.equal((await post(t, '/api/push', { subscription: { endpoint: 'https://evil.example/push', keys } })).status, 400);
  assert.equal((await post(t, '/api/push', { subscription: { endpoint: 'http://127.0.0.1:4747/api/say', keys } })).status, 400, 'never a local address');
  assert.equal((await post(t, '/api/push', { subscription: { endpoint, keys: { ...keys, p256dh: 'BAAA' } } })).status, 400);
  assert.equal((await post(t, '/api/push', { subscription: { endpoint, keys: { ...keys, auth: 'short' } } })).status, 400);
  outbox.length = 0;
  assert.deepEqual(await (await post(t, '/api/push', { subscription: { endpoint, keys } })).json(), { on: true });
  await gathered();
  const [first] = pushed(endpoint);
  assert.equal(first.headers['Content-Encoding'], 'aes128gcm');
  assert.ok(Number(first.headers.TTL) > 0);
  assert.match(first.headers.Authorization, new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${push.keys.publicKey}$`));
  assert.deepEqual([first.payload.title, first.payload.view, typeof first.payload.badge], ['Notifications are on', 'needs', 'number']);
  assert.equal((await state(t)).push.on, true);
  assert.ok((await (await asMac('/api/phones')).json()).phones.find((p: any) => p.name === 'Pusher').push);
  outbox.length = 0;
  assert.deepEqual(await (await post(t, '/api/push/test', {})).json(), { on: true, sent: 1 }, 'a test waits for the push service, so it can say whether it went');
  assert.equal(pushed(endpoint)[0].payload.title, 'A test from Nova');
  assert.equal((await asPhone(t, '/api/push', { method: 'DELETE' })).status, 200);
  assert.equal((await state(t)).push.on, false, 'and off again from the phone');
});

test("what needs Owner reaches the phone even in quiet hours, Nova's news waits for them to end, and nothing comes while Nova is on screen", async () => {
  const { t, endpoint } = await subscribed('Away');
  outbox.length = 0;
  const a = h.approvals.request({ agent: 'demo/job9/operator', tool: 'Bash', input: { command: 'terraform apply' }, reason: 'a cloud change' });
  await gathered();
  assert.deepEqual(pushed(endpoint).map(o => [o.payload.title, o.payload.body, o.payload.view, o.headers.Urgency]), [[`Approval #${a.id} needs you`, 'demo/job9/operator: terraform apply', 'needs', 'high']]);

  const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  h.cfg.quietHours = { start: hhmm(new Date(Date.now() - 3_600_000)), end: hhmm(new Date(Date.now() + 3_600_000)) };
  outbox.length = 0;
  h.store.say('nova', 'The export is done.', {}, 'reply');
  const b = h.approvals.request({ agent: 'demo/job9/operator', tool: 'Bash', input: { command: 'terraform destroy' }, reason: 'a cloud change' });
  await gathered();
  assert.deepEqual(pushed(endpoint).map(o => o.payload.title), [`Approval #${b.id} needs you`], 'quiet hours hold the news, not the approval');
  h.cfg.quietHours = undefined;

  outbox.length = 0;
  h.store.say('nova', 'Morning: **all green**.', {}, 'reply');
  await gathered();
  assert.deepEqual(pushed(endpoint).map(o => [o.payload.title, o.payload.body, o.payload.view, o.headers.Urgency]), [['Nova', 'Morning: all green.', 'talk', 'normal']]);

  await post(t, '/api/presence', { visible: true });
  outbox.length = 0;
  h.store.say('nova', 'You are reading this in the app.', {}, 'reply');
  await gathered();
  assert.equal(pushed(endpoint).length, 0, 'the app is on screen: it shows the line itself');
  await post(t, '/api/presence', { visible: false });
  h.store.say('nova', 'And now the app is closed.', {}, 'reply');
  await gathered();
  assert.deepEqual(pushed(endpoint).map(o => o.payload.body), ['And now the app is closed.']);
});

test("pushes follow attention: failures, briefs, Nova's replies to him and its questions, never work merely starting or finishing; a burst becomes a few", async () => {
  const { endpoint } = await subscribed('Jobs');
  outbox.length = 0;
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Ship the export', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  await gathered();
  h.store.updateJob(job, { status: 'done', pr_url: 'https://github.com/nova-scratch/demo/pull/7' });
  await gathered();
  assert.equal(pushed(endpoint).length, 0, 'a new job and a finished one are on the board, not in his pocket');
  const other = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Flaky test', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  await gathered();
  h.store.updateJob(other, { phase: 'prepare' });
  h.store.updateJob(other, { status: 'failed', result: 'git fetch failed' });
  await gathered();
  h.store.say('nova', 'Morning. Two pull requests wait for you.', {}, 'brief');
  h.store.say('nova', 'A lead finished its job.');
  await gathered();
  const asked = h.store.say('nova', 'The lead asks which store to use.');
  h.store.setChoices(asked, { question: 'Postgres or S3 for the exports?', options: [{ label: 'Postgres' }, { label: 'S3' }], recommended: true });
  await gathered();
  assert.deepEqual(pushed(endpoint).map(o => [o.payload.title, o.payload.body, o.payload.view, o.headers.Urgency]), [
    [`Job ${other} failed`, 'Demo: Flaky test. failed while preparing: git fetch failed', 'board', 'normal'],
    ["Nova's brief", 'Morning. Two pull requests wait for you.', 'talk', 'normal'],
    ['Nova asks you', 'Postgres or S3 for the exports?', 'talk', 'high'],
  ], "Nova's line in a turn of its own is not pushed; its question to him is, at any hour");

  outbox.length = 0;
  for (let i = 0; i < 6; i++) h.approvals.request({ agent: 'demo/job9/operator', tool: 'Bash', input: { command: `aws s3 rm s3://bucket/${i}` }, reason: 'a cloud change' });
  await gathered();
  const burst = pushed(endpoint).map(o => o.payload);
  assert.equal(burst.length, 4);
  assert.deepEqual([burst[3].title, burst[3].view], ['3 more from Nova', 'needs']);
});

test("a push service that no longer knows a phone ends that phone's notifications, and only that phone's", async () => {
  const gone = await subscribed('Gone'), kept = await subscribed('Kept');
  answers.set(gone.endpoint, 410);
  h.store.say('nova', 'Anyone there?', {}, 'reply');
  await gathered();
  assert.equal(push.has(gone.id), false);
  assert.equal(push.has(kept.id), true);
  assert.match(h.store.get<any>("SELECT text FROM events WHERE kind = 'push' ORDER BY id DESC LIMIT 1")!.text, /^Gone's notifications ended: its push service no longer knows it \(410\)/);
});

test("the Mac can send a phone a test notification, and revoking the phone ends its notifications", async () => {
  const { id, endpoint } = await subscribed('Tested');
  outbox.length = 0;
  assert.deepEqual(await (await asMac(`/api/phones/${id}/test`, { method: 'POST' })).json(), { sent: 1 });
  assert.equal(pushed(endpoint)[0].payload.title, 'A test from Nova');
  assert.equal((await asMac(`/api/phones/${id}/revoke`, { method: 'POST' })).status, 200);
  assert.equal(push.has(id), false);
  assert.equal((await asMac(`/api/phones/${id}/test`, { method: 'POST' })).status, 409);
});

test("a taken phone port costs the phone its listener, not Nova", async () => {
  const second = startPhoneServer(h, nova, phones, phonePort);
  await new Promise(resolve => second.once('error', resolve));
  assert.match(h.store.get<any>("SELECT text FROM events WHERE kind = 'phone' ORDER BY id DESC LIMIT 1")!.text, /couldn't start on 127\.0\.0\.1/);
  assert.equal((await fetch(P + '/')).status, 200, 'the first listener still answers');
});

test('the phone needs a port of its own and plain host names', () => {
  const base = { novaAccount: 'p', accounts: { p: { label: 'P' } }, projects: {} };
  assert.throws(() => parseConfig({ ...base, port: 4747, phone: { port: 4747 } }), /port of its own/);
  assert.throws(() => parseConfig({ ...base, phone: { port: 4748, hosts: ['https://mac.ts.net/'] } }), /host name/);
  assert.deepEqual(parseConfig({ ...base, phone: { port: 4748, hosts: ['Mac.TS.net'] } }).phone, { port: 4748, hosts: ['mac.ts.net'] });
  assert.equal(parseConfig(base).phone, undefined, 'off unless the config asks for it');
});

const sleepMs = (ms: number) => new Promise(r => setTimeout(r, ms));

test("the phone and Nova's voice: a line's sound and its recording heard with its own token, never without; the key stays on the Mac", async () => {
  const t = await paired('Voice phone');
  assert.deepEqual((await state(t)).voice.ready, { speak: false, hear: false }, 'no key yet: no voice buttons');
  // on OpenAI, its key alone gives the phone Nova's voice and ears: the state says there is a key, never the key
  h.voice.setOpenaiKey('sk-proj-phone0123456789abcdef');
  const o = await state(t);
  assert.deepEqual([o.voice.ready, o.voice.openai.key], [{ speak: true, hear: true }, true]);
  assert.ok(!JSON.stringify(o).includes('sk-proj-phone'));
  h.voice.setOpenaiKey('');
  // on ElevenLabs, a key and a voice
  h.cfg.voice.provider = 'elevenlabs';
  h.voice.setKey('xi_phone_test_key');
  h.cfg.voice.voiceId = 'voiceAbC123';
  const mp3 = Buffer.from('ID3 fake mp3 for the phone');
  h.voice.fetch = (async (url: string) => (String(url).includes('/v1/text-to-speech/') ? new Response(mp3, { status: 200 }) : Response.json({ text: 'Start it.' }))) as any;
  try {
    const s = await state(t);
    assert.deepEqual([s.voice.ready, s.voice.elevenlabs.key], [{ speak: true, hear: true }, true]);
    assert.ok(!JSON.stringify(s).includes('xi_phone_test_key'), 'nothing of the key');
    const line = h.store.say('nova', 'Two things need you.');
    const r = await asPhone(t, `/api/voice/chat/${line}`);
    assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), mp3);
    assert.equal((await fetch(P + `/api/voice/chat/${line}`)).status, 401, 'never without its token');
    const heard = await fetch(P + '/api/voice/listen', { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'audio/mp4' }, body: Buffer.alloc(3000, 3) });
    assert.deepEqual(await heard.json(), { text: 'Start it.' });
    // its page may play what it fetched
    assert.match((await fetch(P + '/')).headers.get('content-security-policy')!, /media-src 'self' blob:/);
  } finally {
    h.voice.setKey('');
    h.cfg.voice.voiceId = undefined;
    h.cfg.voice.provider = 'openai';
  }
});

// ---------- a call on the Mac, as the phone sees it ----------
const OFFER = 'v=0\r\no=- 46117 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n', ANSWER = 'v=0\r\no=- 99 2 IN IP4 0.0.0.0\r\ns=answer\r\n';
const CALL_KEY = 'sk-proj-phonecall0123456789abcdef';
/**
 * OpenAI as a stand-in for a live call, as in calls.test.ts: the session the Mac's Call button starts and the side
 * channel Nova joins, with an OpenAI key saved. `restore` puts it all back, ending a call left on.
 */
function callStandIn() {
  const was = { fetch: h.calls.fetch, connect: h.calls.connect, nova: h.calls.nova };
  const sides: Side[] = [], sent: any[][] = [], opened: string[] = [];
  /** A promise OpenAI waits on before it answers, when a test wants starts to race. */
  const control: { gate: Promise<void> | null } = { gate: null };
  h.voice.setOpenaiKey(CALL_KEY);
  h.calls.fetch = (async (url: string) => { opened.push(String(url)); await control.gate; return Response.json({ session: { id: 'live_phone' }, transport: { type: 'webrtc', sdp: ANSWER } }, { status: 201 }); }) as typeof fetch;
  h.calls.connect = () => { const out: any[] = [], s: Side = { send(d) { out.push(JSON.parse(d)); }, close() {}, onmessage: null, onclose: null, onerror: null }; sides.push(s); sent.push(out); return s; };
  // OpenAI closing the session, as it does once the call hangs up
  const closed = () => sides.at(-1)?.onmessage?.({ data: JSON.stringify({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 9 } }) });
  return {
    sides, sent, opened, control, closed,
    /** How many times Nova closed each session it started. */
    closes: () => sent.map(s => s.filter(e => e.type === 'session.close').length),
    /** The dashboard's Call button, as the Mac's server takes it. */
    start: async () => assert.equal((await asMac('/api/voice/call', { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: OFFER })).status, 201),
    /** Its Hang up, and OpenAI closing the session. */
    hangUp: async () => { assert.equal((await asMac('/api/voice/call/end', { method: 'POST' })).status, 200); closed(); },
    restore: () => { if (h.calls.state().live) closed(); Object.assign(h.calls, was); h.voice.setOpenaiKey(''); },
  };
}

test("while a call is on, the phone's state says so as the Mac's does, with nothing of its key or its session; its stream tells the phone when the call starts and when it ends", async () => {
  const t = await paired('Call state');
  const call = callStandIn();
  const reader = (await asPhone(t, '/api/events')).body!.getReader(), dec = new TextDecoder();
  let next!: ReturnType<typeof reader.read>;
  /** Reads until nothing comes on the stream for a while, so what comes next is the call's doing; on a busy machine what came before can still be arriving. */
  const quiet = async () => {
    for (let i = 0; i < 25; i++) {
      next = reader.read();
      if (await Promise.race([next.then(() => false), sleepMs(400).then(() => true)])) return;
    }
    assert.fail('the stream never went quiet');
  };
  try {
    assert.match(dec.decode((await reader.read()).value), /data: hello/);
    assert.deepEqual([(await state(t)).voice.call.live, (await state(t)).call.mine], [null, false]);
    // the call starts on the Mac: the phone hears of it, and its state has the call on
    await quiet();
    await call.start();
    assert.match(dec.decode((await next).value), /data: changed/);
    const on = await state(t);
    assert.deepEqual([on.voice.call.live?.via, on.call.mine], ['dashboard', false], "the Mac's call, not this phone's");
    // nothing of the key or the session
    const text = JSON.stringify(on);
    for (const word of [CALL_KEY, 'live_phone']) assert.ok(!text.includes(word), word);
    // he hangs up: the phone hears of that too, and its state has the call off
    await quiet();
    await call.hangUp();
    assert.match(dec.decode((await next).value), /data: changed/);
    assert.equal((await state(t)).voice.call.live, null);
  } finally {
    await reader.cancel();
    call.restore();
  }
});

// ---------- a call from the phone ----------
const callRoutes = ['/api/voice/call', '/api/voice/call?switch=1', '/api/voice/call/end', '/api/voice/call/joined'];
/** A call route as the phone app asks for it: the offer as SDP to start or hand over, an empty JSON post to end or join. */
const callAsk = (headers: Record<string, string>, path = '/api/voice/call', body?: BodyInit) => {
  const offer = path.startsWith('/api/voice/call') && !/\/(end|joined)$/.test(path);
  return fetch(P + path, { method: 'POST', headers: { 'content-type': offer ? 'application/sdp' : 'application/json', ...headers }, body: body ?? (offer ? OFFER : '') });
};
const phoneCall = (token: string, path = '/api/voice/call', body?: BodyInit) => callAsk({ authorization: `Bearer ${token}` }, path, body);
const phoneId = (name: string) => phones.list().find(p => p.name === name)!.id;
const callEvents = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'call' ORDER BY id").map(e => e.text);

test("a phone's call routes need that phone's own token: none, a wrong one, a revoked phone's or the Mac's main token start, end, join and hand over nothing; a wrong Host gets 403", async () => {
  const call = callStandIn();
  try {
    const cut = await paired('Cut before calling');
    phones.revoke(phoneId('Cut before calling'), 'a test');
    // a call on the Mac, which none of them may end either
    await call.start();
    for (const path of callRoutes) {
      for (const headers of [{}, { authorization: `Bearer ${mainToken}` }, { 'x-nova-token': mainToken }, { authorization: `Bearer nvp_${'A'.repeat(43)}` }, { authorization: `Bearer ${cut}` }, { authorization: mainToken }] as Record<string, string>[]) {
        const r = await callAsk(headers, path);
        assert.equal(r.status, 401, `${path} with ${JSON.stringify(headers).replace(mainToken, 'main')}`);
        await r.body?.cancel();
      }
    }
    assert.deepEqual([call.opened.length, call.closes(), h.calls.state().live?.via], [1, [0], 'dashboard'], "only the Mac's own call, untouched");
    // the phone listener answers only this Mac's names, before any token is looked at
    const t = await paired('Host check');
    for (const path of callRoutes) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: phonePort, path, method: 'POST', headers: { host: 'evil.example', authorization: `Bearer ${t}`, 'content-type': 'application/sdp' } }, res => { res.resume(); resolve(res.statusCode!); });
        req.on('error', reject);
        req.end(OFFER);
      });
      assert.equal(status, 403, path);
    }
    assert.equal(call.opened.length, 1);
  } finally { call.restore(); }
});

test("a call from a phone is that phone's: another phone can't end, join or take it over with ?switch=1, nor the Mac's; the phone that started it can", async () => {
  const call = callStandIn();
  try {
    const a = await paired('Phone A'), b = await paired('Phone B');
    const r = await phoneCall(a);
    assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('x-call-as'), await r.text()], [201, 'application/sdp', 'nubla', ANSWER], 'a call with Nubla first');
    assert.deepEqual(h.calls.state().live?.phone, { id: phoneId('Phone A'), name: 'Phone A' });
    assert.equal(callEvents().at(-1), `a call started from Phone A (#${phoneId('Phone A')})`);
    // each phone's state says whether the call on is its own, and who it is with
    assert.deepEqual([(await state(a)).call, (await state(b)).call], [{ ready: true, mine: true, as: 'nubla', provider: 'openai' }, { ready: true, mine: false, as: null, provider: 'openai' }]);
    // and every phone's state has the call on, as the Mac's has it
    assert.deepEqual([(await state(a)).voice.call.live?.phone?.name, (await state(b)).voice.call.live?.phone?.name], ['Phone A', 'Phone A']);
    // phone B: another start, a take-over, a hang-up and a join all leave A's call as it is
    for (const path of callRoutes) {
      const got = await phoneCall(b, path);
      assert.equal(got.status, 409, path);
      assert.match((await got.json()).error, /already on|isn't this phone's/, path);
    }
    assert.deepEqual([call.opened.length, call.closes(), h.calls.state().live?.phone?.name], [1, [0], 'Phone A']);
    // phone A joins its call, hands it over (here to Nova, whom Owner asked for), and hangs up
    assert.equal((await phoneCall(a, '/api/voice/call/joined')).status, 200);
    assert.equal((await post(a, '/api/say', { text: 'get Nova' })).status, 200);
    const over = await phoneCall(a, '/api/voice/call?switch=1');
    assert.deepEqual([over.status, over.headers.get('x-call-as'), await over.text()], [201, 'nova', ANSWER]);
    assert.deepEqual([call.closes(), (await state(a)).call], [[1, 0], { ready: true, mine: true, as: 'nova', provider: 'openai' }]);
    assert.equal((await post(a, '/api/say', { text: 'back to Nubla' })).status, 200);
    const end = await phoneCall(a, '/api/voice/call/end');
    assert.deepEqual([end.status, await end.json()], [200, { ok: true }]);
    assert.deepEqual(call.closes(), [1, 1]);
    call.closed();
    assert.equal(h.calls.state().live, null);
    assert.match(callEvents().at(-1)!, /: Owner hung up on Phone A$/);
    // a call on the Mac: neither phone may end, join or take it over; the Mac may end any call
    await call.start();
    for (const t of [a, b]) for (const path of callRoutes) assert.equal((await phoneCall(t, path)).status, 409, path);
    assert.deepEqual([call.opened.length, call.closes(), h.calls.state().live?.via], [3, [1, 1, 0], 'dashboard']);
    await call.hangUp();
    // and the Mac's Hang up ends a phone's call too
    assert.equal((await phoneCall(b)).status, 201);
    await call.hangUp();
    assert.deepEqual([h.calls.state().live, (await state(b)).call], [null, { ready: true, mine: false, as: null, provider: 'openai' }]);
    // no OpenAI key: no call button, and no call
    h.voice.setOpenaiKey('');
    assert.deepEqual((await state(a)).call, { ready: false, mine: false, as: null, provider: 'openai' });
    const nokey = await phoneCall(a);
    assert.deepEqual([nokey.status, call.opened.length], [409, 4]);
    assert.match((await nokey.json()).error, /no OpenAI key/);
  } finally { call.restore(); }
});

test("nothing gets around the day's shared call minutes: starts that race make one call, the Mac's minutes count against the phone's, and a hand-over loop counts each session", async () => {
  const call = callStandIn();
  const kv = `call-seconds:${(await import('../src/voice.ts')).day()}`, was = { used: h.store.getKv(kv), cap: h.cfg.voice.call.dailyMinutes };
  try {
    const a = await paired('Racer A'), b = await paired('Racer B');
    // ten starts at once from two phones, while OpenAI takes its time: one call, one session
    let release!: () => void;
    call.control.gate = new Promise(r => (release = r));
    const racing = [...Array(5)].flatMap(() => [phoneCall(a), phoneCall(b, '/api/voice/call?switch=1')]);
    await sleepMs(50);
    release();
    const codes = await Promise.all(racing.map(async p => { const r = await p; await r.body?.cancel(); return r.status; }));
    assert.deepEqual([codes.filter(c => c === 201).length, codes.filter(c => c === 409).length, call.opened.length], [1, 9, 1]);
    call.control.gate = null;
    await call.hangUp();
    // the Mac used up today's minutes: the phone gets no call
    h.cfg.voice.call.dailyMinutes = 5;
    h.store.setKv(kv, String(5 * 60));
    const spent = await phoneCall(a);
    assert.equal(spent.status, 409);
    assert.match((await spent.json()).error, /Today's 5 call minutes are used up/);
    assert.equal(call.opened.length, 1, 'nothing reached OpenAI');
    // a minute left: hand-overs count the session that went, and the one going over counts against what is left
    h.store.setKv(kv, String(4 * 60));
    assert.equal((await phoneCall(a)).status, 201);
    (h.calls as any).live.startedAt -= 40_000;
    assert.equal((await phoneCall(a, '/api/voice/call?switch=1')).status, 201);
    assert.ok(Number(h.store.getKv(kv)) >= 4 * 60 + 40, 'the 40 s of the session that went are counted');
    (h.calls as any).live.startedAt -= 30_000;
    const loop = await phoneCall(a, '/api/voice/call?switch=1');
    assert.equal(loop.status, 409, 'the call on counts too: 40 s and 30 s are more than the minute left');
    assert.match((await loop.json()).error, /used up/);
    assert.deepEqual([call.opened.length, h.calls.state().live?.phone?.name], [3, 'Racer A'], 'the call on stays as it is');
  } finally {
    call.restore();
    h.cfg.voice.call.dailyMinutes = was.cap;
    h.store.setKv(kv, was.used ?? '0');
  }
});

test("an oversized or non-SDP offer is refused before anything reaches OpenAI, and every other POST still needs JSON", async () => {
  const call = callStandIn();
  try {
    const t = await paired('Offers');
    const big = `${OFFER}a=x-pad:${'a'.repeat(100_001)}\r\n`;
    const huge = await phoneCall(t, '/api/voice/call', big);
    assert.equal(huge.status, 413);
    // the same without a length up front, a piece at a time: cut off once it is too big
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 30; i++) c.enqueue(new TextEncoder().encode(i ? 'a'.repeat(5_000) : OFFER)); c.close(); } });
    const chunked = await fetch(P + '/api/voice/call', { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/sdp' }, body: stream, duplex: 'half' } as RequestInit).then(r => r.status, () => 'cut');
    assert.notEqual(chunked, 201);
    for (const [type, body] of [['text/plain', OFFER], ['application/json', JSON.stringify({ sdp: OFFER })], ['application/x-www-form-urlencoded', `sdp=${encodeURIComponent(OFFER)}`], ['multipart/form-data; boundary=x', OFFER], ['application/sdpx', OFFER], ['', OFFER]]) {
      const r = await fetch(P + '/api/voice/call', { method: 'POST', headers: { authorization: `Bearer ${t}`, ...(type ? { 'content-type': type } : {}) }, body });
      assert.equal(r.status, 415, type || 'no type');
      await r.body?.cancel();
    }
    const html = await phoneCall(t, '/api/voice/call', '<html><body>hi</body></html>');
    assert.equal(html.status, 409);
    assert.match((await html.json()).error, /isn't a call offer/);
    assert.equal(call.opened.length, 0, 'none of them reached OpenAI');
    // SDP is taken on the call route only: every other POST, hanging up and joining included, still needs JSON
    for (const path of ['/api/say', '/api/voice/call/end', '/api/voice/call/joined', '/api/unpair', '/api/approvals/1', '/api/presence']) {
      const r = await fetch(P + path, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/sdp' }, body: OFFER });
      assert.equal(r.status, 415, path);
      await r.body?.cancel();
    }
    assert.equal((await state(t)).phone.name, 'Offers', 'still paired');
  } finally { call.restore(); }
});

test("revoking a phone mid-call ends its call at once, and its token can't call again; a phone forgetting itself ends its call too", async () => {
  const call = callStandIn();
  try {
    const t = await paired('Cut mid-call'), other = await paired('Still paired');
    assert.equal((await phoneCall(t)).status, 201);
    // another phone cut off leaves this call on
    phones.revoke(phoneId('Still paired'), 'a test');
    assert.deepEqual(call.closes(), [0]);
    assert.equal((await asMac(`/api/phones/${phoneId('Cut mid-call')}/revoke`, { method: 'POST' })).status, 200);
    assert.deepEqual(call.closes(), [1], 'the session is closed at once');
    call.closed();
    assert.equal(h.calls.state().live, null);
    assert.match(callEvents().at(-1)!, /: its phone was cut off$/);
    for (const path of callRoutes) assert.equal((await phoneCall(t, path)).status, 401, path);
    assert.equal((await phoneCall(other)).status, 401);
    assert.equal(call.opened.length, 1);
    // forgetting itself on the phone
    const f = await paired('Forgets mid-call');
    assert.equal((await phoneCall(f)).status, 201);
    assert.equal((await post(f, '/api/unpair', {})).status, 200);
    assert.deepEqual(call.closes(), [1, 1]);
    call.closed();
    // cut off while its call is still dialing: refused, and the session OpenAI started is closed as it comes
    const d = await paired('Cut while dialing');
    let release!: () => void;
    call.control.gate = new Promise(r => (release = r));
    const dialing = phoneCall(d);
    await sleepMs(50);
    phones.revoke(phoneId('Cut while dialing'), 'a test');
    release();
    const r = await dialing;
    assert.notEqual(r.status, 201);
    assert.ok(!(await r.text()).includes('v=0'), 'no answer to dial with');
    assert.deepEqual(call.closes(), [1, 1, 1]);
    call.closed();
    assert.equal(h.calls.state().live, null);
  } finally { call.restore(); }
});

test("a phone's call gets OpenAI's answer and who the call is with, and nothing more: no key, session, side channel or Nova's tool; the page's CSP stays strict", async () => {
  const call = callStandIn();
  try {
    const t = await paired('No secrets');
    const r = await phoneCall(t);
    const all = [...r.headers].map(([k, v]) => `${k}: ${v}`).join('\n') + '\n' + (await r.text());
    for (const word of [CALL_KEY, 'live_phone', 'wss:', 'attach', 'ask_nova', 'Bearer', 'gpt-live']) assert.ok(!all.includes(word), word);
    assert.deepEqual([r.headers.get('x-call-as'), r.headers.get('cache-control'), r.headers.get('x-content-type-options')], ['nubla', 'no-store', 'nosniff']);
    for (const path of ['/api/voice/call/joined', '/api/voice/call/end']) {
      const got = await (await phoneCall(t, path)).text();
      for (const word of [CALL_KEY, 'live_phone', 'openai', 'dailyMinutes', 'usedMinutes']) assert.ok(!got.includes(word), `${path}: ${word}`);
    }
    const s = JSON.stringify(await state(t));
    // the state is the Mac's, which says a call is on and since when: never its key, its session or its side channel
    for (const word of [CALL_KEY, 'live_phone', 'wss:', 'ask_nova']) assert.ok(!s.includes(word), word);
    // the page's policy: no inline script and no new origin; a call's sound is a stream, which needs none
    const csp = (await fetch(P + '/')).headers.get('content-security-policy')!;
    assert.equal(csp, PHONE_CSP);
    assert.equal(PHONE_CSP, "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  } finally { call.restore(); }
});

// ---------- attacks on a phone's call ----------
/** The clock as Calls reads it, moved on by `skew` ms, for a call's limits; put back by `restore`. */
const callClock = () => { const now = Date.now, at = now(), c = { skew: 0, restore: () => { Date.now = now; } }; Date.now = () => at + c.skew; return c; };

test("BREAK: a phone cut off while its offer is still on its way gets no call: its token was checked before the offer came, the call must not start once it is cut off", async () => {
  const call = callStandIn();
  try {
    const t = await paired('Cut mid-offer');
    // the offer arrives slowly: the token passes with the headers, the phone is cut off before the rest of the offer comes
    const half = Math.floor(OFFER.length / 2);
    let req!: ReturnType<typeof request>;
    const answered = new Promise<{ status: number; text: string }>((resolve, reject) => {
      req = request({ host: '127.0.0.1', port: phonePort, path: '/api/voice/call', method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/sdp', 'content-length': Buffer.byteLength(OFFER) } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text }));
      });
      req.on('error', reject);
    });
    req.write(OFFER.slice(0, half));
    await sleepMs(100);
    phones.revoke(phoneId('Cut mid-offer'), 'a test');
    req.end(OFFER.slice(half));
    const r = await answered;
    assert.notEqual(r.status, 201, 'a phone already cut off got a call');
    assert.ok(!r.text.includes('v=0'), 'no answer to dial with');
    const live = h.calls.state().live;
    assert.ok(!live || (h.calls as any).live?.closing, `a call from a phone already cut off is on: ${JSON.stringify(live?.phone)}`);
  } finally { call.restore(); }
});

test("BREAK: handing a phone's call over to Nova and back doesn't make it last past 30 minutes: the call stops at 30 minutes, however often it went over", async () => {
  const call = callStandIn();
  const kv = `call-seconds:${(await import('../src/voice.ts')).day()}`, was = { used: h.store.getKv(kv), cap: h.cfg.voice.call.dailyMinutes };
  h.cfg.voice.call.dailyMinutes = 1000;
  const clock = callClock();
  try {
    const t = await paired('Long caller');
    if (nova.talk?.with === 'nova') { await post(t, '/api/say', { text: 'back to Nubla' }); await settle(); }
    assert.equal((await phoneCall(t)).status, 201);
    // 29 minutes on, he asks for Nova: the call goes over, as it should
    clock.skew = 29 * 60_000;
    assert.equal((await post(t, '/api/say', { text: 'get Nova' })).status, 200);
    await settle();
    const over = await phoneCall(t, '/api/voice/call?switch=1');
    assert.equal(over.status, 201);
    await over.body?.cancel();
    // two more minutes, talking all along: 31 minutes since he called
    clock.skew = 31 * 60_000;
    call.sides.at(-1)!.onmessage?.({ data: JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Nova here.' }) });
    (h.calls as any).tick();
    const live = (h.calls as any).live;
    assert.ok(!live || live.closing, 'a call of 31 minutes, handed over at 29, is still on: a hand-over starts the 30 minutes again');
  } finally {
    clock.restore();
    call.restore();
    if (nova.talk?.with === 'nova') { await nova.hear('back to Nubla', { via: 'call' }); await settle(); }
    h.cfg.voice.call.dailyMinutes = was.cap;
    h.store.setKv(kv, was.used ?? '0');
  }
});

test("BREAK: a phone can't keep a silent call on by asking for a hand-over every so often: two minutes of silence still hang it up", async () => {
  const call = callStandIn();
  const kv = `call-seconds:${(await import('../src/voice.ts')).day()}`, was = { used: h.store.getKv(kv), cap: h.cfg.voice.call.dailyMinutes };
  h.cfg.voice.call.dailyMinutes = 1000;
  const clock = callClock();
  try {
    const t = await paired('Silent caller');
    assert.equal((await phoneCall(t)).status, 201);
    // nobody says a word; the phone asks for a hand-over just before the silence would end the call, twice
    for (const at of [110_000, 220_000]) {
      clock.skew = at;
      (h.calls as any).tick();
      const r = await phoneCall(t, '/api/voice/call?switch=1');
      await r.body?.cancel();
    }
    // 330 s of silence in all
    clock.skew = 330_000;
    (h.calls as any).tick();
    const live = (h.calls as any).live;
    assert.ok(!live || live.closing, 'five and a half silent minutes, and the call is still on: each ?switch=1 starts the silence again');
  } finally {
    clock.restore();
    call.restore();
    h.cfg.voice.call.dailyMinutes = was.cap;
    h.store.setKv(kv, was.used ?? '0');
  }
});

// ---------- attacks on the fix: hand-overs come faster than the call's 15-second check ----------
/**
 * The call's 15-second checks as they really run, on the clock `callClock` moves: each session's own interval fires
 * only once 15 s have gone by since it was set. `advance` moves the clock and fires what is due; `restore` puts back
 * the real timers.
 */
function callTicks(clock: { skew: number }) {
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  const due: { fn: () => void; ms: number; next: number; gone: boolean }[] = [];
  globalThis.setInterval = ((fn: () => void, ms?: number, ...a: unknown[]) => {
    if (ms !== 15_000) return real.set(fn, ms, ...a);
    const t = { fn, ms, next: clock.skew + ms, gone: false, unref() { return t; }, ref() { return t; }, hasRef: () => false };
    due.push(t);
    return t;
  }) as typeof setInterval;
  globalThis.clearInterval = ((t: any) => { if (due.includes(t)) t.gone = true; else real.clear(t); }) as typeof clearInterval;
  return {
    advance(ms: number) {
      const to = clock.skew + ms;
      for (;;) {
        const next = due.filter(t => !t.gone && t.next <= to).sort((a, b) => a.next - b.next)[0];
        if (!next) break;
        clock.skew = next.next;
        next.next += next.ms;
        next.fn();
      }
      clock.skew = to;
    },
    restore() { globalThis.setInterval = real.set; globalThis.clearInterval = real.clear; },
  };
}

test("BREAK: a phone that hands its call over every 14 seconds keeps it on past 30 minutes: each hand-over starts a new 15-second check, so the 30 minutes are never checked", async () => {
  const call = callStandIn();
  const kv = `call-seconds:${(await import('../src/voice.ts')).day()}`, was = { used: h.store.getKv(kv), cap: h.cfg.voice.call.dailyMinutes };
  h.cfg.voice.call.dailyMinutes = 1000;
  const clock = callClock(), ticks = callTicks(clock);
  try {
    const t = await paired('Fast hand-overs');
    if (nova.talk?.with === 'nova') { await post(t, '/api/say', { text: 'back to Nubla' }); await settle(); }
    assert.equal((await phoneCall(t)).status, 201);
    // he asks for Nova, then Nubla, then Nova again, every 14 seconds, talking all along: each time the call goes over
    let n = 0;
    while (clock.skew < 31 * 60_000 && h.calls.state().live && !(h.calls as any).live.closing) {
      ticks.advance(14_000);
      call.sides.at(-1)!.onmessage?.({ data: JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Still here.' }) });
      if ((h.calls as any).live?.closing) break;
      assert.equal((await post(t, '/api/say', { text: n++ % 2 ? 'back to Nubla' : 'get Nova' })).status, 200);
      await settle();
      const r = await phoneCall(t, '/api/voice/call?switch=1');
      await r.body?.cancel();
      if (r.status !== 201) break;
    }
    const live = (h.calls as any).live;
    assert.ok(!live || live.closing, `a call of ${Math.round(clock.skew / 60_000)} minutes is still on after ${n} hand-overs: the 30 minutes are checked only by a 15-second interval that each hand-over starts again`);
    assert.ok(clock.skew <= 31 * 60_000, 'the call went past 31 minutes');
  } finally {
    ticks.restore();
    clock.restore();
    call.restore();
    if (nova.talk?.with === 'nova') { await nova.hear('back to Nubla', { via: 'call' }); await settle(); }
    h.cfg.voice.call.dailyMinutes = was.cap;
    h.store.setKv(kv, was.used ?? '0');
  }
});

test("BREAK: a silent phone that asks for a hand-over every 14 seconds is never hung up: the silence is checked only by a 15-second interval that each hand-over starts again", async () => {
  const call = callStandIn();
  const kv = `call-seconds:${(await import('../src/voice.ts')).day()}`, was = { used: h.store.getKv(kv), cap: h.cfg.voice.call.dailyMinutes };
  h.cfg.voice.call.dailyMinutes = 1000;
  const clock = callClock(), ticks = callTicks(clock);
  try {
    const t = await paired('Fast silent caller');
    assert.equal((await phoneCall(t)).status, 201);
    // nobody says a word for five minutes; the phone posts ?switch=1 every 14 seconds
    let n = 0;
    while (clock.skew < 5 * 60_000 && h.calls.state().live && !(h.calls as any).live.closing) {
      ticks.advance(14_000);
      if ((h.calls as any).live?.closing) break;
      const r = await phoneCall(t, '/api/voice/call?switch=1');
      await r.body?.cancel();
      n++;
    }
    const live = (h.calls as any).live;
    assert.ok(!live || live.closing, `five silent minutes and ${n} hand-overs, and the call is still on: the silence hang-up never ran`);
  } finally {
    ticks.restore();
    clock.restore();
    call.restore();
    h.cfg.voice.call.dailyMinutes = was.cap;
    h.store.setKv(kv, was.used ?? '0');
  }
});

test("a silent phone call with no hand-over is hung up by its own 15-second check, and a talking one at 30 minutes: the checks the BREAK tests above lean on", async () => {
  const call = callStandIn();
  const kv = `call-seconds:${(await import('../src/voice.ts')).day()}`, was = { used: h.store.getKv(kv), cap: h.cfg.voice.call.dailyMinutes };
  h.cfg.voice.call.dailyMinutes = 1000;
  const clock = callClock(), ticks = callTicks(clock);
  try {
    const t = await paired('Plain caller');
    assert.equal((await phoneCall(t)).status, 201);
    for (let i = 0; i < 10 && !(h.calls as any).live?.closing; i++) ticks.advance(14_000);
    assert.ok((h.calls as any).live?.closing, 'two silent minutes hang the call up');
    call.closed();
    assert.equal((await phoneCall(t)).status, 201);
    const start = clock.skew;
    while (clock.skew - start < 31 * 60_000 && !(h.calls as any).live?.closing) {
      ticks.advance(14_000);
      call.sides.at(-1)!.onmessage?.({ data: JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Still here.' }) });
    }
    assert.ok((h.calls as any).live?.closing, 'a call stops at 30 minutes');
    assert.ok(clock.skew - start <= 30 * 60_000 + 15_000, 'within one check of 30 minutes');
  } finally {
    ticks.restore();
    clock.restore();
    call.restore();
    h.cfg.voice.call.dailyMinutes = was.cap;
    h.store.setKv(kv, was.used ?? '0');
  }
});

test("BREAK: a silent phone keeps its call on by asking every 110 seconds for a hand-over to the one it is already with: the greeting that comes with it counts as sound", async () => {
  const call = callStandIn();
  const kv = `call-seconds:${(await import('../src/voice.ts')).day()}`, was = { used: h.store.getKv(kv), cap: h.cfg.voice.call.dailyMinutes };
  h.cfg.voice.call.dailyMinutes = 1000;
  const clock = callClock(), ticks = callTicks(clock);
  /** OpenAI saying, in the call's voice, what Nova adds to the call: the greeting is heard as the call's own words. */
  const says = (i: number) => { for (const e of call.sent[i].filter(e => e.type === 'session.commentary.append').splice(0)) call.sides[i].onmessage?.({ data: JSON.stringify({ type: 'session.output_transcript.delta', delta: String(e.content).slice(0, 20) }) }); };
  try {
    const t = await paired('Greeted caller');
    if (nova.talk?.with === 'nova') { await post(t, '/api/say', { text: 'back to Nubla' }); await settle(); }
    assert.equal((await phoneCall(t)).status, 201);
    // Owner says nothing at all; every 110 s the phone asks for the one the call is already with, and joins
    let n = 0;
    while (clock.skew < 330_000 && !(h.calls as any).live?.closing) {
      ticks.advance(110_000);
      if ((h.calls as any).live?.closing || !h.calls.state().live) break;
      const r = await phoneCall(t, '/api/voice/call?switch=1');
      await r.body?.cancel();
      if (r.status !== 201) continue;
      n++;
      const i = call.sides.length - 1;
      call.sides[i].onmessage?.({ data: JSON.stringify({ type: 'session.started' }) });
      assert.equal((await phoneCall(t, '/api/voice/call/joined')).status, 200);
      says(i);
    }
    const live = (h.calls as any).live;
    assert.ok(!live || live.closing, `five and a half silent minutes and ${n} hand-overs to the same one, and the call is still on: each greeting starts the silence again`);
  } finally {
    ticks.restore();
    clock.restore();
    call.restore();
    h.cfg.voice.call.dailyMinutes = was.cap;
    h.store.setKv(kv, was.used ?? '0');
  }
});

test("the phone reads his pull requests, and Ready and Draft switch his own from it, never a teammate's or a fork's", async () => {
  const t = await paired('Drafts');
  const pr = (number: number, over: Record<string, unknown> = {}) => ({
    number, title: `Change ${number}`, url: `https://github.com/owner/name/pull/${number}`, author: 'me', draft: false, base: 'main', head: `nova/${number}-x`, headOid: 'h', fork: false,
    mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 0, checkList: [], files: [], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: true, jobId: null, behindBy: 0, ...over,
  });
  const open = [pr(7), pr(8, { draft: true }), pr(9, { author: 'them', ours: false, nova: false }), pr(10, { fork: true })];
  const pulls = h.pulls as any, was = { fetchOne: pulls.fetchOne, ghRun: pulls.ghRun, repoOf: pulls.repoOf, refresh: pulls.refresh };
  pulls.cache.set('demo', { project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open, recent: [], at: Date.now() });
  const gh: string[] = [];
  try {
    // GitHub, as plain code reads it before a switch, and gh pr ready, recorded
    pulls.repoOf = async () => 'owner/name';
    pulls.refresh = async () => [];
    pulls.fetchOne = async (_repo: string, n: number) => ({ ...open.find(p => p.number === n)!, state: 'OPEN' });
    pulls.ghRun = async (args: string) => { gh.push(args); return { code: 0, stdout: '', stderr: '', timedOut: false, ms: 1 }; };

    // the Mac's Pull requests page, on the phone: every open one, and his own each with Ready or Draft
    const s = await (await asPhone(t, '/api/pulls')).json();
    assert.deepEqual(s.projects[0].open.filter((p: any) => p.ours && !p.fork).map((p: any) => [p.number, p.draft]), [[7, false], [8, true]]);
    assert.equal((await post(t, '/api/pulls/demo/8/ready', {})).status, 200);
    const theirs = await post(t, '/api/pulls/demo/9/draft', {});
    assert.equal(theirs.status, 409);
    assert.match((await theirs.json()).error, /#9 is them's pull request, not yours/);
    const fork = await asMac('/api/pulls/demo/10/draft', { method: 'POST', body: '{}' });
    assert.equal(fork.status, 409, "the Mac's buttons refuse a fork too");
    assert.match((await fork.json()).error, /comes from a fork/);
    assert.equal((await post(t, '/api/pulls/nowhere/7/ready', {})).status, 404);
    assert.deepEqual(gh, [`pr ready 8 --repo 'owner/name'`]);
    assert.ok(h.store.chatLines().some(c => /#8 "Change 8" is ready for review now, as Owner, on Drafts, asked/.test(c.text)));

    // Draft from the phone goes at once, as the Mac's button does
    assert.equal((await post(t, '/api/pulls/demo/7/draft', {})).status, 200);
    assert.equal(gh[1], `pr ready 7 --repo 'owner/name' --undo`);
  } finally {
    Object.assign(pulls, was);
    pulls.cache.delete('demo');
  }
});

