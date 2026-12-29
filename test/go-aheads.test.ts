// Go-aheads instead of approvals. Nova changes something through a connector only on the owner's word in that turn,
// with no approval (test/connectors.test.ts). Any approval that still comes up (an expert's, and an old lead's or
// builder's) reaches the owner as Nova asking in plain words with Go ahead and No under it: their press or their typed
// "go ahead" decides it in plain code.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fillOwner } from '../src/owner.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-go-aheads-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
type RunSpec = import('../src/runtime.ts').RunSpec;
type RunOutcome = import('../src/runtime.ts').RunOutcome;

const KEY = 'sk-live-Q9fT2mX7rB4kW8zN3pL6vH1c';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const done = (text = 'Done.'): RunOutcome => ({ sessionId: 's', text, structured: null, isError: false, usageLimited: false, costUsd: 0 });

const free = () => new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
function setup(ports?: { port: number; phonePort: number }) {
  const h = new Harness(parseConfig({
    novaAccount: 'personal', connectors: { enabled: ['linear'] }, accounts: { personal: { label: 'Personal' } },
    projects: { demo: { label: 'Demo', path: home, accounts: ['personal'] } },
    ...(ports ? { port: ports.port, phone: { port: ports.phonePort, hosts: ['Mac.Tail1234.ts.net'] } } : {}),
  }), new Store(':memory:'));
  (h as any).tick = async () => {};
  const nova = new Nova(h);
  // Nova's own turns: none is expected where plain code decides
  const turns: RunSpec[] = [];
  nova.runAgent = async spec => { turns.push(spec); return done('Noted.'); };
  const job = h.store.createJob({ project: 'demo', account: 'personal', lead: 'demo/lead.personal', title: 'Export', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
  const ask = (agent = `demo/job${job}/builder`, command = 'npm install left-pad', reason = 'it installs packages') => h.approvals.request({ agent, tool: 'Bash', input: { command }, reason, jobId: job });
  const lastNova = () => h.store.get<any>("SELECT * FROM chat WHERE who = 'nova' ORDER BY id DESC LIMIT 1");
  return { h, nova, turns, job, ask, lastNova };
}

test("an approval reaches Owner as Nova asking in plain words: who, what step, the call (redacted) and why, with Go ahead and No under it", () => {
  const { h, job, ask, lastNova } = setup();
  const a = ask(`demo/job${job}/builder`, `npm install left-pad --registry https://x.example --token ${KEY}`);
  const line = lastNova();
  assert.match(line.text, new RegExp(`^Demo job ${job}'s builder needs your OK for one step: running a command\\.\\n\`\`\`\\nnpm install left-pad --registry https://x\\.example --token .+\\n\`\`\`\\nWhy it asks: it installs packages\\.$`));
  assert.doesNotMatch(line.text, new RegExp(KEY), 'no secret in the line');
  assert.deepEqual(JSON.parse(line.choices), { question: 'Go ahead?', options: [{ label: 'Go ahead' }, { label: 'No' }], recommended: false, approval: a.id });
  assert.deepEqual([line.project, line.job_id], ['demo', job], 'about its job');
  assert.equal(h.store.get("SELECT 1 FROM chat WHERE text LIKE 'Approval #%'"), undefined, 'no approval line');
  // who asks, as he'd say it
  for (const [agent, who] of [['demo/lead.personal', 'The Demo lead'], ['demo/watcher', 'The Demo git watcher'], ['nova/errand-3', 'Errand #3']] as const) {
    h.approvals.request({ agent, tool: 'Bash', input: { command: `echo ${agent}` }, reason: 'r' });
    assert.match(lastNova().text, new RegExp(`^${who} needs your OK for one step: running a command\\.`));
  }
});

test("his press on Go ahead lets the step run and No stops it, by plain code with no turn of Nova's, on the Mac and on the phone; his other words reach Nova with what it asks", async () => {
  const [port, phonePort] = [await free(), await free()];
  const { h, nova, turns, job, ask, lastNova } = setup({ port, phonePort });
  const phones = new Phones(h.store);
  const main = startServer(h, nova, {} as any, port, undefined, phones);
  const phoneServer = startPhoneServer(h, nova, phones, phonePort);
  await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
  after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
  const json = { 'content-type': 'application/json' };
  const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`, mac = { 'x-nova-token': loadToken(home), ...json };
  const { code } = await (await fetch(M + '/api/phones/pair', { method: 'POST', headers: mac })).json() as { code: string };
  const phone = { authorization: `Bearer ${(await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Go-aheads' }) })).json() as { token: string }).token}`, ...json };
  const press = (base: string, headers: object, line: number, answer: string) => fetch(`${base}/api/chat/${line}/choose`, { method: 'POST', headers: headers as any, body: JSON.stringify({ answer }) }).then(r => r.json()) as Promise<{ reply: string | null }>;

  const a = ask();
  const r = await press(M, mac, lastNova().id, 'Go ahead');
  assert.equal(h.approvals.get(a.id)!.status, 'approved');
  assert.equal(r.reply, `Going ahead: Demo job ${job}'s builder carries on with running a command.`);
  assert.equal(lastNova().text, r.reply, 'said in the chat');
  const b = ask(`demo/job${job}/tester`, 'npm run e2e -- --update-snapshots');
  const rb = await press(P, phone, lastNova().id, 'No');
  assert.equal(h.approvals.get(b.id)!.status, 'rejected', 'from the phone too');
  assert.equal(rb.reply, `Stopped: Demo job ${job}'s tester won't take that step.`);
  await sleep(30);
  assert.equal(turns.length, 0, 'no turn of Nova decided anything');
  // his own words under it: Nova hears them with what it asks for, and the step still waits
  const c = ask(`demo/job${job}/builder`, 'rm -rf dist');
  await press(M, mac, lastNova().id, 'what is in dist?');
  for (let i = 0; i < 100 && !turns.length; i++) await sleep(10);
  assert.equal(h.approvals.get(c.id)!.status, 'pending');
  assert.match(turns[0].prompt, new RegExp(`Owner: \\(answering your question "Demo job ${job}'s builder needs your OK for one step: running a command, \`rm -rf dist\` \\(approval #${c.id}, pending\\)"\\) what is in dist\\?`));
  assert.match(turns[0].prompt, new RegExp(`Waiting for Owner's OK: Demo job ${job}'s builder, running a command \\(#${c.id}\\)\\.`), "Nova's state says who waits for his OK");
});

test("typed right after the ask, \"go ahead\" lets the step run and \"not now\" stops it; once Nova has said anything else, \"go ahead\" is a line for Nova", async () => {
  const { h, nova, turns, ask } = setup();
  const a = ask();
  assert.match(String(await nova.hear('Go ahead.')), /^Going ahead: /);
  assert.equal(h.approvals.get(a.id)!.status, 'approved');
  const b = ask();
  assert.match(String(await nova.hear('not now')), /^Stopped: /);
  assert.equal(h.approvals.get(b.id)!.status, 'rejected');
  assert.equal(turns.length, 0);
  const c = ask();
  h.store.say('nova', 'Job 3 is green now.');
  assert.equal(await nova.hear('go ahead'), null, 'not an answer to the ask any more');
  for (let i = 0; i < 100 && !turns.length; i++) await sleep(10);
  assert.equal(h.approvals.get(c.id)!.status, 'pending');
  assert.equal(turns.length, 1, 'a turn of Nova takes it');
  // "approve N" works as before, and so does a plain "yes" with one waiting
  assert.match(String(await nova.hear(`approve ${c.id}`)), new RegExp(`^Approved #${c.id}`));
});

test('decided anywhere else (Needs you, "reject N", the CLI), its question shows as answered', async () => {
  const { h, nova, ask, lastNova } = setup();
  const a = ask();
  const asked = lastNova();
  h.approvals.decide(a.id, true);
  assert.equal(h.store.get<any>('SELECT chosen FROM chat WHERE id = ?', asked.id).chosen, 'Go ahead');
  const b = ask();
  const asked2 = lastNova();
  await nova.hear(`reject ${b.id}`);
  assert.equal(h.store.get<any>('SELECT chosen FROM chat WHERE id = ?', asked2.id).chosen, 'No');
  assert.equal(h.store.choose(asked2.id, 'Go ahead'), null, 'its buttons are answered: a late press decides nothing');
});

test("Nova's role says to ask once in plain words before a change through a connector, and to call it with their answer", () => {
  const { h } = setup();
  const nova = fillOwner(h.role('nova').instructions);
  assert.match(nova, /otherwise first tell them in one line what it will change[\s\S]*ask with `offer_choices` \(Go ahead \/ No\), and call it with their answer\. A tool the connector marks as able to delete or overwrite runs only on that yes to your question/);
  assert.match(nova, /plain code asks them in your name, with Go ahead and No under it/);
  assert.doesNotMatch(nova, /waits for Owner's approval of that exact call|use_connectors|errand|`research`/);
  assert.equal(h.roles.get('errand'), undefined, 'no errand card');
});
