// The lead's work on the pages (src/lead-view.ts, part C of the lead): a real Nova with no agents, lead objectives in the
// states part A keeps, and the dashboard's own scripts drawing what the Mac's and the phone's servers send. The thread
// shows the lead's plan and its status, each slice with its state and pull request, and the merge order; the board's card
// a line per slice, with a ready-to-merge need for any slice's pull request; the phone gets the same plan with nothing of
// Nova's paths, accounts or notes, and draws it. The composer's words go to the lead, a lead's job with no steps reads as
// the lead starting, and no line reads a new lead as an old one from before team mode was cut. A plan is the lead's
// words, so it draws as text. An objective without a lead shows none of it.
import { after, test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { click, Doc, El, settle } from './page-dom.ts';

const home = mkdtempSync(join(tmpdir(), 'nova-lead-page-'));
process.env.NOVA_HOME = home;
const { parseConfig } = await import('../src/config.ts');
const { Store } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { loadToken, startServer } = await import('../src/server.ts');
const { Phones, startPhoneServer } = await import('../src/phone.ts');
const { board } = await import('../src/board.ts');
const { hashOf } = await import('../src/coordinator.ts');
type Job = import('../src/db.ts').JobRow;

// ---------- a Nova on one project, with its Mac's server and its phone's ----------
const [port, phonePort] = await new Promise<number[]>(resolve => {
  const a: Server = createServer().listen(0, '127.0.0.1', () => {
    const b: Server = createServer().listen(0, '127.0.0.1', () => {
      const ports = [(a.address() as any).port, (b.address() as any).port];
      a.close(() => b.close(() => resolve(ports)));
    });
  });
});
const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
const root = mkdtempSync(join(tmpdir(), 'nova-lead-page-repo-'));
sh('git init -q --bare -b main origin.git && git clone -q origin.git project', root);
const project = join(root, 'project');
sh('git config user.email t@example.com && git config user.name Test', project);
writeFileSync(join(project, 'a.txt'), 'one\n');
sh('git add -A && git commit -qm init && git push -q origin main', project);

// an account whose key and label show nowhere on the phone's thread
const ACCOUNT = 'acct-zeta', ACCOUNT_LABEL = 'Zeta Work Account';
const h = new Harness(parseConfig({ port, novaAccount: ACCOUNT, accounts: { [ACCOUNT]: { label: ACCOUNT_LABEL } }, projects: { demo: { label: 'Demo', path: project, accounts: [ACCOUNT] } }, phone: { port: phonePort, hosts: ['Mac.Tail1234.ts.net'] } }), new Store(':memory:'));
(h as any).tick = async () => {};
h.stopLeftovers = async () => [];
const nova = { status: () => 'idle', thinking: false, live: null } as any;
const phones = new Phones(h.store);
const main = startServer(h, nova, {} as any, port, undefined, phones);
const phoneServer = startPhoneServer(h, nova, phones, phonePort);
await Promise.all([main, phoneServer].map(s => new Promise(resolve => s.once('listening', resolve))));
after(() => { main.close(); phoneServer.close(); main.closeAllConnections(); phoneServer.closeAllConnections(); });
const M = `http://127.0.0.1:${port}`, P = `http://127.0.0.1:${phonePort}`, mainToken = loadToken(home);
const asMac = (path: string, init: RequestInit = {}) => fetch(M + path, { ...init, headers: { 'x-nova-token': mainToken, 'content-type': 'application/json' } });
const code = ((await (await asMac('/api/phones/pair', { method: 'POST' })).json()) as any).code as string;
const phoneToken = ((await (await fetch(P + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Test iPhone' }) })).json()) as any).token as string;
const asPhone = (path: string) => fetch(P + path, { headers: { authorization: `Bearer ${phoneToken}`, 'content-type': 'application/json' } });
const json = async (r: Promise<Response>) => (await r).json() as Promise<any>;

const until = async (ok: () => unknown, what: string, ms = 10_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise(r => setTimeout(r, 20))) if (ok()) return;
  assert.fail(`timed out waiting for ${what}`);
};

// ---------- lead objectives, as part A keeps them ----------
/** Nova's notes on the code, kept on the objective: the Mac's thread shows them, the phone's never. */
const NOTE = 'NOVA-NOTE: the N+1 reads are in src/routes.ts at line 40';
const WORKTREES = join(home, 'worktrees');
/**
 * An objective Owner started for a lead: Nova's notes on it, its account, and the lead's job in its own worktree with its
 * step. `steps` false: the lead's job is still getting ready; `job` false: it has none yet.
 */
function leadObjective(title: string, o: { steps?: boolean; job?: boolean } = {}) {
  const id = Number(h.store.run('INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, why, done_when, status, decided_at, coordinated, findings) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    Date.now(), 'demo', 'owner/name', 'main', ACCOUNT, 'nova', title, `${title}, in slices.`, null, JSON.stringify(['each route reads at most 3 statements']), 'started', Date.now(), 1, NOTE).lastInsertRowid);
  if (o.job === false) return { id, lead: null as unknown as Job };
  const lead = h.store.createJob({ project: 'demo', account: ACCOUNT, lead: 'nova', title, brief: { goal: title, done_when: ['d'] }, kind: 'coordinator', objectiveId: id, repo: 'owner/name', base: 'main' });
  h.store.updateJob(lead, { phase: o.steps === false ? 'prepare' : 'team', worktree: join(WORKTREES, 'demo', `${lead}-lead`) });
  if (o.steps !== false) h.store.addStep(lead, { key: 'coordinator', title: 'Plan the slices and see them through', role: 'coordinator', brief: 'b' });
  return { id, lead: h.store.job(lead)! };
}
const slice = (key: string, title: string, more: Record<string, unknown> = {}) => ({ key, title, brief: `Batch the reads in ${key}.`, done_when: [`${key} reads 1 statement`], owns: [`src/${key}.ts`], ...more });
/** The lead's plan, submitted and approved by Nova as part A takes them. */
function approved(lead: Job, slices: ReturnType<typeof slice>[], merge_order: string[]) {
  h.lead.submit(lead, { slices, merge_order, numbers: '66 statements today' });
  h.lead.decide(h.lead.latest(lead.id)!.id, true, '', 'nova');
  return h.lead.latest(lead.id)!;
}
/** A slice's expert's task, as start_slice makes it, in its own worktree, then as `fields` leave it. */
function worker(objective: number, key: string, fields: Partial<Job> = {}) {
  const j = h.store.createJob({ project: 'demo', account: ACCOUNT, lead: 'nova', title: `Slice ${key}`, brief: { goal: key, done_when: ['d'] }, kind: 'expert', objectiveId: objective, repo: 'owner/name', base: 'main', slice: key });
  h.store.addStep(j, { key: 'expert', title: `Slice ${key}`, role: 'expert', brief: 'b' });
  h.store.updateJob(j, { phase: 'team', branch: `nova/${j}-${key}`, worktree: join(WORKTREES, 'demo', `${j}-${key}`), ...fields });
  return j;
}
const prUrl = (n: number) => `https://github.com/owner/name/pull/${n}`;
const openPr = (n: number, checks = 'pending') => ({ number: n, title: `Slice pull request ${n}`, url: prUrl(n), author: 'me', draft: false, createdAt: '', updatedAt: '', base: 'main', head: `nova/${n}`, headOid: String(n).padEnd(40, 'a'), fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null, checks, failing: [], checkCount: 1, checkList: [], files: [], additions: 1, deletions: 0, changedFiles: 1, ours: true, nova: true, jobId: null, behindBy: 0 });
const mergedPr = (n: number) => ({ number: n, title: `Slice pull request ${n}`, url: prUrl(n), state: 'MERGED', at: new Date().toISOString(), author: 'me', base: 'main', head: `nova/${n}`, ours: true, failing: [] });
/** Nova's last read of GitHub for the project. */
const pulls = (open: unknown[], recent: unknown[] = []) => (h.pulls as any).cache.set('demo', { project: 'demo', repo: 'owner/name', base: 'main', viewer: 'me', mergeMethod: 'MERGE', baseOid: 'b', baseChecks: [], open, recent, at: Date.now() });

// ---------- the dashboard's scripts, drawing from those servers ----------
const STUBS = `'use strict';
function render() { if (S && THREAD) renderThread(); }
function go(p) { page = p; render(); }
var actOpen = null, actKind = null;
const choicesBox = () => el('div');
const goNeeds = () => {};
function refresh() {}
var dialogs = [];
function mergeDialog(project, p, method) { dialogs.push([project, p.number, p.headOid, method]); }
`;
/** The page on the Mac or on the phone: its own requests go to that server, each POST noted. */
function boot(where: 'mac' | 'phone') {
  const doc = new Doc();
  for (const [name, content] of [['nova-token', where === 'mac' ? mainToken : ''], ['nova-where', where]]) {
    const m = doc.createElement('meta'); m.setAttribute('name', name); m.content = content; doc.documentElement.prepend(m);
  }
  for (const id of ['drawer', 'drawerScrim', 'toasts']) { const e = doc.createElement('div'); e.id = id; doc.body.append(e); }
  const posted: { path: string; body: unknown }[] = [], confirms: string[] = [];
  const sandbox: Record<string, any> = {
    document: doc, console, URL, performance, confirm: (q: string) => { confirms.push(q); return false; },
    CSS: { escape: (s: string) => String(s).replace(/["\\]/g, '\\$&') },
    setTimeout: (f: () => void, ms?: number) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout, requestAnimationFrame: () => 0, innerWidth: where === 'mac' ? 1400 : 390, innerHeight: 900,
    navigator: { clipboard: { writeText: async () => {} } },
    location: { search: '', pathname: '/', hash: '' }, history: { replaceState() {} },
    matchMedia: () => ({ matches: true }),
    localStorage: { getItem: (k: string) => (where === 'phone' && k === 'nova-phone-token' ? phoneToken : null), setItem: () => {}, removeItem: () => {} },
    fetch: (path: string, opts: RequestInit = {}) => {
      if (opts.method === 'POST') posted.push({ path, body: JSON.parse(String(opts.body ?? 'null')) });
      return fetch(`${where === 'mac' ? M : P}${path}`, opts);
    },
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  const load = (f: string) => runInContext(readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8'), sandbox, { filename: f });
  load('core.js'); load('rich.js'); load('model.js');
  runInContext(STUBS, sandbox, { filename: 'stubs.js' });
  load('home.js'); load('thread.js');
  const run = (code: string) => runInContext(code, sandbox);
  return {
    doc, run, posted, confirms, $: (id: string) => doc.getElementById(id) as El,
    /** Nova's state as this page reads it, from its own server. */
    async show() { sandbox.__state = await json(where === 'mac' ? asMac('/api/state') : asPhone('/api/state')); run('S = __state'); },
  };
}
type Page = ReturnType<typeof boot>;
/** An objective's thread in the drawer, as its page draws it once it has read it. */
async function thread(p: Page, id: number) {
  p.run('closeThread()');
  p.run('openThread')(`o${id}`);
  await until(() => p.run('THREAD && THREAD.items && !THREAD.loading'), `the thread of objective #${id}`);
  p.run('render()');
  return p.$('drawer');
}
/** Every piece of text under a node, as Owner reads it: its text, and the words of its labels and placeholders. */
function words(e: El): string[] {
  const out: string[] = [];
  const walk = (n: any) => {
    if (n.nodeType === 3) { out.push(n.data); return; }
    for (const k of ['aria-label', 'title', 'placeholder']) { const v = n.getAttribute?.(k); if (v) out.push(v); }
    if (n.placeholder) out.push(n.placeholder);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(e);
  return out;
}
const OLD_LEAD = /team mode was cut|picking the team/;
/** The thread's Plan section as Owner reads it: its heading, each slice's key, title, state and pull request link, and the merge order. */
function planOf(drawer: El) {
  const s = drawer.querySelector('.th-plan');
  if (!s) return null;
  return {
    head: s.querySelector('h4')!.textContent,
    slices: s.querySelectorAll('li.slice').map(li => {
      const a = li.querySelector('a.pr');
      return { key: li.querySelector('.sk')!.textContent, title: li.querySelector('.st')!.textContent, state: li.querySelector('.ss')!.textContent, pr: a ? [a.textContent, a.href] : null };
    }),
    order: s.querySelector('.merge-order')?.textContent ?? null,
  };
}
/** The thread's sections, by their headings, in order. */
const sections = (drawer: El) => drawer.querySelector('#thBody')!.children.map(s => (s.querySelector('h4') ?? s.querySelector('summary'))!.textContent.split(' · ')[0]);
/** A board card as its page draws it. */
const drawnCard = (p: Page, id: number) => p.run('boardCard')((p.run('boardCards()') as any[]).find(c => c.objectiveId === id)) as El;

// ---------- the thread ----------

test("a lead's thread: the plan's status, each slice's key, title, state and pull request, and the merge order, through not started, at work, open, merged, failed and dropped", async () => {
  const { id, lead } = leadObjective('Batch the reads');
  const plan = approved(lead, [
    slice('routes', 'Batch the route reads'), slice('auth', 'Cache the session reads'), slice('search', 'One query for search'),
    slice('export', 'Stream the export'), slice('admin', 'Batch the admin reads', { depends_on: ['auth'] }),
  ], ['routes', 'auth', 'search', 'export', 'admin']);
  worker(id, 'routes', { status: 'done', phase: 'done', pr_url: prUrl(41) });
  worker(id, 'auth', { status: 'done', phase: 'done', pr_url: prUrl(42) });
  const search = worker(id, 'search');
  h.status(search, 'checks running');
  worker(id, 'export', { status: 'failed', phase: 'failed', result: 'failed while preparing: npm ci failed' });
  // #41 merged, #42 open and green, so ready to merge
  pulls([openPr(42, 'success')], [mergedPr(41)]);

  const p = boot('mac');
  await p.show();
  let drawer = await thread(p, id);
  assert.deepEqual(planOf(drawer), {
    head: `Plan · plan ${plan.id}, approved by Nova`,
    slices: [
      { key: 'routes', title: 'Batch the route reads', state: 'merged', pr: ['#41', prUrl(41)] },
      { key: 'auth', title: 'Cache the session reads', state: 'pull request open', pr: ['#42', prUrl(42)] },
      { key: 'search', title: 'One query for search', state: 'at work', pr: null },
      { key: 'export', title: 'Stream the export', state: 'failed', pr: null },
      { key: 'admin', title: 'Batch the admin reads', state: 'not started', pr: null },
    ],
    order: 'Merge order: #41 routes → #42 auth → search → export → admin',
  });
  const plan0 = drawer.querySelector('.th-plan')!;
  const li = (key: string) => plan0.querySelectorAll('li.slice').find(x => x.querySelector('.sk')!.textContent === key)!;
  assert.match(li('search').textContent, /checks running/, "its expert's line");
  assert.match(li('admin').textContent, /starts after auth merges/);
  assert.match(li('routes').textContent, /Batch the reads in routes\./, 'its brief, folded under it');
  // the plan comes right after the objective's goal, before the live steps
  const order = sections(drawer);
  assert.deepEqual(order.slice(0, 2), ['Goal', 'Plan'], order.join(', '));
  assert.ok(order.indexOf('Plan') < order.indexOf('Live steps'), order.join(', '));
  // Owner merges each slice: the green one has its own Merge, which opens the merge dialog for that pull request
  click(li('auth').querySelectorAll('button').find(b => b.textContent === 'Merge #42')!);
  assert.deepEqual(JSON.parse(JSON.stringify(p.run('dialogs'))), [['demo', 42, openPr(42).headOid, 'merge']]);
  assert.equal(li('search').querySelector('button'), null, 'nothing to merge on a slice at work');

  // the lead ends, as part A ends it: two slices dropped, and its own merge order
  h.store.updateJob(search, { status: 'done', phase: 'done', pr_url: prUrl(43) });
  pulls([openPr(42, 'success'), openPr(43)], [mergedPr(41)]);
  const step = h.store.steps(lead.id)[0];
  assert.equal(h.lead.report(h.store.job(lead.id)!, step, { structured: { status: 'done', summary: 'Three of five slices have pull requests.', merge_order: ['routes', 'search', 'auth'],
    slices: [{ key: 'routes', outcome: 'pull_request' }, { key: 'auth', outcome: 'pull_request' }, { key: 'search', outcome: 'pull_request' }, { key: 'export', outcome: 'dropped', why: 'the stream needs a library the project lacks' }, { key: 'admin', outcome: 'dropped', why: 'auth covers it' }] } } as any), true);
  assert.equal(h.store.job(lead.id)!.status, 'done', 'the lead ended');
  await p.show();
  drawer = await thread(p, id);
  const ended = planOf(drawer)!;
  assert.equal(ended.head, `Plan · plan ${plan.id}, approved by Nova · the lead reported`);
  assert.deepEqual(ended.slices.map(s => [s.key, s.state, s.pr?.[0] ?? null]), [['routes', 'merged', '#41'], ['auth', 'pull request open', '#42'], ['search', 'pull request open', '#43'], ['export', 'dropped', null], ['admin', 'dropped', null]]);
  assert.equal(ended.order, 'Merge in this order: #41 routes → #43 search → #42 auth', "the lead's final report's order");
  const plan1 = drawer.querySelector('.th-plan')!;
  assert.match(plan1.textContent, /the stream needs a library the project lacks/, 'why it was dropped');
  assert.match(plan1.textContent, /auth covers it/);
  for (const w of words(drawer)) assert.doesNotMatch(w, OLD_LEAD);
});

// ---------- the board ----------

test("a lead's board card: a line per slice with all 3 pull requests, and a ready-to-merge need for any of the 3, not only the newest", async () => {
  const { id, lead } = leadObjective('Split the settings page');
  approved(lead, [slice('panes', 'One file per pane'), slice('forms', 'Shared form rows'), slice('saves', 'One save path')], ['panes', 'forms', 'saves']);
  for (const [k, n] of [['panes', 51], ['forms', 52], ['saves', 53]] as const) worker(id, k, { status: 'done', phase: 'done', pr_url: prUrl(n) });
  for (const ready of [51, 52, 53]) {
    pulls([51, 52, 53].map(n => openPr(n, n === ready ? 'success' : 'pending')));
    const card = board(h).find(c => c.objectiveId === id)!;
    assert.deepEqual([card.bucket, card.needsYou?.kind, card.needsYou?.pr], ['needs-you', 'merge', ready], `#${ready} alone is ready`);
  }
  // none ready: no need, and the card stays with the work under way while its lead's job is open
  pulls([51, 52, 53].map(n => openPr(n)));
  assert.deepEqual([board(h).find(c => c.objectiveId === id)!.bucket, board(h).find(c => c.objectiveId === id)!.needsYou], ['working', null]);
  pulls([51, 52, 53].map(n => openPr(n, n === 51 ? 'success' : 'pending')));
  const p = boot('mac');
  await p.show();
  const card = drawnCard(p, id);
  const lines = card.querySelectorAll('.slice-line');
  assert.deepEqual(lines.map(l => [l.querySelector('.sk')!.textContent, l.querySelector('.st')!.textContent, l.querySelector('.prchip')!.textContent]),
    [['panes', 'One file per pane', '#51ready'], ['forms', 'Shared form rows', '#52checks running'], ['saves', 'One save path', '#53checks running']]);
  assert.equal(card.querySelector('.merge-line')!.textContent, 'Merge order: #51 → #52 → #53');
  assert.equal(card.querySelectorAll('.foot').length, 0, 'its pull requests are on its slice lines, not once more below');
  for (const w of words(card)) assert.doesNotMatch(w, OLD_LEAD);
});

// ---------- the phone ----------

test("the phone's thread carries the Mac's plan, slices and merge order, with no worktree path, account or Nova note, and the phone's page draws them", async () => {
  const { id, lead } = leadObjective('Batch the phone reads');
  approved(lead, [slice('feed', 'One read for the feed'), slice('inbox', 'Page the inbox'), slice('badge', 'Count once')], ['inbox', 'feed', 'badge']);
  worker(id, 'feed', { status: 'done', phase: 'done', pr_url: prUrl(61) });
  worker(id, 'inbox', { status: 'done', phase: 'done', pr_url: prUrl(62) });
  worker(id, 'badge');
  pulls([openPr(62, 'success')], [mergedPr(61)]);

  const mac = await json(asMac(`/api/objectives/${id}/thread`)), phone = await json(asPhone(`/api/objectives/${id}/thread`));
  assert.deepEqual(mac.lead.slices.map((s: any) => [s.key, s.state, s.pr?.number ?? null]), [['feed', 'merged', 61], ['inbox', 'pr-open', 62], ['badge', 'at-work', null]]);
  assert.deepEqual(mac.lead.mergeOrder, ['inbox', 'feed', 'badge']);
  assert.deepEqual(phone.lead, mac.lead, 'the same plan, slices and merge order');
  // the Mac's thread has Nova's notes and the account, so a leak would show
  const macText = JSON.stringify(mac);
  assert.ok(macText.includes(NOTE) && macText.includes(ACCOUNT), "the Mac's thread has them");
  assert.ok(h.store.job(lead.id)!.worktree!.startsWith(WORKTREES), 'the jobs have worktrees');
  const text = JSON.stringify(phone);
  for (const kept of [NOTE, 'NOVA-NOTE', ACCOUNT, ACCOUNT_LABEL, WORKTREES, home]) assert.ok(!text.includes(kept), `the phone's thread has no ${kept}`);
  assert.deepEqual(Object.keys(phone.objective).sort(), ['base', 'done_when', 'experts', 'id', 'label', 'objective', 'pr', 'project', 'repo', 'status', 'title', 'why']);

  // the phone's page draws what the Mac's does
  const onPhone = boot('phone'), onMac = boot('mac');
  await onPhone.show(); await onMac.show();
  assert.equal(onPhone.run('PHONE_APP'), true);
  const drawn = planOf(await thread(onPhone, id));
  assert.deepEqual(drawn, planOf(await thread(onMac, id)));
  assert.deepEqual(drawn!.slices.map(s => [s.key, s.state, s.pr?.[0] ?? null]), [['feed', 'merged', '#61'], ['inbox', 'pull request open', '#62'], ['badge', 'at work', null]]);
  assert.equal(drawn!.order, 'Merge order: #62 inbox → #61 feed → badge');
  assert.equal(drawnCard(onPhone, id).querySelectorAll('.slice-line').length, 3, "and its board card's slice lines");
});

// ---------- talking to the lead ----------

test("a lead's thread: To the lead in the composer, the words to /api/objectives/:id/say and on to the lead; a job with no steps reads as the lead starting; no old lead's line", async () => {
  const { id, lead } = leadObjective('Cache the reads');
  approved(lead, [slice('cache', 'Cache the reads')], ['cache']);
  const p = boot('mac');
  await p.show();
  let drawer = await thread(p, id);
  const ta = p.$('thText'), toLead = p.$('thToTask');
  assert.equal(toLead.textContent, 'To the lead');
  assert.equal(toLead.title, 'Your own word, straight to the lead');
  assert.equal(ta.placeholder, 'Ask Nova about this objective…', 'Nova by default');
  click(toLead);
  assert.equal(ta.placeholder, 'Message the lead…');
  ta.value = 'Keep the old route for one release.';
  await (p.$('thCompose').querySelector('form') as El).onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(p.posted.at(-1))), { path: `/api/objectives/${id}/say`, body: { text: 'Keep the old route for one release.' } });
  // on to the lead, as Owner's own word
  const unread = h.mail.unread(`demo/job${lead.id}/coordinator`).find(m => m.body === 'Keep the old route for one release.');
  assert.equal(unread?.kind, 'ziad');
  await p.run('loadThread()');
  drawer = p.$('drawer');
  assert.ok(drawer.querySelectorAll('.tl-item .pill').some(x => x.textContent === 'to the lead'), "Owner's line went to the lead");
  // Stop says what stops: the lead and its workers (answered no, so nothing is sent)
  const sent = p.posted.length;
  await p.run('stopThread(threadCard())');
  assert.match(p.confirms.at(-1)!, /^Stop objective #\d+, "Cache the reads"\? Its lead and its workers are cancelled\.$/);
  assert.equal(p.posted.length, sent);
  for (const w of words(drawer)) assert.doesNotMatch(w, OLD_LEAD);

  // a lead's job with no steps yet, and a lead objective whose lead's job isn't there yet
  const preparing = leadObjective('Index the logs', { steps: false });
  const none = leadObjective('Trim the logs', { job: false });
  await p.show();
  for (const [o, line] of [[preparing.id, 'The lead is starting.'], [none.id, 'Its lead is starting.']] as const) {
    drawer = await thread(p, o);
    assert.ok(words(drawer).includes(line), `${line} in ${words(drawer).join(' | ')}`);
    for (const w of words(drawer)) assert.doesNotMatch(w, OLD_LEAD);
  }
  assert.equal(board(h).find(c => c.objectiveId === none.id)!.statusLine, 'starting its lead');
});

// ---------- outside text ----------

test("a plan's title, brief and merge order are the lead's words: they draw as text, and no element is made from them", async () => {
  const evil = '<img src=x onerror="alert(1)">';
  const { id, lead } = leadObjective('Hostile words');
  // a stored plan as the lead wrote it, approved, whatever its words
  const body = JSON.stringify({ slices: [{ key: 'evil', title: `Title ${evil}`, brief: `Brief ${evil}<script>alert(2)</script>`, done_when: ['d'], owns: ['src/a.ts'], avoid: [], depends_on: [] }], merge_order: ['evil', evil], numbers: '' });
  h.store.run("INSERT INTO plans (at, objective_id, job_id, body, hash, status, approved_hash, decided_at, decided_by) VALUES (?,?,?,?,?, 'approved', ?, ?, 'nova')", Date.now(), id, lead.id, body, hashOf(body), hashOf(body), Date.now());
  const p = boot('mac');
  await p.show();
  const drawer = await thread(p, id);
  const plan = drawer.querySelector('.th-plan')!;
  assert.equal(plan.querySelector('.st')!.textContent, `Title ${evil}`);
  assert.ok(plan.textContent.includes(`Brief ${evil}<script>alert(2)</script>`), 'its brief, as written');
  assert.equal(plan.querySelector('.merge-order')!.textContent, `Merge order: evil → ${evil}`);
  assert.deepEqual(drawer.querySelectorAll('img, script, iframe'), [], 'no element from its words');
  const card = drawnCard(p, id);
  assert.equal(card.querySelector('.slice-line .st')!.textContent, `Title ${evil}`);
  assert.deepEqual(card.querySelectorAll('img, script, iframe'), []);
});

test("a stored plan or final report that doesn't read as one breaks neither the board nor the thread: it shows no slices", async () => {
  for (const [plan, report] of [['null', null], ['"a plan in words"', null], ['{"slices":"x","merge_order":5}', null], ['[1,2]', '{"status":"done","slices":"oops","merge_order":"x"}'], ['{', '{']] as const) {
    const { id, lead } = leadObjective('Unreadable');
    h.store.run("INSERT INTO plans (at, objective_id, job_id, body, hash, status) VALUES (?,?,?,?,?, 'proposed')", Date.now(), id, lead.id, plan, hashOf(plan));
    if (report) { h.store.updateStep(h.store.steps(lead.id)[0].id, { status: 'done', report }); h.store.updateJob(lead.id, { status: 'done', phase: 'done' }); }
    const card = board(h).find(c => c.objectiveId === id)!;
    assert.deepEqual([card.lead!.slices, card.lead!.mergeOrder, card.lead!.plan?.status], [[], [], 'proposed'], plan);
    const r = await asMac(`/api/objectives/${id}/thread`);
    assert.equal(r.status, 200, plan);
    assert.deepEqual(((await r.json()) as any).lead.slices, [], plan);
  }
});

// ---------- the README ----------

test('the README describes the lead: when it runs, its plan and approval, its slices and what Owner merges; its table lists its pieces', () => {
  const readme = readFileSync(new URL('../docs/how-it-works.md', import.meta.url), 'utf8');
  const lead = /\n### The lead, for big tickets\n([\s\S]*?)\n### /.exec(readme)?.[1] ?? '';
  for (const said of [/with `lead: true` only when you ask, never by itself/, /a plan of up to 6 slices/, /Nova approves exactly that text/, /Plain code starts no slice before that approval/,
    /Each slice then runs as an ordinary expert's task[^.]*its own worktree, branch, gates and pull request/, /What you merge: each slice's pull request, one at a time, in the lead's merge order/, /The objective's thread shows the Plan right after its design/]) assert.match(lead, said);
  assert.match(readme, /^\| The lead for big tickets[^\n]*\| `src\/coordinator\.ts`, `roles\/coordinator\.md` \|/m);
});

// ---------- no lead ----------

test('an objective without a lead: no plan in its thread or on its card, and its words still go to its expert', async () => {
  const id = Number(h.store.run('INSERT INTO objectives (at, project, repo, base, account, lead, title, objective, why, done_when, status, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    Date.now(), 'demo', 'owner/name', 'main', ACCOUNT, 'nova', 'Wrap the long lines', 'Wrap the long lines', null, JSON.stringify(['no line over 80']), 'started', Date.now()).lastInsertRowid);
  const j = h.store.createJob({ project: 'demo', account: ACCOUNT, lead: 'nova', title: 'Wrap the long lines', brief: { goal: 'g', done_when: ['d'] }, kind: 'expert', objectiveId: id, repo: 'owner/name', base: 'main' });
  h.store.addStep(j, { key: 'expert', title: 'Wrap the long lines', role: 'expert', brief: 'b' });
  h.store.updateJob(j, { phase: 'team' });
  const mac = await json(asMac(`/api/objectives/${id}/thread`)), phone = await json(asPhone(`/api/objectives/${id}/thread`));
  assert.ok(!('lead' in mac) && !('lead' in phone), 'no lead in its thread');
  assert.ok(!('lead' in board(h).find(c => c.objectiveId === id)!), 'nor on its card');
  const p = boot('mac');
  await p.show();
  const drawer = await thread(p, id);
  assert.equal(drawer.querySelector('.th-plan'), null);
  assert.deepEqual(drawer.querySelectorAll('.slice'), []);
  assert.deepEqual(sections(drawer).filter(s => s === 'Plan'), []);
  assert.deepEqual(drawnCard(p, id).querySelectorAll('.slice-line, .merge-line'), []);
  assert.equal(p.$('thToTask').textContent, 'To its expert');
  click(p.$('thToTask'));
  assert.equal(p.$('thText').placeholder, 'Message its expert…');
});
