// Job 23's chat steps. /api/state and the phone's state carry the steps of only the latest CHAT_STEPS_LATEST replies of
// Nova's; every line says how many steps and thoughts it took and how long Nova worked, and GET /api/chat/<id>/steps gives
// a line's whole list behind each server's own token. Also here: /api/state's size with 200 chat lines, re-measured on
// the leak tester's two shapes (test/live-state-attack.test.ts), and Nova's status() line, which quotes a job's result
// only as a status line keeps it.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-chat-steps-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { CHAT_STEPS_LATEST, Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { MAX_STEPS, parseSteps, STEP_MAX, THOUGHT_MAX } = await import('../src/steps.ts');
type Step = import('../src/steps.ts').Step;

// ---------- Nova, its two servers and a paired phone, as test/phone.test.ts sets them up ----------
const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-chat-steps-repo-'));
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

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asMac = (path: string, headers: Record<string, string> = { 'x-nova-token': mainToken }) => fetch(M + path, { headers: { ...json, ...headers } });
const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: { 'x-nova-token': mainToken, ...json } })).json() as { code: string };
const phoneToken = (await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Chat steps test' }) })).json() as { token: string }).token;
const asPhone = (path: string, headers: Record<string, string> = { authorization: `Bearer ${phoneToken}` }) => fetch(P + path, { headers: { ...json, ...headers } });
const macState = async () => (await asMac('/api/state')).json() as Promise<any>;
const phoneState = async () => (await asPhone('/api/state')).json() as Promise<any>;

/** `n` steps after `thoughts` thoughts, each label naming its reply by `tag`. */
const steps = (n: number, thoughts: number, tag: string): Step[] => [
  ...Array.from({ length: thoughts }, (_, i) => ({ at: 1_000 + i, kind: 'thought' as const, label: `Thinking about ${tag}, part ${i}` })),
  ...Array.from({ length: n }, (_, i) => ({ at: 2_000 + i, kind: 'step' as const, label: `Reading ${tag} file ${i} in demo` })),
];
/** Every chat line as stored, by id. */
const stored = () => new Map(h.store.all<any>('SELECT * FROM chat').map(r => [r.id, r]));

// ---------- the latest replies carry their steps; every line its counts ----------

/**
 * Owner's lines and 26 replies of Nova's with steps (the oldest of them with thoughts only, one at MAX_STEPS), then, among
 * the latest lines, a reply that took no step and a line of Nova's said outside a turn: neither takes one of the 20.
 */
function fillChat() {
  h.store.run('DELETE FROM chat');
  h.store.say('ziad', 'What did you look at?', {});
  h.store.say('nova', 'Only thoughts this time.', {}, 'reply', { steps: steps(0, 3, 'thoughts only'), workedMs: 900 });
  h.store.say('nova', 'A long one.', {}, 'reply', { steps: steps(MAX_STEPS - 10, 10, 'the long one'), workedMs: 600_000 });
  for (let i = 0; i < 24; i++) {
    h.store.say('ziad', `Question ${i}`, {});
    h.store.say('nova', `Answer ${i}`, {}, 'reply', { steps: steps(i % 4 + 1, i % 3, `answer ${i}`), workedMs: 1_000 + i });
    if (i === 20) h.store.say('nova', 'Nothing to look at.', {}, 'reply', { steps: [], workedMs: 400 });
    if (i === 22) h.store.say('nova', 'Job 3 is merged.', {});
  }
}

test(`the Mac's and the phone's state carry steps on exactly the latest ${CHAT_STEPS_LATEST} replies with steps, and step_count, thought_count and worked_ms on every line`, async () => {
  assert.equal(CHAT_STEPS_LATEST, 20);
  fillChat();
  const rows = stored();
  const tookSteps = [...rows.values()].filter(r => r.steps).map(r => r.id as number).sort((a, b) => a - b);
  assert.equal(tookSteps.length, 26);
  const latest = new Set(tookSteps.slice(-20));
  const mac = await macState(), phone = await phoneState();
  for (const [name, s] of [['Mac', mac], ['phone', phone]] as const) {
    assert.equal(s.chat.length, rows.size, `${name}: every line`);
    for (const c of s.chat) {
      const row = rows.get(c.id), all = parseSteps(row.steps) ?? [];
      const what = `${name}, line ${c.id} (${JSON.stringify(row.text)})`;
      assert.deepEqual(c.steps, latest.has(c.id) ? all : null, `${what}: steps only on the latest ${CHAT_STEPS_LATEST} replies with steps`);
      assert.equal(c.step_count, all.filter(x => x.kind === 'step').length, `${what}: step_count`);
      assert.equal(c.thought_count, all.filter(x => x.kind === 'thought').length, `${what}: thought_count`);
      assert.equal(c.worked_ms, row.worked_ms ?? null, `${what}: worked_ms`);
    }
    assert.deepEqual(s.chat.filter((c: any) => c.steps).map((c: any) => c.id), [...latest], `${name}: twenty replies carry their steps`);
    const at = (text: string) => s.chat.find((c: any) => c.text === text);
    // an older reply keeps what its fold says: how long and how many
    assert.deepEqual(['Only thoughts this time.', 'A long one.', 'Answer 0'].map(t => { const c = at(t); return [c.steps, c.step_count, c.thought_count, c.worked_ms]; }),
      [[null, 0, 3, 900], [null, MAX_STEPS - 10, 10, 600_000], [null, 1, 0, 1_000]]);
    // a reply that took no step, and a line said outside a turn, take none of the twenty
    assert.deepEqual([at('Nothing to look at.')].map(c => [c.steps, c.step_count, c.thought_count, c.worked_ms]), [[null, 0, 0, 400]]);
    assert.deepEqual([at('Job 3 is merged.'), at('Question 23')].map(c => [c.steps, c.step_count, c.thought_count, c.worked_ms]), [[null, 0, 0, null], [null, 0, 0, null]]);
    assert.deepEqual(at('Answer 23').steps, steps(4, 2, 'answer 23'));
  }
  // the phone runs the Mac's own page, so it gets the Mac's chat line by line, the counts and all
  assert.deepEqual(Object.keys(phone.chat.at(-1)).sort(), Object.keys(mac.chat.at(-1)).sort());
  // and the Mac every column it had, with the counts
  assert.deepEqual(Object.keys(mac.chat.at(-1)).sort(), [...Object.keys(rows.get(mac.chat.at(-1).id)), 'about', 'step_count', 'thought_count'].sort());
});

test("GET /api/chat/<id>/steps gives a line's whole list behind each server's own token, 404 for no such line, 400 for a malformed id", async () => {
  fillChat();
  const rows = [...stored().values()];
  const long = rows.find(r => r.text === 'A long one.'), latest = rows.find(r => r.text === 'Answer 23'), ziad = rows.find(r => r.text === 'Question 0');
  const routes = [['Mac', asMac], ['phone', asPhone]] as const;
  for (const [name, as] of routes) {
    // an older reply's whole list, past what the state carries; the latest reply's too; a line without steps has none
    for (const [row, want] of [[long, steps(MAX_STEPS - 10, 10, 'the long one')], [latest, steps(4, 2, 'answer 23')], [ziad, []]] as const) {
      const r = await as(`/api/chat/${row.id}/steps`);
      assert.equal(r.status, 200, `${name}: line ${row.id}`);
      assert.deepEqual(await r.json(), { id: row.id, steps: want }, `${name}: line ${row.id}'s steps`);
    }
    const none = await as(`/api/chat/${Math.max(...rows.map(r => r.id)) + 1_000}/steps`);
    assert.deepEqual([none.status, await none.json()], [404, { error: 'no such chat line' }], `${name}: no such line`);
    for (const bad of ['abc', '0', '007', '-1', '1.5', '1e3', '%31', '', '1%2F2', '0x10', '12345678901234567', `${long.id}%00`]) {
      const r = await as(`/api/chat/${bad}/steps`);
      assert.deepEqual([r.status, await r.json()], [400, { error: 'bad chat line id' }], `${name}: ${JSON.stringify(bad)}`);
    }
  }
  // each server answers only its own token: none, a wrong one, or the other server's is refused before the line is read
  const path = `/api/chat/${long.id}/steps`;
  for (const headers of [{}, { 'x-nova-token': 'not-the-token' }, { 'x-nova-token': phoneToken }, { authorization: `Bearer ${phoneToken}` }, { authorization: `Bearer ${mainToken}` }] as Record<string, string>[]) {
    const r = await asMac(path, headers);
    assert.equal(r.status, 401, `Mac with ${JSON.stringify(Object.keys(headers))}`);
    assert.ok(!(await r.text()).includes('the long one'));
  }
  for (const headers of [{}, { authorization: 'Bearer nvp_not-a-real-token' }, { authorization: `Bearer ${mainToken}` }, { 'x-nova-token': mainToken }, { 'x-nova-token': phoneToken }] as Record<string, string>[]) {
    const r = await asPhone(path, headers);
    assert.equal(r.status, 401, `phone with ${JSON.stringify(Object.keys(headers))}`);
    assert.ok(!(await r.text()).includes('the long one'));
  }
  // a cut-off phone's token stops working here too
  const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: { 'x-nova-token': mainToken, ...json } })).json() as { code: string };
  const paired = await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Cut off soon' }) })).json() as { token: string; phone: { id: number } };
  assert.equal((await asPhone(path, { authorization: `Bearer ${paired.token}` })).status, 200);
  phones.revoke(paired.phone.id, 'the test');
  assert.equal((await asPhone(path, { authorization: `Bearer ${paired.token}` })).status, 401);
  // only GET: the phone answers other methods with 404, and the Mac's other chat routes are unchanged
  assert.equal((await fetch(P + path, { method: 'POST', headers: { authorization: `Bearer ${phoneToken}`, ...json }, body: '{}' })).status, 404);
});

test("the steps route stays well-formed JSON for an old reply's steps that hold half a character pair", async () => {
  const lone = /\\ud[89a-f][0-9a-f]{2}/i;
  const id = Number(h.store.run(`INSERT INTO chat (at, who, text, steps, worked_ms) VALUES (?, 'nova', 'old reply', ?, 5)`, Date.now(), '[{"at":1,"kind":"step","label":"Reading \\ud83d old.ts"}]').lastInsertRowid);
  for (const r of [await asMac(`/api/chat/${id}/steps`), await asPhone(`/api/chat/${id}/steps`)]) {
    const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(await r.arrayBuffer()));
    assert.doesNotMatch(body, lone);
    assert.deepEqual(JSON.parse(body), { id, steps: [{ at: 1, kind: 'step', label: 'Reading � old.ts' }] });
  }
});

// ---------- /api/state's size, on the leak tester's two chat shapes ----------

test(`/api/state with 200 chat lines and Nova's replies at 30 steps is at most its size without steps plus ${CHAT_STEPS_LATEST} replies' steps`, { timeout: 120_000 }, async t => {
  const stateBytes = async () => Buffer.byteLength(await (await asMac('/api/state')).text());
  // the leak tester's replies: 24 steps and 6 thoughts, with typical labels or labels at their longest
  const english = (i: number) => `Looking through the export code for the place the header row is written, and more ${i}`.padEnd(THOUGHT_MAX + 40, ` and more ${i}`);
  const replySteps = (long: boolean): Step[] => Array.from({ length: 30 }, (_, i) => ({ at: Date.now(), kind: i % 5 ? 'step' as const : 'thought' as const, label: long ? (i % 5 ? `Searching demo for "${'export header row column'.padEnd(52, 'x')}"`.slice(0, STEP_MAX) : english(i).slice(0, THOUGHT_MAX)) : (i % 5 ? `Reading src/export/csv${i}.ts in demo` : 'Checking how the export writes its header row') }));
  const reply = 'Done: the CSV export writes its header row once, the route streams rows in pages of 500, and the tests cover an empty table, a table of 10,000 rows and a column with commas in it. Job 12 has the pull request open; its checks are green and it is ready for your review.';
  const sizes: string[] = [];
  for (const [shape, repliesOnly] of [['200 lines, 100 of them Nova replies at 30 steps', false], ['200 lines, all Nova replies at 30 steps', true]] as const) {
    for (const [labels, long] of [['typical labels', false], ['labels at their longest', true]] as const) {
      h.store.run('DELETE FROM chat');
      let replies = 0;
      for (let i = 0; i < 200; i++) {
        if (!repliesOnly && i % 2 === 0) h.store.say('ziad', 'Can you add a CSV export to the reports page, with a header row and paging?', {});
        else { h.store.say('nova', reply, {}, 'reply', { steps: replySteps(long), workedMs: 72_000 }); replies++; }
      }
      const s = await macState();
      assert.equal(s.chat.length, 200);
      // one reply's steps as the state sends them, from the route
      const one = Buffer.byteLength(JSON.stringify((await (await asMac(`/api/chat/${s.chat.at(-1).id}/steps`)).json()).steps));
      const bytes = await stateBytes();
      // the same lines without their steps: each reply then counts 0 and 0 where it counts 24 and 6, a byte less
      h.store.run('UPDATE chat SET steps = NULL');
      const without = await stateBytes(), counts = replies * 1;
      const bound = without + CHAT_STEPS_LATEST * one + counts;
      sizes.push(`${shape}, ${labels}: ${(bytes / 1024).toFixed(1)} KB; without steps ${(without / 1024).toFixed(1)} KB; bound ${(bound / 1024).toFixed(1)} KB (a reply's steps ${(one / 1024).toFixed(2)} KB); every reply's steps, as before, would add ${((replies * one) / 1024).toFixed(1)} KB`);
      assert.ok(bytes <= bound, `${shape}, ${labels}: /api/state is ${bytes} bytes, over ${bound}: ${without} without steps + ${CHAT_STEPS_LATEST} × ${one} for the replies' steps + ${counts} for their counts`);
    }
  }
  for (const s of sizes) t.diagnostic(s);
});

// ---------- Nova's status line, on the Mac's and the phone's state ----------

test("status() quotes a waiting or failed job's result as a status line keeps it: no secret in it on the Mac's or the phone's state", async () => {
  const PASSWORD = 'hunter2isMyPass', GH = `ghp_${'a1B2c3D4'.repeat(5)}`;
  const failure = `Could not push the branch: fatal: unable to access 'https://deploy:${PASSWORD}@github.com/sam/demo.git/': token ${GH} refused TAIL-MARKER\nSECOND-LINE`;
  const brief = { goal: 'g', done_when: ['d'] };
  const waiting = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Export route', brief, kind: 'team' });
  const failed = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Import route', brief, kind: 'team' });
  h.store.updateJob(waiting, { status: 'waiting', result: failure });
  h.store.updateJob(failed, { status: 'failed', result: failure });
  const plain = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Docs', brief, kind: 'team' });
  h.store.updateJob(plain, { status: 'failed', result: 'The checks failed: npm test, 3 of 120.' });
  try {
    const line = nova.status();
    const states = [(await macState()).status, (await phoneState()).status];
    for (const s of [line, ...states]) {
      assert.equal(s, line, 'the Mac and the phone show the same line');
      for (const secret of [PASSWORD, GH, 'TAIL-MARKER', 'SECOND-LINE', 'github.com/sam']) assert.ok(!s.includes(secret), `${secret} in ${JSON.stringify(s)}`);
      // the result as its status line would keep it: up to its first blank, and the plain one whole
      assert.ok(s.includes(`Demo job ${waiting}, Export route: waiting (Could not push the branch: fatal: unable to access 'https://•••…)`), s);
      assert.ok(s.includes(`Demo job ${failed} failed: Could not push the branch: fatal: unable to access 'https://•••…`), s);
      assert.ok(s.includes(`Demo job ${plain} failed: The checks failed: npm test, 3 of 120.`), s);
    }
  } finally {
    for (const id of [waiting, failed, plain]) h.store.updateJob(id, { status: 'cancelled', result: null });
  }
});
