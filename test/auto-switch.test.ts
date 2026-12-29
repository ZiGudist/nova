// Auto mode's switch (src/settings.ts setAuto, src/api.ts, src/nova.ts): one per project, off by default, and the owner's
// alone. Only the Projects page's route (a phone runs the same page) and their typed "auto on <project>" turn it on: no
// agent tool, no words said on a live call, no "auto on" typed on the phone, and no settings save. A project with no
// required checks stays off. Each change says one line and writes one event, and turning a switch off cancels the
// project's waiting automatic orders before any read can merge them. Then the chain: give_objective's `continues`.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nova-auto-switch-'));
process.env.NOVA_HOME = home;
const configPath = join(home, 'nova.config.json');
process.env.NOVA_CONFIG = configPath;

const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Nova } = await import('../src/nova.ts');
const { Settings } = await import('../src/settings.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { AUTO_ORDER } = await import('../src/improve.ts');
const { judgeAuto } = await import('../src/auto.ts');

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
function repo(name: string) {
  const root = mkdtempSync(join(tmpdir(), `nova-auto-switch-${name}-`));
  sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
  const project = join(root, 'project');
  sh(`git config user.email t@example.com && git config user.name Test && git config 'url.${root}/origin.git.insteadOf' https://github.com/owner/${name}.git && git remote set-url origin https://github.com/owner/${name}.git`, project);
  writeFileSync(join(project, 'a.txt'), 'one\n');
  sh('git add -A && git commit -qm init && git push -q origin main', project);
  return project;
}
const free = () => new Promise<number>(resolve => { const s: Server = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as any).port; s.close(() => resolve(n)); }); });
const [port, phonePort] = [await free(), await free()];
const raw = {
  port, novaAccount: 'personal', accounts: { personal: { label: 'Personal' } }, phone: { port: phonePort },
  projects: {
    demo: { label: 'Demo', path: repo('demo'), repo: 'owner/demo', accounts: ['personal'], requiredChecks: [{ cwd: '.', command: 'npm test' }] },
    bare: { label: 'Bare', path: repo('bare'), repo: 'owner/bare', accounts: ['personal'] },
    nova: { label: 'Nova', path: repo('nova'), repo: 'owner/nova', accounts: ['personal'] },
  },
};
writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
const h = new Harness(parseConfig(structuredClone(raw)), new Store(':memory:'));
(h as any).tick = async () => {};
h.pulls.refresh = (async () => []) as any;
const nova = new Nova(h);
const prompts: string[] = [];
nova.runAgent = async spec => { prompts.push(spec.prompt); return { sessionId: 's', text: 'On it.', structured: null, isError: false, usageLimited: false, costUsd: 0 }; };
const settings = new Settings(h);
const phones = new Phones(h.store);
const main = startServer(h, nova, settings, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort, { settings });
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const token = loadToken(home);
const json = { 'content-type': 'application/json' };
const asMac = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-nova-token': token, ...json }, body: body === undefined ? undefined : JSON.stringify(body) });
const asPhone = (t: string, path: string, init: RequestInit) => fetch(`http://127.0.0.1:${phonePort}${path}`, { ...init, headers: { authorization: `Bearer ${t}`, ...json } });
const pairPhone = async (name: string) => {
  const { code } = await (await asMac('/api/phones/pair', {})).json();
  const r = await fetch(`http://127.0.0.1:${phonePort}/api/pair`, { method: 'POST', headers: json, body: JSON.stringify({ code, name }) });
  assert.equal(r.status, 200);
  return (await r.json()).token as string;
};
const settle = async () => { for (let i = 0; i < 200 && nova.thinking; i++) await new Promise(r => setTimeout(r, 10)); };
const onDisk = () => JSON.parse(readFileSync(configPath, 'utf8'));
const on = (k: string) => h.cfg.projects[k].auto;
const said = () => h.store.all<{ who: string; text: string; headline: number | null }>('SELECT who, text, headline FROM chat ORDER BY id');
const events = () => h.store.all<{ text: string }>("SELECT text FROM events WHERE kind = 'auto' ORDER BY id").map(e => e.text);
const reply = async (words: string, via?: 'phone' | 'call') => { const r = await nova.hear(words, via ? { via } : {}); await settle(); return r; };

test("off by default; the Projects page's route turns it on, on the Mac or the phone, with one line and one event each", async () => {
  assert.deepEqual([on('demo'), on('bare'), on('nova')], [false, false, false]);
  const state = await (await asMac('/api/state')).json();
  assert.deepEqual(state.projects.map((p: any) => [p.key, p.auto]), [['demo', false], ['bare', false], ['nova', false]], 'the page reads each switch, off');
  const r = await asMac('/api/projects/demo/auto', { auto: true });
  assert.equal(r.status, 200);
  assert.equal(on('demo'), true);
  assert.equal(onDisk().projects.demo.auto, true, 'kept in the live config');
  const line = 'Auto mode is on for Demo, as Owner asked: plain code now merges Nova\'s own pull requests into main by itself, each once its gate passes. Deploys, releases, spending, secrets and other people\'s pull requests stay yours. Say "auto off demo" to stop it.';
  assert.equal((await r.json()).line, line);
  assert.deepEqual(said().filter(c => /^Auto mode/.test(c.text)).map(c => [c.who, c.text]), [['system', line]]);
  assert.deepEqual(events(), ['demo: auto mode on, as Owner asked']);
  // off again from the page, then on from the phone's same page, its warning shown there first
  assert.equal((await asMac('/api/projects/demo/auto', { auto: false })).status, 200);
  assert.equal(on('demo'), false);
  const phone = await pairPhone('Test iPhone');
  const p = await asPhone(phone, '/api/projects/demo/auto', { method: 'POST', body: JSON.stringify({ auto: true }) });
  assert.equal(p.status, 200);
  assert.equal(on('demo'), true);
  assert.match(said().at(-1)!.text, /^Auto mode is on for Demo, as Owner, on Test iPhone, asked:/);
  assert.equal(events().length, 3);
  await asMac('/api/projects/demo/auto', { auto: false });
});

test('typed "auto on <project>" turns it on; on the phone it only points to the Projects page; words said on a live call never do', async () => {
  assert.equal(on('demo'), false);
  const lines = said().length;
  const onLine = await reply('auto on demo');
  assert.match(onLine!, /^Auto mode is on for Demo, as Owner asked: plain code now merges/);
  assert.equal(on('demo'), true);
  // one line: the reply is that line, with no second system line
  assert.deepEqual(said().slice(lines).map(c => c.who), ['ziad', 'nova']);
  const offLine = await reply('Nova, auto off demo.');
  assert.match(offLine!, /^Auto mode is off for Demo, as Owner asked: you merge every pull request there\.$/);
  assert.equal(on('demo'), false);
  // the phone: words merge nothing there, and switch nothing on
  const phone = await reply('auto on demo', 'phone');
  assert.equal(phone, `Turn auto mode on from the Projects page, on Demo's card: its switch shows what it lets Nova merge by itself first. "auto off" works from here.`);
  assert.equal(on('demo'), false);
  // a live call: no quick command runs, and Nova's turn has no tool that sets it
  const before = prompts.length;
  const call = await reply('auto on demo', 'call');
  assert.equal(call, null, 'no quick answer: it goes to Nova as said aloud');
  await settle();
  assert.equal(on('demo'), false);
  assert.ok(prompts.length > before, 'Nova heard it, and could do nothing with it');
  // words that only look like the command change nothing
  for (const w of ['please turn auto on for demo', 'auto on demo now', 'merge this auto on demo']) { await reply(w); assert.equal(on('demo'), false, w); }
  assert.match((await reply('auto on'))!, /^Which project\? Say "auto on" and its name: demo, bare, nova\.$/);
  assert.match((await reply('auto on nosuch'))!, /There is no project called nosuch/);
});

test('a project with no required checks stays off, by the route and by typed words; on nova, its own full checks count', async () => {
  const r = await asMac('/api/projects/bare/auto', { auto: true });
  assert.equal(r.status, 400);
  const why = 'Auto mode stays off for Bare: it has no required checks, so nothing would prove a pull request before it merges by itself. Add its required checks in Settings first.';
  assert.equal((await r.json()).error, why);
  assert.equal(await reply('auto on bare'), why);
  assert.throws(() => settings.setAuto('bare', true, 'Owner'), { message: why });
  assert.equal(on('bare'), false);
  assert.match(settings.setAuto('nova', true, 'Owner'), /^Auto mode is on for Nova, as Owner asked:/, "Nova's own npm run typecheck and npm test count");
  assert.equal(on('nova'), true);
  // the gate holds on the same fact, should the file be edited by hand
  (h.cfg.projects.bare as any).auto = true;
  assert.deepEqual(h.auto.required('bare'), []);
  (h.cfg.projects.bare as any).auto = false;
  settings.setAuto('nova', false, 'Owner');
});

test('a settings save never turns a switch on, whatever a draft says; one that turns it off writes the same line and event as the switch, and cancels its waiting orders', async () => {
  // an old draft from before "auto off", saved after it: the switch stays off, and the save says where it turns on
  const draft = onDisk();
  draft.projects.demo.auto = true;
  const r = settings.save(draft, 'Owner');
  assert.equal(on('demo'), false);
  assert.equal(onDisk().projects.demo.auto, undefined);
  assert.ok(r.warnings.includes('demo: auto mode stays off. Turn it on from the Projects page, which shows what it lets Nova merge by itself first.'), r.warnings.join('\n'));
  // the phone's and the Mac's save are the same save
  const phone = await pairPhone('Second iPhone');
  const put = await asPhone(phone, '/api/settings', { method: 'PUT', body: JSON.stringify({ config: draft }) });
  assert.equal(put.status, 200, await put.clone().text());
  assert.equal(on('demo'), false);
  // on, then off through a save: the line and the event are the switch's own
  settings.setAuto('demo', true, 'Owner');
  const waiting = order('demo', 21);
  const before = said().length, eventsBefore = events().length;
  const off = onDisk();
  delete off.projects.demo.auto;
  settings.save(off, 'Owner');
  assert.equal(on('demo'), false);
  assert.equal(status(waiting), 'cancelled', 'its waiting order is cancelled at once');
  const saveLine = said().slice(before).map(c => c.text);
  assert.match(saveLine[0], /Its merge by itself that waited \(#21\) is cancelled\.$/);
  settings.setAuto('demo', true, 'Owner');
  const switchOff = settings.setAuto('demo', false, 'Owner', false);
  assert.deepEqual(saveLine, [switchOff.replace('there.', 'there. Its merge by itself that waited (#21) is cancelled.')], 'the same line');
  assert.deepEqual(events().slice(eventsBefore), ['demo: auto mode off, as Owner asked; cancelled #21', 'demo: auto mode on, as Owner asked', 'demo: auto mode off, as Owner asked']);
});

/** An automatic order waiting on a project's pull request, for a started objective's job, every rule of its gate met. */
function order(project: string, n: number) {
  const o = Number(h.store.run("INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, done_when, status, decided_by) VALUES (?, ?, ?, 'main', 'personal', 'nova', 'T', 'x', '[\"d\"]', 'started', 'Owner')", Date.now(), project, `owner/${project}`).lastInsertRowid);
  const job = h.store.createJob({ project, account: 'personal', lead: 'nova', title: 'T', brief: { goal: 'x', done_when: ['d'] }, kind: 'expert', objectiveId: o, repo: `owner/${project}`, base: 'main' });
  h.store.updateJob(job, { status: 'done', phase: 'done', pr_url: `https://github.com/owner/${project}/pull/${n}` });
  return Number(h.store.run("INSERT INTO merge_orders (at, project, repo, pr, title, head, allowed, words, status, job_id) VALUES (?, ?, ?, ?, 'T', 'aaaaaaa', '[]', ?, 'waiting', ?)", Date.now() - 600_000, project, `owner/${project}`, n, AUTO_ORDER, job).lastInsertRowid);
}
const status = (id: number) => h.store.get<{ status: string }>('SELECT status FROM merge_orders WHERE id = ?', id)!.status;

test('"auto off <project>" cancels every waiting automatic order of that project before the next read can merge; "auto off" alone does it for every project', async () => {
  settings.setAuto('demo', true, 'Owner');
  settings.setAuto('nova', true, 'Owner');
  const a = order('demo', 7), b = order('demo', 8), c = order('nova', 9);
  const merges: unknown[] = [];
  h.pulls.merge = async (...x: unknown[]) => { merges.push(x); return 'merged'; };
  // every rule met, as far as the gate reads; only the switch can stop it now
  h.auto.judge = async (o: any) => judgeAuto({ ...base(), project: { ...base().project, key: o.project, auto: h.auto.on(o.project) } });
  const offDemo = await reply('auto off demo');
  assert.equal(offDemo, 'Auto mode is off for Demo, as Owner asked: you merge every pull request there. Its 2 merges by themselves that waited (#7, #8) are cancelled.');
  assert.deepEqual([status(a), status(b), status(c)], ['cancelled', 'cancelled', 'waiting']);
  const read = { project: 'demo', repo: 'owner/demo', base: 'main', viewer: 'me', mergeMethod: 'MERGE' as const, baseOid: 'b'.repeat(40), baseChecks: [], recent: [], at: Date.now(),
    open: [7, 8].map(number => ({ number, title: 'T', url: '', author: 'me', draft: false, base: 'main', head: `nova/${number}`, headOid: 'aaaaaaa', fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks: 'success', failing: [], checkCount: 1, checkList: [], files: [], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: true, jobId: null, behindBy: 0 })) as any };
  await h.pulls.advanceOrders(read);
  assert.deepEqual(merges, [], 'the next read merges nothing');
  const offAll = await reply('auto off');
  assert.match(offAll!, /^Auto mode is off for Nova, as Owner asked: you merge every pull request there\. Its merge by itself that waited \(#9\) is cancelled\.$/);
  assert.equal(status(c), 'cancelled');
  assert.equal(await reply('auto off'), 'Auto mode is off on every project already.');
  // the switch is read again right before gh pr merge: off while an order is claimed, nothing merges
  settings.setAuto('demo', true, 'Owner');
  const d = order('demo', 10);
  h.store.run("UPDATE merge_orders SET status = 'merging' WHERE id = ?", d);
  settings.setAuto('demo', false, 'Owner');
  assert.equal(h.auto.still(d), 'auto mode is off for Demo');
});

test('"cancel merge N" typed on an automatic order is the owner\'s own cancel: it marks the pull request, so no later publish brings it back', async () => {
  settings.setAuto('demo', true, 'Owner');
  order('demo', 12);
  assert.equal(await reply('cancel merge 12'), "Cancelled: #12 won't merge by itself.");
  assert.ok(h.store.getKv('auto-cancelled:owner/demo#12'));
  settings.setAuto('demo', false, 'Owner');
});

function base(): any {
  const judged = 'aaaaaaa';
  return {
    stage: 'read', now: Date.now(),
    project: { key: 'demo', label: 'Demo', auto: true, paused: false, base: 'main', self: false, reviewRequest: false, required: [{ command: 'npm test', cwd: '.' }] },
    pr: { number: 7, base: 'main', ours: true, fork: false, draft: false }, objective: { id: 1, status: 'started', pr: null, word: null }, opened: true, job: { id: 1 }, judged, head: judged, followed: false,
    checks: [{ command: 'npm test', cwd: '.', passed: true, output: '' }], done: { met: 1, total: 1 }, critic: { verdict: 'pass', judged, app: null }, later: false, cancelled: false, busy: null, failed: null, practiceHold: null,
    scope: { files: ['src/a.ts'], complete: true, lines: 1, count: 1 }, sliceWait: null,
    github: { checkList: [], checkCount: 1, review: null, mergeable: 'MERGEABLE', mergeState: 'CLEAN', behindBy: 0, reviews: [], findings: [], noticeAt: Date.now() - 600_000, baseOid: 'b'.repeat(40), baseChecks: [], baseChanged: { files: [], complete: true }, teammates: [], openCut: false },
  };
}

// ---------- the chain: give_objective's `continues` ----------

const { novaTools } = await import('../src/tools.ts');
const give = async (a: Record<string, unknown>) => {
  const tool = novaTools(h, { said: () => [] } as any).find(t => t.name === 'give_objective')!;
  const r = await (tool.handler as any)({ title: 'Next part', objective: 'Go on with the design', done_when: ['the next part works'], ...a }, {}) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0].text, error: !!r.isError };
};
const started = (project: string, by: string, status = 'started', continues: number | null = null) => Number(h.store.run("INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, done_when, status, decided_by, continues) VALUES (?, ?, ?, 'main', 'personal', 'nova', 'Earlier part', 'x', '[\"d\"]', ?, ?, ?)", Date.now(), project, `owner/${project}`, status, by, continues).lastInsertRowid);
const newest = () => h.store.get<any>('SELECT * FROM objectives ORDER BY id DESC LIMIT 1');

test("give_objective with continues passes on the owner's word from a started objective of the same project; the card and its start line say which it continues", async () => {
  const parent = started('demo', 'Owner, on their go-ahead: "go with the redesign"');
  const r = await give({ project: 'demo', continues: parent });
  assert.equal(r.error, false, r.text);
  const child = newest();
  assert.equal(child.continues, parent);
  const card = said().find(c => c.text.includes(`objective #${child.id} on Demo`))!.text;
  assert.match(card, new RegExp(`"Next part"\\. It continues objective #${parent}\\. (Starting|Press Start)`));
  const { board } = await import('../src/board.ts');
  assert.match(board(h).find(c => c.objectiveId === child.id)!.needsYou!.text, new RegExp(`It continues objective #${parent}\\.$`));
  // started by the countdown, it carries the owner's word through its parent, so its pull request may merge by itself
  h.objectives.start(child.id, 'the countdown', false);
  const now = h.objectives.get(child.id)!;
  assert.match(h.objectives.told(now), new RegExp(`It continues objective #${parent}\\.$`));
  assert.deepEqual(h.auto.chain(now), { word: null, links: 1 });
  // a merged parent passes it on too: a long loop goes on after each merge
  h.store.run("UPDATE objectives SET status = 'merged' WHERE id = ?", parent);
  assert.equal((await give({ project: 'demo', continues: parent })).error, false);
  // the owner's stop of the parent holds its children, read at each judging
  h.store.run("UPDATE objectives SET status = 'stopped' WHERE id = ?", parent);
  assert.match(h.auto.chain(now).word!, new RegExp(`objective #${child.id} continues #${parent}, which is stopped`));
});

test('give_objective with continues is refused for another project, for a parent without the owner\'s word, for one that ended, and past 10 links', async () => {
  const before = h.store.get<{ n: number }>('SELECT count(*) n FROM objectives')!.n;
  const other = started('nova', 'Owner');
  let r = await give({ project: 'demo', continues: other });
  assert.deepEqual(r, { text: `Objective #${other} is on nova, not demo: an objective continues only one of its own project.`, error: true });
  const byItself = started('demo', 'the countdown');
  r = await give({ project: 'demo', continues: byItself });
  assert.equal(r.error, true);
  assert.match(r.text, new RegExp(`^Objective #${byItself} carries none of Owner's word \\(you did not start objective #${byItself}, and it continues no objective you started\\)`));
  for (const by of ['Nova, checking itself', 'Nova, practising']) {
    const nova = started('demo', by);
    assert.equal((await give({ project: 'demo', continues: nova })).error, true, by);
  }
  const stopped = started('demo', 'Owner', 'stopped');
  assert.match((await give({ project: 'demo', continues: stopped })).text, new RegExp(`^Objective #${stopped} is stopped: only started or merged work passes on Owner's word\\.`));
  assert.match((await give({ project: 'demo', continues: 999999 })).text, /There is no objective #999999 to continue\./);
  // a chain of 10 links is the most: the 11th is refused, with why
  let last = started('demo', 'Owner');
  for (let i = 0; i < 10; i++) last = started('demo', 'the countdown', 'started', last);
  assert.deepEqual(h.auto.chain(h.objectives.get(last)!), { word: null, links: 10 });
  r = await give({ project: 'demo', continues: last });
  assert.equal(r.error, true);
  assert.match(r.text, new RegExp(`^Objective #${last} ends a chain of 10 objectives, and a chain carries Owner's word through 10 at most: ask them to start the next one\\.`));
  assert.equal(h.store.get<{ n: number }>('SELECT count(*) n FROM objectives')!.n, before + 5 + 11, 'no card was made for any refused one');
});
