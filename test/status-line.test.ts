// A job's status line (jobs.status_line) is live state: the board's cards, Owner's tasks, the jobs list, Nova's own
// status, the phone and the push that says a job failed all show it. It keeps only the labelled form its 'status' event
// keeps (src/statusline.ts): what a step sets with set_status, and an error a phase line quotes, are redacted
// and end at their first blank. A plain line and the harness's own phase lines come through as they were. Lines stored
// before this are labelled once, at start-up.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-status-line-test-'));
process.env.NOVA_HOME = home;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { Push } = await import('../src/push.ts');
const { workerTools } = await import('../src/tools.ts');
const { HIDDEN } = await import('../src/steps.ts');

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
const root = mkdtempSync(join(tmpdir(), 'nova-status-line-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

const h = new Harness(parseConfig({ port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, projects: { demo: { label: 'Demo', path: project, accounts: ['personal'] } }, phone: { port: phonePort, hosts: ['Mac.Tail1234.ts.net'] } }), new Store(join(home, 'nova.db')));
(h as any).tick = async () => {};
const nova = new Nova(h);
const phones = new Phones(h.store);
const main = startServer(h, nova, {} as any, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort);
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const mainToken = loadToken(home);

// ---- the push module's own seam: a push service that reads what it is sent the way the phone would (RFC 8291) ----
const ua = createECDH('prime256v1'); ua.generateKeys();
const uaAuth = randomBytes(16);
const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: uaAuth.toString('base64url') };
function open(body: Buffer): any {
  const salt = body.subarray(0, 16), idlen = body[20], theirs = body.subarray(21, 21 + idlen), sealed = body.subarray(21 + idlen);
  const ikm = Buffer.from(hkdfSync('sha256', ua.computeSecret(theirs), uaAuth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), theirs]), 32));
  const d = createDecipheriv('aes-128-gcm', Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)), Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)));
  d.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  return JSON.parse(plain.subarray(0, -1).toString());
}
const push = new Push(h);
push.gather = 20;
const outbox: { title: string; body: string }[] = [];
push.post = async (_url, init) => { outbox.push(open(Buffer.from(init.body as Uint8Array))); return new Response(null, { status: 201 }); };
phones.push = push;
push.watch();
const gathered = () => new Promise(r => setTimeout(r, 150));

const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`;
const json = { 'content-type': 'application/json' };
const asMac = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: { 'x-nova-token': mainToken, ...json, ...(init.headers as any) } });
// a paired phone with notifications on
const { code } = await (await asMac('/api/phones/pair', { method: 'POST' })).json() as { code: string };
const phoneToken = (await (await fetch(P + '/api/pair', { method: 'POST', headers: json, body: JSON.stringify({ code, name: 'Test iPhone' }) })).json()).token as string;
const asPhone = (path: string, init: RequestInit = {}) => fetch(P + path, { ...init, headers: { authorization: `Bearer ${phoneToken}`, ...json, ...(init.headers as any) } });
assert.equal((await asPhone('/api/push', { method: 'POST', body: JSON.stringify({ subscription: { endpoint: 'https://web.push.apple.com/QG-status-line', keys } }) })).status, 200);

// ---- an objective Owner asked for, and its task: one expert's ----
const o = await h.objectives.propose({ project: 'demo', title: 'Export route', objective: 'Add a CSV export', done_when: ['d'] });
h.objectives.start(o.id, 'Owner', false);
h.store.addTask({ project: 'demo', kind: 'work', title: 'Export route', words: 'add a CSV export', objective_id: o.id });
/** A lead's, from before team mode was cut: the old rows below are its. */
const lead = 'demo/lead.personal';
for (let i = 0; i < 800 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await new Promise(r => setTimeout(r, 25));
const job = h.store.get<any>('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id LIMIT 1', o.id)!;
const builder = `demo/job${job.id}/expert`;
h.store.updateJob(job.id, { phase: 'team', status: 'running' });

/** set_status as its expert calls it, through the tool itself, and a line the harness writes for the task. */
const byStep = async (text: string) => (await workerTools(h, { address: builder, jobId: job.id }).find(x => x.name === 'set_status')!.handler({ text } as any, {})) as { isError?: boolean; content: { text: string }[] };
const byHarness = async (text: string) => { h.status(job.id, text); return { isError: false, content: [{ text: 'Status set.' }] } as { isError?: boolean; content: { text: string }[] }; };

/** Every place a job's status line is read: the row, its event, /api/state (board, jobs, tasks, Nova's status) and the phone's state. */
async function seen() {
  const mac = await (await asMac('/api/state')).json() as any;
  const phone = await (await asPhone('/api/state')).json() as any;
  const card = mac.board.find((c: any) => c.objectiveId === o.id);
  assert.ok(card, "the objective's card is on the board");
  return {
    row: h.store.job(job.id)!.status_line,
    event: h.store.get<{ text: string }>("SELECT text FROM events WHERE kind = 'status' AND job_id = ? ORDER BY id DESC LIMIT 1", job.id)!.text,
    card: card.statusLine as string, cardJob: card.jobs.find((j: any) => j.id === job.id).statusLine as string, needsYou: (card.needsYou?.text ?? null) as string | null,
    jobs: mac.jobs.find((j: any) => j.id === job.id).status_line as string,
    task: mac.tasks.find((t: any) => t.objectiveId === o.id).status as string, phoneTask: phone.tasks.find((t: any) => t.objectiveId === o.id).status as string,
    status: mac.status as string, phoneStatus: phone.status as string,
    whole: { '/api/state': JSON.stringify(mac), "the phone's state": JSON.stringify(phone) } as Record<string, string>,
  };
}
/** Where the line a job is at shows, and as what: its row and event, the card, the jobs list, the tasks, Nova's status. */
function shows(v: Awaited<ReturnType<typeof seen>>, line: string) {
  assert.deepEqual({ row: v.row, event: v.event, cardJob: v.cardJob, jobs: v.jobs }, { row: line, event: line, cardJob: line, jobs: line });
  for (const [where, text] of [['card', v.card], ['task', v.task], ["the phone's task", v.phoneTask]]) assert.equal(text, `job ${job.id}: ${line}`, where);
  for (const [where, text] of [["Nova's status", v.status], ["the phone's status", v.phoneStatus]]) assert.ok(text.includes(`job ${job.id}, Export route: ${line}`), `${where}: ${text}`);
}

// ---- the secrets: an API key in an env assignment, a bearer header, a URL with a token, and a URL with a password ----
const KEY = 'sk-live-Q9fT2mX7rB4kW8zN3pL6vH1c';
const BEARER = 'tok7Hq2Vx9Lm4Rz8Kp3Wn6Yb1D';
const URL_TOKEN = 'Ur1T0kenQx7Wv3Zp9Lm';
const PASSWORD = 'hunter2isMyPass';
const GH = 'ghp_Zx8Vq3Lm7Rt2Kp9Wn4Yb6Hc1Df5Gs0JaTeU';
/** Words only a line's raw tail would carry. */
const MARKERS = ['STATUS-TAIL-MARKER', 'ERROR-TAIL-MARKER', 'ERROR-SECOND-LINE', '?token=', 'deploy:', 'github.com/sam'];
const SECRETS = [KEY, BEARER, URL_TOKEN, PASSWORD, GH];
function noLeaks(where: string, text: string | null, secrets = [...SECRETS, ...MARKERS]) {
  for (const s of secrets) assert.ok(!(text ?? '').includes(s), `${s} reached ${where}: ${text}`);
}

test('a plain line and the harness\'s own phase lines come through unchanged, and set_status keeps its 120-character limit', async () => {
  // its expert's line, through set_status, and one the harness writes
  assert.notEqual((await byStep('tests pass; writing the README next')).isError, true);
  shows(await seen(), 'expert: tests pass; writing the README next');
  assert.notEqual((await byHarness('the export route is in review (#12): 2 of 3 steps done — "CSV" first.')).isError, true);
  shows(await seen(), 'the export route is in review (#12): 2 of 3 steps done — "CSV" first.');

  // a line over 120 characters is refused, not cut, and the job keeps its line
  const long = await byStep('x '.repeat(61).trim() + 'y');
  assert.equal(long.isError, true);
  assert.match(long.content[0].text, /Keep it to 120 characters; this is 122/);
  assert.equal(h.store.job(job.id)!.status_line, 'the export route is in review (#12): 2 of 3 steps done — "CSV" first.');

  // the harness's own lines at each phase change, from the job's phase as it moves
  for (const [phase, line] of [['verify', 'checks running'], ['review', 'in review'], ['publish', 'opening the pull request'], ['awaiting-lead', 'waiting for Nova'], ['team', 'the expert is at work']]) {
    h.store.updateJob(job.id, { phase });
    assert.deepEqual([h.store.job(job.id)!.status_line, (await seen()).event], [line, line], phase);
  }
  // and the lines it writes with names, numbers and paths in them
  for (const line of [
    "a check hit verify's 30-minute limit; waiting for Nova",
    'the latest main conflicts with it in src/db.ts, src/harness.ts, test/event-log.test.ts and more; its expert resolves it',
    'sent back (verify failed); back with its expert',
    'sent back (review asked for changes); back with its expert',
    'pull request #12 merged into main',
    'pull request #12 closed without merging',
  ]) {
    h.status(job.id, line);
    shows(await seen(), line);
  }
});

test('a status line with a secret never reaches jobs.status_line, /api/state, the phone or a push; one shows to its first blank', async () => {
  // set_status from its expert, and the harness's own path: an env assignment, a bearer header, a URL with a token, a URL with a password
  const cases: [by: typeof byStep, text: string, stored: string][] = [
    [byStep, `deploying with API_KEY=${KEY} STATUS-TAIL-MARKER`, `expert: deploying with API_KEY=${HIDDEN}…`],
    [byHarness, `retrying with -H 'Authorization: Bearer ${BEARER}' STATUS-TAIL-MARKER`, `retrying with -H 'Authorization: Bearer ${HIDDEN}…`],
    [byStep, `fetching https://api.example.com/v1/export?token=${URL_TOKEN} STATUS-TAIL-MARKER`, `expert: fetching https://api.example.com/v1/export?${HIDDEN}…`],
    [byHarness, `pushing to https://deploy:${PASSWORD}@github.com/sam/demo.git STATUS-TAIL-MARKER`, `pushing to https://${HIDDEN}…`],
  ];
  for (const [by, text, stored] of cases) {
    assert.ok(text.length <= 120, text);
    assert.notEqual((await by(text)).isError, true, text);
    const v = await seen();
    shows(v, stored);
    noLeaks('jobs.status_line', v.row);
    for (const [where, all] of Object.entries(v.whole)) noLeaks(where, all);
  }
  assert.equal(outbox.filter(n => n.title === `Job ${job.id} failed`).length, 0, 'a status line on its own is never pushed');

  // the job fails, and its phase line quotes the error: the push that tells Owner's phone carries the line as stored
  outbox.length = 0;
  h.store.updateJob(job.id, { status: 'failed', result: `Could not push the branch: fatal: unable to access 'https://deploy:${PASSWORD}@github.com/sam/demo.git/': token ${GH} refused ERROR-TAIL-MARKER\nERROR-SECOND-LINE` });
  await gathered();
  const failedLine = `failed while the expert worked: Could not push the branch: fatal: unable to access 'https://${HIDDEN}…`;
  const notices = outbox.filter(n => n.title === `Job ${job.id} failed`);
  assert.deepEqual(notices.map(n => n.body), [`Demo: Export route. ${failedLine}`]);
  noLeaks('the push', JSON.stringify(outbox));
  const v = await seen();
  assert.deepEqual({ row: v.row, event: v.event, cardJob: v.cardJob, jobs: v.jobs, card: v.card, needsYou: v.needsYou },
    { row: failedLine, event: failedLine, cardJob: failedLine, jobs: failedLine, card: `job ${job.id}: ${failedLine}`, needsYou: `Job ${job.id} ${failedLine}` });
  for (const [where, text] of [['jobs.status_line', v.row], ["the board card's line", v.card], ["the board card's job", v.cardJob], ['the failure the card asks about', v.needsYou], ["/api/state's job", v.jobs]] as [string, string | null][]) noLeaks(where, text);
  // what the agents set is gone from every view; the failure's own text stays in the job's result, which is not its status line
  for (const [where, all] of Object.entries(v.whole)) noLeaks(where, all, [KEY, BEARER, URL_TOKEN, 'STATUS-TAIL-MARKER']);
});

/** A database whose jobs kept their status lines raw, as an older Nova left it: no record that they were labelled. */
function oldDatabase(lines: (string | null)[]): { file: string; ids: number[] } {
  const file = join(mkdtempSync(join(tmpdir(), 'nova-status-line-db-')), 'nova.db');
  const store = new Store(file);
  const ids = lines.map(line => {
    const id = store.createJob({ project: 'demo', account: 'personal', lead, title: 'Export route', brief: { goal: 'g', done_when: ['d'] }, kind: 'team' });
    store.run('UPDATE jobs SET status_line = ? WHERE id = ?', line, id);
    return id;
  });
  store.run("DELETE FROM kv WHERE key = 'status-lines-labelled'");
  store.db.close();
  return { file, ids };
}
const linesOf = (store: InstanceType<typeof Store>, ids: number[]) => ids.map(id => store.job(id)!.status_line);

test('old raw status lines are labelled once at start-up, in one transaction', () => {
  // what main's harness stored: the line as it came, on one line, cut at 200 characters
  const rows: [string | null, string | null][] = [
    [`build: deploying with API_KEY=${KEY} STATUS-TAIL-MARKER`, `build: deploying with API_KEY=${HIDDEN}…`],
    [`retrying with -H 'Authorization: Bearer ${BEARER}' STATUS-TAIL-MARKER`, `retrying with -H 'Authorization: Bearer ${HIDDEN}…`],
    [`build: fetching https://api.example.com/v1/export?token=${URL_TOKEN} STATUS-TAIL-MARKER`, `build: fetching https://api.example.com/v1/export?${HIDDEN}…`],
    [`failed while preparing: Could not prepare the job worktree: fatal: unable to access 'https://deploy:${PASSWORD}@github.com/sam/demo.git/': token ${GH} refused ERROR-TAIL-MARKER`.slice(0, 200), `failed while preparing: Could not prepare the job worktree: fatal: unable to access 'https://${HIDDEN}…`],
    // plain lines, the harness's and a team's, and a job with no line, are as they were
    ['2 of 3 steps done; build asks the lead', '2 of 3 steps done; build asks the lead'],
    ['pull request open, waiting for your merge', 'pull request open, waiting for your merge'],
    ['build: tests pass; writing the README next', 'build: tests pass; writing the README next'],
    [null, null],
  ];
  const { file, ids } = oldDatabase(rows.map(([line]) => line));

  // a crash part-way leaves every line as it was, and nothing says it ran: it runs again at the next start. Nova still
  // starts, with a warning in the activity log
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TRIGGER crash BEFORE UPDATE OF status_line ON jobs WHEN NEW.id = ${ids[2]} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  raw.close();
  const crashed = new Store(file);
  assert.deepEqual(crashed.all<{ text: string }>("SELECT text FROM events WHERE kind = 'warning'").map(r => r.text), ["the jobs' old status lines could not be relabelled, so it runs again at the next start: Error: disk I/O error"]);
  crashed.db.close();
  const check = new DatabaseSync(file);
  assert.deepEqual(ids.map(id => (check.prepare('SELECT status_line FROM jobs WHERE id = ?').get(id) as { status_line: string | null }).status_line), rows.map(([line]) => line), 'rolled back whole');
  assert.equal(check.prepare("SELECT 1 FROM kv WHERE key = 'status-lines-labelled'").get(), undefined);
  check.exec('DROP TRIGGER crash');
  check.close();

  const store = new Store(file);
  assert.deepEqual(linesOf(store, ids), rows.map(([, out]) => out));
  noLeaks('an old line', JSON.stringify(store.all('SELECT status_line FROM jobs')));
  assert.ok(store.getKv('status-lines-labelled'), 'it records that it ran');

  // a line the new code wrote is labelled already, and a second labelling could change it ("API_KEY=•••…" loses its
  // "…"): it never runs again. A raw line put in behind Nova's back after the first start stays as it is
  store.db.close();
  const behind = new DatabaseSync(file);
  behind.prepare('UPDATE jobs SET status_line = ? WHERE id = ?').run(`written behind Nova's back: API_KEY=${KEY}`, ids[7]);
  behind.close();
  const again = new Store(file);
  assert.deepEqual(linesOf(again, ids), [...rows.slice(0, 7).map(([, out]) => out), `written behind Nova's back: API_KEY=${KEY}`], 'the labelling ran once, at the first start');
  again.db.close();
});
